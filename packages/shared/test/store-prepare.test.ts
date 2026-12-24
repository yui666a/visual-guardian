import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Timestamp, type Firestore } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { parseCaptureInput } from "../src/capture-input.ts";
import { canonicalJson, configHash, parseSite, type SiteConfig, type SiteInput, type SitesBundle } from "../src/config.ts";
import {
  acquireShardLock, chunkUrls, idempotencyKeyOf, prepareRun, readBaselineUrls, resolveTargets, runDocSchema,
  type Deps, type PrepareRequest, type WorkflowExecutionState,
} from "../src/store.ts";
import { emulatorTest } from "./emulator.ts";
import { fakeCapture, fakeJobs, fakeWorkflows, running, seedLock, seedRun, testDeps, testSlot, type RunSeed } from "./store-fakes.ts";

const site = (input: SiteInput): SiteConfig => {
  const parsed = parseSite(input);
  assert.ok(Result.isSuccess(parsed));
  return parsed.value;
};
const wp = (id: string, envs: SiteInput["environments"] = { prod: { baseUrl: `https://${id}.example.co.jp` } }) =>
  site({ id, slot: testSlot(id), name: id, kind: "wordpress", dataClass: "public", environments: envs });
const app = (id: string) =>
  site({ id, slot: testSlot(id), name: id, kind: "app", dataClass: "confidential", environments: { stg: { baseUrl: `https://stg.${id}.example.co.jp`, versionUrl: "/version.txt" } }, pages: { include: ["/"] } });
// スキーマは app の stg に versionUrl を必須にしているので、通った設定から外して、prepare の確かめだけを試す
const withoutVersionUrl = (s: SiteConfig): SiteConfig => {
  const { stg } = s.environments;
  return stg === undefined ? s : { ...s, environments: { ...s.environments, stg: { ...stg, versionUrl: undefined } } };
};

const S1 = wp("s1");
const S2 = wp("s2");
const STG_ONLY = wp("s3", { stg: { baseUrl: "https://stg.s3.example.co.jp" } });
const bundle = { sites: [S1, S2, STG_ONLY, app("biz"), withoutVersionUrl(app("biz2"))] } as const satisfies Pick<SitesBundle, "sites">;

const daily = (over: Partial<PrepareRequest> = {}): PrepareRequest => ({
  kind: "daily", runId: "daily-20260101-1", env: "prod", execId: "exec-1", triggeredBy: "system:scheduler", ...over,
});
const DIGEST = "sha256:img";

const readRun = async (db: Firestore, runId = "daily-20260101-1") => runDocSchema.parse((await db.collection("runs").doc(runId).get()).data());
const lockOf = async (db: Firestore, shard: string) => (await db.doc(`locks/${shard}`).get()).data();

const liveOwner = (state: WorkflowExecutionState | Error): Partial<Omit<Deps, "db">> => ({ workflows: fakeWorkflows({ "exec-owner": state }) });

// ---- 純粋な部分 ----

test("対象は、設定に無いサイト・無い環境・本番の無いサイトだけの daily・app でないサイトの release-* を unknown_target にする", () => {
  const sites = bundle.sites;
  assert.deepEqual(resolveTargets({ kind: "daily", siteId: "nope", env: "prod" }, sites), { kind: "rejected", reason: "unknown_target" });
  assert.deepEqual(resolveTargets({ kind: "daily", siteId: "s3", env: "prod" }, sites), { kind: "rejected", reason: "unknown_target" });
  assert.deepEqual(resolveTargets({ kind: "daily", env: "prod" }, [STG_ONLY]), { kind: "rejected", reason: "unknown_target" });
  assert.deepEqual(resolveTargets({ kind: "release-before", siteId: "s3", env: "stg" }, sites), { kind: "rejected", reason: "unknown_target" });
  assert.deepEqual(resolveTargets({ kind: "update-before", env: "prod" }, sites), { kind: "rejected", reason: "unknown_target" });
});

test("対象は、siteId の無い daily を、要求の環境を持つサイトに絞る", () => {
  const stg = resolveTargets({ kind: "daily", env: "stg" }, bundle.sites);
  assert.ok(stg.kind === "ok");
  assert.deepEqual(stg.sites.map((s) => s.id), ["s3", "biz", "biz2"]);
});

test("対象は、versionUrl の無い release-* を no_version_url にし、siteId の無い daily は本番を持つ全サイトにする", () => {
  assert.deepEqual(resolveTargets({ kind: "release-before", siteId: "biz2", env: "stg" }, bundle.sites), { kind: "rejected", reason: "no_version_url" });
  const all = resolveTargets({ kind: "daily", env: "prod" }, bundle.sites);
  assert.ok(all.kind === "ok");
  assert.deepEqual(all.sites.map((s) => s.id), ["s1", "s2"]);
  assert.deepEqual(resolveTargets({ kind: "release-before", siteId: "biz", env: "stg" }, bundle.sites).kind, "ok");
});

test("冪等キーは runId から取り出す", () => {
  assert.equal(idempotencyKeyOf("daily-20260101-1", undefined), "daily-20260101-1");
  assert.equal(idempotencyKeyOf("ops-all-redo-1", undefined), "ops-redo-1");
  assert.equal(idempotencyKeyOf("ops-s1-redo-1", "s1"), "ops-redo-1");
  const uuid = "0123abcd-0000-4000-8000-0123456789ab";
  assert.equal(idempotencyKeyOf(`ui-biz-release-before-${uuid}`, "biz"), `ui-${uuid}`);
});

test("基準画像の URL の一覧は、1 文書 900KiB を超えないように分ける（2,048 バイトの非 ASCII の URL）", () => {
  // 非 ASCII のパスは直列化でパーセントエンコードされるので、直列化した後の 2,048 バイトで作る
  const head = `https://s1.example.co.jp/${"%E3%81%82".repeat(224)}`;
  const url = (i: number) => `${head}${String(i).padStart(2048 - head.length, "0")}`;
  const urls = Array.from({ length: 600 }, (_, i) => url(i));
  assert.ok(urls.every((u) => Buffer.byteLength(u) === 2048));
  const chunks = chunkUrls(urls);
  assert.ok(chunks.length >= 2);
  assert.deepEqual(chunks.flat(), urls);
  // Firestore の数え方（文字列は UTF-8 のバイト数 + 1、欄の名前も同じ、文書に 32 バイト。https://firebase.google.com/docs/firestore/storage-size ）で、文書名を除いて数える
  const docSize = (c: readonly string[]) => 32 + ("siteId".length + 1 + 3) + ("n".length + 1 + 8) + ("urls".length + 1) + c.reduce((n, u) => n + Buffer.byteLength(u) + 1, 0);
  for (const c of chunks) assert.ok(docSize(c) <= 900 * 1024);
  const raw = Array.from({ length: 600 }, (_, i) => `https://s1.example.co.jp/${"あ".repeat(670)}${String(i).padStart(3, "0")}`);
  assert.ok(raw.every((u) => Buffer.byteLength(u) > 2000 && u.length < 700));
  for (const c of chunkUrls(raw)) assert.ok(docSize(c) <= 900 * 1024);
  assert.deepEqual(chunkUrls([]), []);
});

// ---- ロック ----

emulatorTest("2 つの run が同時に同じシャードのロックを取りに行くと、1 つだけが取れる", async (db) => {
  await seedRun(db, "ra", { workflowExecution: "exec-a" });
  await seedRun(db, "rb", { workflowExecution: "exec-b" });
  const deps = testDeps(db, { workflows: fakeWorkflows({ "exec-a": { kind: "state", state: "ACTIVE" }, "exec-b": { kind: "state", state: "ACTIVE" } }) });
  const [a, b] = await Promise.all([acquireShardLock(deps, "ra", "exec-a", "s1_prod"), acquireShardLock(deps, "rb", "exec-b", "s1_prod")]);
  assert.deepEqual([a.kind, b.kind].sort(), ["acquired", "busy"]);
});

emulatorTest("持ち主の run が active でなければ、Workflows API を呼ばずに撮影ジョブを取り消してからロックを取る", async (db) => {
  await seedRun(db, "owner", { state: "failed", workflowExecution: "exec-owner", jobExecutions: { s1: "vg-cap-s01-o" } });
  await seedLock(db, "s1_prod", "owner", "exec-owner");
  await seedRun(db, "me", { workflowExecution: "exec-me" });
  const jobs = fakeJobs({ "vg-cap-s01": [running("vg-cap-s01-o", ["owner"])] });
  const workflows = fakeWorkflows({});
  const locked = await acquireShardLock(testDeps(db, { jobs: jobs.api, workflows }), "me", "exec-me", "s1_prod");
  assert.deepEqual(locked, { kind: "acquired", released: [{ runId: "owner", outcome: { kind: "done", state: "failed", transitioned: false } }] });
  assert.deepEqual(workflows.calls, []);
  assert.deepEqual(jobs.cancelled, ["vg-cap-s01/vg-cap-s01-o"]);
  assert.deepEqual(await lockOf(db, "s1_prod"), { runId: "me", workflowExecution: "exec-me" });
});

emulatorTest("持ち主の Workflows の実行が終わっていれば後始末してから取り、取り消されていれば持ち主を cancelled にする", async (db) => {
  await seedRun(db, "owner", { workflowExecution: "exec-owner" });
  await seedLock(db, "s1_prod", "owner", "exec-owner");
  await seedRun(db, "me", { workflowExecution: "exec-me" });
  const locked = await acquireShardLock(testDeps(db, liveOwner({ kind: "state", state: "CANCELLED" })), "me", "exec-me", "s1_prod");
  assert.deepEqual(locked, { kind: "acquired", released: [{ runId: "owner", outcome: { kind: "done", state: "failed", transitioned: true } }] });
  const owner = await readRun(db, "owner");
  assert.equal(owner.state, "failed");
  assert.equal(owner.failReason, "cancelled");
});

emulatorTest("持ち主が動作中なら busy、確かめられなければ lock_check_failed で、ロックは持ち主のまま", async (db) => {
  await seedRun(db, "owner", { workflowExecution: "exec-owner" });
  await seedLock(db, "s1_prod", "owner", "exec-owner");
  await seedRun(db, "me", { workflowExecution: "exec-me" });
  const cases = [
    [{ kind: "state", state: "ACTIVE" }, "busy"],
    [{ kind: "state", state: "QUEUED" }, "busy"],
    [{ kind: "state", state: "UNAVAILABLE" }, "lock_check_failed"],
    [{ kind: "state", state: "SOMETHING_NEW" }, "lock_check_failed"],
    [new Error("PERMISSION_DENIED"), "lock_check_failed"],
    [{ kind: "not_found" }, "lock_check_failed"],
  ] as const satisfies readonly (readonly [WorkflowExecutionState | Error, string])[];
  for (const [state, kind] of cases) assert.equal((await acquireShardLock(testDeps(db, liveOwner(state)), "me", "exec-me", "s1_prod")).kind, kind);
  assert.equal((await lockOf(db, "s1_prod"))?.["runId"], "owner");
});

emulatorTest("持ち主の実行が NOT_FOUND でも、run の開始から 90 日を過ぎていれば終わったとみなして取る", async (db) => {
  await seedRun(db, "owner", { workflowExecution: "exec-owner", startedAt: Timestamp.fromDate(new Date("2025-09-01T00:00:00Z")) });
  await seedLock(db, "s1_prod", "owner", "exec-owner");
  await seedRun(db, "me", { workflowExecution: "exec-me" });
  assert.equal((await acquireShardLock(testDeps(db, liveOwner({ kind: "not_found" })), "me", "exec-me", "s1_prod")).kind, "acquired");
});

emulatorTest("持ち主の後始末が例外になれば lock_check_failed にする", async (db) => {
  await seedRun(db, "owner", { state: "failed", workflowExecution: "exec-owner", jobExecutions: { s1: "vg-cap-s01-o" } });
  await seedLock(db, "s1_prod", "owner", "exec-owner");
  await seedRun(db, "me", { workflowExecution: "exec-me" });
  const jobs = fakeJobs({ "vg-cap-s01": [running("vg-cap-s01-o", ["owner"])] }, false);
  assert.equal((await acquireShardLock(testDeps(db, { jobs: jobs.api }), "me", "exec-me", "s1_prod")).kind, "lock_check_failed");
});

emulatorTest("自分の run が active でなければロックを取らない（後始末が先に failed にした run）", async (db) => {
  await seedRun(db, "me", { state: "failed", workflowExecution: "exec-me" });
  assert.deepEqual(await acquireShardLock(testDeps(db), "me", "exec-me", "s1_prod"), { kind: "not_active", released: [] });
  assert.equal(await lockOf(db, "s1_prod"), undefined);
});

emulatorTest("run の無いロックは取れ、自分のロックを取り直しても Workflows が書いた jobExecution は消えない", async (db) => {
  await seedLock(db, "s1_prod", "gone");
  await seedRun(db, "me", { workflowExecution: "exec-me" });
  assert.deepEqual(await acquireShardLock(testDeps(db), "me", "exec-me", "s1_prod"), { kind: "acquired", released: [] });
  await db.doc("locks/s1_prod").update({ jobExecution: "vg-cap-s01-a" });
  assert.deepEqual(await acquireShardLock(testDeps(db), "me", "exec-me", "s1_prod"), { kind: "acquired", released: [] });
  assert.deepEqual(await lockOf(db, "s1_prod"), { runId: "me", workflowExecution: "exec-me", jobExecution: "vg-cap-s01-a" });
});

// ---- prepare ----

const seedBaseline = (db: Firestore, id: string, url: string, retired?: boolean) =>
  db.collection("baselines").doc(id).set({ url, version: 1, ...(retired === undefined ? {} : { retired }) });

emulatorTest("prepare は run を作り、ロックを取り、基準画像がある URL を入れた config.json を作って世代を記録する", async (db) => {
  await seedBaseline(db, "s1_prod_anon_desktop_aaaa", "https://s1.example.co.jp/b");
  await seedBaseline(db, "s1_prod_anon_mobile_aaaa", "https://s1.example.co.jp/b");
  await seedBaseline(db, "s1_prod_anon_desktop_bbbb", "https://s1.example.co.jp/a", false);
  await seedBaseline(db, "s1_prod_anon_desktop_cccc", "https://s1.example.co.jp/gone", true);
  await seedBaseline(db, "s1_stg_anon_desktop_dddd", "https://stg.s1.example.co.jp/x");
  await seedBaseline(db, "s10_prod_anon_desktop_eeee", "https://s10.example.co.jp/x");
  const capture = fakeCapture();
  const result = await prepareRun(testDeps(db, { capture }), daily({ siteId: "s1", runId: "ops-s1-redo", acceptShrink: true, triggeredBy: "ops:a@example.co.jp" }), bundle, DIGEST);
  assert.deepEqual(result, { runId: "ops-s1-redo", outcome: "created", state: "active", releasedOwners: [] });

  const run = await readRun(db, "ops-s1-redo");
  assert.deepEqual([run.kind, run.env, run.siteIds, run.shards, run.workflowExecution, run.idempotencyKey], ["daily", "prod", ["s1"], ["s1_prod"], "exec-1", "ops-redo"]);
  assert.deepEqual(run.slots, { s1: "s01" });
  assert.equal(run.acceptShrink, true);
  assert.ok(Math.abs(run.startedAt.toMillis() - Date.now()) < 60_000, "startedAt はサーバーの時刻");
  assert.equal(run.baselineUrlCount["s1"], 2);
  assert.deepEqual(await lockOf(db, "s1_prod"), { runId: "ops-s1-redo", workflowExecution: "exec-1" });

  const stored = capture.objects.get("s01/in/runs/ops-s1-redo/config.json");
  assert.ok(stored !== undefined);
  assert.equal(run.configGenerations?.["s1"], stored.version);
  const input = parseCaptureInput(stored.bytes);
  assert.ok(Result.isSuccess(input));
  assert.deepEqual(input.value.baselineUrls, ["https://s1.example.co.jp/a", "https://s1.example.co.jp/b"]);
  assert.deepEqual([input.value.kind, input.value.env, input.value.imageDigest, input.value.site], ["daily", "prod", DIGEST, S1]);

  const outcome = (await db.doc("prepareOutcomes/exec-1").get()).data();
  assert.equal(outcome?.["outcome"], "created");
});

emulatorTest("基準画像の URL は、隣のサイト（s10）と別の環境と retired を含まない", async (db) => {
  await seedBaseline(db, "s1_prod_anon_desktop_aaaa", "https://s1.example.co.jp/a");
  await seedBaseline(db, "s1_prod_anon_desktop_cccc", "https://s1.example.co.jp/gone", true);
  await seedBaseline(db, "s1_stg_anon_desktop_dddd", "https://stg.s1.example.co.jp/x");
  await seedBaseline(db, "s10_prod_anon_desktop_eeee", "https://s10.example.co.jp/x");
  assert.deepEqual(await readBaselineUrls(testDeps(db), "s1", "prod"), ["https://s1.example.co.jp/a"]);
});

emulatorTest("同じキーの 2 回目の prepare（別の Workflows の実行）は、既にある run の状態を返すだけで何も書かない", async (db) => {
  const capture = fakeCapture();
  await prepareRun(testDeps(db, { capture }), daily(), bundle, DIGEST);
  const before = await readRun(db);
  const again = await prepareRun(testDeps(db, { capture }), daily({ execId: "exec-2" }), bundle, DIGEST);
  assert.deepEqual(again, { runId: "daily-20260101-1", outcome: "existing", state: "active", releasedOwners: [] });
  assert.deepEqual(await readRun(db), before);
  assert.equal((await lockOf(db, "s1_prod"))?.["workflowExecution"], "exec-1");
  assert.equal((await db.doc("prepareOutcomes/exec-2").get()).data()?.["outcome"], "existing");
});

emulatorTest("同じ execId の prepare を 2 つ同時に動かしても、run・prepareOutcomes・config.json は 1 つで、同じ結果と世代を返す", async (db) => {
  const capture = fakeCapture();
  const [a, b] = await Promise.all([prepareRun(testDeps(db, { capture }), daily(), bundle, DIGEST), prepareRun(testDeps(db, { capture }), daily(), bundle, DIGEST)]);
  assert.deepEqual(a, b);
  assert.equal(a.outcome, "created");
  assert.equal((await db.collection("runs").get()).size, 1);
  assert.equal((await db.collection("prepareOutcomes").get()).size, 1);
  assert.deepEqual([...capture.objects.keys()].sort(), ["s01/in/runs/daily-20260101-1/config.json", "s02/in/runs/daily-20260101-1/config.json"]);
  const run = await readRun(db);
  assert.equal(run.configGenerations?.["s1"], capture.objects.get("s01/in/runs/daily-20260101-1/config.json")?.version);
});

emulatorTest("同じ execId の 2 つ目の prepare は、あいだに基準画像が足されても、記録した一覧から同じ config.json を作ってその世代を使う", async (db) => {
  await seedBaseline(db, "s1_prod_anon_desktop_aaaa", "https://s1.example.co.jp/a");
  const capture = fakeCapture();
  await prepareRun(testDeps(db, { capture }), daily({ siteId: "s1", runId: "ops-s1-x" }), bundle, DIGEST);
  const first = capture.objects.get("s01/in/runs/ops-s1-x/config.json");
  await seedBaseline(db, "s1_prod_anon_desktop_bbbb", "https://s1.example.co.jp/b");
  await db.doc("runs/ops-s1-x").update({ configGenerations: {} });
  assert.equal((await prepareRun(testDeps(db, { capture }), daily({ siteId: "s1", runId: "ops-s1-x" }), bundle, DIGEST)).outcome, "created");
  assert.equal(capture.objects.get("s01/in/runs/ops-s1-x/config.json"), first);
  assert.equal((await readRun(db, "ops-s1-x")).configGenerations?.["s1"], first?.version);
});

emulatorTest("config.json が既にあって中身が違えば、prepare は例外で終わる", async (db) => {
  const capture = fakeCapture({ "s01/in/runs/ops-s1-x/config.json": "{}" });
  await assert.rejects(prepareRun(testDeps(db, { capture }), daily({ siteId: "s1", runId: "ops-s1-x" }), bundle, DIGEST), /中身と違います/);
});

emulatorTest("同じキーで種類か環境が違う要求は、既にある run を書き換えずに key_conflict で拒否する", async (db) => {
  await prepareRun(testDeps(db), daily({ siteId: "s1", runId: "ops-s1-x" }), bundle, DIGEST);
  const before = await readRun(db, "ops-s1-x");
  const conflict = await prepareRun(testDeps(db), daily({ siteId: "s1", runId: "ops-s1-x", env: "stg", execId: "exec-2" }), bundle, DIGEST);
  assert.deepEqual(conflict, { runId: "ops-s1-x", outcome: "rejected", rejectReason: "key_conflict", releasedOwners: [] });
  const kindOnly = await prepareRun(testDeps(db), daily({ kind: "update-before", siteId: "s1", runId: "ops-s1-x", execId: "exec-3" }), bundle, DIGEST);
  assert.equal(kindOnly.rejectReason, "key_conflict");
  assert.deepEqual(await readRun(db, "ops-s1-x"), before);
});

emulatorTest("デプロイのロックがあれば、run を作らずに deploying で拒否する", async (db) => {
  await db.doc("systemLocks/deploy").set({ holder: "d@example.co.jp", token: "t", acquiredAt: Timestamp.now() });
  assert.deepEqual(await prepareRun(testDeps(db), daily(), bundle, DIGEST), { runId: "daily-20260101-1", outcome: "rejected", rejectReason: "deploying", releasedOwners: [] });
  assert.equal((await db.doc("runs/daily-20260101-1").get()).exists, false);
  assert.equal((await db.doc("prepareOutcomes/exec-1").get()).data()?.["rejectReason"], "deploying");
});

emulatorTest("設定に無い対象と versionUrl の無い release-* は、run を作らずに拒否する", async (db) => {
  assert.equal((await prepareRun(testDeps(db), daily({ siteId: "nope", runId: "ops-nope-x" }), bundle, DIGEST)).rejectReason, "unknown_target");
  const rel = { kind: "release-before", runId: "ui-biz2-release-before-x", siteId: "biz2", env: "stg", execId: "exec-2", triggeredBy: "a@example.co.jp" } as const satisfies PrepareRequest;
  assert.equal((await prepareRun(testDeps(db), rel, bundle, DIGEST)).rejectReason, "no_version_url");
  assert.equal((await db.collection("runs").get()).size, 0);
});

emulatorTest("毎日の見守りは、ロックの取れないシャードだけを busy（確かめられなければ lock_check_failed）にして、ほかのサイトを撮る", async (db) => {
  await seedRun(db, "owner", { workflowExecution: "exec-owner", siteIds: ["s1"], shards: ["s1_prod"] });
  await seedLock(db, "s1_prod", "owner", "exec-owner");
  const capture = fakeCapture();
  const result = await prepareRun(testDeps(db, { capture, ...liveOwner({ kind: "state", state: "ACTIVE" }) }), daily(), bundle, DIGEST);
  assert.equal(result.state, "active");
  assert.deepEqual((await db.doc("runs/daily-20260101-1/shards/s1_prod").get()).data(), { status: "busy" });
  assert.equal((await db.doc("runs/daily-20260101-1/shards/s2_prod").get()).exists, false);
  assert.equal((await lockOf(db, "s1_prod"))?.["runId"], "owner");
  assert.equal((await lockOf(db, "s2_prod"))?.["runId"], "daily-20260101-1");
  assert.deepEqual([...capture.objects.keys()], ["s02/in/runs/daily-20260101-1/config.json"]);

  // 持ち主が終わった後に同じ execId の prepare が遅れて動いても、busy と決めたシャードのロックは取らない
  await prepareRun(testDeps(db, { capture, ...liveOwner({ kind: "state", state: "SUCCEEDED" }) }), daily(), bundle, DIGEST);
  assert.equal((await lockOf(db, "s1_prod"))?.["runId"], "owner");

  await seedRun(db, "owner2", { workflowExecution: "exec-owner", siteIds: ["s1"], shards: ["s1_prod"] });
  await db.doc("locks/s1_prod").set({ runId: "owner2", workflowExecution: "exec-owner" });
  await prepareRun(testDeps(db, { capture, ...liveOwner({ kind: "state", state: "UNAVAILABLE" }) }), daily({ runId: "daily-20260102-1", execId: "exec-3" }), bundle, DIGEST);
  assert.deepEqual((await db.doc("runs/daily-20260102-1/shards/s1_prod").get()).data(), { status: "lock_check_failed" });
});

emulatorTest("毎日の見守り以外は、ロックが取れなければ run を rejected（running・lock_check_failed）にし、completedAt を入れる", async (db) => {
  await seedRun(db, "owner", { kind: "release-after", env: "stg", workflowExecution: "exec-owner", siteIds: ["biz"], shards: ["biz_stg"] });
  await seedLock(db, "biz_stg", "owner", "exec-owner");
  const rel = (runId: string, execId: string) => ({ kind: "release-before", runId, siteId: "biz", env: "stg", execId, triggeredBy: "a@example.co.jp" }) as const satisfies PrepareRequest;
  const capture = fakeCapture();
  const busy = await prepareRun(testDeps(db, { capture, ...liveOwner({ kind: "state", state: "ACTIVE" }) }), rel("ui-biz-release-before-a", "exec-a"), bundle, DIGEST);
  assert.deepEqual(busy, { runId: "ui-biz-release-before-a", outcome: "created", state: "rejected", rejectReason: "running", releasedOwners: [] });
  assert.ok((await readRun(db, "ui-biz-release-before-a")).completedAt !== undefined);
  const unknown = await prepareRun(testDeps(db, { capture, ...liveOwner(new Error("boom")) }), rel("ui-biz-release-before-b", "exec-b"), bundle, DIGEST);
  assert.equal(unknown.rejectReason, "lock_check_failed");
  assert.equal(capture.objects.size, 0);
  assert.equal((await lockOf(db, "biz_stg"))?.["runId"], "owner");
});

// ---- 本番デプロイの後の見守り（計画 3.1、#176） ----

emulatorTest("毎日の見守りは、記録の後に集計済みの見守りがまだ無いサイトに、そのデプロイの SHA を afterDeployment で入れる", async (db) => {
  const rec = (siteId: string, sha: string, iso: string, initial = false) =>
    Promise.all([db.doc(`deployments/${siteId}_1`).set({ sha, recordedAt: Timestamp.fromDate(new Date(iso)), siteId, ...(initial ? { initial: true } : {}) }), db.doc(`deploymentGuards/${siteId}`).set({ latestDeploymentId: `${siteId}_1` })]);
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);
  await rec("s1", shaA, "2026-01-01T10:00:00Z");
  await rec("s2", shaB, "2026-01-01T10:00:00Z");
  // 記録の後の s1 の見守りは失敗だけなので、まだ確かめていない
  await seedRun(db, "daily-20260101-9", { state: "failed", siteIds: ["s1", "s2"], startedAt: Timestamp.fromDate(new Date("2026-01-01T11:00:00Z")) });
  await prepareRun(testDeps(db), daily({ runId: "daily-20260102-1" }), bundle, DIGEST);
  assert.deepEqual((await readRun(db, "daily-20260102-1")).afterDeployment, { s1: shaA, s2: shaB });

  // 集計済みの見守りの後は入れず、導入時の記録も入れない
  await db.doc("runs/daily-20260102-1").update({ state: "finalized" });
  await db.doc("locks/s1_prod").delete();
  await db.doc("locks/s2_prod").delete();
  await rec("s2", shaB, "2026-01-01T10:00:00Z", true);
  await db.doc("runs/daily-20260101-9").delete();
  await prepareRun(testDeps(db), daily({ runId: "daily-20260103-1", execId: "exec-2" }), bundle, DIGEST);
  assert.equal((await readRun(db, "daily-20260103-1")).afterDeployment, undefined);
});

emulatorTest("afterDeployment は、記録より前に始まった見守り・ほかの種類・ほかのサイトの集計済みの run を数えず、導入時の記録は入れない", async (db) => {
  const T = "2026-01-01T10:00:00Z";
  const ts = (iso: string) => Timestamp.fromDate(new Date(iso));
  await db.doc("deployments/s1_1").set({ sha: "a".repeat(40), recordedAt: ts(T), siteId: "s1" });
  await db.doc("deploymentGuards/s1").set({ latestDeploymentId: "s1_1" });
  await db.doc("deployments/s2_1").set({ sha: "b".repeat(40), recordedAt: ts(T), siteId: "s2", initial: true });
  await db.doc("deploymentGuards/s2").set({ latestDeploymentId: "s2_1" });
  await seedRun(db, "daily-early", { state: "finalized", siteIds: ["s1", "s2"], startedAt: ts("2026-01-01T09:59:59.999Z") });
  await seedRun(db, "update-later", { kind: "update-after", state: "finalized", siteIds: ["s1"], startedAt: ts("2026-01-01T11:00:00Z") });
  await seedRun(db, "daily-other", { state: "finalized", siteIds: ["s2"], startedAt: ts("2026-01-01T11:00:00Z") });
  await prepareRun(testDeps(db), daily(), bundle, DIGEST);
  assert.deepEqual((await readRun(db)).afterDeployment, { s1: "a".repeat(40) });
});

emulatorTest("afterDeployment は、記録の後に見守りが 1 回も無くても、導入時の記録なら入れない", async (db) => {
  await db.doc("deployments/s1_1").set({ sha: "a".repeat(40), recordedAt: Timestamp.fromDate(new Date("2026-01-01T10:00:00Z")), siteId: "s1", initial: true });
  await db.doc("deploymentGuards/s1").set({ latestDeploymentId: "s1_1" });
  await prepareRun(testDeps(db), daily(), bundle, DIGEST);
  assert.equal((await readRun(db)).afterDeployment, undefined);
});

emulatorTest("afterDeployment は、記録と同じ時刻に始まった集計済みの見守りを、記録の後の見守りとして数える", async (db) => {
  await db.doc("deployments/s1_1").set({ sha: "a".repeat(40), recordedAt: Timestamp.fromDate(new Date("2026-01-01T10:00:00Z")), siteId: "s1" });
  await db.doc("deploymentGuards/s1").set({ latestDeploymentId: "s1_1" });
  await seedRun(db, "daily-same", { state: "notified", siteIds: ["s1"], startedAt: Timestamp.fromDate(new Date("2026-01-01T10:00:00Z")) });
  await prepareRun(testDeps(db), daily(), bundle, DIGEST);
  assert.equal((await readRun(db)).afterDeployment, undefined);
});

emulatorTest("毎日の見守りの afterDeployment は、読めないサイトを警告して飛ばし、ほかのサイトには入れる", async (db) => {
  await db.doc("deploymentGuards/s1").set({ latestDeploymentId: 1 });
  await db.doc("deployments/s2_1").set({ sha: "b".repeat(40), recordedAt: Timestamp.fromDate(new Date("2026-01-01T10:00:00Z")), siteId: "s2" });
  await db.doc("deploymentGuards/s2").set({ latestDeploymentId: "s2_1" });
  const deps = testDeps(db);
  await prepareRun(deps, daily(), bundle, DIGEST);
  assert.deepEqual((await readRun(db)).afterDeployment, { s2: "b".repeat(40) });
  assert.deepEqual(deps.warnings, ["after_deployment_unreadable"]);
});

emulatorTest("毎日の見守りの afterDeployment は、記録の後の見守りが 10 回以上あり、新しい 10 回のどれも集計済みでなければ入れない", async (db) => {
  await db.doc("deployments/s1_1").set({ sha: "a".repeat(40), recordedAt: Timestamp.fromDate(new Date("2025-12-01T00:00:00Z")), siteId: "s1" });
  await db.doc("deploymentGuards/s1").set({ latestDeploymentId: "s1_1" });
  for (let i = 0; i < 10; i++) await seedRun(db, `daily-202512${String(10 + i)}-1`, { state: "failed", startedAt: Timestamp.fromDate(new Date(`2025-12-${10 + i}T18:00:00Z`)) });
  await prepareRun(testDeps(db), daily(), bundle, DIGEST);
  assert.equal((await readRun(db)).afterDeployment, undefined);
});

emulatorTest("毎日の見守りの afterDeployment は、記録の後の見守りが 9 回までで、どれも集計済みでなければ入れる", async (db) => {
  await db.doc("deployments/s1_1").set({ sha: "a".repeat(40), recordedAt: Timestamp.fromDate(new Date("2025-12-01T00:00:00Z")), siteId: "s1" });
  await db.doc("deploymentGuards/s1").set({ latestDeploymentId: "s1_1" });
  for (let i = 0; i < 9; i++) await seedRun(db, `daily-202512${String(10 + i)}-1`, { state: "failed", startedAt: Timestamp.fromDate(new Date(`2025-12-${10 + i}T18:00:00Z`)) });
  await prepareRun(testDeps(db), daily(), bundle, DIGEST);
  assert.deepEqual((await readRun(db)).afterDeployment, { s1: "a".repeat(40) });
});

// ---- 「後」の組の条件（計画 2.3） ----

const P = "a".repeat(40);
const A = "b".repeat(40);
const C = "c".repeat(40);
const A2 = "9".repeat(40);
const BIZ = bundle.sites.find((x) => x.id === "biz") ?? assert.fail();
// 「前」は STARTED_AT（2026-01-01T00:00Z）に撮り始め、06:00 に集計済みになった。prepare の時計（testDeps）は 2026-01-02T00:00Z
const DONE_AT = Timestamp.fromDate(new Date("2026-01-01T06:00:00Z"));
const at = (iso: string) => Timestamp.fromDate(new Date(iso));

async function seedBefore(db: Firestore, runId: string, over: Partial<RunSeed> = {}, failedShards: readonly string[] | null = []): Promise<void> {
  await seedRun(db, runId, {
    kind: "update-before", siteIds: ["s1"], shards: ["s1_prod"], configHashes: { s1: configHash(S1) }, state: "finalized", completedAt: DONE_AT, ...over,
  });
  if (failedShards !== null) await db.doc(`runSummaries/${runId}`).set({ failedShards });
}
const seedReleaseBefore = (db: Firestore, runId: string, over: Partial<RunSeed> = {}) =>
  seedBefore(db, runId, { kind: "release-before", env: "stg", siteIds: ["biz"], shards: ["biz_stg"], configHashes: { biz: configHash(BIZ) }, imageDigest: DIGEST, stgVersionBefore: P, ...over });
async function seedDeployment(db: Firestore, sha: string, recordedAt: Timestamp, id = "biz_1"): Promise<void> {
  await db.doc(`deployments/${id}`).set({ sha, recordedAt, siteId: "biz" });
  await db.doc("deploymentGuards/biz").set({ latestDeploymentId: id });
}

const updateAfter = (runId: string, beforeRunId: string | undefined, execId = `exec-${runId}`): PrepareRequest => ({
  kind: "update-after", runId, siteId: "s1", env: "prod", execId, triggeredBy: "a@example.co.jp", ...(beforeRunId === undefined ? {} : { beforeRunId }),
});
const releaseAfter = (runId: string, beforeRunId: string, releaseId = A): PrepareRequest => ({
  kind: "release-after", runId, siteId: "biz", env: "stg", execId: `exec-${runId}`, triggeredBy: "a@example.co.jp", beforeRunId, releaseId,
});
const outcomeOf = async (db: Firestore, execId: string) => (await db.doc(`prepareOutcomes/${execId}`).get()).data();

emulatorTest("update-after は、組の条件を満たす「前」と組になり、beforeRunId を記録して撮影に進む（イメージダイジェストの違いは問わない）", async (db) => {
  await seedBefore(db, "b1", { imageDigest: "sha256:old" });
  const capture = fakeCapture();
  const r = await prepareRun(testDeps(db, { capture }), updateAfter("ui-s1-update-after-1", "b1"), bundle, DIGEST);
  assert.deepEqual(r, { runId: "ui-s1-update-after-1", outcome: "created", state: "active", releasedOwners: [] });
  const run = await readRun(db, "ui-s1-update-after-1");
  assert.equal(run.beforeRunId, "b1");
  assert.equal(run.releaseId, undefined);
  const stored = capture.objects.get("s01/in/runs/ui-s1-update-after-1/config.json");
  assert.ok(stored !== undefined);
  const input = parseCaptureInput(stored.bytes);
  assert.ok(Result.isSuccess(input));
  assert.equal(input.value.releaseId, undefined);
  assert.equal(input.value.stgVersionBefore, undefined);
});

emulatorTest("1 つの「前」は、先の「後」が集計済み・失敗・拒否（running・version_mismatch）で終わっていても、次の「後」と何度でも組になる", async (db) => {
  await seedBefore(db, "b1");
  await seedRun(db, "old-ok", { kind: "update-after", state: "finalized", beforeRunId: "b1" });
  await seedRun(db, "old-failed", { kind: "update-after", state: "failed", beforeRunId: "b1" });
  await seedRun(db, "old-running", { kind: "update-after", state: "rejected", rejectReason: "running", beforeRunId: "b1" });
  await seedRun(db, "old-version", { kind: "release-after", state: "rejected", rejectReason: "version_mismatch", beforeRunId: "b1" });
  const first = await prepareRun(testDeps(db), updateAfter("ui-s1-update-after-1", "b1"), bundle, DIGEST);
  assert.equal(first.state, "active");
  // 1 回目の「後」の撮影が終わってロックが空いた後に、同じ「前」で撮り直す
  await db.doc("runs/ui-s1-update-after-1").update({ state: "finalized" });
  await db.doc("locks/s1_prod").delete();
  const second = await prepareRun(testDeps(db), updateAfter("ui-s1-update-after-2", "b1"), bundle, DIGEST);
  assert.equal(second.state, "active");
  assert.equal((await readRun(db, "ui-s1-update-after-2")).beforeRunId, "b1");
});

emulatorTest("組にできない「前」なら、run を no_valid_before と満たさなかった条件で rejected にして作り、ロックも config.json も作らない", async (db) => {
  const cases: readonly (readonly [string, (id: string) => Promise<void>, string | undefined])[] = [
    ["before_failed", (id) => seedBefore(db, id, { state: "failed" }), undefined],
    ["before_failed", (id) => seedBefore(db, id, { state: "rejected", rejectReason: "running" }), undefined],
    ["not_finished", (id) => seedBefore(db, id, { state: "active" }), undefined],
    ["expired", (id) => seedBefore(db, id, { completedAt: at("2025-12-31T23:59:59.999Z") }), undefined],
    ["failed_shards", (id) => seedBefore(db, id, {}, ["s1_prod"]), undefined],
    ["failed_shards", (id) => seedBefore(db, id, {}, null), undefined],
    ["config_mismatch", (id) => seedBefore(db, id, { configHashes: { s1: "other" } }), undefined],
    ["kind_mismatch", (id) => seedBefore(db, id, { kind: "release-before" }), undefined],
    ["kind_mismatch", (id) => seedBefore(db, id, { kind: "daily" }), undefined],
    ["site_env_mismatch", (id) => seedBefore(db, id, { siteIds: ["s2"] }), undefined],
    ["site_env_mismatch", (id) => seedBefore(db, id, { env: "stg" }), undefined],
    ["before_failed", (id) => db.doc(`runs/${id}`).set({ kind: "update-before", state: "finalized" }).then(() => undefined), undefined],
    ["not_found", async () => {}, undefined],
    ["not_found", async () => {}, "a/b"],
    ["not_found", (id) => seedBefore(db, id), "x".repeat(101)],
    ["failed_shards", async (id) => { await seedBefore(db, id); await db.doc(`runSummaries/${id}`).set({ failedShards: "x" }); }, undefined],
  ];
  const capture = fakeCapture();
  for (const [i, [condition, seed, givenId]] of cases.entries()) {
    const beforeId = givenId ?? `b${i}`;
    await seed(beforeId);
    const runId = `ui-s1-update-after-${i}`;
    const r = await prepareRun(testDeps(db, { capture }), updateAfter(runId, beforeId), bundle, DIGEST);
    assert.deepEqual(r, { runId, outcome: "created", state: "rejected", rejectReason: "no_valid_before", releasedOwners: [] }, `${i}: ${condition}`);
    const outcome = await outcomeOf(db, `exec-${runId}`);
    assert.deepEqual([outcome?.["outcome"], outcome?.["rejectReason"]], ["created", undefined], `${i}`);
    const run = await readRun(db, runId);
    assert.equal(run.failedCondition, condition, `${i}`);
    assert.equal(run.beforeRunId, beforeId, `${i}`);
    assert.ok(run.completedAt !== undefined, `${i}`);
  }
  const missing = await prepareRun(testDeps(db, { capture }), updateAfter("ui-s1-update-after-none", undefined), bundle, DIGEST);
  assert.equal(missing.rejectReason, "no_valid_before");
  assert.equal((await readRun(db, "ui-s1-update-after-none")).failedCondition, "not_found");
  assert.equal(capture.objects.size, 0);
  assert.equal((await db.doc("locks/s1_prod").get()).exists, false);
});

emulatorTest("期限はちょうど 24 時間まで有効", async (db) => {
  await seedBefore(db, "edge", { completedAt: at("2026-01-01T00:00:00Z") });
  const deps = testDeps(db, { now: () => new Date("2026-01-02T00:00:00Z") });
  assert.equal((await prepareRun(deps, updateAfter("ui-s1-update-after-e", "edge"), bundle, DIGEST)).state, "active");
});

emulatorTest("release-after は、版とイメージを確かめ、「前」の版と同じ SHA・違うイメージの「前」と組にしない", async (db) => {
  await seedReleaseBefore(db, "rb1");
  await seedReleaseBefore(db, "rb2", { imageDigest: "sha256:other" });
  const same = await prepareRun(testDeps(db), releaseAfter("ui-biz-release-after-1", "rb1", P), bundle, DIGEST);
  assert.equal(same.rejectReason, "no_valid_before");
  assert.equal((await readRun(db, "ui-biz-release-after-1")).failedCondition, "same_version");
  assert.equal((await readRun(db, "ui-biz-release-after-1")).releaseId, P);
  await prepareRun(testDeps(db), releaseAfter("ui-biz-release-after-2", "rb2"), bundle, DIGEST);
  assert.equal((await readRun(db, "ui-biz-release-after-2")).failedCondition, "digest_mismatch");
});

emulatorTest("release-after は、先の「後」が集計済み・拒否（running・version_mismatch）・失敗で終わっても同じ「前」と組になり、失敗した「前」とは組にならない", async (db) => {
  await seedReleaseBefore(db, "rb1");
  await seedReleaseBefore(db, "rb-failed", { state: "failed" });
  await seedRun(db, "old-running", { kind: "release-after", env: "stg", siteIds: ["biz"], state: "rejected", rejectReason: "running", beforeRunId: "rb1" });
  await seedRun(db, "old-version", { kind: "release-after", env: "stg", siteIds: ["biz"], state: "rejected", rejectReason: "version_mismatch", beforeRunId: "rb1" });
  await seedRun(db, "old-failed", { kind: "release-after", env: "stg", siteIds: ["biz"], state: "failed", beforeRunId: "rb1" });
  await seedRun(db, "old-ok", { kind: "release-after", env: "stg", siteIds: ["biz"], state: "finalized", beforeRunId: "rb1" });
  assert.equal((await prepareRun(testDeps(db), releaseAfter("ui-biz-release-after-1", "rb1"), bundle, DIGEST)).state, "active");
  assert.equal((await prepareRun(testDeps(db), releaseAfter("ui-biz-release-after-2", "rb-failed"), bundle, DIGEST)).rejectReason, "no_valid_before");
  assert.equal((await readRun(db, "ui-biz-release-after-2")).failedCondition, "before_failed");
});

emulatorTest("release-after は組になると、releaseId と「前」の版を config.json に入れる", async (db) => {
  await seedReleaseBefore(db, "rb1");
  const capture = fakeCapture();
  assert.equal((await prepareRun(testDeps(db, { capture }), releaseAfter("ui-biz-release-after-1", "rb1"), bundle, DIGEST)).state, "active");
  const stored = capture.objects.get("s09/in/runs/ui-biz-release-after-1/config.json");
  assert.ok(stored !== undefined);
  const input = parseCaptureInput(stored.bytes);
  assert.ok(Result.isSuccess(input));
  assert.deepEqual([input.value.releaseId, input.value.stgVersionBefore], [A, P]);
});

emulatorTest("release-after は、「前」の撮影の開始以後に「前」と違う版の本番デプロイが記録されていれば組にしない", async (db) => {
  const cases = [
    ["記録が無い", undefined, "active"],
    ["撮影の開始より前の記録", [C, "2025-12-31T23:59:59Z"], "active"],
    ["「前」と同じ版の記録", [P, "2026-01-01T12:00:00Z"], "active"],
    ["撮った後に今回の版 A を出した記録", [A, "2026-01-01T12:00:00Z"], "rejected"],
    ["撮影中に別の版を出した記録", [C, "2026-01-01T03:00:00Z"], "rejected"],
    ["撮影の開始と同じミリ秒の記録", [C, "2026-01-01T00:00:00Z"], "rejected"],
  ] as const;
  for (const [i, [name, record, state]] of cases.entries()) {
    await db.doc("locks/biz_stg").delete();
    await db.doc("deploymentGuards/biz").delete();
    if (record !== undefined) await seedDeployment(db, record[0], at(record[1]), `biz_${i}`);
    await seedReleaseBefore(db, `rb${i}`);
    const r = await prepareRun(testDeps(db), releaseAfter(`ui-biz-release-after-${i}`, `rb${i}`, A2), bundle, DIGEST);
    assert.equal(r.state, state, name);
    if (state === "rejected") assert.equal((await readRun(db, `ui-biz-release-after-${i}`)).failedCondition, "deployed_since_before", name);
  }
});

emulatorTest("release-after は、形の崩れた guard・guard が指す記録が無い・40 桁でない releaseId なら、何も書かずに例外で終える", async (db) => {
  await seedReleaseBefore(db, "rb1");
  for (const latestDeploymentId of [1, "biz/x/y"]) {
    await db.doc("deploymentGuards/biz").set({ latestDeploymentId });
    await assert.rejects(prepareRun(testDeps(db), releaseAfter("ui-biz-release-after-1", "rb1"), bundle, DIGEST), /latestDeploymentId/);
  }
  await db.doc("deploymentGuards/biz").set({ latestDeploymentId: "biz_bad" });
  await db.doc("deployments/biz_bad").set({ recordedAt: at("2026-01-01T12:00:00Z") });
  await assert.rejects(prepareRun(testDeps(db), releaseAfter("ui-biz-release-after-1", "rb1"), bundle, DIGEST), /sha/);
  await db.doc("deploymentGuards/biz").set({ latestDeploymentId: "biz_gone" });
  await assert.rejects(prepareRun(testDeps(db), releaseAfter("ui-biz-release-after-2", "rb1"), bundle, DIGEST), /biz_gone/);
  await db.doc("deploymentGuards/biz").delete();
  for (const releaseId of [undefined, "abc", A.toUpperCase()]) {
    const req = { ...releaseAfter("ui-biz-release-after-3", "rb1"), releaseId };
    await assert.rejects(prepareRun(testDeps(db), req, bundle, DIGEST), /releaseId/);
  }
  assert.equal((await db.collection("runs").where("kind", "==", "release-after").get()).size, 0);
  assert.equal((await db.collection("prepareOutcomes").get()).size, 0);
});

emulatorTest("release-after は、ほかの条件で組にできない「前」なら、形の崩れた guard でも例外にせず満たさなかった条件で拒否する", async (db) => {
  await seedReleaseBefore(db, "rb1", { imageDigest: "sha256:other" });
  await db.doc("deploymentGuards/biz").set({ latestDeploymentId: 1 });
  assert.equal((await prepareRun(testDeps(db), releaseAfter("ui-biz-release-after-1", "rb1"), bundle, DIGEST)).rejectReason, "no_valid_before");
  assert.equal((await readRun(db, "ui-biz-release-after-1")).failedCondition, "digest_mismatch");
});

emulatorTest("update-after は deploymentGuards を読まない（形の崩れた guard でも組になる）", async (db) => {
  await seedBefore(db, "b1");
  await db.doc("deploymentGuards/s1").set({ latestDeploymentId: 1 });
  assert.equal((await prepareRun(testDeps(db), updateAfter("ui-s1-update-after-1", "b1"), bundle, DIGEST)).state, "active");
});

emulatorTest("guard の文書があっても latestDeploymentId が無ければ、記録が無いものとして組にする", async (db) => {
  await seedReleaseBefore(db, "rb1");
  await db.doc("deploymentGuards/biz").set({});
  assert.equal((await prepareRun(testDeps(db), releaseAfter("ui-biz-release-after-1", "rb1"), bundle, DIGEST)).state, "active");
});

emulatorTest("kind: app のサイトの「前」の config.json も、保存した設定を読み直して同じ値で作られる", async (db) => {
  const capture = fakeCapture();
  const rel = { kind: "release-before", runId: "ui-biz-release-before-y", siteId: "biz", env: "stg", execId: "exec-y", triggeredBy: "a@example.co.jp" } as const satisfies PrepareRequest;
  assert.equal((await prepareRun(testDeps(db, { capture }), rel, bundle, DIGEST)).state, "active");
  const stored = capture.objects.get("s09/in/runs/ui-biz-release-before-y/config.json");
  assert.ok(stored !== undefined);
  const input = parseCaptureInput(stored.bytes);
  assert.ok(Result.isSuccess(input));
  assert.deepEqual([input.value.kind, input.value.env, input.value.site], ["release-before", "stg", app("biz")]);
});

emulatorTest("後始末して取り直すのは 3 回までで、その後も別の持ち主がいれば busy にし、後始末した持ち主を全て返す", async (db) => {
  await seedRun(db, "o0", { state: "failed", workflowExecution: "exec-o" });
  await seedLock(db, "s1_prod", "o0", "exec-o");
  await seedRun(db, "me", { workflowExecution: "exec-me" });
  let n = 0;
  let lists = 0;
  const base = fakeJobs({}).api;
  // 後始末のたびに（後始末は撮影ジョブの取り消しと、ロックを外した後の確かめで 2 回一覧を取る。その 1 回目で）、次の止まった持ち主がロックを取り直したことにする。
  // 持ち主に記録した実行名があると一覧の回数が変わるので、持ち主には記録しない
  const jobs = {
    ...base,
    list: async (job: string) => {
      if (lists++ % 2 === 0) {
        n++;
        await seedRun(db, `o${n}`, { state: "failed", workflowExecution: "exec-o" });
        await db.doc("locks/s1_prod").set({ runId: `o${n}`, workflowExecution: "exec-o" });
      }
      return base.list(job);
    },
  };
  const locked = await acquireShardLock(testDeps(db, { jobs }), "me", "exec-me", "s1_prod");
  assert.equal(locked.kind, "busy");
  assert.deepEqual(locked.released.map((r) => r.runId), ["o0", "o1", "o2"]);
});

emulatorTest("prepare は、ロックを取るために終わりの状態にした持ち主を releasedOwners で返す", async (db) => {
  await seedRun(db, "owner", { workflowExecution: "exec-owner" });
  await seedLock(db, "s1_prod", "owner", "exec-owner");
  const result = await prepareRun(testDeps(db, liveOwner({ kind: "state", state: "FAILED" })), daily({ siteId: "s1", runId: "ops-s1-y" }), bundle, DIGEST);
  assert.deepEqual(result.releasedOwners, [{ runId: "owner", outcome: { kind: "done", state: "failed", transitioned: true } }]);
  assert.equal((await lockOf(db, "s1_prod"))?.["runId"], "ops-s1-y");
});

emulatorTest("同じ execId の別の prepare が先にロックを取っていれば、こちらの後始末が失敗しても run を拒否せず、そのロックで config.json を作る", async (db) => {
  const rel = { kind: "release-before", runId: "ui-biz-release-before-z", siteId: "biz", env: "stg", execId: "exec-z", triggeredBy: "a@example.co.jp" } as const satisfies PrepareRequest;
  await seedRun(db, "owner", { kind: "release-before", env: "stg", state: "failed", workflowExecution: "exec-owner", siteIds: ["biz"], shards: ["biz_stg"] });
  await seedLock(db, "biz_stg", "owner", "exec-owner");
  const base = fakeJobs({}).api;
  // 持ち主の後始末の途中で、同じ execId の別の prepare がロックを取り、こちらの後始末は API の失敗で例外になる
  const jobs = {
    ...base,
    list: async () => {
      await db.doc("locks/biz_stg").set({ runId: rel.runId, workflowExecution: rel.execId });
      throw new Error("UNAVAILABLE");
    },
  };
  const capture = fakeCapture();
  const result = await prepareRun(testDeps(db, { jobs, capture }), rel, bundle, DIGEST);
  assert.equal(result.state, "active");
  assert.equal((await lockOf(db, "biz_stg"))?.["runId"], rel.runId);
  assert.ok(capture.objects.has(`s09/in/runs/${rel.runId}/config.json`));
});

emulatorTest("記録した基準画像の URL の一覧は、文書 ID の辞書順ではなく n の順で読み戻し、件数かハッシュが合わなければ例外にする", async (db) => {
  const runId = "ops-s1-chunks";
  const urls = Array.from({ length: 12 }, (_, i) => `https://s1.example.co.jp/${String(i).padStart(2, "0")}`);
  const hash = createHash("sha256").update(canonicalJson(urls)).digest("hex");
  await db.doc("prepareOutcomes/exec-c").set({ runId, outcome: "created", createdAt: Timestamp.now() });
  await seedRun(db, runId, { workflowExecution: "exec-c", configSnapshot: { s1: S1 }, baselineUrlCount: { s1: 12 }, baselineUrlHash: { s1: hash } });
  for (const [n, url] of urls.entries()) await db.doc(`runs/${runId}/baselineUrlChunks/s1_${n}`).set({ siteId: "s1", n, urls: [url] });
  const capture = fakeCapture();
  await prepareRun(testDeps(db, { capture }), daily({ siteId: "s1", runId, execId: "exec-c" }), bundle, DIGEST);
  const input = parseCaptureInput(capture.objects.get(`s01/in/runs/${runId}/config.json`)?.bytes ?? Buffer.from(""));
  assert.ok(Result.isSuccess(input));
  assert.deepEqual(input.value.baselineUrls, urls);

  await db.doc(`runs/${runId}`).update({ baselineUrlCount: { s1: 11 } });
  await assert.rejects(prepareRun(testDeps(db, { capture: fakeCapture() }), daily({ siteId: "s1", runId, execId: "exec-c" }), bundle, DIGEST), /件数とハッシュに合いません/);
});

emulatorTest("形の崩れた基準画像の文書は飛ばして警告し、prepare を止めない", async (db) => {
  await seedBaseline(db, "s1_prod_anon_desktop_aaaa", "https://s1.example.co.jp/a");
  await db.doc("baselines/s1_prod_anon_desktop_bbbb").set({ version: 1 });
  const deps = testDeps(db);
  assert.deepEqual(await readBaselineUrls(deps, "s1", "prod"), ["https://s1.example.co.jp/a"]);
  assert.ok(deps.warnings.includes("baseline_unreadable"));
});
