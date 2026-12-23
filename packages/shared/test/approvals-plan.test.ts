import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import {
  approvalAuditLine, decisionInputSchema, decisionTargetKey, deploymentAuditLine, effectFromApproval, effectOf, latestDecisions, planDecision, unreadableAuditLine,
  type BaselineView, type Decider, type DecisionInput, type DecisionState, type ResultView,
} from "../src/approvals.ts";
import { baselineKey, pageKey, type PageRef } from "../src/models.ts";

const NOW = new Date("2026-01-10T00:00:00Z");
const ms = (iso: string) => Timestamp.fromDate(new Date(iso));
const BY = { sub: "u-1", email: "alice@example.com" } as const satisfies Decider;
const URL_A = "https://s1.example.com/a";
const ref = (siteId = "s1", env: "prod" | "stg" = "prod"): PageRef => ({ siteId, env, role: "anon", viewport: "desktop", pageKey: pageKey(URL_A) });
const RID = baselineKey(ref());

const result = (over: Partial<ResultView> = {}): ResultView => ({
  url: URL_A, siteId: "s1", env: "prod", role: "anon", viewport: "desktop", status: "changed", baselineKey: RID, baselineVersion: 3,
  images: { shot: "public/runs/r/e/s1/prod/anon/desktop/k/shot.png", base: "b.png", diff: "d.png" }, ...over,
});
const baseline = (over: Partial<BaselineView> = {}): BaselineView => ({ version: 3, retired: false, updatedAt: ms("2026-01-05T00:00:00Z"), object: "o", generation: "1", ...over });

const state = (over: Partial<DecisionState> = {}): DecisionState => ({
  run: { kind: "daily", env: "prod", siteIds: ["s1"], state: "notified" },
  summary: { needsDecision: { visual: [RID], health: [RID], unconfirmed: [RID] }, imagesExpireAt: { s1: ms("2026-02-01T00:00:00Z") } },
  result: result(),
  decisions: [],
  baseline: baseline(),
  beforeStartedAt: undefined,
  ...over,
});
const input = (over: Partial<DecisionInput> = {}): DecisionInput => ({ runId: "r1", target: { scope: "visual", resultId: RID }, decision: "approve", comment: "", expectedLatest: null, ...over });

const plan = (s: DecisionState, i: DecisionInput = input()) => planDecision(s, i, BY, NOW);
const errorOf = (s: DecisionState, i: DecisionInput = input()) => {
  const p = plan(s, i);
  assert.ok(Result.isFailure(p), "失敗を期待した");
  return p.error;
};
const opOf = (s: DecisionState, i: DecisionInput = input()) => {
  const p = plan(s, i);
  assert.ok(Result.isSuccess(p), `成功を期待した: ${JSON.stringify(Result.isFailure(p) ? p.error : undefined)}`);
  return p.value.baseline;
};

// ---- 入力 ----

test("ID は 200 文字まで受け付ける", () => {
  const ok = { runId: "r".repeat(200), target: { scope: "run" }, decision: "waive", comment: "x", expectedLatest: null };
  assert.ok(decisionInputSchema.safeParse(ok).success);
  assert.equal(decisionInputSchema.safeParse({ ...ok, runId: "r".repeat(201) }).success, false);
});

test("入力のスキーマは / を含む ID・__x__ の形の ID・書式から外れた expectedLatest・知らないキー（by を含む）・対になっていないサロゲートを弾く", () => {
  const ok = { runId: "r1", target: { scope: "visual", resultId: RID }, decision: "approve", comment: "", expectedLatest: null };
  assert.ok(decisionInputSchema.safeParse(ok).success);
  for (const bad of [
    { ...ok, runId: "runs/x" },
    { ...ok, target: { scope: "visual", resultId: "__x__" } },
    { ...ok, expectedLatest: "a/b" },
    { ...ok, by: BY },
    { ...ok, target: { scope: "run", resultId: RID } },
    { ...ok, comment: "\uD800" },
  ]) assert.equal(decisionInputSchema.safeParse(bad).success, false, JSON.stringify(bad));
});

test("comment は前後の空白を除き、コードポイントで 1,000 文字まで受け付け、除いた値を記録する", () => {
  const p = plan(state(), input({ comment: `  ${"😀".repeat(1000)}  ` }));
  assert.ok(Result.isSuccess(p));
  assert.equal(p.value.approval.comment, "😀".repeat(1000));
  assert.deepEqual(errorOf(state(), input({ comment: "😀".repeat(1001) })), { kind: "invalid_input", reason: "comment_too_long" });
  assert.ok(Result.isSuccess(plan(state(), input({ comment: "a".repeat(1000) }))));
  assert.deepEqual(errorOf(state(), input({ comment: "a".repeat(1001) })), { kind: "invalid_input", reason: "comment_too_long" });
});

test("scope と decision の組が外れれば decision_scope、空の理由の waive は comment_required", () => {
  assert.deepEqual(errorOf(state(), input({ decision: "waive", comment: "x" })), { kind: "invalid_input", reason: "decision_scope" });
  assert.deepEqual(errorOf(state(), input({ target: { scope: "unconfirmed", resultId: RID }, decision: "approve" })), { kind: "invalid_input", reason: "decision_scope" });
  assert.deepEqual(errorOf(state(), input({ target: { scope: "unconfirmed", resultId: RID }, decision: "waive", comment: "  " })), { kind: "invalid_input", reason: "comment_required" });
});

// ---- 対象 ----

test("run か result が無ければ not_found、needsDecision に無い対象は not_in_needs_decision", () => {
  assert.deepEqual(errorOf(state({ run: undefined })), { kind: "not_found" });
  assert.deepEqual(errorOf(state({ result: undefined })), { kind: "not_found" });
  const s = state();
  assert.deepEqual(errorOf(state({ summary: { ...s.summary!, needsDecision: { visual: [], health: [], unconfirmed: [] } } })), { kind: "not_decidable", reason: "not_in_needs_decision" });
});

test("summary の無い run への見た目の判断は、failed なら images_expired、撮影中なら not_found。health・unconfirmed は not_found", () => {
  assert.deepEqual(errorOf(state({ summary: undefined, run: { kind: "daily", env: "prod", siteIds: ["s1"], state: "failed" } })), { kind: "images_expired" });
  assert.deepEqual(errorOf(state({ summary: undefined, run: { kind: "daily", env: "prod", siteIds: ["s1"], state: "active" } })), { kind: "not_found" });
  assert.deepEqual(errorOf(state({ summary: undefined }), input({ target: { scope: "health", resultId: RID }, decision: "approve" })), { kind: "not_found" });
  assert.deepEqual(errorOf(state({ summary: undefined }), input({ target: { scope: "unconfirmed", resultId: RID }, decision: "waive", comment: "x" })), { kind: "not_found" });
});

test("scope: run の確認不要は release-after・update-after の終わりの状態（failed で summary が無くても）に付けられ、ほかは理由付きで拒否される", () => {
  const waive = input({ target: { scope: "run" }, decision: "waive", comment: "C で修正済み" });
  const run = (kind: "release-after" | "daily", st: "failed" | "active" | "rejected" | "notified", siteIds = ["s1"]) => ({ kind, env: "stg" as const, siteIds, state: st });
  const ok = plan(state({ run: run("release-after", "failed"), summary: undefined, result: undefined }), waive);
  assert.ok(Result.isSuccess(ok));
  assert.deepEqual(ok.value.approval, { runId: "r1", siteId: "s1", env: "stg", kind: "release-after", scope: "run", decision: "waive", comment: "C で修正済み", userSub: "u-1", userEmail: "alice@example.com" });
  assert.deepEqual(errorOf(state({ run: run("daily", "notified"), result: undefined }), waive), { kind: "not_decidable", reason: "run_kind" });
  assert.deepEqual(errorOf(state({ run: run("release-after", "active"), result: undefined }), waive), { kind: "not_decidable", reason: "run_state" });
  assert.deepEqual(errorOf(state({ run: run("release-after", "rejected"), result: undefined }), waive), { kind: "not_decidable", reason: "run_state" });
  assert.deepEqual(errorOf(state({ run: run("release-after", "notified", ["s1", "s2"]), result: undefined }), waive), { kind: "not_decidable", reason: "run_sites" });
  assert.deepEqual(errorOf(state({ run: run("release-after", "failed"), summary: undefined, result: undefined }), { ...waive, comment: "" }), { kind: "invalid_input", reason: "comment_required" });
});

// ---- 期限 ----

test("見た目の判断は結果のサイトの期限で決まり、期限ちょうどと期限の後は images_expired。health・unconfirmed は期限の後も記録できる", () => {
  const two = (s1: string, s2: string) => state({ summary: { needsDecision: { visual: [RID], health: [RID], unconfirmed: [RID] }, imagesExpireAt: { s1: ms(s1), s2: ms(s2) } } });
  assert.ok(Result.isSuccess(plan(two("2026-01-10T00:00:00.001Z", "2026-01-01T00:00:00Z"))));
  assert.deepEqual(errorOf(two("2026-01-10T00:00:00Z", "2026-03-01T00:00:00Z")), { kind: "images_expired" });
  assert.ok(Result.isSuccess(plan(two("2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"), input({ target: { scope: "health", resultId: RID }, decision: "waive", comment: "既知" }))));

  // プロトタイプの値を期限として拾わない
  assert.deepEqual(errorOf(state({ result: result({ siteId: "constructor" }) }), input({ decision: "reject" })), { kind: "images_expired" });
});

// ---- 最新の判断 ----

const row = (auditId: string, at: string, over: Partial<{ scope: "visual" | "health" | "run"; resultId: string; baselineVersionTo: number }> = {}) =>
  ({ auditId, scope: "visual" as const, resultId: RID, at: ms(at), ...over });

test("latestDecisions は対象ごとに at の降順（ミリ秒より細かい差も見る）、同じなら auditId の降順で最新を選ぶ", () => {
  const m = latestDecisions([row("a", "2026-01-03T00:00:00Z"), row("z", "2026-01-02T00:00:00Z"), row("y", "2026-01-03T00:00:00Z", { scope: "health" }), row("x", "2026-01-03T00:00:00Z", { scope: "health" })]);
  assert.equal(m.get(`visual:${RID}`)?.auditId, "a");
  assert.equal(m.get(`health:${RID}`)?.auditId, "y");
  const early = { auditId: "z", scope: "run" as const, at: new Timestamp(1_000, 100) };
  const late = { auditId: "a", scope: "run" as const, at: new Timestamp(1_000, 200) };
  assert.equal(latestDecisions([late, early]).get("run")?.auditId, "a");
  // 勝つ行を後ろに置いても同じ行を選ぶ（先に来た行を残すだけの実装では通らない）
  const reversed = latestDecisions([row("z", "2026-01-02T00:00:00Z"), row("a", "2026-01-03T00:00:00Z"), row("x", "2026-01-03T00:00:00Z", { scope: "health" }), row("y", "2026-01-03T00:00:00Z", { scope: "health" })]);
  assert.equal(reversed.get(`visual:${RID}`)?.auditId, "a");
  assert.equal(reversed.get(`health:${RID}`)?.auditId, "y");
  assert.equal(latestDecisions([early, late]).get("run")?.auditId, "a");
});

test("decisionTargetKey は scope:resultId、run は run で、resultId の無い visual は例外", () => {
  assert.equal(decisionTargetKey({ scope: "visual", resultId: "x" }), "visual:x");
  assert.equal(decisionTargetKey({ scope: "run" }), "run");
  assert.throws(() => decisionTargetKey({ scope: "visual" }));
  // latestDecisions は resultId の無い visual の行を飛ばし、例外にしない
  const m = latestDecisions([{ auditId: "x", scope: "visual", at: ms("2026-01-01T00:00:00Z") }, row("a", "2026-01-01T00:00:00Z")]);
  assert.equal(m.get(`visual:${RID}`)?.auditId, "a");
  assert.equal(m.size, 1);
});

test("入力の検査は対象の確かめより先に、期限は画面に出した最新の判断の照合より先に当たる", () => {
  assert.deepEqual(errorOf(state({ run: undefined }), input({ decision: "waive", comment: "x" })), { kind: "invalid_input", reason: "decision_scope" });
  const expired = state({ summary: { needsDecision: { visual: [RID], health: [], unconfirmed: [] }, imagesExpireAt: { s1: ms("2026-01-01T00:00:00Z") } } });
  assert.deepEqual(errorOf(expired, input({ expectedLatest: "someone" })), { kind: "images_expired" });
});

test("画面に出した最新の判断と違えば latest_changed で、基準にした承認があっても先にこちらが返る", () => {
  const baselined = [row("a1", "2026-01-02T00:00:00Z", { baselineVersionTo: 4 })];
  assert.deepEqual(errorOf(state({ decisions: baselined }), input({ expectedLatest: null })), { kind: "stale", reason: "latest_changed" });
  assert.deepEqual(errorOf(state({ decisions: baselined }), input({ expectedLatest: "a1", decision: "reject" })), { kind: "already_baselined", retired: false });
  assert.deepEqual(errorOf(state({ decisions: baselined, result: result({ status: "missing" }) }), input({ expectedLatest: "a1" })), { kind: "already_baselined", retired: true });
  assert.ok(Result.isSuccess(plan(state({ decisions: [row("k1", "2026-01-02T00:00:00Z")] }), input({ expectedLatest: "k1", decision: "reject" }))));
});

// ---- 4.1 の表 ----

const daily = (r: Partial<ResultView>, b: BaselineView | undefined) => state({ result: result(r), baseline: b });
const ua = (env: "prod" | "stg", r: Partial<ResultView>, b: BaselineView | undefined, before = "2026-01-05T00:00:00Z") =>
  state({ run: { kind: "update-after", env, siteIds: ["s1"], state: "notified" }, result: result({ env, baselineKey: baselineKey(ref("s1", env)), ...r }), baseline: b, beforeStartedAt: ms(before) });
const UA_ID = baselineKey(ref("s1", "stg"));
const uaInput = (env: "prod" | "stg") => input({ target: { scope: "visual", resultId: env === "prod" ? RID : UA_ID } });
const withVisual = (s: DecisionState, id: string): DecisionState => ({ ...s, summary: { needsDecision: { visual: [id], health: [], unconfirmed: [] }, imagesExpireAt: { s1: ms("2026-02-01T00:00:00Z") } } });

test("daily の changed は、基準が live で版が結果の baselineVersion と同じときだけ作り、ほかは baseline_advanced", () => {
  assert.equal(opOf(daily({}, baseline())).kind, "create");
  assert.deepEqual(errorOf(daily({}, baseline({ version: 4 }))), { kind: "stale", reason: "baseline_advanced" });
  assert.deepEqual(errorOf(daily({}, baseline({ retired: true }))), { kind: "stale", reason: "baseline_advanced" });
  assert.deepEqual(errorOf(daily({}, undefined)), { kind: "stale", reason: "baseline_advanced" });
});

test("daily の new は、基準が無く版も無いとき、または retired の版が結果の版と同じときだけ作る", () => {
  assert.deepEqual(opOf(daily({ status: "new", baselineVersion: undefined }, undefined)), {
    kind: "create", expect: { kind: "absent" }, ref: ref(), url: URL_A, shot: "public/runs/r/e/s1/prod/anon/desktop/k/shot.png",
  });
  assert.equal(opOf(daily({ status: "new", baselineVersion: 5 }, baseline({ version: 5, retired: true }))).kind, "create");
  assert.deepEqual(errorOf(daily({ status: "new", baselineVersion: undefined }, baseline())), { kind: "stale", reason: "baseline_advanced" });
  assert.deepEqual(errorOf(daily({ status: "new", baselineVersion: 5 }, baseline({ version: 6, retired: true }))), { kind: "stale", reason: "baseline_advanced" });
  assert.deepEqual(errorOf(daily({ status: "new", baselineVersion: 5 }, undefined)), { kind: "stale", reason: "baseline_advanced" });
});

test("daily の missing は、live の版が同じなら外し、ほかは baseline_advanced", () => {
  assert.deepEqual(opOf(daily({ status: "missing", images: {} }, baseline())), { kind: "retire", version: 3 });
  assert.deepEqual(errorOf(daily({ status: "missing", images: {} }, baseline({ version: 4 }))), { kind: "stale", reason: "baseline_advanced" });
  assert.deepEqual(errorOf(daily({ status: "missing", images: {} }, baseline({ retired: true }))), { kind: "stale", reason: "baseline_advanced" });
  assert.deepEqual(errorOf(daily({ status: "missing", images: {} }, undefined)), { kind: "stale", reason: "baseline_advanced" });
});

test("本番の update-after の changed は、beforeMatchesBaseline が true で版が同じときだけ作り、違えば before_mismatch、版が進めば advanced", () => {
  assert.equal(opOf(ua("prod", { beforeMatchesBaseline: true }, baseline())).kind, "create");
  assert.deepEqual(opOf(ua("prod", { beforeMatchesBaseline: false }, baseline())), { kind: "kept", reason: "before_mismatch" });
  assert.deepEqual(opOf(ua("prod", { beforeMatchesBaseline: true }, baseline({ version: 4 }))), { kind: "kept", reason: "advanced" });
  assert.deepEqual(opOf(ua("prod", { beforeMatchesBaseline: true }, baseline({ retired: true }))), { kind: "kept", reason: "advanced" });
  assert.deepEqual(opOf(ua("prod", { beforeMatchesBaseline: true }, undefined)), { kind: "kept", reason: "advanced" });
  // 欄が無いときは、「前」が基準と同じか確かめていないので更新しない
  assert.deepEqual(opOf(ua("prod", {}, baseline())), { kind: "kept", reason: "before_mismatch" });
  // 「前」の startedAt を使うのは new だけ
  assert.equal(opOf({ ...ua("prod", { beforeMatchesBaseline: true }, baseline()), beforeStartedAt: undefined }).kind, "create");
});

test("本番の update-after の new は、「前」の撮影以後に基準が動いていれば advanced、それより前の live は exists、無いか古い retired なら作る", () => {
  const n = { status: "new" as const, baselineVersion: undefined };
  assert.deepEqual(opOf(ua("prod", n, baseline({ updatedAt: ms("2026-01-05T00:00:00Z") }))), { kind: "kept", reason: "advanced" });
  assert.deepEqual(opOf(ua("prod", n, baseline({ updatedAt: ms("2026-01-06T00:00:00Z"), retired: true }))), { kind: "kept", reason: "advanced" });
  assert.deepEqual(opOf(ua("prod", n, baseline({ updatedAt: ms("2026-01-04T00:00:00Z") }))), { kind: "kept", reason: "exists" });
  assert.equal(opOf(ua("prod", n, baseline({ updatedAt: ms("2026-01-04T00:00:00Z"), retired: true }))).kind, "create");
  assert.equal(opOf(ua("prod", n, undefined)).kind, "create");
  assert.throws(() => plan({ ...ua("prod", n, undefined), beforeStartedAt: undefined }), /startedAt/);
});

test("本番の update-after の missing は外さず、STG の update-after と release-after は基準に触れない", () => {
  assert.deepEqual(opOf(ua("prod", { status: "missing", images: {} }, baseline())), { kind: "kept", reason: "missing_after" });
  assert.deepEqual(opOf(withVisual(ua("stg", { beforeMatchesBaseline: true }, baseline()), UA_ID), uaInput("stg")), { kind: "none" });
  const release = state({ run: { kind: "release-after", env: "stg", siteIds: ["s1"], state: "notified" }, result: result({ env: "stg", baselineKey: UA_ID }) });
  assert.deepEqual(opOf(withVisual(release, UA_ID), uaInput("stg")), { kind: "none" });
});

test("差し戻しは基準に触れず、承認の文書に判断した人を書く", () => {
  const p = plan(state(), input({ decision: "reject", comment: "崩れ" }));
  assert.ok(Result.isSuccess(p));
  assert.deepEqual(p.value, {
    approval: { runId: "r1", resultId: RID, siteId: "s1", env: "prod", kind: "daily", scope: "visual", decision: "reject", comment: "崩れ", userSub: "u-1", userEmail: "alice@example.com" },
    baseline: { kind: "none" },
  });
});

test("結果の baselineKey が結果の ID と違えば例外", () => {
  assert.throws(() => plan(state({ result: result({ baselineKey: "s1_prod_anon_desktop_0000000000000000" }) }), input({ decision: "reject" })), /結果の ID と違います/);
});

test("結果の baselineKey が URL から組み立てた鍵と違えば例外", () => {
  const other = "s1_prod_anon_desktop_0000000000000000";
  const s = state({ result: result({ baselineKey: other }), summary: { needsDecision: { visual: [other], health: [], unconfirmed: [] }, imagesExpireAt: { s1: ms("2026-02-01T00:00:00Z") } } });
  assert.throws(() => plan(s, input({ target: { scope: "visual", resultId: other } })), /URL から組み立てた鍵/);
});

test("作る計画で結果に shot が無ければ images_expired", () => {
  assert.deepEqual(errorOf(daily({ images: { base: "b", diff: "d" } }, baseline())), { kind: "images_expired" });
});

// ---- 戻り値と承認の欄 ----

test("kept は baselineKept を、作った・外した承認は From と To を持ち、コミット済みの文書から同じ戻り値を組み立てられる", () => {
  assert.deepEqual(effectOf({ kind: "kept", reason: "advanced" }), { fields: { baselineKept: "advanced" }, effect: { kind: "kept", reason: "advanced" } });
  assert.deepEqual(effectOf({ kind: "retire", version: 3 }), { fields: { baselineVersionFrom: 3, baselineVersionTo: 4 }, effect: { kind: "retired", from: 3, to: 4 } });
  const create = { kind: "create", expect: { kind: "absent" }, ref: ref(), url: URL_A, shot: "s" } as const;
  assert.deepEqual(effectOf(create, 2), { fields: { baselineVersionTo: 2 }, effect: { kind: "updated", to: 2 } });
  assert.deepEqual(effectFromApproval({ baselineVersionFrom: 3, baselineVersionTo: 4 }, "missing"), { kind: "retired", from: 3, to: 4 });
  assert.deepEqual(effectFromApproval({ baselineVersionFrom: 3, baselineVersionTo: 5 }, "changed"), { kind: "updated", from: 3, to: 5 });
  assert.deepEqual(effectFromApproval({ baselineKept: "exists" }, "new"), { kind: "kept", reason: "exists" });
  assert.deepEqual(effectFromApproval({}, "changed"), { kind: "none" });
});

// ---- 監査ログの 1 行 ----

const approvalDoc = {
  auditId: "a1", auditPending: true, runId: "r1", resultId: RID, siteId: "s1", env: "prod", kind: "daily", scope: "visual", decision: "approve",
  comment: "1 行目\n{\"event\":\"approval\"}", userSub: "u-1", userEmail: "alice@example.com", at: ms("2026-01-10T00:00:00Z"), baselineVersionFrom: 3, baselineVersionTo: 4, extra: "出さない",
};

test("承認の 1 行は列挙した欄だけを出し、改行を含む comment も 1 行の JSON に収まり、出し直しには reemitted が付く", () => {
  const line = approvalAuditLine("a1", approvalDoc, true);
  assert.ok(Result.isSuccess(line));
  assert.deepEqual(line.value, {
    event: "approval",
    fields: {
      severity: "NOTICE", auditId: "a1", runId: "r1", resultId: RID, siteId: "s1", env: "prod", kind: "daily", scope: "visual", decision: "approve",
      comment: "1 行目\n{\"event\":\"approval\"}", userSub: "u-1", userEmail: "alice@example.com", at: "2026-01-10T00:00:00.000Z", baselineVersionFrom: 3, baselineVersionTo: 4, reemitted: true,
    },
  });
  assert.equal(JSON.stringify(line.value.fields).split("\n").length, 1);
  const kept = approvalAuditLine("a1", { ...approvalDoc, baselineVersionFrom: undefined, baselineVersionTo: undefined, baselineKept: "advanced" }, false);
  assert.ok(Result.isSuccess(kept));
  assert.equal(kept.value.fields["baselineKept"], "advanced");
  assert.equal("baselineVersionTo" in kept.value.fields, false);
  const first = approvalAuditLine("a1", approvalDoc, false);
  assert.ok(Result.isSuccess(first));
  assert.equal("reemitted" in first.value.fields, false);
});

test("監査ログの時刻は、ミリ秒未満を切り捨てずに四捨五入する", () => {
  const at = new Timestamp(ms("2026-01-10T00:00:00Z").seconds, 999_600_000);
  const approval = approvalAuditLine("a1", { ...approvalDoc, at }, false);
  assert.equal(Result.isSuccess(approval) && approval.value.fields["at"], "2026-01-10T00:00:01.000Z");
  const deployment = deploymentAuditLine("s1_uuid", { auditId: "d", auditPending: true, siteId: "s1", sha: "a".repeat(40), recordedAt: at, recordedBy: { sub: "u-1", email: "alice@example.com" } }, false);
  assert.equal(Result.isSuccess(deployment) && deployment.value.fields["recordedAt"], "2026-01-10T00:00:01.000Z");
});

test("承認は欄の auditId が文書 ID と違えば audit_id_mismatch、形が崩れていれば schema_mismatch", () => {
  assert.deepEqual(approvalAuditLine("other", approvalDoc, true), Result.fail("audit_id_mismatch"));
  assert.deepEqual(approvalAuditLine("a1", { ...approvalDoc, at: "昨日" }, true), Result.fail("schema_mismatch"));
});

test("デプロイ記録の 1 行は文書 ID を deploymentId に出し、auditId を文書 ID と照合しない", () => {
  const doc = { auditId: "d-audit", auditPending: true, notifyPending: false, siteId: "s1", sha: "a".repeat(40), recordedAt: ms("2026-01-10T00:00:00Z"), recordedBy: { sub: "u-1", email: "alice@example.com", extra: "出さない" }, bypassReason: "緊急", initial: true };
  assert.deepEqual(deploymentAuditLine("s1_uuid", doc, false), Result.succeed({
    event: "deployment",
    fields: { severity: "NOTICE", auditId: "d-audit", deploymentId: "s1_uuid", siteId: "s1", sha: "a".repeat(40), recordedAt: "2026-01-10T00:00:00.000Z", recordedBy: { sub: "u-1", email: "alice@example.com" }, bypassReason: "緊急", initial: true },
  }));
});

test("形の崩れた文書の 1 行は、文書 ID と理由のコードのほかの値を含まない", () => {
  assert.deepEqual(unreadableAuditLine("approval", "a1", "schema_mismatch"), { event: "approval", fields: { severity: "NOTICE", auditId: "a1", reemitted: true, unreadable: true, reason: "schema_mismatch" } });
  assert.deepEqual(unreadableAuditLine("deployment", "s1_uuid", "schema_mismatch").fields, { severity: "NOTICE", deploymentId: "s1_uuid", reemitted: true, unreadable: true, reason: "schema_mismatch" });
});
