import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { parseSite, type SiteState } from "../src/config.ts";
import { checkWorkflowLiveness, executionArgs, executionDone, resolveTargets, runDocSchema, shortExecutionName, workflowLiveness, type JobExecution, type RunDoc, type WorkflowsApi } from "../src/store.ts";

const DAY = 24 * 60 * 60 * 1000;
const startedAt = new Date("2026-01-01T00:00:00Z");
const after = (ms: number) => new Date(startedAt.getTime() + ms);

test("SUCCEEDED・FAILED・CANCELLED は、終わったとみなす", () => {
  for (const state of ["SUCCEEDED", "FAILED", "CANCELLED"] as const) {
    assert.deepEqual(workflowLiveness({ kind: "state", state }, startedAt, after(1000), false), { kind: "ended", state });
  }
});

test("ACTIVE・QUEUED は、動作中とみなす", () => {
  for (const state of ["ACTIVE", "QUEUED"]) assert.deepEqual(workflowLiveness({ kind: "state", state }, startedAt, after(1000), false), { kind: "live" });
});

test("UNAVAILABLE・未知の状態・呼び出しの失敗は、確かめられないとする", () => {
  for (const state of ["UNAVAILABLE", "STATE_UNSPECIFIED", "PAUSED"]) {
    assert.equal(workflowLiveness({ kind: "state", state }, startedAt, after(1000), false).kind, "unknown");
  }
  assert.equal(workflowLiveness({ kind: "error", message: "deadline exceeded" }, startedAt, after(1000), true).kind, "unknown");
});

test("NOT_FOUND は、run の開始から 90 日を過ぎていれば終わったとみなし、90 日以内は確かめられないとする", () => {
  assert.equal(workflowLiveness({ kind: "not_found" }, startedAt, after(90 * DAY), false).kind, "unknown");
  assert.deepEqual(workflowLiveness({ kind: "not_found" }, startedAt, after(90 * DAY + 1), false), { kind: "ended", state: "NOT_FOUND" });
});

test("運用チームが明示したときは、90 日以内の NOT_FOUND も終わったとみなす", () => {
  assert.deepEqual(workflowLiveness({ kind: "not_found" }, startedAt, after(1000), true), { kind: "ended", state: "NOT_FOUND" });
});

test("Workflows API の呼び出しが例外になると、確かめられないとする", async () => {
  const failing: WorkflowsApi = { executionState: () => Promise.reject(new Error("permission denied")) };
  assert.deepEqual(await checkWorkflowLiveness(failing, "e1", startedAt, after(1000), false), { kind: "unknown", reason: "permission denied" });
  const active: WorkflowsApi = { executionState: () => Promise.resolve({ kind: "state", state: "ACTIVE" }) };
  assert.deepEqual(await checkWorkflowLiveness(active, "e1", startedAt, after(1000), false), { kind: "live" });
});

test("実行名は、完全なリソース名でも短い名前でも、同じ短い名前になる", () => {
  assert.equal(shortExecutionName("projects/p/locations/asia-northeast1/jobs/vg-cap-s1/executions/vg-cap-s1-abc12"), "vg-cap-s1-abc12");
  assert.equal(shortExecutionName("vg-cap-s1-abc12"), "vg-cap-s1-abc12");
});

const execution = (e: Partial<JobExecution>): JobExecution => ({ name: "vg-cap-s1-abc12", createTime: "2026-01-01T00:00:00Z", ...e });

test("Cloud Run の実行は、completionTime があるか Completed の条件が成功・失敗を示せば終わっている", () => {
  assert.equal(executionDone(execution({ completionTime: "2026-01-01T01:00:00Z" })), true);
  assert.equal(executionDone(execution({ conditions: [{ type: "Completed", state: "CONDITION_SUCCEEDED" }] })), true);
  assert.equal(executionDone(execution({ conditions: [{ type: "Completed", state: "CONDITION_FAILED", executionReason: "CANCELLED" }] })), true);
});

test("Cloud Run の実行は、Completed が途中の状態か、条件が無ければ終わっていない", () => {
  assert.equal(executionDone(execution({})), false);
  assert.equal(executionDone(execution({ conditions: [{ type: "Completed", state: "CONDITION_RECONCILING" }] })), false);
  assert.equal(executionDone(execution({ conditions: [{ type: "Completed", state: "CONDITION_PENDING" }] })), false);
  assert.equal(executionDone(execution({ conditions: [{ type: "Completed" }] })), false);
  assert.equal(executionDone(execution({ conditions: [{ type: "ResourcesAvailable", state: "CONDITION_SUCCEEDED" }] })), false);
});

test("Cloud Run の実行は、取り消しの途中（CANCELLING）なら Completed が失敗を示していても終わっていない", () => {
  assert.equal(executionDone(execution({ conditions: [{ type: "Completed", state: "CONDITION_FAILED", executionReason: "CANCELLING" }] })), false);
  assert.equal(executionDone(execution({ completionTime: "2026-01-01T01:00:00Z", conditions: [{ type: "Completed", state: "CONDITION_FAILED", executionReason: "CANCELLING" }] })), false);
  // どの条件に付いた CANCELLING でも、取り消しの途中として扱う
  assert.equal(executionDone(execution({ completionTime: "2026-01-01T01:00:00Z", conditions: [{ type: "Completed", state: "CONDITION_FAILED" }, { type: "Started", executionReason: "CANCELLING" }] })), false);
});

test("実行の引数は、最初のコンテナの args から読み、無ければ undefined", () => {
  assert.deepEqual(executionArgs(execution({ template: { containers: [{ args: ["capture", "daily-20260101-1"] }] } })), ["capture", "daily-20260101-1"]);
  assert.equal(executionArgs(execution({ template: { containers: [{}] } })), undefined);
  assert.equal(executionArgs(execution({})), undefined);
});

const siteIn = (id: string, slot: string, state: SiteState) =>
  Result.unwrap(parseSite({ id, slot, state, name: id, kind: "wordpress", dataClass: "public", environments: { prod: { baseUrl: `https://${id}.example.com` } } }));
const STATES = [siteIn("fresh", "s01", "onboarding"), siteIn("corp", "s02", "active"), siteIn("rest", "s03", "paused")];

test("毎日の見守りは active のサイトだけを撮り、1 つも無ければ拒否する", () => {
  const daily = { kind: "daily", env: "prod" } as const;
  const got = resolveTargets(daily, STATES);
  assert.deepEqual(got.kind === "ok" ? got.sites.map((s) => s.id) : got, ["corp"]);
  assert.deepEqual(resolveTargets(daily, STATES.filter((s) => s.state !== "active")), { kind: "rejected", reason: "unknown_target" });
});

test("サイトを指した run は、onboarding でも paused でも撮る", () => {
  for (const siteId of ["fresh", "rest"]) for (const kind of ["daily", "update-before"] as const) assert.equal(resolveTargets({ kind, env: "prod", siteId }, STATES).kind, "ok", `${siteId} ${kind}`);
});

test("run の文書は、Timestamp と、保存したサイト設定をそのまま読み戻せ、知らない欄があっても読める", () => {
  const site = parseSite({ id: "s1", slot: "s01", name: "サンプル", kind: "wordpress", dataClass: "public", environments: { prod: { baseUrl: "https://www.example.co.jp" } } });
  assert.ok(Result.isSuccess(site));
  const doc = {
    kind: "daily", env: "prod", siteIds: ["s1"], shards: ["s1_prod"], workflowExecution: "e1", imageDigest: "sha256:0", configHashes: { s1: "h" },
    configSnapshot: { s1: site.value }, baselineUrlCount: { s1: 0 }, baselineUrlHash: { s1: "h" }, fixedTime: "2026-01-01T12:00:00+09:00",
    startedAt: Timestamp.fromDate(startedAt), triggeredBy: "system:scheduler", state: "active", acceptShrink: false, addedLater: 1,
  };
  const parsed: RunDoc = runDocSchema.parse(doc);
  assert.deepEqual(parsed.configSnapshot, { s1: site.value });
  assert.equal(parsed.startedAt.toMillis(), startedAt.getTime());
  assert.throws(() => runDocSchema.parse({ ...doc, state: "unknown" }));
  assert.throws(() => runDocSchema.parse({ ...doc, slots: { s1: "../s02" } }), "枠はジョブ名とパスの組み立てに使う");
});

test("「後」の run の文書は、比較元の「前」の beforeRunId を読める", () => {
  const doc = {
    kind: "update-after", env: "prod", siteIds: ["s1"], shards: ["s1_prod"], workflowExecution: "e1", imageDigest: "sha256:0", configHashes: { s1: "h" },
    configSnapshot: {}, baselineUrlCount: { s1: 0 }, baselineUrlHash: { s1: "h" }, fixedTime: "2026-01-01T12:00:00+09:00",
    startedAt: Timestamp.fromDate(startedAt), triggeredBy: "a@example.com", state: "active", beforeRunId: "ui-s1-update-before-0",
  };
  assert.equal(runDocSchema.parse(doc).beforeRunId, "ui-s1-update-before-0");
  assert.throws(() => runDocSchema.parse({ ...doc, beforeRunId: 1 }));
});
