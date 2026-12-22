import { Result } from "@praha/byethrow";
import { decisionTargetKey, latestDecisions, type DecisionRow } from "./approvals.ts";
import type { Env } from "./config.ts";
import type { Decision, Deployment, DeploymentGuard, FailedCondition, Run, RunSummary, Timestamp, UnconfirmedReason } from "./models.ts";

// ---- 組の条件（計画 2.3、spec §5.1） ----

export const BEFORE_VALID_MS = 24 * 60 * 60 * 1000;

type AfterBase = Readonly<{ siteId: string; env: Env; configHash: string; imageDigest: string }>;
export type AfterTarget = AfterBase & Readonly<{ kind: "release-after"; releaseId: string } | { kind: "update-after" }>;
export type AfterKindTarget = AfterBase & Readonly<{ kind: "release-after" | "update-after" }>;
export type BeforeRun = Pick<Run, "kind" | "env" | "siteIds" | "state" | "startedAt" | "completedAt" | "stgVersionBefore" | "configHashes" | "imageDigest">;
export type BeforeDocs = Readonly<{ run: BeforeRun | undefined; summary: Pick<RunSummary, "failedShards"> | undefined }>;
export type LatestDeployment = Pick<Deployment, "sha" | "recordedAt"> | undefined;

const PAIR_KIND = { "release-after": "release-before", "update-after": "update-before" } as const;

/** 「前」の撮影の開始以後に、「前」の版と違う版の本番デプロイが記録されたか。版の無い「前」は比べられないので、記録が撮影の開始以後なら真 */
export const deployedSinceBefore = (before: Pick<Run, "startedAt" | "stgVersionBefore">, latest: LatestDeployment): boolean =>
  latest !== undefined && latest.recordedAt.toMillis() >= before.startedAt.toMillis() && latest.sha !== before.stgVersionBefore;

const hashOf = (hashes: Readonly<Record<string, string>>, siteId: string): string | undefined => (Object.hasOwn(hashes, siteId) ? hashes[siteId] : undefined);

/** リリース ID に関わらない組の条件。最初に外れた条件を返す */
export function beforeCondition(after: AfterKindTarget, before: BeforeDocs, latest: LatestDeployment, now: Date): Result.Result<void, FailedCondition> {
  const b = before.run;
  const release = after.kind === "release-after";
  const failed = (c: FailedCondition) => Result.fail(c);
  if (b === undefined) return failed("not_found");
  if (b.siteIds.length !== 1 || b.siteIds[0] !== after.siteId || b.env !== after.env) return failed("site_env_mismatch");
  if (b.kind !== PAIR_KIND[after.kind]) return failed("kind_mismatch");
  if (b.state === "active") return failed("not_finished");
  if (b.state !== "finalized" && b.state !== "notified") return failed("before_failed");
  if (before.summary === undefined || before.summary.failedShards.length > 0) return failed("failed_shards");
  // 集計済みでシャードの失敗も無い release-before には finalize が版を写すので、無いのは形の崩れ
  if (release && b.stgVersionBefore === undefined) return failed("before_failed");
  if (b.completedAt === undefined || now.getTime() - b.completedAt.toMillis() > BEFORE_VALID_MS) return failed("expired");
  if (hashOf(b.configHashes, after.siteId) !== after.configHash) return failed("config_mismatch");
  if (release && b.imageDigest !== after.imageDigest) return failed("digest_mismatch");
  if (release && deployedSinceBefore(b, latest)) return failed("deployed_since_before");
  return Result.succeed();
}

/** 「後」と「前」の組の条件。same_version を最後に見るのは、SHA の入れ直しで直る案内より、撮り直しが要る条件を先に出すため */
export function pairCondition(after: AfterTarget, before: BeforeDocs, latest: LatestDeployment, now: Date): Result.Result<void, FailedCondition> {
  const r = beforeCondition(after, before, latest, now);
  if (Result.isFailure(r)) return r;
  if (after.kind === "release-after" && before.run?.stgVersionBefore === after.releaseId) return Result.fail("same_version");
  return Result.succeed();
}

/** 満たさなかった組の条件の文言（計画 3.1） */
export const FAILED_CONDITION_TEXT = {
  site_env_mismatch: "サイト・環境が違う",
  kind_mismatch: "種類が対にならない",
  not_found: "指定した「前」が無い",
  before_failed: "「前」が撮影できなかった・受け付けられなかった",
  not_finished: "「前」がまだ撮影中",
  failed_shards: "撮影できなかった部分がある",
  expired: "期限切れ",
  config_mismatch: "設定の違い",
  digest_mismatch: "イメージの違い",
  same_version: "「前」を撮ったときに STG に今回の版が既に入っていた",
  deployed_since_before: "撮った後に本番に別の版が出た「前」",
} as const satisfies Record<FailedCondition, string>;

/** 更新前後チェックの「前」が組にできるかの文（§5.1。画面と本人あての投稿で同じ文を出す） */
export const UPDATE_BEFORE_PAIRABLE_TEXT = "「後」と組にできます";
export const UPDATE_BEFORE_UNUSABLE_TEXT = "この撮影は使えません。更新せずに撮り直してください";
/** リリース前チェックの「前」が組にできるかの文（§5.1。画面と本人あての投稿で同じ文を出す） */
export const RELEASE_BEFORE_PAIRABLE_TEXT = "STG にデプロイしてよい";
// 既にデプロイした人に戻し方を添えるのは、今の STG のまま撮り直すと、今回の版が「前」に入るため（§7）
const REDO_AFTER_DEPLOY = "既に STG にデプロイしていたら、前の版に戻してから撮ってください";
export const RELEASE_BEFORE_UNUSABLE_TEXT = `この撮影は使えません。デプロイせずに撮り直してください。${REDO_AFTER_DEPLOY}`;
export const RELEASE_BEFORE_DEPLOYED_TEXT = "この撮影は使えません（撮った後に本番に別の版が出ました）。本番に出た版を含む版に戻してから「デプロイ前を撮る」から行ってください。戻せなければ迂回で出してください";
export const RELEASE_BEFORE_STOPPED_TEXT = `この撮影は使えません。デプロイせずに「デプロイ前を撮る」から撮り直してください。${REDO_AFTER_DEPLOY}`;

// ---- 同じ「前」で撮り直す（計画 2.3） ----

export type RetakeAfter = Pick<Run, "kind" | "state" | "siteIds" | "env" | "imageDigest">;
export type RetakeSummary = Pick<RunSummary, "failedShards"> & Readonly<{ needsDecision: Pick<RunSummary["needsDecision"], "unconfirmed"> }>;
export type SiteConfigNow = Readonly<{ kind: "ok"; configHash: string } | { kind: "unreadable" } | { kind: "missing" }>;
export type RetakeOffer = Readonly<{ kind: "none" } | { kind: "offer" } | { kind: "unreadable" } | { kind: "blocked"; condition: FailedCondition }>;

/**
 * 「同じ『前』で撮り直す」を出すか。reasons は読めた結果の理由だけで、無い ID を no_before とみなさないのは、読めなかった結果でボタンを消さないため。
 * 「後」を組にしたときの判定を使い回さないのは、その後に設定が変わり、期限が切れ、本番に別の版が出うるため。
 * before の malformed は、文書はあるが読めない「前」（開き直しても直らないので、unreadable にしない）
 */
export function retakeOffer(
  after: RetakeAfter,
  config: SiteConfigNow,
  summary: RetakeSummary | undefined,
  reasons: ReadonlyMap<string, UnconfirmedReason | undefined>,
  before: BeforeDocs | "unreadable" | "malformed",
  latest: LatestDeployment,
  now: Date,
): RetakeOffer {
  const [siteId, ...others] = after.siteIds;
  if ((after.kind !== "update-after" && after.kind !== "release-after") || (after.state !== "finalized" && after.state !== "notified")) return { kind: "none" };
  // 集計の無い集計済みの run は形の崩れで、撮り直して直るかを判断できないので出さない
  if (siteId === undefined || others.length > 0 || summary === undefined) return { kind: "none" };
  const { failedShards } = summary;
  const { unconfirmed } = summary.needsDecision;
  if (failedShards.length === 0 && unconfirmed.every((id) => reasons.get(id) === "no_before")) return { kind: "none" };
  // 一時的な読み取りの失敗を先に返さないのは、開き直しても直らないもの（設定に無いサイト、読めない「前」）に開き直しを案内しないため
  if (config.kind === "missing") return { kind: "blocked", condition: "config_mismatch" };
  if (before === "malformed") return { kind: "blocked", condition: "before_failed" };
  if (config.kind === "unreadable" || before === "unreadable") return { kind: "unreadable" };
  const r = beforeCondition({ kind: after.kind, siteId, env: after.env, configHash: config.configHash, imageDigest: after.imageDigest }, before, latest, now);
  return Result.isFailure(r) ? { kind: "blocked", condition: r.error } : { kind: "offer" };
}

// ---- 結果の状態（計画 2.5・3.1「結果の状態」） ----

// decision を省略できるのは、結果画面が読めない判断も最新の行として残すため（除くと 1 つ前の承認が最新になる）
export type DecisionRowOf = DecisionRow & Readonly<{ decision?: Decision }>;
export type ResultState = "settled" | "rejected" | "undecided";

/** latest は 1 つの run の approvals から latestDecisions で作ったもの */
export function resultState(latest: ReadonlyMap<string, DecisionRowOf>, scope: "visual" | "health" | "unconfirmed", resultId: string): ResultState {
  const d = latest.get(decisionTargetKey({ scope, resultId }))?.decision;
  if (d === "reject" && scope !== "unconfirmed") return "rejected";
  const settled = scope === "visual" ? d === "approve" : scope === "health" ? d === "approve" || d === "waive" : d === "waive";
  return settled ? "settled" : "undecided";
}

// ---- 本番デプロイの判定（計画 2.5・P6、spec §5.6） ----

// releaseId を省略できない欄にするのは、releaseId を省略できる欄で読むスキーマ（runDocSchema）の出力をそのまま渡して、読み漏れで全ての判定が no_check になるのを型で止めるため
export type ReleaseRun = Pick<Run, "kind" | "siteIds" | "state" | "startedAt" | "completedAt"> & Readonly<{ releaseId: string | undefined }>;
export type ReleaseSummary = Pick<RunSummary, "perSite" | "needsDecision" | "imagesExpireAt" | "failedShards">;
export type ReleaseApproval = DecisionRowOf & Readonly<{ runId: string }>;
export type ReleaseDocs = Readonly<{
  deploymentGuard: Pick<DeploymentGuard, "latestDeploymentId"> | undefined;
  deployments: ReadonlyMap<string, Pick<Deployment, "recordedAt">>;
  runs: ReadonlyMap<string, ReleaseRun>;
  runSummaries: ReadonlyMap<string, ReleaseSummary>;
  approvals: readonly ReleaseApproval[];
}>;

export type ResultBlockerReason = "pending_approval" | "rejected_remaining" | "unconfirmed" | "attention";
export type Blocker = Readonly<
  | { reason: "no_deployment" | "no_check" | "no_verified_check" }
  | { reason: "capturing" | "failed" | "images_expired"; runId: string }
  | { reason: ResultBlockerReason; runId: string; resultIds: readonly string[] }
>;
/** blockers が空なら「リリースして大丈夫です」。deploymentId は判定に使った最新の記録（「本番に出した」のフォームに持たせる） */
export type ReleaseStatus = Readonly<{ deploymentId: string | undefined; blockers: readonly Blocker[] }>;
type RunBlocker = Exclude<Blocker, { reason: "no_deployment" | "no_check" | "no_verified_check" }>;

const ms = (t: Timestamp | undefined): number | undefined => t?.toMillis();

type Judged = Readonly<{ blockers: readonly RunBlocker[]; compared: boolean; waived: boolean; canVerify: boolean }>;

/**
 * 1 つの「後」の完了（§5.6-4）。blockers は実行ごとの確認不要を見ない未完了の理由、waived は実行ごとの確認不要で完了にしたか（撮影中は付けられないので偽）、
 * canVerify は判断や撮影の完了を待てば条件 3 を満たしうるか。失敗・期限切れ・比べるページが無い「後」は何をしても満たさず、見た目の差し戻しが残る「後」は
 * 差し戻した結果を承認に覆さないと満たさないので、どれも満たしえないとする。条件 3 は実行ごとの確認不要を見ないので、確認不要の有無は問わない
 */
function judgeRun(runId: string, run: ReleaseRun, summary: ReleaseSummary | undefined, approvals: readonly ReleaseApproval[], siteId: string, now: Date): Judged {
  const latest = latestDecisions(approvals);
  const waived = latest.get(decisionTargetKey({ scope: "run" }))?.decision === "waive";
  const only = (reason: "capturing" | "failed"): Judged => ({ blockers: [{ reason, runId }], compared: false, waived, canVerify: false });
  if (run.state === "active") return { ...only("capturing"), waived: false, canVerify: true };
  if (run.state === "failed" || summary === undefined || summary.failedShards.length > 0 || run.completedAt === undefined) return only("failed");
  const states = (scope: "visual" | "health" | "unconfirmed", ids: readonly string[]) => ids.map((id) => ({ id, state: resultState(latest, scope, id) }));
  const visual = states("visual", summary.needsDecision.visual);
  const blockers: RunBlocker[] = [];
  const add = (reason: ResultBlockerReason, ids: readonly string[]) => {
    if (ids.length > 0) blockers.push({ reason, runId, resultIds: ids });
  };
  const remaining = visual.filter((v) => v.state !== "settled");
  const expiresAt = Object.hasOwn(summary.imagesExpireAt, siteId) ? ms(summary.imagesExpireAt[siteId]) : undefined;
  const expired = remaining.length > 0 && (expiresAt === undefined || now.getTime() >= expiresAt);
  if (expired) blockers.push({ reason: "images_expired", runId });
  else {
    add("pending_approval", remaining.filter((v) => v.state === "undecided").map((v) => v.id));
    add("rejected_remaining", remaining.filter((v) => v.state === "rejected").map((v) => v.id));
  }
  add("unconfirmed", states("unconfirmed", summary.needsDecision.unconfirmed).filter((v) => v.state !== "settled").map((v) => v.id));
  add("attention", states("health", summary.needsDecision.health).filter((v) => v.state !== "settled").map((v) => v.id));
  const unchanged = Object.hasOwn(summary.perSite, siteId) ? (summary.perSite[siteId]?.unchanged ?? 0) : 0;
  return { blockers, compared: unchanged > 0 || visual.some((v) => v.state === "settled"), waived, canVerify: !expired && !remaining.some((v) => v.state === "rejected") && (unchanged > 0 || visual.length > 0) };
}

/**
 * spec §5.6 の判定。渡された文書だけを見るので、呼ぶ側はそのサイトの release-after のうち、releaseId が sha のもの、
 * completedAt か startedAt が区切り以後のもの、active の全てと、その runSummaries・approvals を渡す（読み漏れは「大丈夫」に倒れる）
 */
export function releaseStatus(siteId: string, sha: string, docs: ReleaseDocs, now: Date): ReleaseStatus {
  const deploymentId = docs.deploymentGuard?.latestDeploymentId;
  if (deploymentId === undefined) return { deploymentId: undefined, blockers: [{ reason: "no_deployment" }] };
  const deployment = docs.deployments.get(deploymentId);
  // no_deployment にしないのは、導入時の記録が latestDeploymentId のあるサイトを拒否し、案内どおりに進めなくなるため
  if (deployment === undefined) throw new Error(`deploymentGuards/${siteId} が指す deployments/${deploymentId} がありません`);
  const cutoff = deployment.recordedAt.toMillis();

  const approvalsOf = new Map<string, ReleaseApproval[]>();
  for (const a of docs.approvals) {
    const rows = approvalsOf.get(a.runId);
    if (rows === undefined) approvalsOf.set(a.runId, [a]);
    else rows.push(a);
  }

  const runs = [...docs.runs]
    .filter(([, r]) => r.kind === "release-after" && r.siteIds.includes(siteId) && r.state !== "rejected")
    .map(([id, run]) => ({ id, run, judged: judgeRun(id, run, docs.runSummaries.get(id), approvalsOf.get(id) ?? [], siteId, now) }))
    .sort((a, b) => a.run.startedAt.toMillis() - b.run.startedAt.toMillis() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // 同じミリ秒を「後」に入れるのは、ミリ秒に丸めた比較で区切りの直後に終わった「後」を取りこぼさないため
  const afterCutoff = (r: ReleaseRun): boolean =>
    r.state === "active" || (r.state === "failed" ? r.startedAt.toMillis() >= cutoff : (ms(r.completedAt) ?? Number.POSITIVE_INFINITY) >= cutoff);
  const target = runs.filter((r) => r.run.releaseId === sha);
  const verified = target.some((r) => r.judged.compared && r.judged.blockers.length === 0);

  const listed = runs.filter((r) => afterCutoff(r.run) || (!verified && r.run.releaseId === sha));
  // 実行ごとの確認不要で完了にした今回の SHA の「後」も、判断を足せば条件 3 を満たしうるなら、その判断を案内するために理由を並べる。
  // 確認不要の無い今回の SHA の「後」（撮り直しなど）で満たしうるものがあれば、片付けた「後」は並べない
  const pendingRetake = target.some((t) => !t.judged.waived && t.judged.canVerify);
  const shown = (r: (typeof runs)[number]): boolean => !r.judged.waived || (!verified && !pendingRetake && r.run.releaseId === sha && r.judged.canVerify);
  const runBlockers = listed.flatMap((r) => (shown(r) ? r.judged.blockers : []));
  const head: Blocker[] = [];
  if (!verified) {
    if (target.length === 0) head.push({ reason: "no_check" });
    else if (!target.some((t) => t.judged.canVerify)) head.push({ reason: "no_verified_check" });
  }
  return { deploymentId, blockers: [...head, ...runBlockers] };
}
