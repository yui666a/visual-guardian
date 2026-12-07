import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp, type Firestore } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import type { ResultDoc, ResultStatus } from "../src/models.ts";
import {
  fencedCreateResult, fencedWriteShard, finalizeRun, markNotified, recordNotifyFailure, runDocSchema, summarize, waitIngestExecution,
  type IngestFence, type RunDoc, type ShardSnapshot,
} from "../src/store.ts";
import { emulatorTest } from "./emulator.ts";
import { runSeed, seedLock, seedRun, testDeps, type RunSeed } from "./store-fakes.ts";

const R = "daily-20260101-1";
const NOW = new Date("2026-01-02T00:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

const twoSites = {
  siteIds: ["s1", "s2"],
  shards: ["s1_prod", "s2_prod"],
  ingestShards: ["s1_prod", "s2_prod"],
  ingestExecution: "vg-ingest-a",
  configSnapshot: { s1: { dataClass: "public" }, s2: { dataClass: "confidential" } },
} satisfies Partial<RunSeed>;

const resultDoc = (status: ResultStatus, over: Partial<ResultDoc> = {}): ResultDoc => ({
  url: "https://s1.example.co.jp/",
  siteId: "s1",
  env: "prod",
  role: "anon",
  viewport: "desktop",
  status,
  healthIssues: [],
  regions: [],
  baselineKey: "s1_prod_anon_desktop_0000000000000000",
  images: {},
  errors: { console: [], failedResources: [] },
  blockedRequests: [],
  ignoreCandidates: [],
  firstSeenAt: Timestamp.fromDate(NOW),
  ...over,
});

const fence = (over: Partial<IngestFence> = {}): IngestFence => ({ runId: R, execId: "exec-run", ingestExecution: "vg-ingest-a", shard: "s1_prod", ...over });
const readRun = async (db: Firestore, runId = R) => runDocSchema.parse((await db.collection("runs").doc(runId).get()).data());
const lockExists = async (db: Firestore, shard: string) => (await db.doc(`locks/${shard}`).get()).exists;
const putResult = (db: Firestore, id: string, doc: ResultDoc) => db.doc(`runs/${R}/results/${id}`).set(doc);
const putShard = (db: Firestore, shard: string, data: Record<string, unknown>) => db.doc(`runs/${R}/shards/${shard}`).set(data);

// ---- 集計（純粋） ----

test("集計は、サイトごとの件数・注意あり・持ち越し・判断が要る結果・失敗したシャード・画像の期限・合計を作る", () => {
  const run: RunDoc = { ...runSeed(twoSites), startedAt: Timestamp.fromDate(NOW) };
  const shards = {
    s1_prod: { status: "ok", ingest: "ok", offOriginUrlCount: 2, skippedUrlCount: 1 },
    s2_prod: { status: "ok", ingest: "failed", offOriginUrlCount: 3 },
  } as const satisfies ShardSnapshot;
  const results = [
    { id: "a", siteId: "s1", env: "prod", status: "changed", healthIssues: [], carriedFrom: "daily-20251231-1" },
    { id: "b", siteId: "s1", env: "prod", status: "new", healthIssues: ["x"] },
    { id: "c", siteId: "s1", env: "prod", status: "unconfirmed", healthIssues: [] },
    { id: "d", siteId: "s1", env: "prod", status: "unchanged", healthIssues: ["y"] },
    { id: "e", siteId: "s1", env: "prod", status: "missing", healthIssues: [] },
  ] as const satisfies Parameters<typeof summarize>[2];
  const s = summarize(run, shards, results, NOW);
  assert.deepEqual(s.perSite["s1"], { captured: 0, unchanged: 1, changed: 1, new: 1, missing: 1, unconfirmed: 1, carried: 1, attention: 2 });
  assert.deepEqual(s.perSite["s2"], { captured: 0, unchanged: 0, changed: 0, new: 0, missing: 0, unconfirmed: 0, carried: 0, attention: 0 });
  assert.deepEqual(s.needsDecision, { visual: ["a", "b", "e"], health: ["b", "d"], unconfirmed: ["c"] });
  assert.deepEqual(s.failedShards, ["s2_prod"]);
  assert.equal(s.offOriginUrlCount, 5);
  assert.equal(s.skippedUrlCount, 1);
  assert.equal(s.imagesExpireAt["s1"]?.toMillis(), NOW.getTime() + 89 * DAY);
  assert.equal(s.imagesExpireAt["s2"]?.toMillis(), NOW.getTime() + 29 * DAY);
});

test("集計は、文書の無いシャードと ok でないシャードを失敗したシャードに数える", () => {
  const run: RunDoc = { ...runSeed({ ...twoSites, siteIds: ["s1", "s2", "s3"], shards: ["s1_prod", "s2_prod", "s3_prod"], ingestShards: ["s1_prod", "s2_prod"], configSnapshot: { s1: { dataClass: "public" }, s2: { dataClass: "public" }, s3: { dataClass: "public" } } }), startedAt: Timestamp.fromDate(NOW) };
  const s = summarize(run, { s1_prod: undefined, s2_prod: { status: "sitemap_failed", ingest: "ok" }, s3_prod: { status: "busy" } }, [], NOW);
  assert.deepEqual(s.failedShards, ["s1_prod", "s2_prod", "s3_prod"]);
});

// ---- 取り込みのフェンシング ----

const seedIngesting = async (db: Firestore) => {
  await seedRun(db, R, twoSites);
  await seedLock(db, "s1_prod", R, "exec-run");
};

emulatorTest("フェンスが合えば result と shard を書き、同じ内容の result の 2 回目も成功にし、違う内容は食い違い、別のシャードの result は書かない", async (db) => {
  await seedIngesting(db);
  const deps = testDeps(db);
  assert.ok(Result.isSuccess(await fencedCreateResult(deps, fence(), "r1", resultDoc("new"))));
  assert.ok(Result.isSuccess(await fencedCreateResult(deps, fence({ ingestExecution: "projects/p/locations/l/jobs/vg-ingest/executions/vg-ingest-a" }), "r1", resultDoc("new"))));
  const conflict = await fencedCreateResult(deps, fence(), "r1", resultDoc("changed"));
  assert.ok(Result.isFailure(conflict));
  assert.equal(conflict.error.kind, "conflict");
  const wrong = await fencedCreateResult(deps, fence(), "r2", resultDoc("new", { siteId: "s2" }));
  assert.ok(Result.isFailure(wrong) && wrong.error.kind === "wrong_shard");
  assert.equal((await db.doc(`runs/${R}/results/r2`).get()).exists, false);
  assert.ok(Result.isSuccess(await fencedWriteShard(deps, fence(), { status: "ok", ingest: "ok", urlCount: 3 })));
  assert.deepEqual((await db.doc(`runs/${R}/shards/s1_prod`).get()).data(), { status: "ok", ingest: "ok", urlCount: 3 });
});

emulatorTest("フェンスの条件は、それぞれ単独で外れても書かない（run が active でない・run を作った実行が違う）", async (db) => {
  await seedRun(db, "f", { ...twoSites, state: "failed" });
  await seedLock(db, "f1_prod", "f", "exec-run");
  await seedRun(db, "w", { ...twoSites, workflowExecution: "exec-w" });
  await seedLock(db, "w1_prod", "w", "exec-run");
  for (const f of [fence({ runId: "f", shard: "f1_prod" }), fence({ runId: "w", shard: "w1_prod" })]) {
    const created = await fencedCreateResult(testDeps(db), f, "r1", resultDoc("new", { siteId: f.shard.split("_")[0] }));
    assert.ok(Result.isFailure(created) && created.error.kind === "discarded", JSON.stringify(f));
  }
  assert.equal((await db.collection("runs/f/results").get()).size + (await db.collection("runs/w/results").get()).size, 0);
});

emulatorTest("run が active でない・作った実行や取り込みの実行が違う・ロックの実行 ID が違うと、result も shard も書かない", async (db) => {
  await seedIngesting(db);
  await seedRun(db, "failed-run", { ...twoSites, state: "failed" });
  await seedLock(db, "s2_prod", R, "exec-old");
  const cases = [fence({ runId: "failed-run" }), fence({ execId: "exec-old" }), fence({ ingestExecution: "vg-ingest-dup" }), fence({ shard: "s2_prod" })];
  for (const f of cases) {
    const created = await fencedCreateResult(testDeps(db), f, "r1", resultDoc("new", { siteId: f.shard.split("_")[0] }));
    assert.ok(Result.isFailure(created) && created.error.kind === "discarded", JSON.stringify(f));
    const wrote = await fencedWriteShard(testDeps(db), f, { status: "ok", ingest: "ok" });
    assert.ok(Result.isFailure(wrote) && wrote.error.kind === "discarded");
  }
  assert.equal((await db.collection(`runs/${R}/results`).get()).size, 0);
  assert.equal((await db.collection(`runs/${R}/shards`).get()).size, 0);
});

emulatorTest("取り込みの task は、実行名が書かれるのを待ち、自分なら続け、別の名前なら終わり、2 分たっても無ければ失敗する", async (db) => {
  await seedRun(db, R);
  let slept = 0;
  const writeAfter = (n: number, name: string) => async () => {
    slept++;
    if (slept === n) await db.doc(`runs/${R}`).update({ ingestExecution: name });
  };
  assert.ok(Result.isSuccess(await waitIngestExecution({ db, sleep: writeAfter(3, "projects/p/locations/l/jobs/vg-ingest/executions/vg-ingest-a") }, R, "vg-ingest-a")));

  await seedRun(db, "r2");
  slept = 0;
  const other = await waitIngestExecution({ db, sleep: async () => void (++slept === 1 && (await db.doc("runs/r2").update({ ingestExecution: "vg-ingest-b" }))) }, "r2", "vg-ingest-a");
  assert.ok(Result.isFailure(other) && other.error.kind === "other_execution");

  await seedRun(db, "r3");
  slept = 0;
  const timeout = await waitIngestExecution({ db, sleep: async () => void slept++ }, "r3", "vg-ingest-a");
  assert.ok(Result.isFailure(timeout) && timeout.error.kind === "timeout");
  assert.equal(slept, 24);
});

// ---- finalize ----

const seedFinalizable = async (db: Firestore) => {
  await seedRun(db, R, twoSites);
  await seedLock(db, "s1_prod", R);
  await seedLock(db, "s2_prod", R);
  await putShard(db, "s1_prod", { status: "ok", ingest: "ok", offOriginUrlCount: 1 });
  await putShard(db, "s2_prod", { status: "ok", ingest: "ok" });
  await putResult(db, "s1_a", resultDoc("changed"));
  await putResult(db, "s2_a", resultDoc("new", { siteId: "s2", healthIssues: [] }));
};

emulatorTest("finalize は集計を作り、run を finalized（completedAt あり）にし、この run のロックを同じトランザクションで消す", async (db) => {
  await seedFinalizable(db);
  await seedLock(db, "s3_prod", "other-run");
  const outcome = await finalizeRun(testDeps(db, { now: () => NOW }), R, "exec-run");
  assert.equal(outcome.kind, "finalized");
  const summary = (await db.doc(`runSummaries/${R}`).get()).data();
  assert.deepEqual(summary?.["needsDecision"], { visual: ["s1_a", "s2_a"], health: [], unconfirmed: [] });
  assert.deepEqual(summary?.["failedShards"], []);
  const run = await readRun(db);
  assert.equal(run.state, "finalized");
  assert.ok(run.completedAt !== undefined);
  assert.equal(await lockExists(db, "s1_prod"), false);
  assert.equal(await lockExists(db, "s2_prod"), false);
  assert.equal(await lockExists(db, "s3_prod"), true);
});

emulatorTest("取り込みの記録が無いシャードは失敗したシャードになり、その results は数えず、shard_failed を返す", async (db) => {
  await seedFinalizable(db);
  await db.doc(`runs/${R}/shards/s2_prod`).delete();
  await putShard(db, "s1_prod", { status: "busy" });
  const outcome = await finalizeRun(testDeps(db, { now: () => NOW }), R, "exec-run");
  assert.ok(outcome.kind === "finalized");
  assert.deepEqual(outcome.summary.failedShards, ["s1_prod", "s2_prod"]);
  assert.deepEqual(outcome.summary.needsDecision.visual, []);
  assert.deepEqual(outcome.shardFailed, ["s2_prod"]);
});

emulatorTest("finalize は、lock_check_failed と version_changed のシャードを返し、shard_failed には入れない", async (db) => {
  await seedFinalizable(db);
  await putShard(db, "s1_prod", { status: "lock_check_failed" });
  await putShard(db, "s2_prod", { status: "version_changed", ingest: "ok" });
  const outcome = await finalizeRun(testDeps(db, { now: () => NOW }), R, "exec-run");
  assert.ok(outcome.kind === "finalized");
  assert.deepEqual([outcome.shardFailed, outcome.lockCheckFailed, outcome.versionChanged], [[], ["s1_prod"], ["s2_prod"]]);
});

emulatorTest("集計の後・コミットの前に取り込みの書き込みが入れば、集計をやり直してから書く", async (db) => {
  await seedFinalizable(db);
  await putShard(db, "s2_prod", { status: "ok" });
  const late = async (attempt: number) => {
    if (attempt > 0) return;
    await putResult(db, "s2_b", resultDoc("changed", { siteId: "s2" }));
    await putShard(db, "s2_prod", { status: "ok", ingest: "ok" });
  };
  const outcome = await finalizeRun(testDeps(db, { now: () => NOW }), R, "exec-run", late);
  assert.ok(outcome.kind === "finalized");
  assert.deepEqual(outcome.summary.failedShards, []);
  assert.deepEqual(outcome.summary.needsDecision.visual, ["s1_a", "s2_a", "s2_b"]);
});

emulatorTest("ロックの実行 ID が違う finalize と、後始末が先に failed にした run の finalize は、何も書かない", async (db) => {
  await seedFinalizable(db);
  await db.doc("locks/s1_prod").set({ runId: R, workflowExecution: "exec-new" });
  assert.deepEqual(await finalizeRun(testDeps(db), R, "exec-run"), { kind: "discarded", state: "active" });
  assert.equal((await db.doc(`runSummaries/${R}`).get()).exists, false);
  assert.equal(await lockExists(db, "s2_prod"), true);

  await db.doc(`runs/${R}`).update({ state: "failed" });
  assert.deepEqual(await finalizeRun(testDeps(db), R, "exec-new"), { kind: "discarded", state: "failed" });
  assert.equal((await db.doc(`runSummaries/${R}`).get()).exists, false);
});

emulatorTest("シャードが 1 つの release-* で版の確認による拒否なら、集計せずに rejected にしてロックを消す", async (db) => {
  const runId = "ui-biz-release-after-x";
  await seedRun(db, runId, { kind: "release-after", env: "stg", siteIds: ["biz"], shards: ["biz_stg"], ingestShards: ["biz_stg"], configSnapshot: { biz: { dataClass: "confidential" } } });
  await seedLock(db, "biz_stg", runId);
  await db.doc(`runs/${runId}/shards/biz_stg`).set({ status: "prereject", ingest: "ok", error: "version_mismatch", observedVersion: "unreadable" });
  assert.deepEqual(await finalizeRun(testDeps(db), runId, "exec-run"), { kind: "rejected", rejectReason: "version_mismatch" });
  const run = await readRun(db, runId);
  assert.deepEqual([run.state, run.rejectReason], ["rejected", "version_mismatch"]);
  assert.ok(run.completedAt !== undefined);
  assert.equal(await lockExists(db, "biz_stg"), false);
  assert.equal((await db.doc(`runSummaries/${runId}`).get()).exists, false);
});

emulatorTest("毎日の見守りの prereject のシャードは、run を拒否せず失敗したシャードとして集計する", async (db) => {
  await seedFinalizable(db);
  await putShard(db, "s1_prod", { status: "prereject", ingest: "ok", error: "bad_version" });
  const outcome = await finalizeRun(testDeps(db, { now: () => NOW }), R, "exec-run");
  assert.ok(outcome.kind === "finalized");
  assert.deepEqual(outcome.summary.failedShards, ["s1_prod"]);
  assert.deepEqual(outcome.shardFailed, ["s1_prod"]);
});

emulatorTest("release-before の finalize は、シャードの stgVersionBefore を run に写す", async (db) => {
  const runId = "ui-biz-release-before-x";
  await seedRun(db, runId, { kind: "release-before", env: "stg", siteIds: ["biz"], shards: ["biz_stg"], ingestShards: ["biz_stg"], configSnapshot: { biz: { dataClass: "confidential" } } });
  await db.doc(`runs/${runId}/shards/biz_stg`).set({ status: "ok", ingest: "ok", stgVersionBefore: "a".repeat(40) });
  await finalizeRun(testDeps(db), runId, "exec-run");
  assert.equal((await readRun(db, runId)).stgVersionBefore, "a".repeat(40));
});

emulatorTest("finalized から notified にしても completedAt は変わらず、notified の run は notified にし直さない", async (db) => {
  await seedFinalizable(db);
  await finalizeRun(testDeps(db), R, "exec-run");
  const before = (await readRun(db)).completedAt;
  assert.equal(await markNotified(testDeps(db), R), true);
  const run = await readRun(db);
  assert.equal(run.state, "notified");
  assert.deepEqual(run.completedAt, before);
  assert.ok((await db.doc(`runSummaries/${R}`).get()).data()?.["notifiedAt"] instanceof Timestamp);
  assert.equal(await markNotified(testDeps(db), R), false);
});

emulatorTest("通知の失敗は回数を数え、3 回目で notifyFailed を付ける", async (db) => {
  await seedFinalizable(db);
  await finalizeRun(testDeps(db), R, "exec-run");
  assert.deepEqual(await recordNotifyFailure(testDeps(db), R), { kind: "recorded", attempts: 1, notifyFailed: false });
  assert.deepEqual(await recordNotifyFailure(testDeps(db), R), { kind: "recorded", attempts: 2, notifyFailed: false });
  assert.deepEqual(await recordNotifyFailure(testDeps(db), R), { kind: "recorded", attempts: 3, notifyFailed: true });
  assert.equal((await db.doc(`runSummaries/${R}`).get()).data()?.["notifyFailed"], true);
});

emulatorTest("通知済みになった run には、重なった送り直しの失敗を数えない", async (db) => {
  await seedFinalizable(db);
  await finalizeRun(testDeps(db), R, "exec-run");
  await markNotified(testDeps(db), R);
  assert.deepEqual(await recordNotifyFailure(testDeps(db), R), { kind: "not_finalized" });
  assert.equal((await db.doc(`runSummaries/${R}`).get()).data()?.["notifyAttempts"], undefined);
});

emulatorTest("集計のたびに取り込みの書き込みが入り続ければ、3 回でやめて例外にし、何も書かない", async (db) => {
  await seedFinalizable(db);
  const always = async (attempt: number) => void (await putShard(db, "s2_prod", { status: "ok", ingest: "ok", offOriginUrlCount: attempt + 1 }));
  await assert.rejects(finalizeRun(testDeps(db), R, "exec-run", always), /書き込みが続きました/);
  assert.equal((await readRun(db)).state, "active");
  assert.equal((await db.doc(`runSummaries/${R}`).get()).exists, false);
  assert.equal(await lockExists(db, "s1_prod"), true);
});

emulatorTest("シャードが 2 つの release-* では、prereject のシャードがあっても run を拒否せず集計する", async (db) => {
  const runId = "ui-biz-release-after-y";
  await seedRun(db, runId, { kind: "release-after", env: "stg", siteIds: ["biz", "b2"], shards: ["biz_stg", "b2_stg"], ingestShards: ["biz_stg", "b2_stg"], configSnapshot: { biz: { dataClass: "confidential" }, b2: { dataClass: "confidential" } } });
  await db.doc(`runs/${runId}/shards/biz_stg`).set({ status: "prereject", ingest: "ok", error: "version_mismatch" });
  await db.doc(`runs/${runId}/shards/b2_stg`).set({ status: "ok", ingest: "ok" });
  const outcome = await finalizeRun(testDeps(db), runId, "exec-run");
  assert.ok(outcome.kind === "finalized");
  assert.deepEqual(outcome.summary.failedShards, ["biz_stg"]);
});

emulatorTest("集計しないシャードの形の崩れた result があっても、finalize は落ちない", async (db) => {
  await seedFinalizable(db);
  await putShard(db, "s2_prod", { status: "ok", ingest: "failed" });
  await db.doc(`runs/${R}/results/s2_broken`).set({ siteId: "s2", env: "prod", status: "???" });
  const outcome = await finalizeRun(testDeps(db, { now: () => NOW }), R, "exec-run");
  assert.ok(outcome.kind === "finalized");
  assert.deepEqual(outcome.summary.needsDecision.visual, ["s1_a"]);
});

emulatorTest("ロックの runId だけが違っても書かない", async (db) => {
  await seedIngesting(db);
  await db.doc("locks/s1_prod").set({ runId: "other-run", workflowExecution: "exec-run" });
  const created = await fencedCreateResult(testDeps(db), fence(), "r1", resultDoc("new"));
  assert.ok(Result.isFailure(created) && created.error.kind === "discarded");
});

emulatorTest("任意の欄が undefined の result と shard も書け、同じ内容の 2 回目は食い違いにならない", async (db) => {
  await seedIngesting(db);
  const doc = { ...resultDoc("unconfirmed"), unconfirmedReason: undefined, images: { shot: undefined } };
  assert.ok(Result.isSuccess(await fencedCreateResult(testDeps(db), fence(), "r1", doc)));
  assert.ok(Result.isSuccess(await fencedCreateResult(testDeps(db), fence(), "r1", doc)));
  assert.ok(Result.isSuccess(await fencedWriteShard(testDeps(db), fence(), { status: "ok", ingest: "ok", error: undefined })));
  assert.deepEqual((await db.doc(`runs/${R}/shards/s1_prod`).get()).data(), { status: "ok", ingest: "ok" });
});

emulatorTest("取り込みが失敗を書いたシャードは、status が version_changed などでも shard_failed にする", async (db) => {
  await seedFinalizable(db);
  await putShard(db, "s1_prod", { status: "version_changed", ingest: "failed" });
  await putShard(db, "s2_prod", { status: "sitemap_failed", ingest: "failed" });
  const outcome = await finalizeRun(testDeps(db, { now: () => NOW }), R, "exec-run");
  assert.ok(outcome.kind === "finalized");
  assert.deepEqual(outcome.shardFailed, ["s1_prod", "s2_prod"]);
});

emulatorTest("取り込みが失敗を書いたシャードは、prereject でも run を拒否せず、版が変わったシャードとしても知らせない", async (db) => {
  const runId = "ui-biz-release-after-ng";
  await seedRun(db, runId, { kind: "release-after", env: "stg", siteIds: ["biz"], shards: ["biz_stg"], ingestShards: ["biz_stg"], configSnapshot: { biz: { dataClass: "confidential" } } });
  await db.doc(`runs/${runId}/shards/biz_stg`).set({ status: "prereject", ingest: "failed", error: "bad_version" });
  const outcome = await finalizeRun(testDeps(db), runId, "exec-run");
  assert.ok(outcome.kind === "finalized");
  assert.deepEqual(outcome.shardFailed, ["biz_stg"]);

  await seedFinalizable(db);
  await putShard(db, "s1_prod", { status: "version_changed", ingest: "failed" });
  const second = await finalizeRun(testDeps(db, { now: () => NOW }), R, "exec-run");
  assert.ok(second.kind === "finalized");
  assert.deepEqual(second.versionChanged, []);
});

emulatorTest("注意ありの一覧が上限で空になっても、総件数か切った印があれば注意ありに数え、判断が要る結果に入れる", async (db) => {
  await seedFinalizable(db);
  await putResult(db, "s1_total", resultDoc("unchanged", { healthIssues: [], healthIssuesTotal: 3 }));
  await putResult(db, "s1_truncated", resultDoc("unchanged", { healthIssues: [], truncated: { healthIssues: true } }));
  await putResult(db, "s1_clean", resultDoc("unchanged", { healthIssues: [], healthIssuesTotal: 0 }));
  const outcome = await finalizeRun(testDeps(db, { now: () => NOW }), R, "exec-run");
  assert.ok(outcome.kind === "finalized");
  assert.deepEqual(outcome.summary.needsDecision.health, ["s1_total", "s1_truncated"]);
  assert.equal(outcome.summary.perSite["s1"]?.attention, 2);
});
