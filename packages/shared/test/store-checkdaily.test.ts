import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp, type Firestore } from "@google-cloud/firestore";
import type { ExecutionsClient } from "@google-cloud/workflows";
import { Result } from "@praha/byethrow";
import type { GoogleAuth } from "google-auth-library";
import { parseSite, type SiteConfig } from "../src/config.ts";
import {
  cleanupActiveRuns, cloudRunJobsApi, googleAuthRequest, jstDayStart, missingDailySites, repeatedFailures, resendNotifications,
  runDocSchema, workflowsApi, type AuthorizedClient, type ExecutionsClientLike, type HttpRequest,
} from "../src/store.ts";
import { emulatorTest } from "./emulator.ts";
import { fakeJobs, fakeWorkflows, running, seedLock, seedRun, testDeps, testSlot } from "./store-fakes.ts";

const site = (id: string, prod: boolean): SiteConfig => {
  const parsed = parseSite({ id, slot: testSlot(id), name: id, kind: "wordpress", dataClass: "public", environments: prod ? { prod: { baseUrl: `https://${id}.example.co.jp` } } : { stg: { baseUrl: `https://stg.${id}.example.co.jp` } } });
  assert.ok(Result.isSuccess(parsed));
  return parsed.value;
};
const SITES = [site("s1", true), site("s2", true), site("s3", false)];

const bundle = (sites: readonly SiteConfig[], activated: Readonly<Record<string, string>> = {}) => ({ sites, activated });

// 2026-01-10 05:00 JST
const NOW = new Date("2026-01-09T20:00:00Z");
const jst = (iso: string) => Timestamp.fromDate(new Date(`${iso}+09:00`));

test("JST の日の始まりは、UTC で前日の 15:00 になる", () => {
  assert.equal(jstDayStart(NOW).toISOString(), "2026-01-09T15:00:00.000Z");
  assert.equal(jstDayStart(new Date("2026-01-09T14:59:59Z")).toISOString(), "2026-01-08T15:00:00.000Z");
  assert.equal(jstDayStart(NOW, -2).toISOString(), "2026-01-07T15:00:00.000Z");
});

// ---- 手順 1・2 ----

emulatorTest("active のまま Workflows が終わった run を failed にしてロックを解放し、1 つの run の後始末の例外で他を止めない", async (db) => {
  await seedRun(db, "stuck", { workflowExecution: "exec-stuck" });
  await seedLock(db, "s1_prod", "stuck", "exec-stuck");
  await seedRun(db, "broken", { workflowExecution: "exec-broken", siteIds: ["s2"], shards: ["s2_prod"], jobExecutions: { s2: "vg-cap-s02-a" } });
  await seedRun(db, "alive", { workflowExecution: "exec-alive", siteIds: ["s3"], shards: ["s3_prod"] });
  const jobs = fakeJobs({ "vg-cap-s02": [running("vg-cap-s02-a", ["broken"])] }, false);
  const workflows = fakeWorkflows({ "exec-stuck": { kind: "state", state: "FAILED" }, "exec-broken": { kind: "state", state: "FAILED" }, "exec-alive": { kind: "state", state: "ACTIVE" } });
  const reports = await cleanupActiveRuns(testDeps(db, { jobs: jobs.api, workflows }), "exec-check");
  const byRun = Object.fromEntries(reports.map((r) => [r.runId, "error" in r ? "error" : r.outcome.kind]));
  assert.deepEqual(byRun, { stuck: "done", broken: "error", alive: "live" });
  assert.equal(runDocSchema.parse((await db.doc("runs/stuck").get()).data()).state, "failed");
  assert.equal((await db.doc("locks/s1_prod").get()).exists, false);
});

const seedFinalized = async (db: Firestore, runId: string, completedAt: Timestamp, summary: Record<string, unknown> = {}) => {
  await seedRun(db, runId, { state: "finalized", completedAt });
  await db.doc(`runSummaries/${runId}`).set({ perSite: {}, ...summary });
};

emulatorTest("集計済みのまま 1 時間以上たった run の通知を送り直し、送れたら通知済みにし、失敗は数え、送り直しを打ち切った run には送らない", async (db) => {
  const hourAgo = Timestamp.fromMillis(NOW.getTime() - 61 * 60 * 1000);
  await seedFinalized(db, "ok", hourAgo);
  await seedFinalized(db, "ng", hourAgo, { notifyAttempts: 2 });
  await seedFinalized(db, "gaveup", hourAgo, { notifyAttempts: 3, notifyFailed: true });
  await seedFinalized(db, "recent", Timestamp.fromMillis(NOW.getTime() - 10 * 60 * 1000));
  const sent: string[] = [];
  const reports = await resendNotifications(testDeps(db, { now: () => NOW }), async (runId) => {
    sent.push(runId);
    if (runId === "ng") throw new Error("mattermost 500");
  });
  assert.deepEqual(sent.sort(), ["ng", "ok"]);
  assert.deepEqual(Object.fromEntries(reports.map((r) => [r.runId, r.result])), { ok: "notified", ng: "gave_up" });
  assert.equal(runDocSchema.parse((await db.doc("runs/ok").get()).data()).state, "notified");
  assert.equal((await db.doc("runSummaries/ng").get()).data()?.["notifyFailed"], true);
});

emulatorTest("送り直しの失敗が 2 回目までなら failed で、runSummaries が無いなど記録の失敗は error にして残りの run を続ける", async (db) => {
  const hourAgo = Timestamp.fromMillis(NOW.getTime() - 61 * 60 * 1000);
  await seedFinalized(db, "first", hourAgo);
  await seedRun(db, "nosummary", { state: "finalized", completedAt: hourAgo });
  await seedFinalized(db, "ok", hourAgo);
  const reports = await resendNotifications(testDeps(db, { now: () => NOW }), async (runId) => {
    if (runId !== "ok") throw new Error("mattermost 500");
  });
  assert.deepEqual(Object.fromEntries(reports.map((r) => [r.runId, r.result])), { first: "failed", nosummary: "error", ok: "notified" });
  assert.equal((await db.doc("runSummaries/first").get()).data()?.["notifyAttempts"], 1);
});

// ---- 手順 3 ----

emulatorTest("今日の毎日の見守りが本番を持つ全サイトで集計済みなら揃っていて、ops- で撮り直した run もそのサイトについて数える", async (db) => {
  await seedRun(db, "daily-20260110-1", { siteIds: ["s1", "s2"], shards: ["s1_prod", "s2_prod"], state: "notified", startedAt: jst("2026-01-10T03:00:00") });
  assert.deepEqual(await missingDailySites(testDeps(db, { now: () => NOW }), bundle(SITES)), []);

  await db.doc("runs/daily-20260110-1").update({ state: "failed" });
  await seedRun(db, "ops-s1-redo", { siteIds: ["s1"], shards: ["s1_prod"], state: "finalized", startedAt: jst("2026-01-10T04:00:00") });
  assert.deepEqual(await missingDailySites(testDeps(db, { now: () => NOW }), bundle(SITES)), ["s2"]);
});

emulatorTest("昨日の run と、まだ実行中の今日の run は、今日の揃いに数えない", async (db) => {
  await seedRun(db, "daily-20260109-1", { siteIds: ["s1", "s2"], state: "notified", startedAt: jst("2026-01-09T03:00:00") });
  await seedRun(db, "daily-20260110-1", { siteIds: ["s1", "s2"], state: "active", startedAt: jst("2026-01-10T03:00:00") });
  assert.deepEqual(await missingDailySites(testDeps(db, { now: () => NOW }), bundle(SITES)), ["s1", "s2"]);
});

emulatorTest("その日の 3:00 以後に見守りを始めたサイトは今日の揃いに入れず、3:00 より前に始めたサイトは入れる", async (db) => {
  const at = (iso: string) => jst(iso).toDate().toISOString();
  for (const now of [NOW, new Date("2026-01-10T17:00:00+09:00")]) {
    const deps = testDeps(db, { now: () => now });
    assert.deepEqual(await missingDailySites(deps, bundle(SITES, { s1: at("2026-01-10T03:00:00"), s2: at("2026-01-10T02:59:59") })), ["s2"]);
    assert.deepEqual(await missingDailySites(deps, bundle(SITES, { s1: at("2026-01-09T12:00:00") })), ["s1", "s2"]);
  }
});

// ---- 手順 4 ----

const seedDay = async (db: Firestore, day: string, shards: Record<string, Record<string, unknown>>, runId = `daily-${day.replaceAll("-", "")}-1`, hour = "03") => {
  await seedRun(db, runId, { siteIds: ["s1", "s2"], shards: ["s1_prod", "s2_prod"], state: "notified", startedAt: jst(`${day}T${hour}:00:00`) });
  for (const [shard, data] of Object.entries(shards)) await db.doc(`runs/${runId}/shards/${shard}`).set(data);
};

emulatorTest("サイトマップの失敗とロールのログインの失敗が 3 日続くと返し、2 日では返さない", async (db) => {
  const failing = { s1_prod: { status: "sitemap_failed" }, s2_prod: { status: "ok", ingest: "ok", loginFailedRoles: ["admin", "viewer"] } };
  await seedDay(db, "2026-01-09", failing);
  await seedDay(db, "2026-01-10", failing);
  assert.deepEqual(await repeatedFailures(testDeps(db, { now: () => NOW }), bundle(SITES)), { sitemapFailed: [], loginFailed: [] });
  await seedDay(db, "2026-01-08", { s1_prod: { status: "sitemap_failed" }, s2_prod: { status: "ok", ingest: "ok", loginFailedRoles: ["admin"] } });
  assert.deepEqual(await repeatedFailures(testDeps(db, { now: () => NOW }), bundle(SITES)), { sitemapFailed: ["s1"], loginFailed: [{ siteId: "s2", roleId: "admin" }] });
});

emulatorTest("完了確認は、onboarding と paused のサイトを、揃いにも 3 日続きの失敗にも数えない", async (db) => {
  for (const day of ["2026-01-08", "2026-01-09", "2026-01-10"]) await seedDay(db, day, { s1_prod: { status: "sitemap_failed" }, s2_prod: { status: "ok", ingest: "ok", loginFailedRoles: ["admin"] } });
  const [s1, s2] = SITES;
  assert.ok(s1 !== undefined && s2 !== undefined);
  const stopped: readonly SiteConfig[] = [{ ...s1, state: "onboarding" }, { ...s2, state: "paused" }, { ...site("s4", true), state: "onboarding" }];
  const deps = testDeps(db, { now: () => NOW });
  assert.deepEqual(await repeatedFailures(deps, bundle(stopped)), { sitemapFailed: [], loginFailed: [] });
  assert.deepEqual(await missingDailySites(deps, bundle(stopped)), []);
});

emulatorTest("見守りを始める前の失敗は、3 日続きに数えない", async (db) => {
  for (const day of ["2026-01-08", "2026-01-09", "2026-01-10"]) await seedDay(db, day, { s1_prod: { status: "sitemap_failed" }, s2_prod: { status: "sitemap_failed" } });
  const activated = { s1: jst("2026-01-08T12:00:00").toDate().toISOString(), s2: jst("2026-01-08T01:00:00").toDate().toISOString() };
  assert.deepEqual(await repeatedFailures(testDeps(db, { now: () => NOW }), bundle(SITES, activated)), { sitemapFailed: ["s2"], loginFailed: [] });
});

emulatorTest("同じ日に ops- で撮り直して直っていれば、その日は撮り直しの結果で見て、続いたとみなさない", async (db) => {
  const failing = { s1_prod: { status: "sitemap_failed" }, s2_prod: { status: "sitemap_failed" } };
  await seedDay(db, "2026-01-08", failing);
  await seedDay(db, "2026-01-09", failing);
  await seedDay(db, "2026-01-10", failing);
  await seedRun(db, "ops-s1-redo", { siteIds: ["s1"], shards: ["s1_prod"], state: "finalized", startedAt: jst("2026-01-10T04:00:00") });
  await db.doc("runs/ops-s1-redo/shards/s1_prod").set({ status: "ok", ingest: "ok" });
  assert.deepEqual(await repeatedFailures(testDeps(db, { now: () => NOW }), bundle(SITES)), { sitemapFailed: ["s2"], loginFailed: [] });
});

emulatorTest("集計済みの run が無い日があれば、続いたとみなさない", async (db) => {
  const failing = { s1_prod: { status: "sitemap_failed" }, s2_prod: { status: "sitemap_failed" } };
  await seedDay(db, "2026-01-08", failing);
  await seedDay(db, "2026-01-09", failing);
  await seedDay(db, "2026-01-10", failing);
  await db.doc("runs/daily-20260109-1").update({ state: "failed" });
  assert.deepEqual(await repeatedFailures(testDeps(db, { now: () => NOW }), bundle(SITES)), { sitemapFailed: [], loginFailed: [] });
});

emulatorTest("ページが 0 件のロール（サイトマップの失敗したシャード）は、ログインの失敗に数えない", async (db) => {
  for (const day of ["2026-01-08", "2026-01-09", "2026-01-10"]) await seedDay(db, day, { s1_prod: { status: "sitemap_failed", loginFailedRoles: [] } });
  assert.deepEqual((await repeatedFailures(testDeps(db, { now: () => NOW }), bundle(SITES))).loginFailed, []);
});

// ---- 本物のアダプタ ----

test("本物の SDK のクライアントは、差し替え口の型に合う", () => {
  // 合わなければ型検査で落ちる。実行時に確かめることは無い
  const adapters = [(c: ExecutionsClient): ExecutionsClientLike => c, (a: GoogleAuth): HttpRequest => googleAuthRequest(a)];
  assert.equal(adapters.length, 2);
});

test("Workflows のアダプタは、状態を文字列で返し、数値の enum も名前に直し、gRPC の NOT_FOUND を not_found にする", async () => {
  const client = (result: string | number | Error): ExecutionsClientLike => ({
    executionPath: (p, l, w, e) => `projects/${p}/locations/${l}/workflows/${w}/executions/${e}`,
    getExecution: async (req) => {
      assert.equal(req.name, "projects/p/locations/asia-northeast1/workflows/vg-run/executions/e1");
      if (result instanceof Error) throw result;
      return [{ state: result }];
    },
  });
  const where = { project: "p", location: "asia-northeast1", workflow: "vg-run" };
  assert.deepEqual(await workflowsApi(where, client("ACTIVE")).executionState("e1"), { kind: "state", state: "ACTIVE" });
  assert.deepEqual(await workflowsApi(where, client(4)).executionState("e1"), { kind: "state", state: "CANCELLED" });
  assert.deepEqual(await workflowsApi(where, client(Object.assign(new Error("not found"), { code: 5 }))).executionState("e1"), { kind: "not_found" });
  await assert.rejects(workflowsApi(where, client(Object.assign(new Error("denied"), { code: 7 }))).executionState("e1"), /denied/);
});

test("Cloud Run のアダプタは、一覧のページをたどり、ジョブが無い 404 を job_not_found に、実行が無い 404 を not_found にする", async () => {
  const calls: string[] = [];
  const request: HttpRequest = async ({ url, method }) => {
    calls.push(`${method} ${url}`);
    if (url.includes("/jobs/gone/")) return { status: 404, data: {} };
    if (url.endsWith("/executions/missing")) return { status: 404, data: {} };
    if (url.endsWith(":cancel")) return { status: 200, data: { name: "op" } };
    if (url.includes("pageToken=t2")) return { status: 200, data: { executions: [{ name: "x/executions/b", createTime: "2026-01-01T00:00:00Z" }] } };
    if (url.includes("?")) return { status: 200, data: { executions: [{ name: "x/executions/a", createTime: "2026-01-01T00:00:00Z", extra: 1 }], nextPageToken: "t2" } };
    return { status: 200, data: { name: "x/executions/a", createTime: "2026-01-01T00:00:00Z", conditions: [{ type: "Completed", state: "CONDITION_SUCCEEDED" }] } };
  };
  const jobs = cloudRunJobsApi({ project: "p", location: "asia-northeast1" }, request);
  const listed = await jobs.list("vg-cap-s01");
  assert.ok(listed.kind === "found");
  assert.deepEqual(listed.executions.map((e) => e.name), ["x/executions/a", "x/executions/b"]);
  assert.deepEqual(await jobs.list("gone"), { kind: "job_not_found" });
  assert.deepEqual(await jobs.get("vg-cap-s01", "missing"), { kind: "not_found" });
  assert.equal((await jobs.get("vg-cap-s01", "a")).kind, "found");
  await jobs.cancel("vg-cap-s01", "a");
  assert.ok(calls.includes("POST https://run.googleapis.com/v2/projects/p/locations/asia-northeast1/jobs/vg-cap-s01/executions/a:cancel"));
});

test("Cloud Run のアダプタは、404 以外の失敗を例外にする", async () => {
  const jobs = cloudRunJobsApi({ project: "p", location: "l" }, async () => ({ status: 403, data: { error: "PERMISSION_DENIED" } }));
  await assert.rejects(jobs.list("vg-cap-s01"), /403/);
  await assert.rejects(jobs.get("vg-cap-s01", "a"), /403/);
  await assert.rejects(jobs.cancel("vg-cap-s01", "a"), /403/);
});

emulatorTest("読めない run 文書は数えずに警告し、揃っていない側に倒す", async (db) => {
  await seedRun(db, "daily-20260110-1", { siteIds: ["s1", "s2"], state: "notified", startedAt: jst("2026-01-10T03:00:00") });
  await db.doc("runs/ops-broken").set({ kind: "daily", startedAt: jst("2026-01-10T04:00:00"), siteIds: "s1" });
  const deps = testDeps(db, { now: () => NOW });
  assert.deepEqual(await missingDailySites(deps, bundle(SITES)), []);
  assert.ok(deps.warnings.includes("run_unreadable"));
});

emulatorTest("集計の記録が無い run には送らず error にする", async (db) => {
  await seedRun(db, "nosummary", { state: "finalized", completedAt: Timestamp.fromMillis(NOW.getTime() - 2 * 60 * 60 * 1000) });
  const sent: string[] = [];
  const reports = await resendNotifications(testDeps(db, { now: () => NOW }), async (runId) => void sent.push(runId));
  assert.deepEqual(sent, []);
  assert.deepEqual(reports.map((r) => r.result), ["error"]);
});

test("GoogleAuth の要求は、2xx 以外でも例外にせず状態コードを返すように頼む", async () => {
  const seen: unknown[] = [];
  const auth: AuthorizedClient = {
    request: async (opts) => {
      seen.push(opts.validateStatus(404));
      return { status: 404, data: { error: "not found" } };
    },
  };
  const res = await googleAuthRequest(auth)({ url: "https://run.googleapis.com/x", method: "GET" });
  assert.deepEqual([res.status, seen], [404, [true]]);
});
