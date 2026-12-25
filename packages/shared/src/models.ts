import { createHash } from "node:crypto";
import { Result } from "@praha/byethrow";
import { z } from "zod";
import type { Env, SiteConfig, Viewport } from "./config.ts";
import type { Region } from "./diff.ts";
import type { BlockedRequest, FailedResource, HealthIssue, IgnoreCandidate } from "./manifest.ts";

export type { BlockedRequest, FailedResource, HealthIssue, IgnoreCandidate } from "./manifest.ts";

// ID を素の string にし、文書を状態ごとの判別共用体に分けていないのは、Firestore を読む境界のスキーマを作る P2 で、実際の読み書きに合わせて決めるため

/**
 * Firestore の Timestamp の、使う欄だけの形。@google-cloud/firestore の型にしないのは、判定と画面に Firestore の型を持ち込まないため。
 * Date にしないのは、同じミリ秒の判断の順を seconds と nanoseconds で決めるため
 */
export type Timestamp = Readonly<{ seconds: number; nanoseconds: number; toMillis(): number }>;

const isTimestamp = (v: unknown): v is Timestamp =>
  typeof v === "object" && v !== null && "seconds" in v && typeof v.seconds === "number" && "nanoseconds" in v && typeof v.nanoseconds === "number" && "toMillis" in v && typeof v.toMillis === "function";
/**
 * 受け取った値をそのまま返す。z.object で写しを作らないのは、読んだ時刻を問い合わせと書き込みにも使い、Firestore が写しを時刻ではなく map として書くため。
 * z.custom の述語にしないのは、形の崩れた文書のログの文から、何を期待したか（Timestamp）が消えるため
 */
export const timestampSchema = z.custom<Timestamp>().check((ctx) => {
  if (!isTimestamp(ctx.value)) ctx.issues.push({ code: "invalid_type", expected: "Timestamp", input: ctx.value });
});

/** new Date(t.toMillis()) にしないのは、toMillis() はミリ秒未満を切り捨て、Firestore の toDate() は四捨五入するので、監査ログと通知の時刻が 1 ミリ秒ずれるため */
export const dateOf = (t: Timestamp): Date => new Date(t.seconds * 1000 + Math.round(t.nanoseconds / 1_000_000));

export type RunKind = "daily" | "release-before" | "release-after" | "update-before" | "update-after";
export type RunState = "active" | "finalized" | "notified" | "failed" | "rejected";
export type RejectReason =
  | "running" | "lock_check_failed" | "deploying" | "version_mismatch" | "no_valid_before"
  | "key_conflict" | "no_version_url" | "bad_version" | "unknown_target";
export type FailedCondition =
  | "site_env_mismatch" | "kind_mismatch" | "not_found" | "before_failed" | "not_finished" | "failed_shards"
  | "expired" | "config_mismatch" | "digest_mismatch" | "same_version" | "deployed_since_before";
export type FailReason = "cancelled" | "timeout" | "error";

/** `runs/{runId}` */
export type Run = Readonly<{
  kind: RunKind;
  env: Env;
  siteIds: readonly string[];
  /** サイトの枠。枠に移す前の run には無い */
  slots?: Readonly<Record<string, string>>;
  shards?: readonly string[];
  ingestShards?: readonly string[];
  workflowExecution: string;
  jobExecutions?: Readonly<Record<string, string>>;
  ingestExecution?: string;
  idempotencyKey?: string;
  releaseId?: string;
  stgVersionBefore?: string;
  imageDigest: string;
  configHashes: Readonly<Record<string, string>>;
  configGenerations?: Readonly<Record<string, string>>;
  configSnapshot: unknown;
  baselineUrlCount: Readonly<Record<string, number>>;
  baselineUrlHash: Readonly<Record<string, string>>;
  fixedTime: string;
  startedAt: Timestamp;
  completedAt?: Timestamp;
  triggeredBy: string;
  beforeRunId?: string;
  /** 毎日の見守りで、前回の見守りの後に本番デプロイを記録したサイトとその SHA */
  afterDeployment?: Readonly<Record<string, string>>;
  state: RunState;
  rejectReason?: RejectReason;
  failedCondition?: FailedCondition;
  failReason?: FailReason;
  acceptShrink?: boolean;
}>;

/** `runs/{runId}/baselineUrlChunks/{siteId}_{n}` */
export type BaselineUrlChunk = Readonly<{ siteId: string; n: number; urls: readonly string[] }>;

export type ShardStatus = "ok" | "busy" | "lock_check_failed" | "sitemap_failed" | "version_changed" | "prereject" | "failed";
/** sitemap_failed・prereject の理由と、取り込まなかったシャードの理由（no_manifest・invalid_manifest は撮影ジョブの失敗、ingest_failed は取り込みの失敗） */
export const SHARD_ERRORS = [
  "fetch_failed", "moved_origin", "auth_required", "too_many_urls", "sitemap_shrunk", "version_mismatch", "bad_version", "invalid_manifest", "no_manifest", "ingest_failed",
] as const;
export type ShardError = (typeof SHARD_ERRORS)[number];
/** `runs/{runId}/shards/{siteId}_{env}` */
export type Shard = Readonly<{
  status?: ShardStatus;
  ingest?: "ok" | "failed";
  stgVersionBefore?: string;
  observedVersion?: string;
  versionAtClose?: string;
  urlCount?: number;
  manifestPath?: string;
  offOriginUrlCount?: number;
  skippedUrlCount?: number;
  blockedCount?: number;
  loginFailedRoles?: readonly string[];
  requestLogPath?: string;
  error?: ShardError;
  pageSeconds?: number;
  workflowExecution?: string;
}>;

export type ResultStatus = "captured" | "unchanged" | "changed" | "new" | "missing" | "unconfirmed";
export const UNCONFIRMED_REASONS = [
  "timeout", "denied", "http_4xx", "http_5xx", "page_error", "login_failed", "pin_mismatch", "logged_out", "unstable",
  "no_before", "off_origin", "version_changed", "too_tall", "too_large",
] as const;
export type UnconfirmedReason = (typeof UNCONFIRMED_REASONS)[number];

/** `runs/{runId}/results/{resultId}` */
export type ResultDoc = Readonly<{
  url: string;
  siteId: string;
  env: Env;
  role: string;
  viewport: Viewport;
  status: ResultStatus;
  unconfirmedReason?: UnconfirmedReason;
  healthIssues: readonly Readonly<HealthIssue>[];
  regions: readonly Readonly<Pick<Region, "x" | "y" | "w" | "h">>[];
  heightDelta?: number;
  widthDelta?: number;
  baselineKey: string;
  /** 比較に使った基準画像の版。retired の基準画像の上に出た new では、その retired の版（承認の CAS の期待値） */
  baselineVersion?: number;
  beforeMatchesBaseline?: boolean;
  images: Readonly<{ shot?: string; base?: string; diff?: string; notify?: string }>;
  errors: Readonly<{ httpStatus?: number; pageError?: string; console: readonly string[]; failedResources: readonly Readonly<FailedResource>[] }>;
  blockedRequests: readonly Readonly<BlockedRequest>[];
  ignoreCandidates: readonly Readonly<IgnoreCandidate>[];
  firstSeenAt: Timestamp;
  carriedFrom?: string;
  regionsTotal?: number;
  healthIssuesTotal?: number;
  ignoreCandidatesTotal?: number;
  consoleTotal?: number;
  failedResourcesTotal?: number;
  blockedRequestsTotal?: number;
  truncated?: Readonly<Partial<Record<"regions" | "healthIssues" | "ignoreCandidates" | "console" | "failedResources" | "blockedRequests", true>>>;
}>;

export type ResultCounts = Readonly<Record<"captured" | "unchanged" | "changed" | "new" | "missing" | "unconfirmed" | "carried" | "attention", number>>;

/** `runSummaries/{runId}` */
export type RunSummary = Readonly<{
  perSite: Readonly<Record<string, ResultCounts>>;
  offOriginUrlCount: number;
  skippedUrlCount: number;
  needsDecision: Readonly<{ visual: readonly string[]; health: readonly string[]; unconfirmed: readonly string[] }>;
  imagesExpireAt: Readonly<Record<string, Timestamp>>;
  failedShards: readonly string[];
  notifiedAt?: Timestamp;
  notifyAttempts?: number;
  notifyFailed?: boolean;
}>;

/** `baselines/{baselineKey}` */
export type Baseline = Readonly<{
  url: string;
  version: number;
  object: string;
  generation: string;
  sourceResultPath: string;
  approvedBy: string;
  updatedAt: Timestamp;
  retired?: boolean;
}>;

export type ApprovalScope = "visual" | "health" | "unconfirmed" | "run";
export type Decision = "approve" | "reject" | "waive";

/** `approvals/{auditId}` */
export type Approval = Readonly<{
  auditId: string;
  auditPending: boolean;
  runId: string;
  resultId?: string;
  siteId: string;
  env: Env;
  kind: RunKind;
  scope: ApprovalScope;
  decision: Decision;
  comment: string;
  userSub: string;
  userEmail: string;
  at: Timestamp;
  baselineVersionFrom?: number;
  baselineVersionTo?: number;
  /** update-after の本番で、承認だけを記録して基準を更新しなかった理由 */
  baselineKept?: "before_mismatch" | "advanced" | "exists" | "missing_after";
}>;

/** `prepareOutcomes/{execId}` */
export type PrepareOutcome = Readonly<{
  runId: string;
  outcome: "created" | "existing" | "rejected";
  rejectReason?: RejectReason;
  createdAt: Timestamp;
}>;

/** `deployments/{siteId}_{キーの ui- 以降}` */
export type Deployment = Readonly<{
  auditId: string;
  auditPending: boolean;
  notifyPending: boolean;
  notifyAttempts?: number;
  notifyFailed?: boolean;
  siteId: string;
  sha: string;
  recordedAt: Timestamp;
  recordedBy: Readonly<{ sub: string; email: string }>;
  bypassReason?: string;
  initial?: boolean;
}>;

/** `deploymentGuards/{siteId}` */
export type DeploymentGuard = Readonly<{ latestDeploymentId: string }>;

/** `systemLocks/deploy` */
export type DeployLock = Readonly<{ holder: string; token: string; acquiredAt: Timestamp }>;

/** `locks/{siteId}_{env}` */
export type ShardLock = Readonly<{ runId: string; workflowExecution: string; jobExecution?: string }>;

export type DataClass = SiteConfig["dataClass"];
export type ArtifactImage = "shot" | "base" | "diff" | "notify";

export type InvalidUrl = Readonly<{ kind: "invalid_url" }>;

export const URL_MAX_BYTES = 2_048;

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;
const LONE_PERCENT = /%(?![0-9A-Fa-f]{2})/;
const normalizePercent = (s: string): string =>
  s.replace(/%[0-9A-Fa-f]{2}/g, (m) => {
    const c = String.fromCharCode(Number.parseInt(m.slice(1), 16));
    return UNRESERVED.test(c) ? c : m.toUpperCase();
  });

// %xx のそろえ方は RFC 3986 §6.2.2.1・§6.2.2.2 の構文上の同値だけにする。クエリの並べ替え、+ と %20、末尾の / の有無、
// 予約文字の %xx（/a%2Fb と /a/b）はサーバーが別のページとして扱いうるので、そろえない
export function canonicalUrl(raw: string, base?: string): Result.Result<string, InvalidUrl> {
  const u = URL.parse(raw.trim(), base);
  const invalid = Result.fail({ kind: "invalid_url" } as const);
  if (!u || (u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return invalid;
  // 16 進 2 桁が続かない % を残すと、戻した文字と組んで新しい %xx になり、2 回目の正規化で値が変わる
  if (LONE_PERCENT.test(u.pathname + u.search)) return invalid;
  u.hash = "";
  u.pathname = normalizePercent(u.pathname);
  u.search = normalizePercent(u.search);
  // Buffer.byteLength で数えないのは、返す値が ASCII だけで、文字数と UTF-8 のバイト数が等しいため
  return u.href.length > URL_MAX_BYTES ? invalid : Result.succeed(u.href);
}

export const isCanonicalUrl = (url: string): boolean => {
  const c = canonicalUrl(url);
  return Result.isSuccess(c) && c.value === url;
};

export const pageKey = (url: string): string => {
  const c = canonicalUrl(url);
  if (Result.isFailure(c)) throw new Error("pageKey に正規化できない URL が渡されました");
  const u = new URL(c.value);
  return createHash("sha1").update(u.pathname + u.search).digest("hex").slice(0, 16);
};

// 組み立ての関数が値を検査しないのは、入る値（サイト id・ロール id・runId・実行名）が、設定のスキーマと vg-run の入力検証（手元では run-input.ts）を通ったものだけであるため。
// deploymentId の uiKey は vg-run を通らないので、呼び出す側（vg-web）が ^ui-[0-9a-f-]{36}$ で確かめてから渡す
export type PageRef = Readonly<{ siteId: string; env: Env; role: string; viewport: Viewport; pageKey: string }>;
export const resultId = (p: PageRef): string => `${p.siteId}_${p.env}_${p.role}_${p.viewport}_${p.pageKey}`;
export const baselineKey = resultId;

export const shardId = (siteId: string, env: Env): string => `${siteId}_${env}`;
export const lockId = shardId;
export const baselineUrlChunkId = (siteId: string, n: number): string => `${siteId}_${n}`;
export const deploymentId = (siteId: string, uiKey: string): string => `${siteId}_${uiKey.slice("ui-".length)}`;
export const DEPLOY_LOCK_PATH = "systemLocks/deploy";

export const captureConfigPath = (slot: string, runId: string): string => `${slot}/in/runs/${runId}/config.json`;
export const captureOutDir = (slot: string, siteId: string, runId: string, jobExecution: string, env: Env): string => `${slot}/out/runs/${runId}/${jobExecution}/${shardId(siteId, env)}/`;
export const captureManifestPath = (outDir: string): string => `${outDir}manifest.json`;
export const captureRequestsPath = (outDir: string): string => `${outDir}requests.ndjson`;
export const captureImagePath = (outDir: string, p: Pick<PageRef, "pageKey" | "role" | "viewport">): string => `${outDir}${p.pageKey}_${p.role}_${p.viewport}.png`;

const artifactRunDir = (dataClass: DataClass, runId: string, execId: string, siteId: string, env: Env) => `${dataClass}/runs/${runId}/${execId}/${siteId}/${env}`;
export const artifactImagePath = (dataClass: DataClass, runId: string, execId: string, p: PageRef, image: ArtifactImage): string =>
  `${artifactRunDir(dataClass, runId, execId, p.siteId, p.env)}/${p.role}/${p.viewport}/${p.pageKey}/${image}.png`;
// 計画 3.2 の `.../requests/{shardId}.ndjson` の `...` は、同じ表の画像のパスの `{env}` までと読む。
// ロール id に requests を使っても、ロールの下はフォルダ（viewport）で、ここはファイルなので重ならない
export const artifactRequestsPath = (dataClass: DataClass, runId: string, execId: string, siteId: string, env: Env): string =>
  `${artifactRunDir(dataClass, runId, execId, siteId, env)}/requests/${shardId(siteId, env)}.ndjson`;

export const baselineObjectPath = (p: PageRef, version: number): string => `${p.siteId}/${p.env}/${p.role}/${p.viewport}/${p.pageKey}/v${version}.png`;
export const configGenerationPath = (deployUuid: string): string => `sites/${deployUuid}.json`;
/** 設定の世代と、撮影ジョブに渡す config.json を読むときの上限 */
export const CONFIG_MAX_BYTES = 20 * 1024 * 1024;
export const CONFIG_ACTIVE_PATH = "sites/active";

/** 種類の呼び名。通知（`capture/src/notify.ts`）と結果画面で同じ呼び名を使う */
export const RUN_KIND_NAMES = {
  daily: "毎日の見守り",
  "release-before": "リリース前チェック（デプロイ前）",
  "release-after": "リリース前チェック（デプロイ後）",
  "update-before": "更新前後チェック（更新前）",
  "update-after": "更新前後チェック（更新後）",
} as const satisfies Record<RunKind, string>;
