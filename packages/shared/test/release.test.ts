import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { latestDecisions } from "../src/approvals.ts";
import type { FailedCondition } from "../src/models.ts";
import {
  beforeCondition, deployedSinceBefore, pairCondition, resultState,
  type AfterTarget, type BeforeDocs, type BeforeRun, type DecisionRowOf, type LatestDeployment,
} from "../src/release.ts";

const HOUR = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR;
const T0 = Date.parse("2026-03-01T00:00:00Z");
const ts = (ms: number) => Timestamp.fromMillis(ms);
const P = "a".repeat(40);
const A = "b".repeat(40);
const B = "c".repeat(40);
const A2 = "9".repeat(40);

// 「前」は T0 に撮り始め、T0 + 1h に集計済みになった
const releaseBefore = (o: Partial<BeforeRun> = {}): BeforeRun => ({
  kind: "release-before", env: "stg", siteIds: ["app1"], state: "finalized", startedAt: ts(T0), completedAt: ts(T0 + HOUR),
  stgVersionBefore: P, configHashes: { app1: "h1" }, imageDigest: "sha256:1", ...o,
});
const updateBefore = (o: Partial<BeforeRun> = {}): BeforeRun => releaseBefore({ kind: "update-before", env: "prod", stgVersionBefore: undefined, ...o });
const docs = (run: BeforeRun | undefined, failedShards: readonly string[] = []): BeforeDocs => ({ run, summary: { failedShards } });
const releaseAfter = (releaseId = A): AfterTarget => ({ kind: "release-after", siteId: "app1", env: "stg", configHash: "h1", imageDigest: "sha256:1", releaseId });
const updateAfter: AfterTarget = { kind: "update-after", siteId: "app1", env: "prod", configHash: "h1", imageDigest: "sha256:2" };
const deployment = (sha: string, at: number): LatestDeployment => ({ sha, recordedAt: ts(at) });
const soon = new Date(T0 + 2 * HOUR);

const failure = (r: Result.Result<void, FailedCondition>): FailedCondition | undefined => (Result.isFailure(r) ? r.error : undefined);
const pair = (after: AfterTarget, before: BeforeDocs, latest: LatestDeployment = undefined, now = soon) => failure(pairCondition(after, before, latest, now));

test("条件を満たす「前」と「後」は組になる", () => {
  assert.equal(pair(releaseAfter(), docs(releaseBefore())), undefined);
  assert.equal(pair(releaseAfter(), docs(releaseBefore({ state: "notified" }))), undefined);
  assert.equal(pair(updateAfter, docs(updateBefore())), undefined);
});

test("指定した「前」が無ければ not_found", () => {
  assert.equal(pair(releaseAfter(), { run: undefined, summary: undefined }), "not_found");
});

test("サイトか環境が違う「前」は site_env_mismatch", () => {
  assert.equal(pair(releaseAfter(), docs(releaseBefore({ siteIds: ["app2"] }))), "site_env_mismatch");
  assert.equal(pair(releaseAfter(), docs(releaseBefore({ siteIds: ["app1", "app2"] }))), "site_env_mismatch");
  assert.equal(pair(updateAfter, docs(updateBefore({ env: "stg" }))), "site_env_mismatch");
});

test("種類が対にならない「前」は kind_mismatch", () => {
  assert.equal(pair(releaseAfter(), docs(updateBefore({ env: "stg" }))), "kind_mismatch");
  assert.equal(pair(updateAfter, docs(releaseBefore({ env: "prod" }))), "kind_mismatch");
  assert.equal(pair(updateAfter, docs(updateBefore({ kind: "daily" }))), "kind_mismatch");
});

test("集計済みでない「前」は組にならない（失敗・拒否は before_failed、撮影中は not_finished）", () => {
  assert.equal(pair(releaseAfter(), docs(releaseBefore({ state: "failed" }))), "before_failed");
  assert.equal(pair(releaseAfter(), docs(releaseBefore({ state: "rejected" }))), "before_failed");
  // 撮影中の release-before は finalize が版をまだ写していないが、撮影中として案内する
  assert.equal(pair(releaseAfter(), docs(releaseBefore({ state: "active", completedAt: undefined, stgVersionBefore: undefined }))), "not_finished");
  assert.equal(pair(releaseAfter(), { run: releaseBefore({ state: "active", completedAt: undefined, stgVersionBefore: undefined }), summary: undefined }), "not_finished");
});

test("撮影に失敗したシャードがある「前」と、集計の無い「前」は failed_shards", () => {
  assert.equal(pair(releaseAfter(), docs(releaseBefore({ stgVersionBefore: undefined }), ["app1_stg"])), "failed_shards");
  assert.equal(pair(updateAfter, docs(updateBefore(), ["app1_prod"])), "failed_shards");
  assert.equal(pair(releaseAfter(), { run: releaseBefore(), summary: undefined }), "failed_shards");
});

test("集計済みでシャードの失敗も無いのに版の無い release-before は before_failed", () => {
  assert.equal(pair(releaseAfter(), docs(releaseBefore({ stgVersionBefore: undefined }))), "before_failed");
});

test("「前」は集計済みになってからちょうど 24 時間までは組になり、それを過ぎると expired", () => {
  assert.equal(pair(releaseAfter(), docs(releaseBefore()), undefined, new Date(T0 + 25 * HOUR)), undefined);
  assert.equal(pair(releaseAfter(), docs(releaseBefore()), undefined, new Date(T0 + 25 * HOUR + 1)), "expired");
  assert.equal(pair(updateAfter, docs(updateBefore()), undefined, new Date(T0 + 25 * HOUR + 1)), "expired");
  assert.equal(pair(releaseAfter(), docs(releaseBefore({ completedAt: undefined }))), "expired");
});

test("サイトの設定のハッシュが違う「前」は config_mismatch", () => {
  assert.equal(pair(releaseAfter(), docs(releaseBefore({ configHashes: { app1: "h0" } }))), "config_mismatch");
  assert.equal(pair(updateAfter, docs(updateBefore({ configHashes: {} }))), "config_mismatch");
});

test("イメージダイジェストが違うと、リリース前チェックでは digest_mismatch、更新前後チェックでは組になる", () => {
  assert.equal(pair(releaseAfter(), docs(releaseBefore({ imageDigest: "sha256:0" }))), "digest_mismatch");
  assert.equal(pair(updateAfter, docs(updateBefore({ imageDigest: "sha256:0" }))), undefined);
});

test("「前」を撮ったときの STG の版が「後」のリリース ID と同じなら same_version", () => {
  assert.equal(pair(releaseAfter(P), docs(releaseBefore())), "same_version");
});

test("P の「前」で A の「後」を撮った後に A を本番に記録すると、同じ P は B の「後」と組にならない", () => {
  const before = docs(releaseBefore());
  assert.equal(pair(releaseAfter(A), before), undefined);
  assert.equal(pair(releaseAfter(B), before, deployment(A, T0 + 3 * HOUR), new Date(T0 + 4 * HOUR)), "deployed_since_before");
});

test("本番に記録する前なら、同じ P を直した版 A2 の「後」にも使える", () => {
  const before = docs(releaseBefore());
  const previousRelease = deployment(P, T0 - HOUR);
  assert.equal(pair(releaseAfter(A), before, previousRelease), undefined);
  assert.equal(pair(releaseAfter(A2), before, previousRelease), undefined);
});

test("記録の版が「前」の版と同じなら、撮影の後の記録でも組になる", () => {
  assert.equal(pair(releaseAfter(A), docs(releaseBefore()), deployment(P, T0 + 3 * HOUR)), undefined);
});

test("「前」の撮影中（撮影の開始と同じミリ秒を含む）に別の版の記録が入ると、組にならない", () => {
  assert.equal(pair(releaseAfter(B), docs(releaseBefore()), deployment(A, T0 + HOUR / 2)), "deployed_since_before");
  assert.equal(pair(releaseAfter(B), docs(releaseBefore()), deployment(A, T0)), "deployed_since_before");
  assert.equal(pair(releaseAfter(B), docs(releaseBefore()), deployment(A, T0 - 1)), undefined);
});

test("更新前後チェックは本番デプロイの記録を見ない", () => {
  assert.equal(pair(updateAfter, docs(updateBefore()), deployment(A, T0 + HOUR / 2)), undefined);
});

test("組の条件は「前」がほかの「後」に使われたかを見ないので、同じ「前」を 2 つの「後」で使える", () => {
  const before = docs(updateBefore());
  assert.equal(pair(updateAfter, before), undefined);
  assert.equal(pair(updateAfter, before), undefined);
  assert.equal(pair(releaseAfter(A), docs(releaseBefore())), undefined);
  assert.equal(pair(releaseAfter(B), docs(releaseBefore())), undefined);
});

test("複数の条件に外れる「前」は、撮り直しが要る条件を SHA の入れ直しより先に返す", () => {
  assert.equal(pair(releaseAfter(P), docs(releaseBefore()), undefined, new Date(T0 + 26 * HOUR)), "expired");
  assert.equal(pair(releaseAfter(P), docs(releaseBefore()), deployment(A, T0 + 3 * HOUR)), "deployed_since_before");
  assert.equal(pair(releaseAfter(P), docs(releaseBefore({ imageDigest: "sha256:0" }))), "digest_mismatch");
});

test("「前」が条件に 1 つずつ合っていくと、外れた条件が確かめる順に変わる", () => {
  const steps: readonly (readonly [Partial<BeforeRun>, FailedCondition | undefined, (readonly string[])?])[] = [
    [{ siteIds: ["app2"], kind: "update-before", state: "failed", completedAt: ts(T0 - DAY_MS), configHashes: {}, imageDigest: "x", stgVersionBefore: undefined }, "site_env_mismatch", ["app1_stg"]],
    [{ kind: "update-before", state: "failed", completedAt: ts(T0 - DAY_MS), configHashes: {}, imageDigest: "x", stgVersionBefore: undefined }, "kind_mismatch", ["app1_stg"]],
    [{ state: "failed", completedAt: ts(T0 - DAY_MS), configHashes: {}, imageDigest: "x", stgVersionBefore: undefined }, "before_failed", ["app1_stg"]],
    [{ completedAt: ts(T0 - DAY_MS), configHashes: {}, imageDigest: "x", stgVersionBefore: undefined }, "failed_shards", ["app1_stg"]],
    [{ completedAt: ts(T0 - DAY_MS), configHashes: {}, imageDigest: "x", stgVersionBefore: undefined }, "before_failed"],
    [{ completedAt: ts(T0 - DAY_MS), configHashes: {}, imageDigest: "x", stgVersionBefore: B }, "expired"],
    [{ configHashes: {}, imageDigest: "x", stgVersionBefore: B }, "config_mismatch"],
    [{ imageDigest: "x", stgVersionBefore: B }, "digest_mismatch"],
    [{ stgVersionBefore: B }, "deployed_since_before"],
    [{ stgVersionBefore: B, startedAt: ts(T0 + 4 * HOUR) }, "same_version"],
    [{ startedAt: ts(T0 + 4 * HOUR) }, undefined],
  ];
  for (const [o, expected, failedShards] of steps) {
    assert.equal(pair(releaseAfter(B), docs(releaseBefore(o), failedShards), deployment(A, T0 + 3 * HOUR)), expected, JSON.stringify(o));
  }
});

test("beforeCondition はリリース ID に関わる same_version を見ない", () => {
  const { releaseId: _, ...after } = releaseAfter(P) as Extract<AfterTarget, { kind: "release-after" }>;
  assert.ok(Result.isSuccess(beforeCondition(after, docs(releaseBefore()), undefined, soon)));
  assert.equal(failure(beforeCondition(after, docs(releaseBefore()), deployment(A, T0 + 3 * HOUR), soon)), "deployed_since_before");
});

test("deployedSinceBefore は、撮影の開始以後に「前」と違う版の記録があるときだけ真で、版の無い「前」は撮影の開始以後の記録があれば真", () => {
  const before = { startedAt: ts(T0), stgVersionBefore: P };
  assert.equal(deployedSinceBefore(before, undefined), false);
  assert.equal(deployedSinceBefore(before, deployment(A, T0 - 1)), false);
  assert.equal(deployedSinceBefore(before, deployment(P, T0 + 1)), false);
  assert.equal(deployedSinceBefore(before, deployment(A, T0)), true);
  assert.equal(deployedSinceBefore({ startedAt: ts(T0) }, deployment(A, T0)), true);
});

const row = (auditId: string, scope: DecisionRowOf["scope"], decision: DecisionRowOf["decision"], at: number, resultId?: string): DecisionRowOf =>
  ({ auditId, scope, decision, at: ts(at), ...(resultId === undefined ? {} : { resultId }) });

test("見た目の結果は、最新の判断が承認なら判断済み、差し戻しなら差し戻し、判断が無いか確認不要なら未判断", () => {
  const latest = latestDecisions([
    row("1", "visual", "reject", T0, "r1"), row("2", "visual", "approve", T0 + 1, "r1"),
    row("3", "visual", "approve", T0, "r2"), row("4", "visual", "reject", T0 + 1, "r2"),
    row("5", "visual", "waive", T0, "r3"),
  ]);
  assert.equal(resultState(latest, "visual", "r1"), "settled");
  assert.equal(resultState(latest, "visual", "r2"), "rejected");
  assert.equal(resultState(latest, "visual", "r3"), "undecided");
  assert.equal(resultState(latest, "visual", "r4"), "undecided");
});

test("注意ありは承認か確認不要で判断済み、確認できなかったページは確認不要だけで判断済み", () => {
  const latest = latestDecisions([
    row("1", "health", "approve", T0, "r1"), row("2", "health", "waive", T0, "r2"), row("3", "health", "reject", T0, "r3"),
    row("4", "unconfirmed", "waive", T0, "r1"), row("5", "unconfirmed", "approve", T0, "r2"), row("6", "unconfirmed", "reject", T0, "r3"),
  ]);
  assert.deepEqual(["r1", "r2", "r3", "r4"].map((id) => resultState(latest, "health", id)), ["settled", "settled", "rejected", "undecided"]);
  assert.deepEqual(["r1", "r2", "r3", "r4"].map((id) => resultState(latest, "unconfirmed", id)), ["settled", "undecided", "undecided", "undecided"]);
});

test("ある対象の判断は、同じ結果の別の対象の状態を変えない", () => {
  const latest = latestDecisions([row("1", "visual", "approve", T0, "r1"), row("2", "health", "reject", T0 + 1, "r1"), row("3", "unconfirmed", "waive", T0, "r2")]);
  assert.equal(resultState(latest, "visual", "r1"), "settled");
  assert.equal(resultState(latest, "health", "r1"), "rejected");
  assert.equal(resultState(latest, "health", "r2"), "undecided");
});
