import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { latestDecisions } from "../src/approvals.ts";
import type { FailedCondition, UnconfirmedReason } from "../src/models.ts";
import type { RunDoc } from "../src/store.ts";
import {
  beforeCondition, deployedSinceBefore, pairCondition, releaseStatus, resultState, retakeOffer,
  type AfterTarget, type BeforeDocs, type BeforeRun, type DecisionRowOf, type LatestDeployment, type ReleaseApproval, type ReleaseRun, type ReleaseStatus, type ReleaseSummary, type RetakeAfter, type SiteConfigNow,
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
  assert.equal(pair(releaseAfter(), docs(releaseBefore({ siteIds: [] }))), "site_env_mismatch");
  assert.equal(pair(updateAfter, docs(updateBefore({ env: "stg" }))), "site_env_mismatch");
  assert.equal(pair(updateAfter, docs(updateBefore({ siteIds: ["app2"] }))), "site_env_mismatch");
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
  // ミリ秒未満の端数は切り捨てて比べる
  const subMs = releaseBefore({ completedAt: new Timestamp(Math.floor((T0 + HOUR) / 1000), 999_999) });
  assert.equal(pair(releaseAfter(), docs(subMs), undefined, new Date(T0 + 25 * HOUR)), undefined);
  assert.equal(pair(releaseAfter(), docs(subMs), undefined, new Date(T0 + 25 * HOUR + 1)), "expired");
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
  // 同じミリ秒の中で撮影の開始より前の記録も、撮影中とみなす
  const startedMidMs = releaseBefore({ startedAt: new Timestamp(T0 / 1000, 900_000) });
  assert.equal(pair(releaseAfter(B), docs(startedMidMs), { sha: A, recordedAt: new Timestamp(T0 / 1000, 100_000) }), "deployed_since_before");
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

test("最新の判断が読めない（decision が無い）結果は、前に承認や確認不要があっても判断済みにしない", () => {
  const unreadable = (auditId: string, scope: DecisionRowOf["scope"], resultId: string): DecisionRowOf => ({ auditId, scope, at: ts(T0 + 1), resultId });
  const latest = latestDecisions([
    row("1", "visual", "approve", T0, "r1"), unreadable("2", "visual", "r1"),
    row("3", "health", "waive", T0, "r1"), unreadable("4", "health", "r1"),
    row("5", "unconfirmed", "waive", T0, "r1"), unreadable("6", "unconfirmed", "r1"),
  ]);
  assert.deepEqual((["visual", "health", "unconfirmed"] as const).map((scope) => resultState(latest, scope, "r1")), ["undecided", "undecided", "undecided"]);
});

test("ある対象の判断は、同じ結果の別の対象の状態を変えない", () => {
  const latest = latestDecisions([row("1", "visual", "approve", T0, "r1"), row("2", "health", "reject", T0 + 1, "r1"), row("3", "unconfirmed", "waive", T0, "r2")]);
  assert.equal(resultState(latest, "visual", "r1"), "settled");
  assert.equal(resultState(latest, "health", "r1"), "rejected");
  assert.equal(resultState(latest, "health", "r2"), "undecided");
});

// ---- releaseStatus ----

const DAY = 24 * HOUR;
const CUT = T0 + 10 * DAY;
const NOW = new Date(CUT + 10 * DAY);
const C = "d".repeat(40);
const D = "e".repeat(40);
const OLD = "f".repeat(40);

type Fixture = Readonly<{ id: string; run: ReleaseRun; summary?: ReleaseSummary; approvals?: readonly ReleaseApproval[] }>;
type Needs = Readonly<{ unchanged?: number; visual?: readonly string[]; health?: readonly string[]; unconfirmed?: readonly string[]; failedShards?: readonly string[]; expiresAt?: number | null }>;

const counts = (unchanged: number) => ({ captured: 0, unchanged, changed: 0, new: 0, missing: 0, unconfirmed: 0, carried: 0, attention: 0 });
const summaryOf = (n: Needs = {}): ReleaseSummary => ({
  perSite: { app1: counts(n.unchanged ?? 1) },
  needsDecision: { visual: n.visual ?? [], health: n.health ?? [], unconfirmed: n.unconfirmed ?? [] },
  imagesExpireAt: n.expiresAt === null ? {} : { app1: ts(n.expiresAt ?? CUT + 30 * DAY) },
  failedShards: n.failedShards ?? [],
});
/** 集計済みの「後」。startedAt は completedAt の 1 時間前 */
const done = (id: string, releaseId: string, completedAt: number, n?: Needs, approvals: readonly ReleaseApproval[] = []): Fixture => ({
  id, run: { kind: "release-after", siteIds: ["app1"], releaseId, state: "notified", startedAt: ts(completedAt - HOUR), completedAt: ts(completedAt) }, summary: summaryOf(n), approvals,
});
const withRun = (f: Fixture, o: Partial<ReleaseRun>): Fixture => ({ ...f, run: { ...f.run, ...o } });
let seq = 0;
const decide = (runId: string, scope: ReleaseApproval["scope"], decision: ReleaseApproval["decision"], resultId?: string, at = CUT + DAY): ReleaseApproval =>
  ({ ...row(`a${String(seq++).padStart(4, "0")}`, scope, decision, at, resultId), runId });

const judge = (fixtures: readonly Fixture[], o: Readonly<{ sha?: string; now?: Date; guard?: boolean }> = {}) =>
  releaseStatus("app1", o.sha ?? C, {
    deploymentGuard: o.guard === false ? undefined : { latestDeploymentId: "dep1" },
    deployments: new Map([["dep1", { recordedAt: ts(CUT) }]]),
    runs: new Map(fixtures.map((f) => [f.id, f.run])),
    runSummaries: new Map(fixtures.flatMap((f) => (f.summary === undefined ? [] : [[f.id, f.summary] as const]))),
    approvals: fixtures.flatMap((f) => f.approvals ?? []),
  }, o.now ?? NOW);
const reasons = (s: ReleaseStatus): readonly string[] => s.blockers.map((b) => ("runId" in b ? `${b.reason}:${b.runId}` : b.reason));

/** 今回の SHA（C）の、区切りの後に完了した「後」 */
const okC = done("c", C, CUT + DAY);

test("全てのチェックが完了していれば未完了の一覧は空で、判定に使った最新の記録の ID を返す", () => {
  assert.deepEqual(judge([okC]), { deploymentId: "dep1", blockers: [] });
});

test("本番デプロイの記録が無ければ「記録がありません」だけを返す", () => {
  assert.deepEqual(judge([okC], { guard: false }), { deploymentId: undefined, blockers: [{ reason: "no_deployment" }] });
});

test("記録の指す文書が無ければ例外にする", () => {
  assert.throws(() => releaseStatus("app1", C, { deploymentGuard: { latestDeploymentId: "gone" }, deployments: new Map(), runs: new Map(), runSummaries: new Map(), approvals: [] }, NOW), /deployments\/gone/);
});

test("区切りは、渡された記録のうち deploymentGuards が指す記録の recordedAt にする", () => {
  const pending = done("p", OLD, CUT + DAY, { visual: ["v1"] });
  const s = releaseStatus("app1", C, {
    deploymentGuard: { latestDeploymentId: "dep1" },
    deployments: new Map([["dep2", { recordedAt: ts(CUT + 5 * DAY) }], ["dep1", { recordedAt: ts(CUT) }]]),
    runs: new Map([[okC.id, okC.run], [pending.id, pending.run]]),
    runSummaries: new Map([[okC.id, okC.summary!], [pending.id, pending.summary!]]),
    approvals: [],
  }, NOW);
  assert.deepEqual(reasons(s), ["pending_approval:p"]);
});

test("今回の SHA の「後」が無ければ no_check", () => {
  assert.deepEqual(reasons(judge([done("x", D, CUT + DAY)])), ["no_check"]);
  assert.deepEqual(reasons(judge([])), ["no_check"]);
});

test("拒否の「後」は判定の対象に入らない（今回の SHA の拒否だけなら no_check、区切りの後の拒否は完了を妨げない）", () => {
  const rejectedC = withRun(done("r", C, CUT + 2 * DAY, { visual: ["v1"] }), { state: "rejected" });
  assert.deepEqual(reasons(judge([rejectedC])), ["no_check"]);
  assert.deepEqual(reasons(judge([okC, withRun(done("r2", D, CUT + 2 * DAY, { visual: ["v1"] }), { state: "rejected" })])), []);
});

test("区切りの前に始まり後に終わった未承認の「後」は対象に入り、承認待ちになる", () => {
  const straddle = withRun(done("s", OLD, CUT + HOUR, { visual: ["v1"] }), { startedAt: ts(CUT - HOUR) });
  assert.deepEqual(judge([okC, straddle]).blockers, [{ reason: "pending_approval", runId: "s", resultIds: ["v1"] }]);
});

test("区切りと同じミリ秒に完了した「後」も対象に入る", () => {
  assert.deepEqual(reasons(judge([okC, done("e", OLD, CUT, { visual: ["v1"] })])), ["pending_approval:e"]);
});

test("前回の本番デプロイより前に完了したチェックは条件 4 で見ない", () => {
  assert.deepEqual(reasons(judge([okC, done("old", OLD, CUT - 1, { visual: ["v1"] })])), []);
});

test("集計済みの「後」は completedAt、失敗の「後」は startedAt で区切りと比べる", () => {
  const failedAfterCut = withRun(done("f1", OLD, CUT + 2 * DAY), { state: "failed", startedAt: ts(CUT + 1) });
  const failedBeforeCut = withRun(done("f2", OLD, CUT + 2 * DAY), { state: "failed", startedAt: ts(CUT - 1) });
  const failedAtCut = withRun(done("f3", OLD, CUT + 2 * DAY), { state: "failed", startedAt: ts(CUT) });
  assert.deepEqual(reasons(judge([okC, failedAfterCut, failedBeforeCut, failedAtCut])), ["failed:f3", "failed:f1"]);
});

test("失敗の「後」は実行ごとの確認不要で完了になる", () => {
  const f = withRun(done("f", OLD, CUT + 2 * DAY, {}, [decide("f", "run", "waive")]), { state: "failed", startedAt: ts(CUT + 1) });
  assert.deepEqual(reasons(judge([okC, f])), []);
});

test("撮影中の「後」は、startedAt が区切りより前でも、実行ごとの確認不要の記録があっても未完了", () => {
  const active = withRun(done("act", OLD, CUT + 2 * DAY, {}, [decide("act", "run", "waive")]), { state: "active", startedAt: ts(CUT - DAY), completedAt: undefined });
  assert.deepEqual(reasons(judge([okC, active])), ["capturing:act"]);
});

test("撮影に失敗したシャードのある「後」と、集計が無い・completedAt が無い集計済みの「後」は failed", () => {
  const shards = done("sh", OLD, CUT + DAY, { failedShards: ["app1_stg"] });
  const noSummary: Fixture = { ...done("ns", OLD, CUT + 2 * DAY), summary: undefined };
  const noCompleted = withRun(done("nc", OLD, CUT + 3 * DAY), { startedAt: ts(CUT - DAY), completedAt: undefined });
  assert.deepEqual(reasons(judge([okC, shards, noSummary, noCompleted])), ["failed:nc", "failed:sh", "failed:ns"]);
});

test("A→B→C: A に承認待ち、B に差し戻しが残ると未完了で、B に「C で修正済み」の確認不要を付けると B は完了", () => {
  const a = done("a", OLD, CUT + DAY, { visual: ["va"] });
  const b = done("b", D, CUT + 2 * DAY, { visual: ["vb"] }, [decide("b", "visual", "reject", "vb")]);
  const c = done("c", C, CUT + 3 * DAY);
  assert.deepEqual(judge([a, b, c]).blockers, [
    { reason: "pending_approval", runId: "a", resultIds: ["va"] },
    { reason: "rejected_remaining", runId: "b", resultIds: ["vb"] },
  ]);
  const bFixed = { ...b, approvals: [...(b.approvals ?? []), decide("b", "run", "waive", undefined, CUT + 4 * DAY)] };
  const aApproved = { ...a, approvals: [decide("a", "visual", "approve", "va")] };
  assert.deepEqual(reasons(judge([aApproved, bFixed, c])), []);
});

test("確認できなかったページに確認不要の理由が無いと unconfirmed、注意ありに承認も確認不要も無いと attention", () => {
  const u = done("u", OLD, CUT + DAY, { unconfirmed: ["u1", "u2", "u3"], health: ["h1"] }, [decide("u", "unconfirmed", "waive", "u2")]);
  assert.deepEqual(judge([okC, u]).blockers, [
    { reason: "unconfirmed", runId: "u", resultIds: ["u1", "u3"] },
    { reason: "attention", runId: "u", resultIds: ["h1"] },
  ]);
});

test("同じ結果が注意ありと確認できなかったページの両方にあるとき、片方の確認不要は他方を満たさない", () => {
  const onlyUnconfirmed = done("x", OLD, CUT + DAY, { unconfirmed: ["r1"], health: ["r1"] }, [decide("x", "unconfirmed", "waive", "r1")]);
  assert.deepEqual(reasons(judge([okC, onlyUnconfirmed])), ["attention:x"]);
  const onlyHealth = done("y", OLD, CUT + DAY, { unconfirmed: ["r1"], health: ["r1"] }, [decide("y", "health", "waive", "r1")]);
  assert.deepEqual(reasons(judge([okC, onlyHealth])), ["unconfirmed:y"]);
});

test("見た目の承認の後に注意ありの差し戻しがあっても、見た目の承認は消えない", () => {
  const v = done("v", OLD, CUT + DAY, { visual: ["r1"], health: ["r1"] }, [decide("v", "visual", "approve", "r1", CUT + DAY), decide("v", "health", "reject", "r1", CUT + 2 * DAY)]);
  assert.deepEqual(reasons(judge([okC, v])), ["attention:v"]);
});

test("今回の SHA の「後」が区切りより前に完了していても条件 3 を満たす（C と D をチェックし、本番に C を出した後に D を出す）", () => {
  assert.deepEqual(reasons(judge([done("c", C, CUT - DAY), done("d", D, CUT - HOUR)], { sha: D })), []);
});

test("同じ SHA の「後」が 2 つあり片方に差し戻しが残ると、その方が区切りの後なら未完了、前なら完了", () => {
  const ok = done("ok", C, CUT + DAY);
  const rejectedLater = done("rj", C, CUT + 2 * DAY, { visual: ["v1"] }, [decide("rj", "visual", "reject", "v1")]);
  assert.deepEqual(reasons(judge([ok, rejectedLater])), ["rejected_remaining:rj"]);
  const rejectedEarlier = done("rj", C, CUT - DAY, { visual: ["v1"] }, [decide("rj", "visual", "reject", "v1", CUT - HOUR)]);
  assert.deepEqual(reasons(judge([ok, rejectedEarlier])), []);
});

test("撮り直した古い「後」は、実行ごとの確認不要を付けると完了になる", () => {
  const old = done("old", C, CUT + DAY, { unconfirmed: ["u1"] }, [decide("old", "run", "waive")]);
  assert.deepEqual(reasons(judge([old, done("new", C, CUT + 2 * DAY)])), []);
});

test("今回の SHA の「後」が実行ごとの確認不要で完了したものしか無ければ no_verified_check（シャード失敗・期限切れのどちらでも）", () => {
  const shardFailed = done("s", C, CUT + DAY, { failedShards: ["app1_stg"] }, [decide("s", "run", "waive")]);
  const expired = done("e", C, CUT + DAY, { visual: ["v1"], expiresAt: CUT + 2 * DAY }, [decide("e", "run", "waive")]);
  assert.deepEqual(reasons(judge([shardFailed])), ["no_verified_check"]);
  assert.deepEqual(reasons(judge([expired])), ["no_verified_check"]);
});

test("判断を全て終えた後に実行ごとの確認不要を付けた「後」は、確認不要を見なくても完了なので条件 3 に数える", () => {
  const approvedAndWaived = done("w", C, CUT + DAY, { visual: ["v1"] }, [decide("w", "visual", "approve", "v1"), decide("w", "run", "waive")]);
  assert.deepEqual(reasons(judge([approvedAndWaived])), []);
});

test("今回の SHA の「後」が全ページ確認できなかったもので、ページごとの確認不要だけで完了していれば no_verified_check", () => {
  const allUnconfirmed = done("u", C, CUT + DAY, { unchanged: 0, unconfirmed: ["u1"] }, [decide("u", "unconfirmed", "waive", "u1")]);
  assert.deepEqual(reasons(judge([allUnconfirmed])), ["no_verified_check"]);
});

test("比べたページの異常なしは、判定するサイトの件数だけを数える", () => {
  const otherSiteOnly: Fixture = { ...done("o", C, CUT + DAY), summary: { ...summaryOf(), perSite: { app2: counts(5) } } };
  assert.deepEqual(reasons(judge([otherSiteOnly])), ["no_verified_check"]);
});

test("比べたページは、異常なしが 0 件でも見た目の結果を全て承認していれば 1 件以上ある", () => {
  const approved = done("c", C, CUT + DAY, { unchanged: 0, visual: ["v1"] }, [decide("c", "visual", "approve", "v1")]);
  assert.deepEqual(reasons(judge([approved])), []);
});

test("今回の SHA の「後」が撮影中か承認待ちなら、no_verified_check ではなくその理由を出す", () => {
  const active = withRun(done("act", C, CUT + DAY), { state: "active", completedAt: undefined });
  assert.deepEqual(reasons(judge([active])), ["capturing:act"]);
  assert.deepEqual(reasons(judge([done("p", C, CUT - DAY, { visual: ["v1"] })])), ["pending_approval:p"]);
});

test("今回の SHA の「後」が失敗だけなら、no_verified_check と failed の両方を出す", () => {
  const failed = withRun(done("f", C, CUT + DAY), { state: "failed", startedAt: ts(CUT + 1) });
  assert.deepEqual(reasons(judge([failed])), ["no_verified_check", "failed:f"]);
});

test("今回の SHA の「後」が、異常なしが 0 件でも見た目の判断を残していれば、no_verified_check ではなく承認待ちを出す", () => {
  assert.deepEqual(reasons(judge([done("p", C, CUT + DAY, { unchanged: 0, visual: ["v1"] })])), ["pending_approval:p"]);
});

test("実行ごとの確認不要を付けた今回の SHA の「後」でも、判断を足せば条件 3 を満たすなら、撮り直しではなくその判断を案内する", () => {
  const w = done("w", C, CUT + DAY, { unchanged: 0, visual: ["v1"] }, [decide("w", "run", "waive")]);
  assert.deepEqual(reasons(judge([w])), ["pending_approval:w"]);
  assert.deepEqual(reasons(judge([{ ...w, approvals: [...(w.approvals ?? []), decide("w", "visual", "approve", "v1", CUT + 2 * DAY)] }])), []);
  // 今回の SHA でない「後」は、確認不要で完了のまま理由を並べない
  assert.deepEqual(reasons(judge([w, { ...w, id: "w2", run: { ...w.run, releaseId: OLD }, approvals: [decide("w2", "run", "waive")] }])), ["pending_approval:w"]);
});

test("今回の SHA の「後」に見た目の差し戻しが残るなら、承認に覆すことは案内せず no_verified_check を出す", () => {
  const rejected = done("c1", C, CUT + DAY, { visual: ["v1"] }, [decide("c1", "visual", "reject", "v1")]);
  assert.deepEqual(reasons(judge([rejected])), ["no_verified_check", "rejected_remaining:c1"]);
  const waived = { ...rejected, approvals: [...(rejected.approvals ?? []), decide("c1", "run", "waive", undefined, CUT + 2 * DAY)] };
  assert.deepEqual(reasons(judge([waived])), ["no_verified_check"]);
});

test("差し戻しの残る今回の SHA の「後」があっても、確認不要で片付けた別の「後」が承認で条件 3 を満たすなら、その承認を案内する", () => {
  const c1 = done("c1", C, CUT + DAY, { unchanged: 0, visual: ["v1"] }, [decide("c1", "run", "waive")]);
  const c2 = done("c2", C, CUT + 2 * DAY, { visual: ["v2"] }, [decide("c2", "visual", "reject", "v2")]);
  assert.deepEqual(reasons(judge([c1, c2])), ["pending_approval:c1", "rejected_remaining:c2"]);
});

test("確認不要の無い今回の SHA の「後」（撮り直し）が条件 3 を満たしうるなら、確認不要で片付けた「後」の理由は並べない", () => {
  const c1 = done("c1", C, CUT + DAY, { unchanged: 0, visual: ["v1"] }, [decide("c1", "run", "waive")]);
  const retakeActive = withRun(done("c2", C, CUT + 2 * DAY), { state: "active", completedAt: undefined });
  const retakePending = done("c2", C, CUT + 2 * DAY, { visual: ["v2"] });
  assert.deepEqual(reasons(judge([c1, retakeActive])), ["capturing:c2"]);
  assert.deepEqual(reasons(judge([c1, retakePending])), ["pending_approval:c2"]);
});

test("今回の SHA の「後」が比べるページを持たなければ、確認できなかったページの判断を終える前から no_verified_check を出す", () => {
  const allUnconfirmed = done("u", C, CUT + DAY, { unchanged: 0, unconfirmed: ["u1", "u2"] });
  assert.deepEqual(reasons(judge([allUnconfirmed])), ["no_verified_check", "unconfirmed:u"]);
});

test("実行ごとの確認不要は最新の判断で見るので、後に読めない判断がある「後」は確認不要で完了にならない", () => {
  const f = withRun(done("f", OLD, CUT + 2 * DAY), { state: "failed", startedAt: ts(CUT + 1) });
  const unreadable = { auditId: "z9999", scope: "run" as const, at: ts(CUT + 3 * DAY), runId: "f" };
  assert.deepEqual(reasons(judge([okC, { ...f, approvals: [decide("f", "run", "waive"), unreadable] }])), ["failed:f"]);
});

test("渡された run に無い runId の判断は無視する", () => {
  const stray = { ...okC, approvals: [decide("nope", "run", "waive"), decide("nope", "visual", "reject", "v1")] };
  assert.deepEqual(reasons(judge([stray])), []);
});

test("サイト id が Object.prototype の名前でも、画像の期限と異常なしの件数をそのサイトの値だけから読む", () => {
  const run: ReleaseRun = { kind: "release-after", siteIds: ["constructor"], releaseId: C, state: "notified", startedAt: ts(CUT), completedAt: ts(CUT + DAY) };
  const summary: ReleaseSummary = { perSite: {}, needsDecision: { visual: ["v1"], health: [], unconfirmed: [] }, imagesExpireAt: {}, failedShards: [] };
  const s = releaseStatus("constructor", C, {
    deploymentGuard: { latestDeploymentId: "dep1" }, deployments: new Map([["dep1", { recordedAt: ts(CUT) }]]),
    runs: new Map([["x", run]]), runSummaries: new Map([["x", summary]]), approvals: [],
  }, NOW);
  assert.deepEqual(reasons(s), ["no_verified_check", "images_expired:x"]);
});

test("撮影中・失敗・シャード失敗の「後」があると未完了", () => {
  const active = withRun(done("a", OLD, CUT + DAY), { state: "active", completedAt: undefined });
  const failed = withRun(done("f", OLD, CUT + DAY), { state: "failed", startedAt: ts(CUT + 1) });
  const shards = done("s", OLD, CUT + DAY, { failedShards: ["app1_stg"] });
  assert.deepEqual(reasons(judge([okC, active])), ["capturing:a"]);
  assert.deepEqual(reasons(judge([okC, failed])), ["failed:f"]);
  assert.deepEqual(reasons(judge([okC, shards])), ["failed:s"]);
});

test("見た目の判断が残ったまま画像の期限（ちょうどを含む）を過ぎた「後」と、期限の無い「後」は images_expired（差し戻しのままも）", () => {
  const pending = done("p", OLD, CUT + DAY, { visual: ["v1"], expiresAt: NOW.getTime() });
  const rejected = done("r", OLD, CUT + 2 * DAY, { visual: ["v1"], expiresAt: NOW.getTime() - 1 }, [decide("r", "visual", "reject", "v1")]);
  const noExpiry = done("n", OLD, CUT + 3 * DAY, { visual: ["v1"], expiresAt: null });
  assert.deepEqual(reasons(judge([okC, pending, rejected, noExpiry])), ["images_expired:p", "images_expired:r", "images_expired:n"]);
  const beforeExpiry = done("b", OLD, CUT + DAY, { visual: ["v1"], expiresAt: NOW.getTime() + 1 });
  assert.deepEqual(reasons(judge([okC, beforeExpiry])), ["pending_approval:b"]);
});

test("期限切れの「後」は実行ごとの確認不要で完了になり、期限の前に全て承認を終えた「後」は期限の後も完了のまま", () => {
  const waived = done("w", OLD, CUT + DAY, { visual: ["v1"], expiresAt: CUT + 2 * DAY }, [decide("w", "visual", "reject", "v1"), decide("w", "run", "waive", undefined, CUT + 3 * DAY)]);
  const approvedInTime = done("a", OLD, CUT + DAY, { visual: ["v1"], expiresAt: CUT + 2 * DAY }, [decide("a", "visual", "approve", "v1")]);
  assert.deepEqual(reasons(judge([okC, waived, approvedInTime])), []);
});

test("判定は needsDecision に載った結果だけを見て、載っていない結果への判断は効かない", () => {
  const c = done("c", C, CUT + DAY, { visual: ["v1"] }, [decide("c", "visual", "approve", "v1"), decide("c", "visual", "reject", "other"), decide("c", "health", "reject", "other")]);
  assert.deepEqual(reasons(judge([c])), []);
});

test("別の run の同じ結果の承認と、別の run の実行ごとの確認不要は効かない", () => {
  const first = done("r1", OLD, CUT + DAY, { visual: ["app1_stg_anon_1280_k"] }, [decide("r1", "visual", "approve", "app1_stg_anon_1280_k"), decide("r1", "run", "waive")]);
  const second = done("r2", OLD, CUT + 2 * DAY, { visual: ["app1_stg_anon_1280_k"] });
  assert.deepEqual(reasons(judge([okC, first, second])), ["pending_approval:r2"]);
});

test("ほかの種類・ほかのサイトの run を渡しても判定に入れない", () => {
  const daily = withRun(done("dl", C, CUT + DAY, { visual: ["v1"] }), { kind: "daily" });
  const before = withRun(done("bf", C, CUT + DAY, { visual: ["v1"] }), { kind: "release-before" });
  const other = withRun(done("ot", C, CUT + DAY, { visual: ["v1"] }), { siteIds: ["app2"] });
  assert.deepEqual(reasons(judge([daily, before, other])), ["no_check"]);
});

test("未完了の一覧は条件 3 の理由を先頭に、run の startedAt の古い順（同じなら runId の順）で、1 つの run を 1 回だけ並べる", () => {
  const p = done("p", C, CUT + 3 * DAY, { visual: ["v1"] });
  const x = done("x", OLD, CUT + DAY, { visual: ["v2"], health: ["h1"] });
  const y = done("y", OLD, CUT + DAY, { unconfirmed: ["u1"] });
  assert.deepEqual(reasons(judge([p, y, x])), ["pending_approval:x", "attention:x", "unconfirmed:y", "pending_approval:p"]);
  assert.deepEqual(reasons(judge([y, done("w", C, CUT + 2 * DAY, { failedShards: ["app1_stg"] }, [decide("w", "run", "waive")])])), ["no_verified_check", "unconfirmed:y"]);
});

// ---- 同じ「前」で撮り直す（計画 2.3） ----

const updateAfterRun = (o: Partial<RetakeAfter> = {}): RetakeAfter => ({ kind: "update-after", state: "finalized", siteIds: ["app1"], env: "prod", imageDigest: "sha256:2", ...o });
const releaseAfterRun = (o: Partial<RetakeAfter> = {}): RetakeAfter => ({ kind: "release-after", state: "notified", siteIds: ["app1"], env: "stg", imageDigest: "sha256:1", ...o });
const CONFIG_OK: SiteConfigNow = { kind: "ok", configHash: "h1" };
const shardFailed = { failedShards: ["app1_prod"], needsDecision: { unconfirmed: [] } };
const pages = (...ids: string[]) => ({ failedShards: [], needsDecision: { unconfirmed: ids } });
const offer = (
  after: RetakeAfter,
  summary: Parameters<typeof retakeOffer>[2],
  o: Partial<{ config: SiteConfigNow; reasons: ReadonlyMap<string, UnconfirmedReason>; before: Parameters<typeof retakeOffer>[4]; latest: LatestDeployment; now: Date }> = {},
) => retakeOffer(after, o.config ?? CONFIG_OK, summary, o.reasons ?? new Map(), o.before ?? docs(after.kind === "update-after" ? updateBefore() : releaseBefore()), o.latest, o.now ?? soon);

test("撮り直しは、失敗したシャードか確認できなかったページのある集計済みの「後」に出す", () => {
  assert.deepEqual(offer(updateAfterRun(), shardFailed), { kind: "offer" });
  assert.deepEqual(offer(updateAfterRun({ state: "notified" }), pages("u1"), { reasons: new Map<string, UnconfirmedReason>([["u1", "timeout"]]) }), { kind: "offer" });
  assert.deepEqual(offer(releaseAfterRun(), pages("u1"), { reasons: new Map<string, UnconfirmedReason>([["u1", "version_changed"]]) }), { kind: "offer" });
});

test("撮り直しは、「後」でない・集計済みでない・失敗も確認できなかったページも無い・集計が無い・サイトが 1 つでない run には出さない", () => {
  for (const after of [updateAfterRun({ kind: "daily" }), updateAfterRun({ kind: "update-before" }), updateAfterRun({ state: "failed" }), updateAfterRun({ state: "active" }), updateAfterRun({ state: "rejected" }), updateAfterRun({ siteIds: ["app1", "app2"] }), updateAfterRun({ siteIds: [] })]) {
    assert.deepEqual(offer(after, shardFailed), { kind: "none" }, JSON.stringify(after));
  }
  assert.deepEqual(offer(updateAfterRun(), pages()), { kind: "none" });
  assert.deepEqual(offer(updateAfterRun(), undefined), { kind: "none" });
});

test("確認できなかった理由が全て「前」で撮れなかった（no_before）なら出さず、理由の分からない ID があれば出す", () => {
  const noBefore = new Map<string, UnconfirmedReason>([["u1", "no_before"], ["u2", "no_before"]]);
  assert.deepEqual(offer(updateAfterRun(), pages("u1", "u2"), { reasons: noBefore }), { kind: "none" });
  assert.deepEqual(offer(updateAfterRun(), pages("u1", "u2", "u3"), { reasons: noBefore }), { kind: "offer" });
  assert.deepEqual(offer(updateAfterRun(), { failedShards: ["app1_prod"], needsDecision: { unconfirmed: ["u1"] } }, { reasons: noBefore }), { kind: "offer" });
});

test("撮り直しは、「前」かサイト設定を読めなければ確かめられないとし、サイトが設定に無ければ設定の違い、「前」の形が崩れていれば撮れなかった「前」にする", () => {
  assert.deepEqual(offer(updateAfterRun(), shardFailed, { before: "unreadable" }), { kind: "unreadable" });
  assert.deepEqual(offer(updateAfterRun(), shardFailed, { config: { kind: "unreadable" } }), { kind: "unreadable" });
  assert.deepEqual(offer(updateAfterRun(), shardFailed, { config: { kind: "missing" } }), { kind: "blocked", condition: "config_mismatch" });
  assert.deepEqual(offer(updateAfterRun(), shardFailed, { before: "malformed" }), { kind: "blocked", condition: "before_failed" });
  assert.deepEqual(offer(updateAfterRun(), shardFailed, { config: { kind: "missing" }, before: "unreadable" }), { kind: "blocked", condition: "config_mismatch" });
  assert.deepEqual(offer(updateAfterRun(), shardFailed, { config: { kind: "unreadable" }, before: "malformed" }), { kind: "blocked", condition: "before_failed" });
});

test("撮り直しの対象外の run は、設定や「前」を読めなくても出さない", () => {
  const unreadable = { config: { kind: "unreadable" }, before: "unreadable" } as const;
  assert.deepEqual(offer(updateAfterRun(), pages(), unreadable), { kind: "none" });
  assert.deepEqual(offer(updateAfterRun({ kind: "daily" }), shardFailed, unreadable), { kind: "none" });
  assert.deepEqual(offer(updateAfterRun({ state: "active" }), shardFailed, unreadable), { kind: "none" });
  assert.deepEqual(offer(updateAfterRun(), pages(), { config: { kind: "missing" }, before: "malformed" }), { kind: "none" });
  assert.deepEqual(offer(updateAfterRun({ kind: "daily" }), shardFailed, { config: { kind: "missing" }, before: "malformed" }), { kind: "none" });
  assert.deepEqual(offer(updateAfterRun(), pages("u1"), { ...unreadable, reasons: new Map<string, UnconfirmedReason>([["u1", "no_before"]]) }), { kind: "none" });
});

test("撮り直しは、「前」が組の条件を満たさなければ出さず、外れた条件を返す（期限はちょうど 24 時間まで有効）", () => {
  assert.deepEqual(offer(updateAfterRun(), shardFailed, { now: new Date(T0 + HOUR + DAY_MS) }), { kind: "offer" });
  assert.deepEqual(offer(updateAfterRun(), shardFailed, { now: new Date(T0 + HOUR + DAY_MS + 1) }), { kind: "blocked", condition: "expired" });
  assert.deepEqual(offer(updateAfterRun(), shardFailed, { config: { kind: "ok", configHash: "h2" } }), { kind: "blocked", condition: "config_mismatch" });
  assert.deepEqual(offer(updateAfterRun(), shardFailed, { before: docs(undefined) }), { kind: "blocked", condition: "not_found" });
  assert.deepEqual(offer(releaseAfterRun(), shardFailed, { latest: deployment(A, T0 + 2 * HOUR) }), { kind: "blocked", condition: "deployed_since_before" });
  assert.deepEqual(offer(releaseAfterRun(), shardFailed, { latest: deployment(P, T0 + 2 * HOUR) }), { kind: "offer" });
});

test("update-after の撮り直しは、「後」と「前」のイメージダイジェストの違いを問わない", () => {
  assert.deepEqual(offer(updateAfterRun({ imageDigest: "sha256:other" }), shardFailed), { kind: "offer" });
});

test("runDocSchema の出力は、releaseId を詰め替えずに releaseStatus の run として渡せない（型の検査）", () => {
  const typeOnly = (run: RunDoc): ReleaseRun => {
    // @ts-expect-error releaseId を省略できる欄は、省略できない欄に渡せない
    const r: ReleaseRun = run;
    return r;
  };
  assert.equal(typeof typeOnly, "function");
});
