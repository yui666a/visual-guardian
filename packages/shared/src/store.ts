import { Timestamp } from "@google-cloud/firestore";
import { z } from "zod";
import { envSchema } from "./config.ts";
import type { FailReason, PrepareOutcome, RejectReason, Run, RunKind, RunState, RunSummary, Shard, ShardLock, ShardStatus } from "./models.ts";

// ---- 外部 API の差し替え口 ----

export type WorkflowExecutionState = Readonly<{ kind: "state"; state: string } | { kind: "not_found" }>;
export type WorkflowsApi = Readonly<{
  /** 短い実行 ID（`GOOGLE_CLOUD_WORKFLOW_EXECUTION_ID`）で、vg-run の実行の状態を返す。見つからないとき以外の失敗は例外 */
  executionState(execId: string): Promise<WorkflowExecutionState>;
}>;

// Cloud Run の応答はほかの欄も返すので、strict にせず使う欄だけを読む
export const jobExecutionSchema = z.object({
  name: z.string().min(1),
  createTime: z.string().min(1),
  completionTime: z.string().min(1).optional(),
  conditions: z.array(z.object({ type: z.string(), state: z.string().optional(), executionReason: z.string().optional() })).optional(),
  template: z.object({ containers: z.array(z.object({ args: z.array(z.string()).optional() })).optional() }).optional(),
});
export type JobExecution = z.output<typeof jobExecutionSchema>;

export type JobsApi = Readonly<{
  get(job: string, execution: string): Promise<Readonly<{ kind: "found"; execution: JobExecution } | { kind: "not_found" }>>;
  /** ジョブの実行を全てのページをたどって返す。ジョブそのものが無いときは job_not_found */
  list(job: string): Promise<Readonly<{ kind: "found"; executions: readonly JobExecution[] } | { kind: "job_not_found" }>>;
  cancel(job: string, execution: string): Promise<void>;
}>;

export type CaptureBucket = Readonly<{
  /** 上書きしない作成（ifGenerationMatch: 0）。既にあれば、その中身と generation を返す */
  createOnce(path: string, bytes: Buffer): Promise<Readonly<{ kind: "created"; generation: string } | { kind: "exists"; generation: string; bytes: Buffer }>>;
  read(path: string, maxBytes: number): Promise<Readonly<{ kind: "found"; bytes: Buffer } | { kind: "not_found" } | { kind: "too_large" }>>;
}>;

// ---- 実行名と実行の状態 ----

export const shortExecutionName = (name: string): string => name.slice(name.lastIndexOf("/") + 1);

const TERMINAL_CONDITION_STATES: ReadonlySet<string> = new Set(["CONDITION_SUCCEEDED", "CONDITION_FAILED"]);

export function executionDone(e: JobExecution): boolean {
  const conditions = e.conditions ?? [];
  // 取り消しの途中でも Completed が FAILED を示しうるので、終わったとみなすと task が動いている間にロックを外してしまう
  if (conditions.some((c) => c.executionReason === "CANCELLING")) return false;
  const completed = conditions.find((c) => c.type === "Completed");
  return e.completionTime !== undefined || (completed?.state !== undefined && TERMINAL_CONDITION_STATES.has(completed.state));
}

export const executionArgs = (e: JobExecution): readonly string[] | undefined => e.template?.containers?.[0]?.args;

const NOT_FOUND_ENDED_AFTER_MS = 90 * 24 * 60 * 60 * 1000;
const ENDED_STATES = ["SUCCEEDED", "FAILED", "CANCELLED"] as const;
const LIVE_STATES: ReadonlySet<string> = new Set(["ACTIVE", "QUEUED"]);

export type Liveness = Readonly<
  | { kind: "ended"; state: (typeof ENDED_STATES)[number] | "NOT_FOUND" }
  | { kind: "live" }
  | { kind: "unknown"; reason: string }
>;

const isEndedState = (s: string): s is (typeof ENDED_STATES)[number] => ENDED_STATES.some((e) => e === s);

export function workflowLiveness(
  result: WorkflowExecutionState | Readonly<{ kind: "error"; message: string }>,
  startedAt: Date,
  now: Date,
  assumeNotFoundEnded: boolean,
): Liveness {
  switch (result.kind) {
    case "error":
      return { kind: "unknown", reason: result.message };
    case "not_found":
      // 90 日以内の NOT_FOUND は実行名の組み立ての誤りでしか起きないので、終わったとみなすと動いている撮影を取り消しうる
      return assumeNotFoundEnded || now.getTime() - startedAt.getTime() > NOT_FOUND_ENDED_AFTER_MS
        ? { kind: "ended", state: "NOT_FOUND" }
        : { kind: "unknown", reason: "NOT_FOUND within 90 days" };
    case "state":
      if (isEndedState(result.state)) return { kind: "ended", state: result.state };
      if (LIVE_STATES.has(result.state)) return { kind: "live" };
      // UNAVAILABLE と、今後増える状態を動作中とも終わったとも決めない
      return { kind: "unknown", reason: result.state };
  }
}

export async function checkWorkflowLiveness(
  workflows: WorkflowsApi,
  execId: string,
  startedAt: Date,
  now: Date,
  assumeNotFoundEnded: boolean,
): Promise<Liveness> {
  const result = await workflows.executionState(execId).catch((e: unknown) => ({ kind: "error", message: e instanceof Error ? e.message : String(e) }) as const);
  return workflowLiveness(result, startedAt, now, assumeNotFoundEnded);
}

// ---- Firestore の文書（読む欄だけ） ----

type Fits<Model, Read extends Model> = Read;
// satisfies は各要素が型に含まれるかしか見ないので、models.ts の列挙に値が足されたときの漏れはこの向きの制約で捕まえる
type Covers<Schema, Model extends Schema> = Model;

const timestampSchema = z.instanceof(Timestamp);
const runKindSchema = z.enum(["daily", "release-before", "release-after", "update-before", "update-after"] as const satisfies readonly RunKind[]);
const runStateSchema = z.enum(["active", "finalized", "notified", "failed", "rejected"] as const satisfies readonly RunState[]);
const rejectReasonSchema = z.enum([
  "running", "lock_check_failed", "deploying", "version_mismatch", "no_valid_before", "key_conflict", "no_version_url", "bad_version", "unknown_target",
] as const satisfies readonly RejectReason[]);
const failReasonSchema = z.enum(["cancelled", "timeout", "error"] as const satisfies readonly FailReason[]);
const shardStatusSchema = z.enum(["ok", "busy", "lock_check_failed", "sitemap_failed", "version_changed", "prereject", "failed"] as const satisfies readonly ShardStatus[]);
const shardIngestSchema = z.enum(["ok", "failed"]);
const prepareOutcomeKindSchema = z.enum(["created", "existing", "rejected"]);
type EnumsCovered = [
  Covers<z.output<typeof runKindSchema>, RunKind>,
  Covers<z.output<typeof runStateSchema>, RunState>,
  Covers<z.output<typeof rejectReasonSchema>, RejectReason>,
  Covers<z.output<typeof failReasonSchema>, FailReason>,
  Covers<z.output<typeof shardStatusSchema>, ShardStatus>,
  Covers<z.output<typeof shardIngestSchema>, NonNullable<Shard["ingest"]>>,
  Covers<z.output<typeof prepareOutcomeKindSchema>, PrepareOutcome["outcome"]>,
];

// acceptShrink は models.ts に無く contract に追加を頼んでいる欄。models.ts を変えないのは、地図で models.ts が contract の範囲のため
export const runDocSchema = z.object({
  kind: runKindSchema,
  env: envSchema,
  siteIds: z.array(z.string()),
  shards: z.array(z.string()),
  ingestShards: z.array(z.string()).optional(),
  workflowExecution: z.string(),
  jobExecutions: z.record(z.string(), z.string()).optional(),
  ingestExecution: z.string().optional(),
  idempotencyKey: z.string().optional(),
  stgVersionBefore: z.string().optional(),
  imageDigest: z.string(),
  configHashes: z.record(z.string(), z.string()),
  configGenerations: z.record(z.string(), z.string()).optional(),
  // siteSchema で読まないのは、サイト設定のスキーマが変わったときに、それより前の run を後始末や完了確認でも読めなくなるため。使う prepare・finalize が、要る欄だけを検証する
  configSnapshot: z.record(z.string(), z.unknown()),
  baselineUrlCount: z.record(z.string(), z.number()),
  baselineUrlHash: z.record(z.string(), z.string()),
  fixedTime: z.string(),
  startedAt: timestampSchema,
  completedAt: timestampSchema.optional(),
  triggeredBy: z.string(),
  state: runStateSchema,
  rejectReason: rejectReasonSchema.optional(),
  failReason: failReasonSchema.optional(),
  acceptShrink: z.boolean().optional(),
});
export type RunDoc = z.output<typeof runDocSchema>;
type RunFits = Fits<Run & { acceptShrink?: boolean }, RunDoc>;

export const lockDocSchema = z.object({ runId: z.string(), workflowExecution: z.string(), jobExecution: z.string().optional() });
export type LockDoc = z.output<typeof lockDocSchema>;
type LockFits = Fits<ShardLock, LockDoc>;

export const shardDocSchema = z.object({
  status: shardStatusSchema.optional(),
  ingest: shardIngestSchema.optional(),
  stgVersionBefore: z.string().optional(),
  offOriginUrlCount: z.number().optional(),
  skippedUrlCount: z.number().optional(),
  loginFailedRoles: z.array(z.string()).optional(),
  error: z.string().optional(),
});
export type ShardDoc = z.output<typeof shardDocSchema>;
type ShardFits = Fits<Shard, ShardDoc>;

export const prepareOutcomeDocSchema = z.object({
  runId: z.string(),
  outcome: prepareOutcomeKindSchema,
  rejectReason: rejectReasonSchema.optional(),
  createdAt: timestampSchema,
});
export type PrepareOutcomeDoc = z.output<typeof prepareOutcomeDocSchema>;
type PrepareOutcomeFits = Fits<PrepareOutcome, PrepareOutcomeDoc>;

// 集計の中身（perSite・needsDecision など）は finalize が書くだけで store は読まないので、通知の送り直しで読む欄だけを持つ
export const runSummaryNotifyDocSchema = z.object({
  notifiedAt: timestampSchema.optional(),
  notifyAttempts: z.number().int().min(0).optional(),
  notifyFailed: z.boolean().optional(),
});
type RunSummaryNotifyFits = Fits<Pick<RunSummary, "notifiedAt" | "notifyAttempts" | "notifyFailed">, z.output<typeof runSummaryNotifyDocSchema>>;
