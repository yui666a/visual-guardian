import assert from "node:assert/strict";
import { test } from "node:test";
import { FieldValue, type Firestore } from "@google-cloud/firestore";
import type { RunKind, RunState } from "../src/models.ts";
import { cancelJobExecution, cleanupRun, jobExecutionDone, runDocSchema, unlockSites, type CleanupOutcome, type JobsApi, type WorkflowExecutionState } from "../src/store.ts";
import { emulatorTest } from "./emulator.ts";
import { fakeCapture, fakeJobs, fakeWorkflows, running, seedLock, seedRun, testDeps, type RunSeed } from "./store-fakes.ts";
import { Result } from "@praha/byethrow";
import { parseSite } from "../src/config.ts";

const R = "daily-20260101-1";

const readRun = async (db: Firestore, runId = R) => runDocSchema.parse((await db.collection("runs").doc(runId).get()).data());
const lockExists = async (db: Firestore, shard: string) => (await db.doc(`locks/${shard}`).get()).exists;

emulatorTest("後始末は、Workflows の実行が終わった run の撮影ジョブを取り消して終わるのを待ち、run を failed にしてロックを消す", async (db) => {
  await seedRun(db, R, { jobExecutions: { s1: "vg-cap-s01-a" } });
  await seedLock(db, "s1_prod", R, "exec-run", "vg-cap-s01-a");
  const jobs = fakeJobs({ "vg-cap-s01": [running("vg-cap-s01-a", ["capture", R])] });
  const deps = testDeps(db, { jobs: jobs.api, workflows: fakeWorkflows({ "exec-run": { kind: "state", state: "FAILED" } }) });

  assert.deepEqual(await cleanupRun(deps, { runId: R, execId: "exec-check", steps: "all" }), { kind: "done", state: "failed", transitioned: true });
  assert.deepEqual(jobs.cancelled, ["vg-cap-s01/vg-cap-s01-a"]);
  const run = await readRun(db);
  assert.equal(run.state, "failed");
  assert.equal(run.failReason, "error");
  assert.ok(run.completedAt !== undefined);
  assert.equal(await lockExists(db, "s1_prod"), false);
});

emulatorTest("後始末は、呼び出し側の失敗の理由を書き、Workflows の実行が取り消されていれば cancelled にする", async (db) => {
  await seedRun(db, R);
  await cleanupRun(testDeps(db), { runId: R, execId: "exec-run", steps: "all", failReason: "timeout" });
  assert.equal((await readRun(db)).failReason, "timeout");
  await seedRun(db, "r2");
  await cleanupRun(testDeps(db, { workflows: fakeWorkflows({ "exec-run": { kind: "state", state: "CANCELLED" } }) }), { runId: "r2", execId: "exec-check", steps: "all", failReason: "timeout" });
  assert.equal((await readRun(db, "r2")).failReason, "cancelled");
});

emulatorTest("後始末は、Workflows の実行が動作中か確かめられなければ、撮影ジョブも run もロックも触らない", async (db) => {
  await seedRun(db, R, { jobExecutions: { s1: "vg-cap-s01-a" } });
  await seedLock(db, "s1_prod", R);
  const cases = [
    [{ kind: "state", state: "ACTIVE" }, "live"],
    [{ kind: "state", state: "UNAVAILABLE" }, "unknown"],
    [new Error("boom"), "unknown"],
  ] as const satisfies readonly (readonly [WorkflowExecutionState | Error, CleanupOutcome["kind"]])[];
  for (const [state, kind] of cases) {
    const jobs = fakeJobs({ "vg-cap-s01": [running("vg-cap-s01-a", [R])] });
    const deps = testDeps(db, { jobs: jobs.api, workflows: fakeWorkflows({ "exec-run": state }) });
    assert.equal((await cleanupRun(deps, { runId: R, execId: "exec-check", steps: "all" })).kind, kind);
    assert.deepEqual(jobs.cancelled, []);
  }
  assert.equal((await readRun(db)).state, "active");
  assert.equal(await lockExists(db, "s1_prod"), true);
});

emulatorTest("except の経路（呼び出し元が run を作った実行）と skipLiveness では、生存判定をせずに後始末する", async (db) => {
  await seedRun(db, R);
  await seedRun(db, "r2");
  const workflows = fakeWorkflows({});
  const deps = testDeps(db, { workflows });
  assert.equal((await cleanupRun(deps, { runId: R, execId: "exec-run", steps: "all" })).kind, "done");
  assert.equal((await cleanupRun(deps, { runId: "r2", execId: "other", steps: "all", skipLiveness: true })).kind, "done");
  assert.deepEqual(workflows.calls, []);
});

emulatorTest("後始末は、ロックの runId が別の run のものなら、そのロックを消さない", async (db) => {
  await seedRun(db, R, { siteIds: ["s1", "s2"], shards: ["s1_prod", "s2_prod"] });
  await seedLock(db, "s1_prod", R);
  await seedLock(db, "s2_prod", "other-run", "exec-other");
  await cleanupRun(testDeps(db), { runId: R, execId: "exec-run", steps: "all" });
  assert.equal(await lockExists(db, "s1_prod"), false);
  assert.equal((await db.doc("locks/s2_prod").get()).data()?.["runId"], "other-run");
});

emulatorTest("後始末は、記録されていない実行のうち引数に runId を持つものを取り消し、引数の読めない実行と、同じ枠のほかの run の実行は取り消さない", async (db) => {
  await seedRun(db, R, { jobExecutions: { s1: "vg-cap-s01-a" } });
  await seedRun(db, "ops-s1-x", { env: "stg", shards: ["s1_stg"], workflowExecution: "exec-x", jobExecutions: { s1: "vg-cap-s01-other" } });
  const jobs = fakeJobs({
    "vg-cap-s01": [
      running("vg-cap-s01-a", ["capture", R]),
      running("vg-cap-s01-dup", ["capture", R]),
      running("vg-cap-s01-noargs"),
      running("vg-cap-s01-other"),
      running("vg-cap-s01-older", undefined, "2025-12-31T23:59:59Z"),
      running("vg-cap-s01-else", ["capture", "another-run"]),
    ],
  });
  const warned: unknown[] = [];
  await cleanupRun(testDeps(db, { jobs: jobs.api, warn: (event, fields) => void warned.push([event, fields["execution"]]) }), { runId: R, execId: "exec-run", steps: "cancel" });
  assert.deepEqual(jobs.cancelled.sort(), ["vg-cap-s01/vg-cap-s01-a", "vg-cap-s01/vg-cap-s01-dup"]);
  assert.deepEqual(warned, ["noargs", "older"].map((n) => ["job_args_unreadable", `vg-cap-s01-${n}`]));
});

emulatorTest("後始末は、run に記録した実行なら、引数が読めなくても取り消す", async (db) => {
  await seedRun(db, R, { jobExecutions: { s1: "vg-cap-s01-a" } });
  const jobs = fakeJobs({ "vg-cap-s01": [running("vg-cap-s01-a")] });
  await cleanupRun(testDeps(db, { jobs: jobs.api }), { runId: R, execId: "exec-run", steps: "all" });
  assert.deepEqual(jobs.cancelled, ["vg-cap-s01/vg-cap-s01-a"]);
});

emulatorTest("後始末をサイトを指定して呼ぶと、同じ run のほかのサイトの撮影ジョブは取り消さず、run も変えない", async (db) => {
  await seedRun(db, R, { siteIds: ["s1", "s2"], shards: ["s1_prod", "s2_prod"], jobExecutions: { s1: "vg-cap-s01-a", s2: "vg-cap-s02-a" } });
  const jobs = fakeJobs({ "vg-cap-s01": [running("vg-cap-s01-a", [R])], "vg-cap-s02": [running("vg-cap-s02-a", [R])] });
  const outcome = await cleanupRun(testDeps(db, { jobs: jobs.api }), { runId: R, execId: "exec-run", steps: "cancel", sites: ["s1"] });
  assert.deepEqual(outcome, { kind: "done", state: "active", transitioned: false });
  assert.deepEqual(jobs.cancelled, ["vg-cap-s01/vg-cap-s01-a"]);
  assert.equal((await readRun(db)).state, "active");
});

emulatorTest("集計済み・通知済みの run には、ロックの削除だけを行い撮影ジョブに触れない", async (db) => {
  for (const state of ["finalized", "notified"] as const satisfies readonly RunState[]) {
    await seedRun(db, `${R}-${state}`, { state, jobExecutions: { s1: "vg-cap-s01-a" } });
    await seedLock(db, "s1_prod", `${R}-${state}`);
    const jobs = fakeJobs({ "vg-cap-s01": [running("vg-cap-s01-a", [`${R}-${state}`])] });
    const outcome = await cleanupRun(testDeps(db, { jobs: jobs.api }), { runId: `${R}-${state}`, execId: "exec-check", steps: "all" });
    assert.deepEqual(outcome, { kind: "done", state, transitioned: false });
    assert.deepEqual(jobs.cancelled, []);
    assert.equal(await lockExists(db, "s1_prod"), false);
  }
});

emulatorTest("failed の run には、Workflows API を呼ばずに撮影ジョブを取り消してからロックを消し、状態は変えない", async (db) => {
  await seedRun(db, R, { state: "failed", jobExecutions: { s1: "vg-cap-s01-a" } });
  await seedLock(db, "s1_prod", R);
  const jobs = fakeJobs({ "vg-cap-s01": [running("vg-cap-s01-a", [R])] });
  const workflows = fakeWorkflows({});
  const outcome = await cleanupRun(testDeps(db, { jobs: jobs.api, workflows }), { runId: R, execId: "exec-check", steps: "all" });
  assert.deepEqual(outcome, { kind: "done", state: "failed", transitioned: false });
  assert.deepEqual(jobs.cancelled, ["vg-cap-s01/vg-cap-s01-a"]);
  assert.deepEqual(workflows.calls, []);
  assert.equal(await lockExists(db, "s1_prod"), false);
});

emulatorTest("撮影ジョブを取り消すあいだに run が集計済みになれば、状態は変えずにロックだけを消す", async (db) => {
  await seedRun(db, R, { jobExecutions: { s1: "vg-cap-s01-a" } });
  await seedLock(db, "s1_prod", R);
  const base = fakeJobs({ "vg-cap-s01": [running("vg-cap-s01-a", [R])] }).api;
  const jobs: JobsApi = {
    ...base,
    cancel: async (job, execution) => {
      await db.collection("runs").doc(R).update({ state: "finalized" });
      await base.cancel(job, execution);
    },
  };
  assert.deepEqual(await cleanupRun(testDeps(db, { jobs }), { runId: R, execId: "exec-run", steps: "all" }), { kind: "done", state: "finalized", transitioned: false });
  assert.equal((await readRun(db)).failReason, undefined);
  assert.equal(await lockExists(db, "s1_prod"), false);
});

const manifestAt = (runId: string, execution = "vg-cap-s01-a") => `s01/out/runs/${runId}/${execution}/s1_stg/manifest.json`;
const appSite = (() => {
  const parsed = parseSite({ id: "s1", slot: "s01", name: "s1", kind: "app", dataClass: "confidential", environments: { stg: { baseUrl: "https://stg.s1.example.co.jp", versionUrl: "/version.txt" } }, pages: { include: ["/"] } });
  assert.ok(Result.isSuccess(parsed));
  return parsed.value;
})();
const prereject = (runId: string, error: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({ status: "prereject", runId, shardId: "s1_stg", imageDigest: "sha256:0", error, ...over });
const releaseRun = (kind: RunKind, over: Partial<RunSeed> = {}) =>
  ({ kind, env: "stg", shards: ["s1_stg"], jobExecutions: { s1: "vg-cap-s01-a" }, configSnapshot: { s1: appSite }, ...over }) satisfies Partial<RunSeed>;

emulatorTest("枠を記録していない run（枠に移す前のもの）は、撮影ジョブを参照せずに failed にし、ロックを外す", async (db) => {
  await seedRun(db, R, { ...releaseRun("release-after"), shards: ["s1_prod"], env: "prod" });
  await db.doc(`runs/${R}`).update({ slots: FieldValue.delete() });
  await seedLock(db, "s1_prod", R);
  // ジョブごとの付与はジョブと一緒に消えるので、消えたジョブの参照は 404 ではなく 403 になりうる
  const denied = () => Promise.reject(new Error("PERMISSION_DENIED"));
  const deps = testDeps(db, { jobs: { get: denied, list: denied, cancel: denied } });
  assert.deepEqual(await cleanupRun(deps, { runId: R, execId: "exec-run", steps: "all" }), { kind: "done", state: "failed", transitioned: true });
  assert.deepEqual(deps.warnings, []);
  assert.equal(await lockExists(db, "s1_prod"), false);
});

emulatorTest("一部のサイトの枠だけが欠けた run の後始末は、枠のあるサイトの撮影ジョブを取り消し、全てのロックを外す", async (db) => {
  await seedRun(db, R, { siteIds: ["s1", "s2"], shards: ["s1_prod", "s2_prod"], slots: { s2: "s02" } });
  for (const shard of ["s1_prod", "s2_prod"]) await seedLock(db, shard, R);
  const jobs = fakeJobs({ "vg-cap-s02": [running("vg-cap-s02-a", ["capture", R])] });
  assert.equal((await cleanupRun(testDeps(db, { jobs: jobs.api }), { runId: R, execId: "exec-run", steps: "all" })).kind, "done");
  assert.deepEqual(jobs.cancelled, ["vg-cap-s02/vg-cap-s02-a"]);
  for (const shard of ["s1_prod", "s2_prod"]) assert.equal(await lockExists(db, shard), false, shard);
});

emulatorTest("シャードが 1 つの release-* で、記録した実行名のフォルダの manifest が取り込みと同じ検証を通る版の確認による拒否なら、run を rejected にする", async (db) => {
  const runId = "ui-s1-release-after-x";
  await seedRun(db, runId, releaseRun("release-after"));
  await seedLock(db, "s1_stg", runId);
  const capture = fakeCapture({ [manifestAt(runId)]: prereject(runId, "version_mismatch", { observedVersion: "x" }) });
  assert.deepEqual(await cleanupRun(testDeps(db, { capture }), { runId, execId: "exec-run", steps: "all" }), { kind: "done", state: "rejected", transitioned: true });
  const run = await readRun(db, runId);
  assert.equal(run.rejectReason, "version_mismatch");
  assert.ok(run.completedAt !== undefined);
  assert.equal(await lockExists(db, "s1_stg"), false);

  const before = "ui-s1-release-before-x";
  await seedRun(db, before, releaseRun("release-before"));
  const captureBefore = fakeCapture({ [manifestAt(before)]: prereject(before, "bad_version") });
  assert.equal((await cleanupRun(testDeps(db, { capture: captureBefore }), { runId: before, execId: "exec-run", steps: "all" })).kind, "done");
  assert.equal((await readRun(db, before)).rejectReason, "bad_version");
});

emulatorTest("prereject の manifest でも、種類に合わない理由・runId やイメージダイジェストの食い違い・毎日の見守り・シャードが 2 つ・別の実行名のフォルダ・大きすぎる・壊れた manifest・設定の無い run なら failed にする", async (db) => {
  const cases = [
    { runId: "ui-s1-release-before-a", run: releaseRun("release-before"), text: (r: string) => prereject(r, "version_mismatch"), at: "vg-cap-s01-a" },
    { runId: "ui-s1-release-after-g", run: releaseRun("release-after"), text: (r: string) => prereject(r, "rm -rf"), at: "vg-cap-s01-a" },
    { runId: "ui-s1-release-after-h", run: releaseRun("release-after"), text: () => prereject("ui-s1-release-after-other", "version_mismatch"), at: "vg-cap-s01-a" },
    { runId: "ui-s1-release-after-i", run: releaseRun("release-after"), text: (r: string) => prereject(r, "version_mismatch", { imageDigest: "sha256:other" }), at: "vg-cap-s01-a" },
    { runId: "ops-s1-b", run: releaseRun("daily"), text: (r: string) => prereject(r, "bad_version"), at: "vg-cap-s01-a" },
    { runId: "ui-s1-release-after-c", run: releaseRun("release-after", { shards: ["s1_stg", "s2_stg"] }), text: (r: string) => prereject(r, "version_mismatch"), at: "vg-cap-s01-a" },
    { runId: "ui-s1-release-after-d", run: releaseRun("release-after"), text: (r: string) => prereject(r, "version_mismatch"), at: "vg-cap-s01-old" },
    { runId: "ui-s1-release-after-e", run: releaseRun("release-after"), text: (r: string) => prereject(r, "version_mismatch").padEnd(20 * 1024 * 1024 + 1), at: "vg-cap-s01-a" },
    { runId: "ui-s1-release-after-f", run: releaseRun("release-after"), text: () => "{", at: "vg-cap-s01-a" },
    { runId: "ui-s1-release-after-j", run: releaseRun("release-after", { configSnapshot: {} }), text: (r: string) => prereject(r, "version_mismatch"), at: "vg-cap-s01-a" },
  ] as const;
  for (const c of cases) {
    await seedRun(db, c.runId, c.run);
    const capture = fakeCapture({ [manifestAt(c.runId, c.at)]: c.text(c.runId) });
    assert.deepEqual(await cleanupRun(testDeps(db, { capture }), { runId: c.runId, execId: "exec-run", steps: "all" }), { kind: "done", state: "failed", transitioned: true }, c.runId);
  }
});

emulatorTest("dedupe は、引数に runId を持ち記録した名前ではない実行だけを取り消して終わるのを待ち、ほかの active な run の実行と指定外のサイトには触れない", async (db) => {
  await seedRun(db, R, { siteIds: ["s1", "s2"], shards: ["s1_prod", "s2_prod"], jobExecutions: { s1: "vg-cap-s01-a", s2: "vg-cap-s02-a" }, ingestExecution: "vg-ingest-a" });
  await seedRun(db, "r-other", { workflowExecution: "exec-x", jobExecutions: { s1: "vg-cap-s01-taken" } });
  const jobs = fakeJobs({
    "vg-cap-s01": [running("vg-cap-s01-a", [R]), running("vg-cap-s01-dup", [R]), running("vg-cap-s01-noargs"), running("vg-cap-s01-taken", [R])],
    "vg-cap-s02": [running("vg-cap-s02-a", [R]), running("vg-cap-s02-dup", [R])],
    "vg-ingest": [running("vg-ingest-a", [R]), running("vg-ingest-dup", [R]), running("vg-ingest-else", ["x"])],
  });
  let polls = 0;
  const deps = testDeps(db, { jobs: { ...jobs.api, get: (job, e) => (polls++, jobs.api.get(job, e)) } });
  assert.deepEqual(await cleanupRun(deps, { runId: R, execId: "exec-run", steps: "dedupe", sites: ["s1"] }), { kind: "done", state: "active", transitioned: false });
  assert.deepEqual(jobs.cancelled.sort(), ["vg-cap-s01/vg-cap-s01-dup", "vg-ingest/vg-ingest-dup"]);
  assert.ok(polls >= 2);
});

emulatorTest("取り消しが 1 つ失敗しても残りを取り消して待ち、最後に例外にする", async (db) => {
  await seedRun(db, R, { jobExecutions: { s1: "vg-cap-s01-a" }, ingestExecution: "vg-ingest-a" });
  const jobs = fakeJobs({
    "vg-cap-s01": [running("vg-cap-s01-a", [R]), running("vg-cap-s01-dup", [R])],
    "vg-ingest": [running("vg-ingest-a", [R]), running("vg-ingest-dup", [R])],
  });
  const api: JobsApi = { ...jobs.api, cancel: (job, e) => (e === "vg-cap-s01-dup" ? Promise.reject(new Error("PERMISSION_DENIED")) : jobs.api.cancel(job, e)) };
  await assert.rejects(cleanupRun(testDeps(db, { jobs: api }), { runId: R, execId: "exec-run", steps: "dedupe" }), /取り消しに失敗/);
  assert.deepEqual(jobs.cancelled, ["vg-ingest/vg-ingest-dup"]);
});

emulatorTest("取り消した撮影ジョブが終わらなければ、待ちの上限で例外になり run とロックはそのまま", async (db) => {
  await seedRun(db, R, { jobExecutions: { s1: "vg-cap-s01-a" } });
  await seedLock(db, "s1_prod", R);
  const jobs = fakeJobs({ "vg-cap-s01": [running("vg-cap-s01-a", [R])] }, false);
  let slept = 0;
  await assert.rejects(cleanupRun(testDeps(db, { jobs: jobs.api, sleep: async () => void slept++ }), { runId: R, execId: "exec-run", steps: "all" }), /終わりません/);
  assert.equal(slept, 59);
  assert.equal((await readRun(db)).state, "active");
  assert.equal(await lockExists(db, "s1_prod"), true);
});

emulatorTest("run が無ければ後始末は何もしない", async (db) => {
  assert.deepEqual(await cleanupRun(testDeps(db), { runId: "nothing", execId: "e", steps: "all" }), { kind: "missing" });
});

emulatorTest("手動の解放は、ロックが指す run を後始末して結果にその runId を入れ、run の無いロックは消し、1 つのサイトの失敗で残りを止めない", async (db) => {
  await seedRun(db, R);
  await seedLock(db, "s1_prod", R);
  await seedLock(db, "s2_prod", "gone");
  await seedRun(db, "r-broken", { jobExecutions: { s4: "vg-cap-s04-a" }, siteIds: ["s4"], shards: ["s4_prod"], workflowExecution: "exec-b" });
  await seedLock(db, "s4_prod", "r-broken", "exec-b");
  const jobs = fakeJobs({ "vg-cap-s04": [running("vg-cap-s04-a", ["r-broken"])] }, false);
  const deps = testDeps(db, {
    jobs: jobs.api,
    workflows: fakeWorkflows({ "exec-run": { kind: "not_found" }, "exec-b": { kind: "state", state: "FAILED" } }),
  });
  const outcomes = await unlockSites(deps, { siteIds: ["s4", "s1", "s2", "s3"], env: "prod", execId: "exec-unlock", assumeNotFoundEnded: true });
  assert.deepEqual(outcomes.map((o) => [o.siteId, o.outcome.kind]), [["s4", "error"], ["s1", "done"], ["s2", "orphan_lock_deleted"], ["s3", "no_lock"]]);
  assert.deepEqual(outcomes.map((o) => [o.siteId, o.runId]), [["s4", "r-broken"], ["s1", R], ["s2", "gone"], ["s3", undefined]]);
  assert.equal(await lockExists(db, "s1_prod"), false);
  assert.equal(await lockExists(db, "s2_prod"), false);
  assert.equal(await lockExists(db, "s4_prod"), true);
});

emulatorTest("撮影ジョブが無いサイト（一覧が 404）の後始末は失敗しない", async (db) => {
  await seedRun(db, R, { jobExecutions: { s1: "vg-cap-s01-a" } });
  const deps = testDeps(db, { jobs: fakeJobs({}).api });
  assert.deepEqual(await cleanupRun(deps, { runId: R, execId: "exec-run", steps: "all" }), { kind: "done", state: "failed", transitioned: true });
  assert.ok(deps.warnings.includes("job_not_found"));
});

test("実行が 404 でも、一覧に動いている同じ名前があれば終わったとみなさない", async () => {
  const jobs = fakeJobs({ job: [running("e1")] });
  const deps = { jobs: { ...jobs.api, get: async () => ({ kind: "not_found" }) as const }, warn: () => {} };
  assert.equal(await jobExecutionDone(deps, "job", "e1"), false);
  assert.equal(await jobExecutionDone(deps, "job", "e2"), true);
});

test("実行の一覧の取得が失敗したら、終わったとみなさず例外にする", async () => {
  const deps = { jobs: { ...fakeJobs({}).api, get: async () => ({ kind: "not_found" }) as const, list: () => Promise.reject(new Error("503")) }, warn: () => {} };
  await assert.rejects(jobExecutionDone(deps, "job", "e1"), /503/);
});

test("取り消しが失敗しても、読み直して終わっているか取り消しの途中なら成功とし、どちらでもなければ例外にする", async () => {
  const cancelling = { ...running("cancelling"), conditions: [{ type: "Completed", state: "CONDITION_RECONCILING", executionReason: "CANCELLING" }] };
  const jobs = fakeJobs({ job: [{ ...running("done"), completionTime: "2026-01-01T01:00:00Z" }, cancelling, running("live")] });
  const deps = { jobs: { ...jobs.api, cancel: () => Promise.reject(new Error("FAILED_PRECONDITION")) }, warn: () => {} };
  await cancelJobExecution(deps, "job", "done");
  await cancelJobExecution(deps, "job", "cancelling");
  await assert.rejects(cancelJobExecution(deps, "job", "live"), /FAILED_PRECONDITION/);
});

emulatorTest("manifest の読み取りが例外になっても後始末は止まらず、拒否ではなく failed にして警告を出す", async (db) => {
  const runId = "ui-s1-release-after-z";
  await seedRun(db, runId, { kind: "release-after", env: "stg", shards: ["s1_stg"], jobExecutions: { s1: "vg-cap-s01-a" } });
  await seedLock(db, "s1_stg", runId);
  const deps = testDeps(db, { capture: { ...fakeCapture(), read: () => Promise.reject(new Error("503")) } });
  assert.deepEqual(await cleanupRun(deps, { runId, execId: "exec-run", steps: "all" }), { kind: "done", state: "failed", transitioned: true });
  assert.ok(deps.warnings.includes("manifest_unreadable"));
  assert.equal(await lockExists(db, "s1_stg"), false);
});

emulatorTest("dedupe は、引数が読めない実行を取り消さず、重複を見逃しうることを警告する", async (db) => {
  await seedRun(db, R, { jobExecutions: { s1: "vg-cap-s01-a" } });
  const jobs = fakeJobs({ "vg-cap-s01": [running("vg-cap-s01-a", [R]), running("vg-cap-s01-noargs")] });
  const deps = testDeps(db, { jobs: jobs.api });
  await cleanupRun(deps, { runId: R, execId: "exec-run", steps: "dedupe" });
  assert.deepEqual(jobs.cancelled, []);
  assert.ok(deps.warnings.includes("job_args_unreadable"));
});

emulatorTest("all の後始末で撮影ジョブの取り消しが失敗すれば、run もロックもそのままにして例外にする", async (db) => {
  await seedRun(db, R, { jobExecutions: { s1: "vg-cap-s01-a" } });
  await seedLock(db, "s1_prod", R);
  const jobs = fakeJobs({ "vg-cap-s01": [running("vg-cap-s01-a", [R])] });
  const api: JobsApi = { ...jobs.api, cancel: () => Promise.reject(new Error("PERMISSION_DENIED")) };
  await assert.rejects(cleanupRun(testDeps(db, { jobs: api }), { runId: R, execId: "exec-run", steps: "all" }), /PERMISSION_DENIED/);
  assert.equal((await readRun(db)).state, "active");
  assert.equal(await lockExists(db, "s1_prod"), true);
});

emulatorTest("Workflows が完全なリソース名で記録した撮影ジョブの実行名でも、その実行名のフォルダの manifest を読む", async (db) => {
  const runId = "ui-s1-release-after-full";
  await seedRun(db, runId, releaseRun("release-after", { jobExecutions: { s1: "projects/p/locations/l/jobs/vg-cap-s01/executions/vg-cap-s01-a" } }));
  const capture = fakeCapture({ [manifestAt(runId)]: prereject(runId, "version_mismatch") });
  assert.deepEqual(await cleanupRun(testDeps(db, { capture }), { runId, execId: "exec-run", steps: "all" }), { kind: "done", state: "rejected", transitioned: true });
});

emulatorTest("後始末は、ロックを外した後に遅れて作られた撮影ジョブの実行も取り消して警告し、引数の読めない実行は取り消さない", async (db) => {
  await seedRun(db, R, { jobExecutions: { s1: "vg-cap-s01-a" } });
  await seedLock(db, "s1_prod", R);
  await seedRun(db, "r-other", { workflowExecution: "exec-x", jobExecutions: { s1: "vg-cap-s01-taken" } });
  const jobs = fakeJobs({ "vg-cap-s01": [running("vg-cap-s01-a", [R])] });
  let lists = 0;
  let lockedAtRecheck: boolean | undefined;
  // 2 回目の一覧（ロックを外した後）で、起動の要求が遅れて届いた実行と、次の run の撮影ジョブが現れる
  const api: JobsApi = {
    ...jobs.api,
    list: async (job) => {
      lists++;
      if (lists === 2) {
        lockedAtRecheck = await lockExists(db, "s1_prod");
        jobs.executions.get(job)?.push(running("vg-cap-s01-late", ["capture", R]), running("vg-cap-s01-noargs"), running("vg-cap-s01-next", ["capture", "daily-20260102-1"]), running("vg-cap-s01-taken", ["capture", R]));
      }
      return jobs.api.list(job);
    },
  };
  const deps = testDeps(db, { jobs: api });
  assert.deepEqual(await cleanupRun(deps, { runId: R, execId: "exec-run", steps: "all" }), { kind: "done", state: "failed", transitioned: true });
  assert.equal(lockedAtRecheck, false);
  assert.deepEqual(jobs.cancelled, ["vg-cap-s01/vg-cap-s01-a", "vg-cap-s01/vg-cap-s01-late"]);
  assert.ok(deps.warnings.includes("orphan_capture"));
  assert.ok(deps.warnings.includes("job_args_unreadable"));
  assert.equal(await lockExists(db, "s1_prod"), false);
});

emulatorTest("ロックを外した後の一覧の取り直しが失敗しても、後始末は終わったとして返し、警告を出す", async (db) => {
  await seedRun(db, R, { jobExecutions: { s1: "vg-cap-s01-a" } });
  await seedLock(db, "s1_prod", R);
  const jobs = fakeJobs({ "vg-cap-s01": [running("vg-cap-s01-a", [R])] });
  let lists = 0;
  const api: JobsApi = { ...jobs.api, list: (job) => (++lists === 2 ? Promise.reject(new Error("503")) : jobs.api.list(job)) };
  const deps = testDeps(db, { jobs: api });
  assert.deepEqual(await cleanupRun(deps, { runId: R, execId: "exec-run", steps: "all" }), { kind: "done", state: "failed", transitioned: true });
  assert.ok(deps.warnings.includes("orphan_capture_check_failed"));
  assert.equal(await lockExists(db, "s1_prod"), false);
});

emulatorTest("集計済みの run の後始末は、遅れて作られた撮影ジョブを探さない", async (db) => {
  await seedRun(db, R, { state: "finalized" });
  let lists = 0;
  const api: JobsApi = { ...fakeJobs({}).api, list: async () => ((lists++), { kind: "job_not_found" }) };
  await cleanupRun(testDeps(db, { jobs: api }), { runId: R, execId: "exec-run", steps: "all" });
  assert.equal(lists, 0);
});
