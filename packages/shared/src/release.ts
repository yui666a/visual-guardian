import { Result } from "@praha/byethrow";
import { decisionTargetKey, type DecisionRow } from "./approvals.ts";
import type { Env } from "./config.ts";
import type { Decision, Deployment, FailedCondition, Run, RunSummary } from "./models.ts";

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

// ---- 結果の状態（計画 2.5・3.1「結果の状態」） ----

export type DecisionRowOf = DecisionRow & Readonly<{ decision: Decision }>;
export type ResultState = "settled" | "rejected" | "undecided";

/** latest は 1 つの run の approvals から latestDecisions で作ったもの */
export function resultState(latest: ReadonlyMap<string, DecisionRowOf>, scope: "visual" | "health" | "unconfirmed", resultId: string): ResultState {
  const d = latest.get(decisionTargetKey({ scope, resultId }))?.decision;
  if (d === "reject" && scope !== "unconfirmed") return "rejected";
  const settled = scope === "visual" ? d === "approve" : scope === "health" ? d === "approve" || d === "waive" : d === "waive";
  return settled ? "settled" : "undecided";
}
