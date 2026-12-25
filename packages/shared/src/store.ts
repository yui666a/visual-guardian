import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { FieldPath, FieldValue, Timestamp, type DocumentReference, type DocumentSnapshot, type Firestore, type Transaction } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { z } from "zod";
import type { BlobStore } from "./blob.ts";
import { captureInputBytes, captureInputSchema, FIXED_TIME, runKindSchema, type CaptureInput } from "./capture-input.ts";
import { ALL_SITES, ANON_ROLE, canonicalJson, configHash, envSchema, siteSchema, slotSchema, viewportSchema, type Env, type SiteConfig, type Viewport } from "./config.ts";
import { MANIFEST_MAX_BYTES, parseManifest, RELEASE_SHA, type ManifestExpect } from "./manifest.ts";
import { beforeCondition, pairCondition } from "./release.ts";
import {
  baselineUrlChunkId, captureConfigPath, captureManifestPath, captureOutDir, dateOf, DEPLOY_LOCK_PATH, lockId, shardId, timestampSchema,
  SHARD_ERRORS, type ApprovalScope, type Baseline, type BaselineUrlChunk, type Decision, type Deployment, type DeploymentGuard, type FailedCondition, type FailReason, type PrepareOutcome, type RejectReason, type ResultCounts, type ResultDoc, type ResultStatus, type Run, type RunKind, type RunState, type RunSummary,
  type Shard, type ShardLock, type ShardStatus,
} from "./models.ts";

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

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

// ---- 実行名と実行の状態 ----

export const shortExecutionName = (name: string): string => name.slice(name.lastIndexOf("/") + 1);

const TERMINAL_CONDITION_STATES: ReadonlySet<string> = new Set(["CONDITION_SUCCEEDED", "CONDITION_FAILED"]);

const executionCancelling = (e: JobExecution): boolean => (e.conditions ?? []).some((c) => c.executionReason === "CANCELLING");

export function executionDone(e: JobExecution): boolean {
  // 取り消しの途中でも Completed が FAILED を示しうるので、終わったとみなすと task が動いている間にロックを外してしまう
  if (executionCancelling(e)) return false;
  const completed = (e.conditions ?? []).find((c) => c.type === "Completed");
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

export const isEndedState = (s: string): s is (typeof ENDED_STATES)[number] => ENDED_STATES.some((e) => e === s);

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
  const result = await workflows.executionState(execId).catch((e: unknown) => ({ kind: "error", message: messageOf(e) }) as const);
  return workflowLiveness(result, startedAt, now, assumeNotFoundEnded);
}

// ---- Firestore の文書（読む欄だけ） ----

type Fits<Model, Read extends Model> = Read;
// satisfies は各要素が型に含まれるかしか見ないので、models.ts の列挙に値が足されたときの漏れはこの向きの制約で捕まえる
type Covers<Schema, Model extends Schema> = Model;

const runStateSchema = z.enum(["active", "finalized", "notified", "failed", "rejected"] as const satisfies readonly RunState[]);
const rejectReasonSchema = z.enum([
  "running", "lock_check_failed", "deploying", "version_mismatch", "no_valid_before", "key_conflict", "no_version_url", "bad_version", "unknown_target",
] as const satisfies readonly RejectReason[]);
const failReasonSchema = z.enum(["cancelled", "timeout", "error"] as const satisfies readonly FailReason[]);
const shardStatusSchema = z.enum(["ok", "busy", "lock_check_failed", "sitemap_failed", "version_changed", "prereject", "failed"] as const satisfies readonly ShardStatus[]);
const shardIngestSchema = z.enum(["ok", "failed"]);
const resultStatusSchema = z.enum(["captured", "unchanged", "changed", "new", "missing", "unconfirmed"] as const satisfies readonly ResultStatus[]);
const prepareOutcomeKindSchema = z.enum(["created", "existing", "rejected"]);
const failedConditionSchema = z.enum([
  "site_env_mismatch", "kind_mismatch", "not_found", "before_failed", "not_finished", "failed_shards",
  "expired", "config_mismatch", "digest_mismatch", "same_version", "deployed_since_before",
] as const satisfies readonly FailedCondition[]);
type EnumsCovered = [
  Covers<z.output<typeof resultStatusSchema>, ResultStatus>,
  Covers<z.output<typeof runStateSchema>, RunState>,
  Covers<z.output<typeof rejectReasonSchema>, RejectReason>,
  Covers<z.output<typeof failReasonSchema>, FailReason>,
  Covers<z.output<typeof shardStatusSchema>, ShardStatus>,
  Covers<z.output<typeof shardIngestSchema>, NonNullable<Shard["ingest"]>>,
  Covers<z.output<typeof prepareOutcomeKindSchema>, PrepareOutcome["outcome"]>,
  Covers<z.output<typeof failedConditionSchema>, FailedCondition>,
];

export const runDocSchema = z.object({
  kind: runKindSchema,
  env: envSchema,
  siteIds: z.array(z.string()),
  slots: z.record(z.string(), slotSchema).optional(),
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
  beforeRunId: z.string().optional(),
  releaseId: z.string().optional(),
  afterDeployment: z.record(z.string(), z.string()).optional(),
  state: runStateSchema,
  rejectReason: rejectReasonSchema.optional(),
  failedCondition: failedConditionSchema.optional(),
  failReason: failReasonSchema.optional(),
  acceptShrink: z.boolean().optional(),
});
export type RunDoc = z.output<typeof runDocSchema>;
type RunFits = Fits<Run, RunDoc>;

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
  error: z.enum(SHARD_ERRORS).optional(),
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

// latestDeploymentId を省略できる欄にするのは、導入時の記録の前（文書はあるが欄が無い）を「記録が無い」と読むため
// ID の形を確かめるのは、/ を含む値で deployments の外の文書を読まないため
export const deploymentGuardDocSchema = z.object({ latestDeploymentId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/).optional() });
type DeploymentGuardFits = Fits<Partial<DeploymentGuard>, z.output<typeof deploymentGuardDocSchema>>;
// approvals.ts の deploymentDocSchema（監査ログの欄を全て読む）と別にするのは、組の条件と表示に要る欄だけで読むため
export const deploymentShaDocSchema = z.object({ sha: z.string(), recordedAt: timestampSchema, initial: z.boolean().optional() });
type DeploymentFits = Fits<Pick<Deployment, "sha" | "recordedAt" | "initial">, z.output<typeof deploymentShaDocSchema>>;

/** 組の条件に使う集計の欄。画面（web の beforeDocs）も同じスキーマで読み、画面と prepare で組にできるかを食い違わせない */
export const failedShardsOnlySchema = z.object({ failedShards: z.array(z.string()) });

// 投稿に使う中身（notifySummarySchema）と一緒に読まないのは、中身の崩れで、送り直しの回数の記録まで止めないため
export const runSummaryNotifyDocSchema = z.object({
  notifiedAt: timestampSchema.optional(),
  notifyAttempts: z.number().int().min(0).optional(),
  notifyFailed: z.boolean().optional(),
});
type RunSummaryNotifyFits = Fits<Pick<RunSummary, "notifiedAt" | "notifyAttempts" | "notifyFailed">, z.output<typeof runSummaryNotifyDocSchema>>;

// ---- 依存 ----

export type Deps = Readonly<{
  db: Firestore;
  workflows: WorkflowsApi;
  jobs: JobsApi;
  capture: Pick<BlobStore, "createOnce" | "read">;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  warn: (event: string, fields: Readonly<Record<string, unknown>>) => void;
}>;

export const captureJobName = (slot: string): string => `vg-cap-${slot}`;

/** run に記録した、サイトの枠 */
export function slotOf(run: Pick<RunDoc, "slots">, siteId: string): string {
  const slot = run.slots?.[siteId];
  if (slot === undefined) throw new Error(`run に ${siteId} の枠がありません`);
  return slot;
}
export const INGEST_JOB_NAME = "vg-ingest";
const CANCEL_POLL_MS = 5_000;
const CANCEL_POLL_ATTEMPTS = 60;

const runRef = (db: Firestore, runId: string) => db.collection("runs").doc(runId);
const lockRefById = (db: Firestore, shard: string) => db.collection("locks").doc(shard);
const lockRef = (db: Firestore, siteId: string, env: Env) => lockRefById(db, lockId(siteId, env));

const parseDoc = <T>(schema: z.ZodType<T>, snap: DocumentSnapshot): T | undefined => (snap.exists ? schema.parse(snap.data()) : undefined);

// ---- Cloud Run の実行の終わりの判定と取り消し ----

const listExecutions = async (deps: Pick<Deps, "jobs" | "warn">, job: string): Promise<readonly JobExecution[]> => {
  const listed = await deps.jobs.list(job);
  if (listed.kind === "found") return listed.executions;
  deps.warn("job_not_found", { job });
  return [];
};

export async function jobExecutionDone(deps: Pick<Deps, "jobs" | "warn">, job: string, execution: string): Promise<boolean> {
  const got = await deps.jobs.get(job, execution);
  if (got.kind === "found") return executionDone(got.execution);
  const listed = await listExecutions(deps, job);
  const same = listed.find((e) => shortExecutionName(e.name) === execution);
  if (same !== undefined) return executionDone(same);
  deps.warn("job_execution_not_found", { job, execution });
  return true;
}

export async function cancelJobExecution(deps: Pick<Deps, "jobs" | "warn">, job: string, execution: string): Promise<void> {
  try {
    await deps.jobs.cancel(job, execution);
  } catch (e) {
    // 別の後始末が先に取り消した実行（取り消しの途中）への取り消しも失敗しうるので、終わったかは呼び出し側の待ちで確かめる
    const got = await deps.jobs.get(job, execution);
    const settled = got.kind === "found" ? executionDone(got.execution) || executionCancelling(got.execution) : await jobExecutionDone(deps, job, execution);
    if (!settled) throw e;
  }
}

type JobRef = Readonly<{ job: string; execution: string }>;

// 1 つの取り消しの失敗で残りを取り消さずに終わると、重複した撮影ジョブが動いたままロックが外れうるので、全てを試してから失敗を返す
async function cancelAndWait(deps: Pick<Deps, "jobs" | "warn" | "sleep">, targets: readonly JobRef[]): Promise<void> {
  const errors: unknown[] = [];
  const cancelled: JobRef[] = [];
  for (const t of targets) {
    await cancelJobExecution(deps, t.job, t.execution).then(() => void cancelled.push(t), (e: unknown) => void errors.push(e));
  }
  let pending: readonly JobRef[] = cancelled;
  for (let i = 0; pending.length > 0; i++) {
    if (i >= CANCEL_POLL_ATTEMPTS) {
      throw new AggregateError(errors, `撮影ジョブの取り消しが終わりません: ${pending.map((t) => t.execution).join(", ")}（取り消しの失敗: ${errors.map(messageOf).join("; ") || "無し"}）`);
    }
    if (i > 0) await deps.sleep(CANCEL_POLL_MS);
    const done = await Promise.all(pending.map((t) => jobExecutionDone(deps, t.job, t.execution)));
    pending = pending.filter((_, k) => !done[k]);
  }
  if (errors.length > 0) throw new AggregateError(errors, `撮影ジョブの取り消しに失敗しました: ${errors.map(messageOf).join("; ")}`);
}

/**
 * run の撮影ジョブ。枠の無いサイトを例外にしないのは、後始末が止まるとロックが残るため（Workflows は、枠が無ければ撮影ジョブを起動しない）。
 * 枠に移す前の run のサイトごとのジョブも、枠への切り替えのデプロイで付与ごと消えていて、参照が 403 で失敗するので返さない
 */
const captureJobsOf = (run: RunDoc, sites: readonly string[]): readonly Readonly<{ siteId: string; job: string }>[] =>
  sites.flatMap((siteId) => {
    const slot = run.slots?.[siteId];
    return slot === undefined ? [] : [{ siteId, job: captureJobName(slot) }];
  });

const hasRunArg = (e: JobExecution, runId: string): boolean | undefined => executionArgs(e)?.includes(runId);

// run の文書全体ではなく jobExecutions の欄だけを検証する（ほかの欄の不備では止めない）。この欄の不備を safeParse で飛ばさないのは、
// その run の撮影ジョブが取り消しの除外から漏れ、動いている撮影を取り消す側に倒れるため。この欄が崩れていれば後始末は例外で止まる
const jobExecutionsOnlySchema = z.object({ jobExecutions: z.record(z.string(), z.string()).optional() });

async function otherActiveJobExecutions(db: Firestore, runId: string): Promise<ReadonlySet<string>> {
  const active = await db.collection("runs").where("state", "==", "active").get();
  return new Set(
    active.docs.filter((d) => d.id !== runId).flatMap((d) => Object.values(jobExecutionsOnlySchema.parse(d.data()).jobExecutions ?? {}).map(shortExecutionName)),
  );
}

async function cancelCaptureJobs(deps: Deps, runId: string, run: RunDoc, sites: readonly string[]): Promise<void> {
  const others = await otherActiveJobExecutions(deps.db, runId);
  const targets: JobRef[] = [];
  for (const { siteId, job } of captureJobsOf(run, sites)) {
    const recorded = run.jobExecutions?.[siteId];
    const names = new Set<string>();
    if (recorded !== undefined && !(await jobExecutionDone(deps, job, shortExecutionName(recorded)))) names.add(shortExecutionName(recorded));
    for (const e of await listExecutions(deps, job)) {
      const name = shortExecutionName(e.name);
      if (executionDone(e) || others.has(name) || names.has(name)) continue;
      const ofThisRun = hasRunArg(e, runId);
      // 引数の読めない実行を作成の時刻で絞って取り消さないのは、同じ枠の別の run（枠を引き継いだサイトを含む）の撮影を取り消しうるため
      if (ofThisRun === undefined) deps.warn("job_args_unreadable", { job, execution: name });
      if (ofThisRun === true) names.add(name);
    }
    for (const execution of names) targets.push({ job, execution });
  }
  await cancelAndWait(deps, targets);
}

async function cancelDuplicates(deps: Deps, runId: string, run: RunDoc, sites: readonly string[]): Promise<void> {
  const others = await otherActiveJobExecutions(deps.db, runId);
  const recordedJobs = [
    ...captureJobsOf(run, sites).flatMap(({ siteId, job }) => {
      const recorded = run.jobExecutions?.[siteId];
      return recorded === undefined ? [] : [{ job, recorded: shortExecutionName(recorded) }];
    }),
    ...(run.ingestExecution === undefined ? [] : [{ job: INGEST_JOB_NAME, recorded: shortExecutionName(run.ingestExecution) }]),
  ];
  const targets: JobRef[] = [];
  for (const { job, recorded } of recordedJobs) {
    for (const e of await listExecutions(deps, job)) {
      const name = shortExecutionName(e.name);
      if (name === recorded || executionDone(e) || others.has(name)) continue;
      const ofThisRun = hasRunArg(e, runId);
      // 正常に進んでいる run なので、引数が読めない実行を作成の時刻で絞って取り消すことはしない。代わりに、重複を見逃しうることを知らせる
      if (ofThisRun === undefined) deps.warn("job_args_unreadable", { job, execution: name });
      if (ofThisRun === true) targets.push({ job, execution: name });
    }
  }
  await cancelAndWait(deps, targets);
}

// ---- 共通の後始末 ----

export type CleanupSteps = "all" | "cancel" | "dedupe";
// sites を all で受け付けないのは、指定外のサイトの撮影ジョブを止めないまま、run の全シャードのロックを外してしまうため
export type CleanupInput =
  | Readonly<{ runId: string; execId: string; steps: "all"; skipLiveness?: boolean; assumeNotFoundEnded?: boolean; failReason?: FailReason }>
  | Readonly<{ runId: string; execId: string; steps: Exclude<CleanupSteps, "all">; sites?: readonly string[] }>;
// 失敗を Result にしないのは、run が無い・持ち主が動いているも、呼び出し側が分岐して扱う正規の結果で失敗ではないため
export type CleanupOutcome = Readonly<
  | { kind: "missing" }
  | { kind: "live" }
  | { kind: "unknown"; reason: string }
  // transitioned は、この呼び出しが run を終わりの状態にしたとき true。投稿を書いた側だけが送るため
  | { kind: "done"; state: RunState; transitioned: boolean }
>;

// shards の記録の prereject（取り込みが manifest を検証してから書いたもの）を読む形
const prerejectShardSchema = z.object({ status: z.literal("prereject"), error: z.enum(["version_mismatch", "bad_version"]) });

// 取り込みと同じ検証（runId・シャード・イメージダイジェスト・種類と理由の組み合わせ）を通った manifest の prereject だけを拒否の理由にする
export function manifestExpect(runId: string, run: RunDoc, siteId: string): ManifestExpect | undefined {
  const site = siteSchema.safeParse(run.configSnapshot[siteId]);
  const env = site.success ? site.data.environments[run.env] : undefined;
  if (!site.success || env === undefined) return undefined;
  return {
    runId,
    shardId: shardId(siteId, run.env),
    imageDigest: run.imageDigest,
    baseUrl: env.baseUrl,
    roles: site.data.roles.length === 0 ? [ANON_ROLE] : site.data.roles.map((r) => r.id),
    viewports: site.data.viewports,
    kind: run.kind,
    shardCount: run.shards.length,
    maxPages: site.data.pages.maxPages,
  };
}

async function prerejectReason(deps: Deps, runId: string, run: RunDoc): Promise<"version_mismatch" | "bad_version" | undefined> {
  const [siteId] = run.siteIds;
  const execution = siteId === undefined ? undefined : run.jobExecutions?.[siteId];
  if (!run.kind.startsWith("release-") || run.shards.length !== 1 || siteId === undefined || execution === undefined || run.slots?.[siteId] === undefined) return undefined;
  const path = captureManifestPath(captureOutDir(slotOf(run, siteId), siteId, runId, shortExecutionName(execution), run.env));
  // 読めないときを例外にしないのは、GCS の一時的な失敗で後始末全体が止まり、run とロックが残り続けないため（拒否ではなく失敗にする）
  const read = await deps.capture.read(path, MANIFEST_MAX_BYTES).catch((e: unknown) => {
    deps.warn("manifest_unreadable", { path, error: messageOf(e) });
    return undefined;
  });
  const expect = manifestExpect(runId, run, siteId);
  if (read?.kind !== "found" || expect === undefined) return undefined;
  const parsed = parseManifest(parseJsonOrUndefined(read.bytes), expect);
  return Result.isSuccess(parsed) && parsed.value.status === "prereject" ? parsed.value.error : undefined;
}

const parseJsonOrUndefined = (bytes: Buffer): unknown => {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
};

export async function cleanupRun(deps: Deps, input: CleanupInput): Promise<CleanupOutcome> {
  const run = parseDoc(runDocSchema, await runRef(deps.db, input.runId).get());
  if (run === undefined) return { kind: "missing" };
  if (input.steps !== "all") {
    const sites = input.sites ?? run.siteIds;
    await (input.steps === "dedupe" ? cancelDuplicates(deps, input.runId, run, sites) : cancelCaptureJobs(deps, input.runId, run, sites));
    return { kind: "done", state: run.state, transitioned: false };
  }
  let failReason = input.failReason ?? "error";
  if (run.state === "active" && input.skipLiveness !== true && input.execId !== run.workflowExecution) {
    const liveness = await checkWorkflowLiveness(deps.workflows, run.workflowExecution, dateOf(run.startedAt), deps.now(), input.assumeNotFoundEnded === true);
    if (liveness.kind !== "ended") return liveness;
    if (liveness.state === "CANCELLED") failReason = "cancelled";
  }
  const capturing = run.state !== "finalized" && run.state !== "notified";
  if (capturing) await cancelCaptureJobs(deps, input.runId, run, run.siteIds);
  const rejectReason = run.state === "active" ? await prerejectReason(deps, input.runId, run) : undefined;
  const result = await deps.db.runTransaction(async (tx): Promise<{ state: RunState; transitioned: boolean } | undefined> => {
    const current = parseDoc(runDocSchema, await tx.get(runRef(deps.db, input.runId)));
    if (current === undefined) return undefined;
    const locks = await Promise.all(current.shards.map(async (shard) => ({ ref: lockRefById(deps.db, shard), lock: parseDoc(lockDocSchema, await tx.get(lockRefById(deps.db, shard))) })));
    for (const { ref, lock } of locks) if (lock?.runId === input.runId) tx.delete(ref);
    if (current.state !== "active") return { state: current.state, transitioned: false };
    const state: RunState = rejectReason === undefined ? "failed" : "rejected";
    tx.update(runRef(deps.db, input.runId), {
      state,
      ...(rejectReason === undefined ? { failReason } : { rejectReason }),
      completedAt: FieldValue.serverTimestamp(),
    });
    return { state, transitioned: true };
  });
  if (result === undefined) return { kind: "missing" };
  if (capturing) await cancelOrphanCaptures(deps, input.runId, run);
  return { kind: "done", ...result };
}

// Workflows を取り消したときに起動の要求が途中だと、撮影ジョブの実行は一覧を取った後に遅れて作られうる。
// 例外にしないのは、ロックも run の状態も書き終えていて、ここで止めても戻せないため。
// 引数が読めない実行を作成の時刻で取り消さないのは、ロックを外した後は、次の run が起動した実行と見分けられないため
async function cancelOrphanCaptures(deps: Deps, runId: string, run: RunDoc): Promise<void> {
  try {
    const others = await otherActiveJobExecutions(deps.db, runId);
    for (const { job } of captureJobsOf(run, run.siteIds)) {
      for (const e of await listExecutions(deps, job)) {
        const name = shortExecutionName(e.name);
        if (executionDone(e) || others.has(name)) continue;
        const ofThisRun = hasRunArg(e, runId);
        if (ofThisRun === undefined) deps.warn("job_args_unreadable", { job, execution: name });
        if (ofThisRun !== true) continue;
        deps.warn("orphan_capture", { runId, job, execution: name });
        await cancelJobExecution(deps, job, name).catch((err: unknown) => deps.warn("orphan_capture_cancel_failed", { runId, job, execution: name, error: messageOf(err) }));
      }
    }
  } catch (e) {
    deps.warn("orphan_capture_check_failed", { runId, error: messageOf(e) });
  }
}

export type UnlockSiteOutcome = Readonly<{
  siteId: string;
  /** そのサイトのロックが指していた run。後始末が終わりの状態にした run に、呼び出し側が投稿するため */
  runId?: string;
  outcome: CleanupOutcome | { kind: "no_lock" } | { kind: "orphan_lock_deleted" } | { kind: "lock_changed" } | { kind: "error"; message: string };
}>;

// 1 つのサイトの失敗で残りのサイトを解放しないまま終わらないよう、全てのサイトを試す。失敗があったかは呼び出し側が outcome で見て、終了コードにする
export async function unlockSites(
  deps: Deps,
  input: Readonly<{ siteIds: readonly string[]; env: Env; execId: string; assumeNotFoundEnded?: boolean }>,
): Promise<readonly UnlockSiteOutcome[]> {
  const outcomes: UnlockSiteOutcome[] = [];
  for (const siteId of input.siteIds) {
    const result = await unlockSite(deps, siteId, input).catch((e: unknown) => ({ outcome: { kind: "error", message: messageOf(e) } }) as const);
    outcomes.push({ siteId, ...result });
  }
  return outcomes;
}

async function unlockSite(
  deps: Deps,
  siteId: string,
  input: Readonly<{ env: Env; execId: string; assumeNotFoundEnded?: boolean }>,
): Promise<Omit<UnlockSiteOutcome, "siteId">> {
  const ref = lockRef(deps.db, siteId, input.env);
  const lock = parseDoc(lockDocSchema, await ref.get());
  if (lock === undefined) return { outcome: { kind: "no_lock" } };
  const runId = lock.runId;
  try {
    const outcome = await cleanupRun(deps, { runId, execId: input.execId, steps: "all", assumeNotFoundEnded: input.assumeNotFoundEnded });
    if (outcome.kind !== "missing") return { runId, outcome };
    const deleted = await deps.db.runTransaction(async (tx) => {
      const current = parseDoc(lockDocSchema, await tx.get(ref));
      const orphan = current?.runId === lock.runId && !(await tx.get(runRef(deps.db, lock.runId))).exists;
      if (orphan) tx.delete(ref);
      return orphan;
    });
    return { runId, outcome: deleted ? { kind: "orphan_lock_deleted" } : { kind: "lock_changed" } };
  } catch (e) {
    return { runId, outcome: { kind: "error", message: messageOf(e) } };
  }
}

// ---- prepare: 対象の決定と、基準画像がある URL ----

export type PrepareRequest = Readonly<{
  kind: RunKind;
  runId: string;
  siteId?: string;
  env: Env;
  execId: string;
  triggeredBy: string;
  acceptShrink?: boolean;
  /** release-after だけ。STG に入れた commit SHA */
  releaseId?: string;
  /** release-after・update-after の組にする「前」 */
  beforeRunId?: string;
}>;

export type Targets = Readonly<{ kind: "ok"; sites: readonly SiteConfig[] } | { kind: "rejected"; reason: "unknown_target" | "no_version_url" }>;

/** 毎日の見守りの対象（見守り中で、その環境を持つサイト） */
export const watchedSites = (sites: readonly SiteConfig[], env: Env): readonly SiteConfig[] => sites.filter((s) => s.state === "active" && s.environments[env] !== undefined);

/** サイトの結果を通知チャンネルに出すか。準備中と停止中のサイトは、通知を切ったサイトと同じに扱う */
export const notifiesChannel = (site: Pick<SiteConfig, "notify" | "state">): boolean => site.notify && site.state === "active";

export function resolveTargets(req: Pick<PrepareRequest, "kind" | "siteId" | "env">, sites: readonly SiteConfig[]): Targets {
  if (req.siteId === undefined) {
    if (req.kind !== "daily") return { kind: "rejected", reason: "unknown_target" };
    const watched = watchedSites(sites, req.env);
    return watched.length === 0 ? { kind: "rejected", reason: "unknown_target" } : { kind: "ok", sites: watched };
  }
  const site = sites.find((s) => s.id === req.siteId);
  const env = site?.environments[req.env];
  if (site === undefined || env === undefined) return { kind: "rejected", reason: "unknown_target" };
  if (req.kind.startsWith("release-")) {
    if (site.kind !== "app") return { kind: "rejected", reason: "unknown_target" };
    if (env.versionUrl === undefined) return { kind: "rejected", reason: "no_version_url" };
  }
  return { kind: "ok", sites: [site] };
}

// 画面と運用チームが見る値で、判定には使わない。runId の形は計画 3.1 の表で決まる
export function idempotencyKeyOf(runId: string, siteId: string | undefined): string {
  if (runId.startsWith("ui-")) return `ui-${runId.slice(-36)}`;
  if (runId.startsWith("ops-")) return `ops-${runId.slice(`ops-${siteId ?? ALL_SITES}-`.length)}`;
  return runId;
}

const baselineUrlDocSchema = z.object({ url: z.string(), retired: z.boolean().optional() });
type BaselineUrlFits = Fits<Pick<Baseline, "url" | "retired">, z.output<typeof baselineUrlDocSchema>>;

export async function readBaselineUrls(deps: Pick<Deps, "db" | "warn">, siteId: string, env: Env): Promise<readonly string[]> {
  const db = deps.db;
  const prefix = `${shardId(siteId, env)}_`;
  const snap = await db
    .collection("baselines")
    .where(FieldPath.documentId(), ">=", prefix)
    .where(FieldPath.documentId(), "<", `${shardId(siteId, env)}\``)
    .get();
  // retired を != で絞らないのは、欄の無い文書（普段の基準画像）を返さなくなるため
  // 一覧は撮る URL の並べ方にしか使わないので、形の崩れた 1 件で全サイトの prepare を止めず、警告して飛ばす。
  // 飛ばした URL は後ろに回り、maxPages を超えるサイトでは撮られなくなりうる（見つからなくなったページにもならない）。気付くのは baseline_unreadable の警告になる
  const urls = snap.docs.flatMap((d) => {
    const parsed = baselineUrlDocSchema.safeParse(d.data());
    if (!parsed.success) deps.warn("baseline_unreadable", { baselineKey: d.id });
    return parsed.success && parsed.data.retired !== true ? [parsed.data.url] : [];
  });
  return [...new Set(urls)].sort();
}

const CHUNK_MAX_BYTES = 900 * 1024;
// Firestore は文字列を UTF-8 のバイト数 + 1 で数える。配列の要素ごとの重さは公式に無いので、余裕を見て 16 バイトを足す
const urlWeight = (url: string): number => Buffer.byteLength(url, "utf8") + 16;

export function chunkUrls(urls: readonly string[]): readonly (readonly string[])[] {
  const chunks: string[][] = [];
  let size = CHUNK_MAX_BYTES;
  for (const url of urls) {
    if (size + urlWeight(url) > CHUNK_MAX_BYTES) {
      chunks.push([]);
      size = 0;
    }
    chunks.at(-1)?.push(url);
    size += urlWeight(url);
  }
  return chunks;
}

const urlsHash = (urls: readonly string[]): string => createHash("sha256").update(canonicalJson(urls)).digest("hex");

// ---- ロックの取得 ----

const shardRef = (db: Firestore, runId: string, shard: string) => runRef(db, runId).collection("shards").doc(shard);
const LOCK_ATTEMPTS = 3;

// 取れなかったことを Result にしないのは、busy・lock_check_failed も呼び出し側がシャードに記録する正規の結果で、失敗ではないため
export type LockResult = Readonly<
  | { kind: "acquired" }
  | { kind: "busy" }
  | { kind: "lock_check_failed"; reason: string }
  | { kind: "not_active" }
  | { kind: "recorded"; status: ShardStatus | undefined }
>;
// released は、ロックを取るために後始末した持ち主の run。終わりの状態を書いた側が拒否・失敗の投稿を送るため、呼び出し側に返す
export type LockOutcome = LockResult & Readonly<{ released: readonly ReleasedOwner[] }>;
export type ReleasedOwner = Readonly<{ runId: string; outcome: CleanupOutcome }>;

type LockAttempt = LockResult | Readonly<{ kind: "held"; owner: string }>;

export async function acquireShardLock(deps: Deps, runId: string, execId: string, shard: string): Promise<LockOutcome> {
  const lock = lockRefById(deps.db, shard);
  const released: ReleasedOwner[] = [];
  for (let attempt = 0; ; attempt++) {
    const tried = await deps.db.runTransaction(async (tx): Promise<LockAttempt> => {
      const own = parseDoc(runDocSchema, await tx.get(runRef(deps.db, runId)));
      if (own?.state !== "active") return { kind: "not_active" };
      const recorded = await tx.get(shardRef(deps.db, runId, shard));
      if (recorded.exists) return { kind: "recorded", status: shardDocSchema.parse(recorded.data()).status };
      const current = parseDoc(lockDocSchema, await tx.get(lock));
      if (current?.runId === runId) return { kind: "acquired" };
      if (current !== undefined && (await tx.get(runRef(deps.db, current.runId))).exists) return { kind: "held", owner: current.runId };
      tx.set(lock, { runId, workflowExecution: execId });
      return { kind: "acquired" };
    });
    if (tried.kind !== "held") return { ...tried, released };
    if (attempt >= LOCK_ATTEMPTS) return { kind: "busy", released };
    const freed = await releaseStaleOwner(deps, tried.owner, execId).catch((e: unknown) => ({ kind: "lock_check_failed", reason: messageOf(e) }) as const);
    if (freed.kind !== "released") return { ...freed, released };
    released.push({ runId: tried.owner, outcome: freed.outcome });
  }
}

async function releaseStaleOwner(
  deps: Deps,
  owner: string,
  execId: string,
): Promise<Readonly<{ kind: "released"; outcome: CleanupOutcome } | { kind: "busy" } | { kind: "lock_check_failed"; reason: string }>> {
  const run = parseDoc(runDocSchema, await runRef(deps.db, owner).get());
  if (run === undefined) return { kind: "released", outcome: { kind: "missing" } };
  let failReason: FailReason = "error";
  if (run.state === "active") {
    const liveness = await checkWorkflowLiveness(deps.workflows, run.workflowExecution, dateOf(run.startedAt), deps.now(), false);
    if (liveness.kind === "live") return { kind: "busy" };
    if (liveness.kind === "unknown") return { kind: "lock_check_failed", reason: liveness.reason };
    if (liveness.state === "CANCELLED") failReason = "cancelled";
  }
  const outcome = await cleanupRun(deps, { runId: owner, execId, steps: "all", skipLiveness: true, failReason });
  return { kind: "released", outcome };
}

// ---- prepare ----

export type PrepareResult = Readonly<{
  runId: string;
  outcome: "created" | "existing" | "rejected";
  rejectReason?: RejectReason;
  state?: RunState;
  releasedOwners: readonly ReleasedOwner[];
}>;

type Decided = Readonly<{ outcome: PrepareOutcome["outcome"]; rejectReason?: RejectReason }>;

export async function prepareRun(
  deps: Deps,
  req: PrepareRequest,
  bundle: Readonly<{ sites: readonly SiteConfig[] }>,
  imageDigest: string,
): Promise<PrepareResult> {
  // Workflows の入力検証が必須にしている値なので、ここに来るのは呼び出しの誤り（拒否にすると、誤った起動が拒否の投稿に見える）
  if (req.kind === "release-after" && (req.releaseId === undefined || !RELEASE_SHA.test(req.releaseId))) throw new Error(`release-after の releaseId が 40 桁の SHA ではありません: ${req.releaseId}`);
  const targets = resolveTargets(req, bundle.sites);
  const urls = new Map<string, readonly string[]>();
  if (targets.kind === "ok") for (const site of targets.sites) urls.set(site.id, await readBaselineUrls(deps, site.id, req.env));
  const afterDeployment = req.kind === "daily" && targets.kind === "ok" ? await readAfterDeployment(deps, targets.sites) : {};

  const decided = await deps.db.runTransaction(async (tx): Promise<Decided> => {
    const outcomeRef = deps.db.collection("prepareOutcomes").doc(req.execId);
    const existingOutcome = parseDoc(prepareOutcomeDocSchema, await tx.get(outcomeRef));
    if (existingOutcome !== undefined) return existingOutcome;
    const existingRun = parseDoc(runDocSchema, await tx.get(runRef(deps.db, req.runId)));
    const deployLock = await tx.get(deps.db.doc(DEPLOY_LOCK_PATH));
    const d: Decided =
      existingRun !== undefined
        ? existingRun.kind === req.kind && existingRun.env === req.env ? { outcome: "existing" } : { outcome: "rejected", rejectReason: "key_conflict" }
        : deployLock.exists ? { outcome: "rejected", rejectReason: "deploying" }
        : targets.kind === "rejected" ? { outcome: "rejected", rejectReason: targets.reason }
        : { outcome: "created" };
    // 組の条件を書き込みの後で読まないのは、Firestore のトランザクションが書き込みの後の読み取りを許さないため
    const [only] = targets.kind === "ok" ? targets.sites : [];
    const failed = d.outcome === "created" && only !== undefined && isAfterKind(req.kind) ? await pairFailure(deps, tx, req, only, imageDigest) : undefined;
    tx.create(outcomeRef, { runId: req.runId, outcome: d.outcome, ...(d.rejectReason === undefined ? {} : { rejectReason: d.rejectReason }), createdAt: FieldValue.serverTimestamp() });
    if (d.outcome === "created" && targets.kind === "ok") createRun(deps.db, tx, req, targets.sites, urls, imageDigest, failed, afterDeployment);
    return d;
  });

  const releasedOwners = decided.outcome === "created" ? await lockAndWriteInputs(deps, req) : [];
  const run = parseDoc(runDocSchema, await runRef(deps.db, req.runId).get());
  return {
    runId: req.runId,
    outcome: decided.outcome,
    ...(decided.rejectReason === undefined ? {} : { rejectReason: decided.rejectReason }),
    ...(run === undefined || decided.outcome === "rejected" ? {} : { state: run.state, ...(run.rejectReason === undefined ? {} : { rejectReason: run.rejectReason }) }),
    releasedOwners,
  };
}

/** vg-run の入力検証（runIdPattern）と同じ「前」の runId の形。画面も起動の前に同じ形を確かめる */
export const BEFORE_RUN_ID_PATTERN = /^[A-Za-z0-9-]{1,100}$/;
const isAfterKind = (kind: RunKind): kind is "release-after" | "update-after" => kind === "release-after" || kind === "update-after";

const failureOf = (r: Result.Result<void, FailedCondition>): FailedCondition | undefined => (Result.isFailure(r) ? r.error : undefined);

/** 「後」の組の条件（計画 2.3）。満たせば undefined */
async function pairFailure(deps: Pick<Deps, "db" | "now">, tx: Transaction, req: PrepareRequest, site: SiteConfig, imageDigest: string): Promise<FailedCondition | undefined> {
  const kind = req.kind;
  if (!isAfterKind(kind)) return undefined;
  const id = req.beforeRunId;
  // 形を確かめずに読むと、/ を含む値が別の文書のパスになる
  if (id === undefined || !BEFORE_RUN_ID_PATTERN.test(id)) return "not_found";
  const [runSnap, summarySnap] = await Promise.all([tx.get(runRef(deps.db, id)), tx.get(deps.db.collection("runSummaries").doc(id))]);
  if (!runSnap.exists) return "not_found";
  // 形の崩れた「前」・集計を例外にしないのは、prepare を落とすと拒否の画面も投稿も出ず、押した人に何も届かないため
  const run = runDocSchema.safeParse(runSnap.data());
  if (!run.success) return "before_failed";
  const summary = summarySnap.exists ? failedShardsOnlySchema.safeParse(summarySnap.data()).data : undefined;
  const base = { siteId: site.id, env: req.env, configHash: configHash(site), imageDigest };
  const before = { run: run.data, summary };
  if (kind === "update-after") return failureOf(pairCondition({ ...base, kind }, before, undefined, deps.now()));
  // guard を後で読むのは、ほかの条件で外れる「前」を、形の崩れた guard の例外で押した人に届かない失敗にしないため
  const early = beforeCondition({ ...base, kind }, before, undefined, deps.now());
  if (Result.isFailure(early)) return early.error;
  const releaseId = req.releaseId;
  if (releaseId === undefined) throw new Error("release-after の releaseId がありません");
  return failureOf(pairCondition({ ...base, kind, releaseId }, before, await readLatestDeployment(deps.db, tx, site.id), deps.now()));
}

/**
 * deploymentGuards が指す最新のデプロイ記録。形の崩れた guard と、guard が指す記録が無いときは例外にする
 * （「記録が無い」と読むと、撮った後に本番に別の版が出た「前」を組にしてしまうため）
 */
export async function readLatestDeployment(db: Firestore, tx: Transaction | undefined, siteId: string): Promise<z.output<typeof deploymentShaDocSchema> | undefined> {
  const read = (ref: DocumentReference) => (tx === undefined ? ref.get() : tx.get(ref));
  const guard = parseDoc(deploymentGuardDocSchema, await read(db.collection("deploymentGuards").doc(siteId)));
  const id = guard?.latestDeploymentId;
  if (id === undefined) return undefined;
  const deployment = parseDoc(deploymentShaDocSchema, await read(db.collection("deployments").doc(id)));
  if (deployment === undefined) throw new Error(`deploymentGuards/${siteId} が指す deployments/${id} がありません`);
  return deployment;
}

const AFTER_DEPLOYMENT_DAILY_MAX = 10;

/**
 * 前回の見守りの後に本番デプロイを記録したサイトとその SHA（計画 3.1「本番デプロイの後の見守り」）。記録の後に始まった、そのサイトを含む集計済みの
 * 毎日の見守りが無ければ、今回が最初のチェック。表示のための欄なので、読めないサイトは警告して飛ばし、毎日の見守りを止めない
 */
async function readAfterDeployment(deps: Pick<Deps, "db" | "warn">, sites: readonly SiteConfig[]): Promise<Readonly<Record<string, string>>> {
  const found: [string, string][] = [];
  for (const site of sites) {
    try {
      const latest = await readLatestDeployment(deps.db, undefined, site.id);
      if (latest === undefined || latest.initial === true) continue;
      // 記録の後の見守りを全て読まないのは、記録から日がたつほど読む量が増えるため。10 回続けて失敗したときは表示しない（失敗はアラートで気づく）
      const snap = await deps.db.collection("runs").where("kind", "==", "daily").where("siteIds", "array-contains", site.id)
        .where("startedAt", ">=", latest.recordedAt).orderBy("startedAt", "desc").limit(AFTER_DEPLOYMENT_DAILY_MAX).select("state").get();
      const checked = snap.docs.some((d) => { const st = d.get("state"); return st === "finalized" || st === "notified"; });
      if (!checked && snap.size < AFTER_DEPLOYMENT_DAILY_MAX) found.push([site.id, latest.sha]);
    } catch (e) {
      deps.warn("after_deployment_unreadable", { siteId: site.id, message: messageOf(e) });
    }
  }
  return Object.fromEntries(found);
}

function createRun(
  db: Firestore,
  tx: Transaction,
  req: PrepareRequest,
  sites: readonly SiteConfig[],
  urls: ReadonlyMap<string, readonly string[]>,
  imageDigest: string,
  failed: FailedCondition | undefined,
  afterDeployment: Readonly<Record<string, string>>,
): void {
  const ref = runRef(db, req.runId);
  const urlsOf = (siteId: string) => urls.get(siteId) ?? [];
  tx.create(ref, {
    kind: req.kind,
    env: req.env,
    siteIds: sites.map((s) => s.id),
    slots: Object.fromEntries(sites.map((s) => [s.id, s.slot])),
    shards: sites.map((s) => shardId(s.id, req.env)),
    workflowExecution: req.execId,
    idempotencyKey: idempotencyKeyOf(req.runId, req.siteId),
    imageDigest,
    configHashes: Object.fromEntries(sites.map((s) => [s.id, configHash(s)])),
    configSnapshot: Object.fromEntries(sites.map((s) => [s.id, s])),
    baselineUrlCount: Object.fromEntries(sites.map((s) => [s.id, urlsOf(s.id).length])),
    baselineUrlHash: Object.fromEntries(sites.map((s) => [s.id, urlsHash(urlsOf(s.id))])),
    fixedTime: FIXED_TIME,
    startedAt: FieldValue.serverTimestamp(),
    triggeredBy: req.triggeredBy,
    ...(req.acceptShrink === true ? { acceptShrink: true } : {}),
    ...(Object.keys(afterDeployment).length > 0 ? { afterDeployment } : {}),
    ...(isAfterKind(req.kind) && req.beforeRunId !== undefined ? { beforeRunId: req.beforeRunId } : {}),
    ...(req.kind === "release-after" && req.releaseId !== undefined ? { releaseId: req.releaseId } : {}),
    ...(failed === undefined
      ? { state: "active" }
      : { state: "rejected", rejectReason: "no_valid_before", failedCondition: failed, completedAt: FieldValue.serverTimestamp() }),
  });
  for (const s of sites) {
    chunkUrls(urlsOf(s.id)).forEach((chunk, n) => tx.create(ref.collection("baselineUrlChunks").doc(baselineUrlChunkId(s.id, n)), { siteId: s.id, n, urls: chunk }));
  }
}

async function lockAndWriteInputs(deps: Deps, req: PrepareRequest): Promise<readonly ReleasedOwner[]> {
  const run = parseDoc(runDocSchema, await runRef(deps.db, req.runId).get());
  if (run?.state !== "active") return [];
  const released: ReleasedOwner[] = [];
  for (const shard of run.shards) {
    const locked = await acquireShardLock(deps, req.runId, req.execId, shard);
    released.push(...locked.released);
    if (locked.kind === "acquired" || locked.kind === "recorded" || locked.kind === "not_active") continue;
    const status = locked.kind === "busy" ? "busy" : "lock_check_failed";
    if (run.kind === "daily") await recordUnlockedShard(deps.db, req.runId, shard, status);
    else await rejectForLock(deps.db, req.runId, shard, status === "busy" ? "running" : "lock_check_failed");
  }
  for (const siteId of run.siteIds) await writeCaptureInput(deps, req.runId, req.execId, siteId);
  return released;
}

async function recordUnlockedShard(db: Firestore, runId: string, shard: string, status: "busy" | "lock_check_failed"): Promise<void> {
  await db.runTransaction(async (tx) => {
    const run = parseDoc(runDocSchema, await tx.get(runRef(db, runId)));
    const lock = parseDoc(lockDocSchema, await tx.get(lockRefById(db, shard)));
    const recorded = await tx.get(shardRef(db, runId, shard));
    if (run?.state !== "active" || lock?.runId === runId || recorded.exists) return;
    tx.create(shardRef(db, runId, shard), { status });
  });
}

async function rejectForLock(db: Firestore, runId: string, shard: string, rejectReason: "running" | "lock_check_failed"): Promise<void> {
  await db.runTransaction(async (tx) => {
    const run = parseDoc(runDocSchema, await tx.get(runRef(db, runId)));
    const lock = parseDoc(lockDocSchema, await tx.get(lockRefById(db, shard)));
    // 自分のロックがあるのは、同じ execId の別の prepare が取ったとき。消すと、Workflows がそのロックを見て起動した撮影がロック無しで動く
    if (run?.state !== "active" || lock?.runId === runId) return;
    tx.update(runRef(db, runId), { state: "rejected", rejectReason, completedAt: FieldValue.serverTimestamp() });
  });
}

const chunkDocSchema = z.object({ siteId: z.string(), n: z.number().int().min(0), urls: z.array(z.string()) });
type ChunkFits = Fits<BaselineUrlChunk, z.output<typeof chunkDocSchema>>;

async function readStoredBaselineUrls(db: Firestore, runId: string, siteId: string, run: RunDoc): Promise<readonly string[]> {
  const snap = await runRef(db, runId).collection("baselineUrlChunks").where("siteId", "==", siteId).get();
  const urls = snap.docs.map((d) => chunkDocSchema.parse(d.data())).sort((a, b) => a.n - b.n).flatMap((c) => c.urls);
  if (urls.length !== run.baselineUrlCount[siteId] || urlsHash(urls) !== run.baselineUrlHash[siteId]) {
    throw new Error(`runs/${runId} の基準画像の URL の一覧が、記録した件数とハッシュに合いません（${siteId}）`);
  }
  return urls;
}

/** 撮影ジョブが版を確かめる値。組の条件を通った release-after には両方あるので、無ければ形の崩れとして例外にする */
async function releaseVersions(db: Firestore, runId: string, run: RunDoc): Promise<Readonly<{ releaseId: string; stgVersionBefore: string }>> {
  const before = run.beforeRunId === undefined ? undefined : parseDoc(runDocSchema, await runRef(db, run.beforeRunId).get());
  if (run.releaseId === undefined || before?.stgVersionBefore === undefined) throw new Error(`runs/${runId} の releaseId か「前」の stgVersionBefore がありません`);
  return { releaseId: run.releaseId, stgVersionBefore: before.stgVersionBefore };
}

async function writeCaptureInput(deps: Deps, runId: string, execId: string, siteId: string): Promise<void> {
  const run = parseDoc(runDocSchema, await runRef(deps.db, runId).get());
  if (run?.state !== "active") return;
  const lock = parseDoc(lockDocSchema, await lockRef(deps.db, siteId, run.env).get());
  if (lock?.runId !== runId || lock.workflowExecution !== execId) return;
  const input: CaptureInput = {
    runId,
    kind: run.kind,
    env: run.env,
    imageDigest: run.imageDigest,
    fixedTime: run.fixedTime,
    site: siteSchema.parse(run.configSnapshot[siteId]),
    baselineUrls: [...(await readStoredBaselineUrls(deps.db, runId, siteId, run))],
    ...(run.kind === "release-after" ? await releaseVersions(deps.db, runId, run) : {}),
  };
  // 読む側（撮影ジョブ）と同じスキーマで書く前に確かめ、形の違う config.json を撮影ジョブで初めて拒否させない
  const bytes = captureInputBytes(captureInputSchema.parse(input));
  const path = captureConfigPath(slotOf(run, siteId), runId);
  const created = await deps.capture.createOnce(path, bytes, "application/json");
  if (created.kind === "exists" && !created.bytes.equals(bytes)) {
    throw new Error(`${path} が既にあり、run から作った中身と違います`);
  }
  await deps.db.runTransaction(async (tx) => {
    const current = parseDoc(runDocSchema, await tx.get(runRef(deps.db, runId)));
    if (current?.state === "active") tx.update(runRef(deps.db, runId), new FieldPath("configGenerations", siteId), created.version);
  });
}

// ---- 取り込みのフェンシング ----

export type IngestFence = Readonly<{ runId: string; execId: string; ingestExecution: string; shard: string }>;

const INGEST_WAIT_POLL_MS = 5_000;
const INGEST_WAIT_ATTEMPTS = 24;
const ingestExecutionOnlySchema = z.object({ ingestExecution: z.string().optional() });

export type IngestWaitError = Readonly<{ kind: "other_execution"; recorded: string } | { kind: "timeout" }>;

export async function waitIngestExecution(deps: Pick<Deps, "db" | "sleep">, runId: string, myExecution: string): Result.ResultAsync<void, IngestWaitError> {
  const mine = shortExecutionName(myExecution);
  for (let i = 0; i <= INGEST_WAIT_ATTEMPTS; i++) {
    if (i > 0) await deps.sleep(INGEST_WAIT_POLL_MS);
    const recorded = parseDoc(ingestExecutionOnlySchema, await runRef(deps.db, runId).get())?.ingestExecution;
    if (recorded === undefined) continue;
    return shortExecutionName(recorded) === mine ? Result.succeed(undefined) : Result.fail({ kind: "other_execution", recorded });
  }
  return Result.fail({ kind: "timeout" });
}

async function fenceHolds(db: Firestore, tx: Transaction, fence: IngestFence): Promise<boolean> {
  const run = parseDoc(runDocSchema, await tx.get(runRef(db, fence.runId)));
  const lock = parseDoc(lockDocSchema, await tx.get(lockRefById(db, fence.shard)));
  return (
    run?.state === "active" &&
    run.workflowExecution === fence.execId &&
    run.ingestExecution !== undefined &&
    shortExecutionName(run.ingestExecution) === shortExecutionName(fence.ingestExecution) &&
    lock?.runId === fence.runId &&
    lock.workflowExecution === fence.execId
  );
}

export type FencedWriteError = Readonly<{ kind: "discarded" } | { kind: "conflict" } | { kind: "wrong_shard" }>;
export type FenceDiscarded = Readonly<{ kind: "discarded" }>;
// status と ingest を必須にするのは、途中で落ちたシャードが成功に見えないよう、2 つを同じ書き込みで書くため
export type IngestedShard = Shard & Readonly<{ status: ShardStatus; ingest: "ok" | "failed" }>;

// Firestore は undefined を書けず、読み戻した文書にはそのキーが無いので、書く前と比べる前に落とす
function withoutUndefined(value: object): Record<string, unknown> {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (v === null || typeof v !== "object" || Object.getPrototypeOf(v) !== Object.prototype) return v;
    return Object.fromEntries(Object.entries(v).flatMap(([k, e]) => (e === undefined ? [] : [[k, strip(e)]])));
  };
  return Object.fromEntries(Object.entries(value).flatMap(([k, e]) => (e === undefined ? [] : [[k, strip(e)]])));
}

export async function fencedCreateResult(deps: Pick<Deps, "db">, fence: IngestFence, resultId: string, doc: ResultDoc): Result.ResultAsync<void, FencedWriteError> {
  // 別のシャードの結果を自分のフェンスで書くと、そのシャードの集計に数えられてしまうので、境界でも確かめる
  if (shardId(doc.siteId, doc.env) !== fence.shard) return Result.fail({ kind: "wrong_shard" });
  const ref = runRef(deps.db, fence.runId).collection("results").doc(resultId);
  return deps.db.runTransaction(async (tx): Result.ResultAsync<void, FencedWriteError> => {
    if (!(await fenceHolds(deps.db, tx, fence))) return Result.fail({ kind: "discarded" });
    const existing = await tx.get(ref);
    const clean = withoutUndefined(doc);
    if (!existing.exists) {
      tx.create(ref, clean);
      return Result.succeed(undefined);
    }
    return isDeepStrictEqual(existing.data(), clean) ? Result.succeed(undefined) : Result.fail({ kind: "conflict" });
  });
}

export async function fencedWriteShard(deps: Pick<Deps, "db">, fence: IngestFence, data: IngestedShard): Result.ResultAsync<void, FenceDiscarded> {
  return deps.db.runTransaction(async (tx): Result.ResultAsync<void, FenceDiscarded> => {
    if (!(await fenceHolds(deps.db, tx, fence))) return Result.fail({ kind: "discarded" });
    tx.set(shardRef(deps.db, fence.runId, fence.shard), withoutUndefined(data));
    return Result.succeed(undefined);
  });
}

// ---- finalize ----

const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_DAYS = { public: 90, confidential: 30 } as const satisfies Record<SiteConfig["dataClass"], number>;
const FINALIZE_ATTEMPTS = 3;

// results の可変の配列の要素の型は contract が決めるので、集計に使う欄だけを読む
const resultCountSchema = z.object({
  siteId: z.string(),
  env: envSchema,
  status: resultStatusSchema,
  healthIssues: z.array(z.unknown()),
  healthIssuesTotal: z.number().int().min(0).optional(),
  truncated: z.object({ healthIssues: z.literal(true).optional() }).optional(),
  carriedFrom: z.string().optional(),
});
type ResultCount = Readonly<{
  id: string;
  siteId: string;
  env: Env;
  status: ResultStatus;
  healthIssues: readonly unknown[];
  healthIssuesTotal?: number;
  truncated?: Readonly<{ healthIssues?: true }>;
  carriedFrom?: string;
}>;

// 空の一覧だけで判定しないのは、取り込みが一覧を上限で空にしうるので、注意ありが判断の対象から漏れるため
const hasAttention = (r: ResultCount): boolean => r.healthIssues.length > 0 || (r.healthIssuesTotal ?? 0) > 0 || r.truncated?.healthIssues === true;
type ResultCountFits = Fits<ResultCount, Readonly<{ id: string } & z.output<typeof resultCountSchema>>>;
const dataClassOnlySchema = z.object({ dataClass: z.enum(["public", "confidential"]) });

export type ShardSnapshot = Readonly<Record<string, ShardDoc | undefined>>;

export const countable = (s: ShardDoc | undefined): boolean => s?.status === "ok" && s.ingest === "ok";
const NOT_SHARD_FAILURES: ReadonlySet<ShardStatus | undefined> = new Set(["busy", "lock_check_failed", "sitemap_failed", "version_changed"]);

// imagesExpireAt を models の時刻の形のままにしないのは、書き込む値なので、Firestore の Timestamp でないものを map として書く誤りを型検査で止めるため
export type RunSummaryDoc = Omit<RunSummary, "imagesExpireAt" | "notifiedAt" | "notifyAttempts" | "notifyFailed"> & Readonly<{ imagesExpireAt: Readonly<Record<string, Timestamp>> }>;

export function summarize(run: RunDoc, shards: ShardSnapshot, results: readonly ResultCount[], now: Date): RunSummaryDoc {
  const zero: Record<keyof ResultCounts, number> = { captured: 0, unchanged: 0, changed: 0, new: 0, missing: 0, unconfirmed: 0, carried: 0, attention: 0 };
  const perSite: Record<string, Record<keyof ResultCounts, number>> = Object.fromEntries(run.siteIds.map((id) => [id, { ...zero }]));
  const visual: string[] = [];
  const health: string[] = [];
  const unconfirmed: string[] = [];
  for (const r of results) {
    const counts = perSite[r.siteId] ?? { ...zero };
    perSite[r.siteId] = counts;
    counts[r.status]++;
    if (r.carriedFrom !== undefined) counts.carried++;
    if (hasAttention(r)) {
      counts.attention++;
      health.push(r.id);
    }
    if (r.status === "changed" || r.status === "new" || r.status === "missing") visual.push(r.id);
    if (r.status === "unconfirmed") unconfirmed.push(r.id);
  }
  const ingestShards = new Set(run.ingestShards ?? []);
  const failedShards = run.shards.filter((id) => {
    const s = shards[id];
    return s === undefined || s.status !== "ok" || (ingestShards.has(id) && s.ingest !== "ok");
  });
  const sum = (pick: (s: ShardDoc) => number | undefined) => Object.values(shards).reduce((n, s) => n + (s === undefined ? 0 : (pick(s) ?? 0)), 0);
  return {
    perSite,
    offOriginUrlCount: sum((s) => s.offOriginUrlCount),
    skippedUrlCount: sum((s) => s.skippedUrlCount),
    needsDecision: { visual, health, unconfirmed },
    imagesExpireAt: Object.fromEntries(
      run.siteIds.map((id) => {
        const days = RETENTION_DAYS[dataClassOnlySchema.parse(run.configSnapshot[id]).dataClass];
        return [id, Timestamp.fromMillis(now.getTime() + (days - 1) * DAY_MS)];
      }),
    ),
    failedShards,
  };
}

export type FinalizeOutcome = Readonly<
  | { kind: "finalized"; summary: RunSummaryDoc; shardFailed: readonly string[]; lockCheckFailed: readonly string[]; versionChanged: readonly string[] }
  | { kind: "rejected"; rejectReason: "version_mismatch" | "bad_version" }
  | { kind: "discarded"; state: RunState | undefined }
>;


async function readShards(db: Firestore, runId: string, ids: readonly string[], tx?: Transaction): Promise<ShardSnapshot> {
  const read = (id: string) => (tx === undefined ? shardRef(db, runId, id).get() : tx.get(shardRef(db, runId, id)));
  return Object.fromEntries(await Promise.all(ids.map(async (id) => [id, parseDoc(shardDocSchema, await read(id))] as const)));
}

// 集計しないシャードの results を読まないのは、形の崩れた文書 1 件で finalize 全体が失敗しないため
async function readCountableResults(db: Firestore, runId: string, run: RunDoc, shards: ShardSnapshot): Promise<readonly ResultCount[]> {
  const sites = run.siteIds.filter((siteId) => countable(shards[shardId(siteId, run.env)]));
  const perSite = await Promise.all(sites.map((siteId) => runRef(db, runId).collection("results").where("siteId", "==", siteId).get()));
  return perSite.flatMap((snap) => snap.docs.filter((d) => d.get("env") === run.env).map((d) => ({ id: d.id, ...resultCountSchema.parse(d.data()) })));
}

/**
 * beforeCommit はテストで、集計の後・トランザクションの前に取り込みの書き込みを差し込むための口。
 * トランザクションの中に置かないのは、読み取りのロックで外からの書き込みと互いに待ち合うため
 */
export async function finalizeRun(deps: Pick<Deps, "db" | "now">, runId: string, execId: string, beforeCommit?: (attempt: number) => Promise<void>): Promise<FinalizeOutcome> {
  for (let attempt = 0; attempt < FINALIZE_ATTEMPTS; attempt++) {
    const run = parseDoc(runDocSchema, await runRef(deps.db, runId).get());
    if (run?.state !== "active" || run.workflowExecution !== execId) return { kind: "discarded", state: run?.state };
    const shards = await readShards(deps.db, runId, run.shards);
    const results = await readCountableResults(deps.db, runId, run, shards);
    const summary = summarize(run, shards, results, deps.now());
    await beforeCommit?.(attempt);

    const committed = await deps.db.runTransaction(async (tx): Promise<FinalizeOutcome | "changed"> => {
      const current = parseDoc(runDocSchema, await tx.get(runRef(deps.db, runId)));
      if (current?.state !== "active" || current.workflowExecution !== execId) return { kind: "discarded", state: current?.state };
      const locks = await Promise.all(current.shards.map(async (id) => ({ ref: lockRefById(deps.db, id), lock: parseDoc(lockDocSchema, await tx.get(lockRefById(deps.db, id))) })));
      const own = locks.filter((l) => l.lock?.runId === runId);
      if (own.some((l) => l.lock?.workflowExecution !== execId)) return { kind: "discarded", state: current.state };
      const now = await readShards(deps.db, runId, current.shards, tx);
      // status と ingest だけでなく、読む欄の全体を比べるのは、合計に使う件数も集計の後に書き換わりうるため
      if (!isDeepStrictEqual(shards, now)) return "changed";
      for (const l of own) tx.delete(l.ref);

      const [only] = current.shards;
      // 取り込みが検証で落とした出力の prereject は信じず、取り込みの失敗として集計する
      const onlyShard = only === undefined ? undefined : now[only];
      const pre = current.kind.startsWith("release-") && current.shards.length === 1 && onlyShard?.ingest !== "failed" ? prerejectShardSchema.safeParse(onlyShard) : undefined;
      if (pre?.success === true) {
        tx.update(runRef(deps.db, runId), { state: "rejected", rejectReason: pre.data.error, completedAt: FieldValue.serverTimestamp() });
        return { kind: "rejected", rejectReason: pre.data.error };
      }
      tx.create(deps.db.collection("runSummaries").doc(runId), summary);
      const stgVersionBefore = current.kind === "release-before" && only !== undefined ? now[only]?.stgVersionBefore : undefined;
      tx.update(runRef(deps.db, runId), { state: "finalized", completedAt: FieldValue.serverTimestamp(), ...(stgVersionBefore === undefined ? {} : { stgVersionBefore }) });
      const failedShardIds = current.shards.filter((id) => {
        const s = now[id];
        // 取り込みが失敗を書いたシャードは、status が何であれ取り込みの失敗として知らせる
        return s === undefined || s.ingest === "failed" || (!NOT_SHARD_FAILURES.has(s.status) && !countable(s));
      });
      return {
        kind: "finalized",
        summary,
        shardFailed: failedShardIds,
        lockCheckFailed: current.shards.filter((id) => now[id]?.status === "lock_check_failed" && now[id]?.ingest !== "failed"),
        versionChanged: current.shards.filter((id) => now[id]?.status === "version_changed" && now[id]?.ingest !== "failed"),
      };
    });
    if (committed !== "changed") return committed;
  }
  throw new Error(`runs/${runId} の集計のあいだに、取り込みの書き込みが続きました`);
}

export async function markNotified(deps: Pick<Deps, "db">, runId: string): Promise<boolean> {
  return deps.db.runTransaction(async (tx) => {
    const run = parseDoc(runDocSchema, await tx.get(runRef(deps.db, runId)));
    if (run?.state !== "finalized") return false;
    tx.update(runRef(deps.db, runId), { state: "notified" });
    tx.update(deps.db.collection("runSummaries").doc(runId), { notifiedAt: FieldValue.serverTimestamp() });
    return true;
  });
}

export const NOTIFY_MAX_ATTEMPTS = 3;

// 通知済みの run に数えないのは、重なった送り直しの片方が成功した後に、もう片方の失敗で notifyFailed が付かないようにするため
export async function recordNotifyFailure(
  deps: Pick<Deps, "db">,
  runId: string,
): Promise<Readonly<{ kind: "recorded"; attempts: number; notifyFailed: boolean } | { kind: "not_finalized" }>> {
  return deps.db.runTransaction(async (tx) => {
    const ref = deps.db.collection("runSummaries").doc(runId);
    const run = parseDoc(runDocSchema, await tx.get(runRef(deps.db, runId)));
    if (run?.state !== "finalized") return { kind: "not_finalized" };
    const summary = parseDoc(runSummaryNotifyDocSchema, await tx.get(ref));
    if (summary === undefined) throw new Error(`runSummaries/${runId} がありません`);
    const attempts = (summary.notifyAttempts ?? 0) + 1;
    const notifyFailed = attempts >= NOTIFY_MAX_ATTEMPTS;
    tx.update(ref, { notifyAttempts: attempts, ...(notifyFailed ? { notifyFailed: true } : {}) });
    return { kind: "recorded", attempts, notifyFailed };
  });
}

// ---- 毎朝の完了確認（check-daily）の部品 ----

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** JST の日の始まり（UTC の Date）。offsetDays で前後の日に動かす */
export const jstDayStart = (now: Date, offsetDays = 0): Date =>
  new Date(Math.floor((now.getTime() + JST_OFFSET_MS) / DAY_MS) * DAY_MS - JST_OFFSET_MS + offsetDays * DAY_MS);

export type RunCleanupReport = Readonly<{ runId: string; outcome: CleanupOutcome } | { runId: string; error: string }>;

export async function cleanupActiveRuns(deps: Deps, execId: string): Promise<readonly RunCleanupReport[]> {
  const active = await deps.db.collection("runs").where("state", "==", "active").get();
  const reports: RunCleanupReport[] = [];
  for (const d of active.docs) {
    const report = await cleanupRun(deps, { runId: d.id, execId, steps: "all" }).then(
      (outcome) => ({ runId: d.id, outcome }),
      (e: unknown) => ({ runId: d.id, error: messageOf(e) }),
    );
    reports.push(report);
  }
  return reports;
}

export const NOTIFY_RESEND_AFTER_MS = 60 * 60 * 1000;

export type ResendReport = Readonly<{ runId: string; result: "notified" | "failed" | "gave_up" | "skipped" | "error"; error?: string }>;


// 1 つの run の記録の失敗で残りの run の送り直しを止めない。送れた後の記録の失敗を送信の失敗として数えないよう、送信と記録の try を分ける
export async function resendNotifications(
  deps: Pick<Deps, "db" | "now">,
  send: (runId: string, run: RunDoc) => Promise<void>,
): Promise<readonly ResendReport[]> {
  const before = Timestamp.fromMillis(deps.now().getTime() - NOTIFY_RESEND_AFTER_MS);
  const finalized = await deps.db.collection("runs").where("state", "==", "finalized").where("completedAt", "<=", before).get();
  const reports: ResendReport[] = [];
  for (const d of finalized.docs) {
    const report = await resendOne(deps, d.id, d.data(), send).catch((e: unknown): ResendReport => ({ runId: d.id, result: "error", error: messageOf(e) }));
    if (report !== undefined) reports.push(report);
  }
  return reports;
}

async function resendOne(
  deps: Pick<Deps, "db">,
  runId: string,
  data: unknown,
  send: (runId: string, run: RunDoc) => Promise<void>,
): Promise<ResendReport | undefined> {
  const summary = parseDoc(runSummaryNotifyDocSchema, await deps.db.collection("runSummaries").doc(runId).get());
  // 集計の記録が無いと、送れても通知済みにも失敗の回数にも記録できず、毎回送り直すことになる
  if (summary === undefined) return { runId, result: "error", error: `runSummaries/${runId} がありません` };
  if (summary.notifyFailed === true) return undefined;
  const run = runDocSchema.parse(data);
  const sent = await send(runId, run).then(
    () => undefined,
    (e: unknown) => messageOf(e),
  );
  if (sent === undefined) return { runId, result: (await markNotified(deps, runId)) ? "notified" : "skipped" };
  const failure = await recordNotifyFailure(deps, runId);
  const result = failure.kind !== "recorded" ? "skipped" : failure.notifyFailed ? "gave_up" : "failed";
  return { runId, result, error: sent };
}

const prodSiteIds = (sites: readonly SiteConfig[]): readonly string[] => watchedSites(sites, "prod").map((s) => s.id);
const isCompleted = (r: Pick<RunDoc, "state">): boolean => r.state === "finalized" || r.state === "notified";

const dailyRunSummarySchema = z.object({ siteIds: z.array(z.string()), state: runStateSchema, startedAt: timestampSchema });
type DailyRun = Readonly<{ id: string } & z.output<typeof dailyRunSummarySchema>>;

// 1 件の不備で確認全体を止めないよう、読めない文書は数えずに警告する。今日の揃いの確認では揃っていない側（アラートが鳴る側）に倒れるが、
// 3 日続きの確認では、その日の記録が無いものとして続いたとみなさない側（鳴らない側）に倒れる。気付くのは run_unreadable の警告になる
async function dailyRunsSince(deps: Pick<Deps, "db" | "warn">, from: Date): Promise<readonly DailyRun[]> {
  const snap = await deps.db.collection("runs").where("kind", "==", "daily").where("startedAt", ">=", Timestamp.fromDate(from)).get();
  return snap.docs.flatMap((d) => {
    const parsed = dailyRunSummarySchema.safeParse(d.data());
    if (!parsed.success) deps.warn("run_unreadable", { runId: d.id });
    return parsed.success ? [{ id: d.id, ...parsed.data }] : [];
  });
}

type WatchedBundle = Readonly<{ sites: readonly SiteConfig[]; activated: Readonly<Record<string, string>> }>;
const activatedAt = (bundle: WatchedBundle, siteId: string): number => Date.parse(bundle.activated[siteId] ?? "") || 0;
/** 毎日の見守りの時刻（infra/main.tf の vg-daily）。JST の日の始まりからの長さ */
const DAILY_AT_MS = 3 * 60 * 60 * 1000;

export async function missingDailySites(deps: Pick<Deps, "db" | "now" | "warn">, bundle: WatchedBundle): Promise<readonly string[]> {
  const today = jstDayStart(deps.now());
  const covered = new Set((await dailyRunsSince(deps, today)).filter(isCompleted).flatMap((r) => r.siteIds));
  // 見守りの時刻の後に始めたサイトは、その日の見守りに入りようがない
  return prodSiteIds(bundle.sites).filter((id) => !covered.has(id) && activatedAt(bundle, id) < today.getTime() + DAILY_AT_MS);
}

const REPEAT_DAYS = 3;

export type RepeatedFailures = Readonly<{ sitemapFailed: readonly string[]; loginFailed: readonly Readonly<{ siteId: string; roleId: string }>[] }>;

export async function repeatedFailures(deps: Pick<Deps, "db" | "now" | "warn">, bundle: WatchedBundle): Promise<RepeatedFailures> {
  const now = deps.now();
  const days = Array.from({ length: REPEAT_DAYS }, (_, i) => jstDayStart(now, -i).getTime());
  const runs = (await dailyRunsSince(deps, jstDayStart(now, 1 - REPEAT_DAYS))).filter(isCompleted);
  const sitemapFailed: string[] = [];
  const loginFailed: { siteId: string; roleId: string }[] = [];
  for (const siteId of prodSiteIds(bundle.sites)) {
    const perDay = await Promise.all(
      days.map(async (start) => {
        const latest = runs
          .filter((r) => r.siteIds.includes(siteId) && r.startedAt.toMillis() >= Math.max(start, activatedAt(bundle, siteId)) && r.startedAt.toMillis() < start + DAY_MS)
          .sort((a, b) => b.startedAt.toMillis() - a.startedAt.toMillis())[0];
        return latest === undefined ? undefined : parseDoc(shardDocSchema, await shardRef(deps.db, latest.id, shardId(siteId, "prod")).get());
      }),
    );
    // 集計済みの run が無い日やシャードの記録が無い日があれば、続いたとはみなさない
    if (perDay.every((s) => s?.status === "sitemap_failed")) sitemapFailed.push(siteId);
    const [first, ...rest] = perDay.map((s) => s?.loginFailedRoles ?? []);
    for (const roleId of first ?? []) if (rest.every((roles) => roles.includes(roleId))) loginFailed.push({ siteId, roleId });
  }
  return { sitemapFailed, loginFailed };
}

// ---- 通知に使う読み取り ----

export async function readRun(db: Firestore, runId: string): Promise<RunDoc | undefined> {
  return parseDoc(runDocSchema, await runRef(db, runId).get());
}

const notifyCountsSchema = z.object({
  captured: z.number(),
  unchanged: z.number(),
  changed: z.number(),
  new: z.number(),
  missing: z.number(),
  unconfirmed: z.number(),
  carried: z.number(),
  attention: z.number(),
});
/** runSummaries/{runId} のうち、投稿に使う欄。画面（web の data.ts）の厳しいスキーマとまとめないのは、古い集計も投稿できるようにするため（#314） */
const notifySummarySchema = z.object({ perSite: z.record(z.string(), notifyCountsSchema), failedShards: z.array(z.string()) });
export type NotifySummary = z.output<typeof notifySummarySchema>;

/** runs/{runId}/shards/{shardId} のうち、投稿に使う欄 */
const notifyShardSchema = z.object({
  status: z.string().optional(),
  ingest: z.string().optional(),
  error: z.string().optional(),
  offOriginUrlCount: z.number().optional(),
  skippedUrlCount: z.number().optional(),
  loginFailedRoles: z.array(z.string()).optional(),
  observedVersion: z.string().optional(),
  versionAtClose: z.string().optional(),
});
export type NotifyShard = z.output<typeof notifyShardSchema>;

export async function readNotifyShards(db: Firestore, runId: string, ids: readonly string[]): Promise<Readonly<Record<string, NotifyShard | undefined>>> {
  const snaps = await Promise.all(ids.map((id) => shardRef(db, runId, id).get()));
  return Object.fromEntries(snaps.map((s, i) => [ids[i], parseDoc(notifyShardSchema, s)]));
}

/** 形の崩れた文書なら undefined */
export async function readObservedVersion(db: Firestore, runId: string, shard: string): Promise<string | undefined> {
  return notifyShardSchema.safeParse((await shardRef(db, runId, shard).get()).data()).data?.observedVersion;
}

const deployLockViewSchema = z.object({ holder: z.string(), acquiredAt: timestampSchema });
/** 無いか、形の崩れた文書なら undefined */
export async function readDeployLock(db: Firestore): Promise<z.output<typeof deployLockViewSchema> | undefined> {
  return deployLockViewSchema.safeParse((await db.doc(DEPLOY_LOCK_PATH).get()).data()).data;
}

/** 無いか、形の崩れた文書なら例外 */
export async function readNotifySummary(db: Firestore, runId: string): Promise<NotifySummary> {
  return notifySummarySchema.parse((await db.collection("runSummaries").doc(runId).get()).data());
}

// results の可変の欄は contract が決めるので、通知に使う欄だけを読む
const resultChangeSchema = z.object({
  siteId: z.string(),
  env: envSchema,
  carriedFrom: z.string().optional(),
  firstSeenAt: timestampSchema,
  images: z.object({ notify: z.string().optional() }).optional(),
});
export type ChangedResult = Readonly<{ id: string; siteId: string; env: Env; carriedFrom?: string; firstSeenAt: ResultDoc["firstSeenAt"]; notifyImage?: string }>;

/** status: changed の results の、通知に使う欄。形の崩れた文書は飛ばす（1 件で集計の投稿を落とさないため） */
export async function readChangedResults(db: Firestore, runId: string): Promise<readonly ChangedResult[]> {
  const snap = await runRef(db, runId).collection("results").where("status", "==", "changed").select("siteId", "env", "carriedFrom", "firstSeenAt", "images.notify").get();
  return snap.docs.flatMap((d) => {
    const r = resultChangeSchema.safeParse(d.data());
    if (!r.success) return [];
    const { siteId, env, carriedFrom, firstSeenAt, images } = r.data;
    return [{ id: d.id, siteId, env, firstSeenAt, ...(carriedFrom === undefined ? {} : { carriedFrom }), ...(images?.notify === undefined ? {} : { notifyImage: images.notify }) }];
  });
}

// ---- 取り込みに使う読み取り ----

/** 取り込みが形の崩れをログの文にするので、検証の結果のまま返す。run が無ければ undefined */
export async function readRunChecked(db: Firestore, runId: string): Promise<z.ZodSafeParseResult<RunDoc> | undefined> {
  const snap = await runRef(db, runId).get();
  return snap.exists ? runDocSchema.safeParse(snap.data()) : undefined;
}

const ROLE_ID = /^[a-z0-9]+$/;
const PAGE_KEY = /^[0-9a-f]{16}$/;

export type PageAxis = Readonly<{ role: string; viewport: Viewport; pageKey: string }>;

/** 基準画像の文書 ID `{siteId}_{env}_{role}_{viewport}_{pageKey}` を分ける。形が違えば undefined */
export function parseBaselineId(id: string, siteId: string, env: Env): PageAxis | undefined {
  const parts = id.split("_");
  if (parts.length !== 5) return undefined;
  const [site, e, role, viewport, key] = parts;
  const vp = viewportSchema.safeParse(viewport);
  if (site !== siteId || e !== env || role === undefined || !ROLE_ID.test(role) || !vp.success || key === undefined || !PAGE_KEY.test(key)) return undefined;
  return { role, viewport: vp.data, pageKey: key };
}

export type BaselineEntry = PageAxis & Readonly<{ id: string; url: string; version: number; retired: boolean }>;
// 版の番号の始まりは基準画像を書く承認（P3）が決めるので、0 も受け付ける
const baselineDocSchema = z.object({ url: z.string(), version: z.number().int().nonnegative(), retired: z.boolean().optional() });

/** 本システムが書いた文書の崩れは、撮影の出力の不備（Result）と分けて例外にする（ingest_failed になる） */
export async function readBaselines(db: Firestore, siteId: string, env: Env): Promise<readonly BaselineEntry[]> {
  const prefix = `${shardId(siteId, env)}_`;
  // 文書 ID の範囲で引くのは readBaselineUrls と同じ（retired を != で絞ると、欄の無い文書を返さなくなる）
  const snap = await db.collection("baselines").where(FieldPath.documentId(), ">=", prefix).where(FieldPath.documentId(), "<", `${shardId(siteId, env)}\``).get();
  const entries: BaselineEntry[] = [];
  for (const d of snap.docs) {
    const axis = parseBaselineId(d.id, siteId, env);
    const doc = baselineDocSchema.safeParse(d.data());
    if (axis === undefined || !doc.success) throw new Error(`baselines/${d.id} の形が崩れています`);
    entries.push({ id: d.id, ...axis, url: doc.data.url, version: doc.data.version, retired: doc.data.retired === true });
  }
  return entries;
}

export type VisualDecision = Readonly<{ resultId: string; scope: ApprovalScope; decision: Decision; atMillis: number }>;

const approvalScopeSchema = z.enum(["visual", "health", "unconfirmed", "run"] as const satisfies readonly ApprovalScope[]);
const decisionSchema = z.enum(["approve", "reject", "waive"] as const satisfies readonly Decision[]);
type DecisionEnumsCovered = [
  Covers<z.output<typeof approvalScopeSchema>, ApprovalScope>,
  Covers<z.output<typeof decisionSchema>, Decision>,
];

const prevResultSchema = z.object({
  status: resultStatusSchema,
  baselineVersion: z.number().int().optional(),
  images: z.object({ shot: z.string().optional() }),
  firstSeenAt: timestampSchema,
});
const approvalDocSchema = z.object({
  resultId: z.string().optional(),
  scope: approvalScopeSchema,
  decision: decisionSchema,
  at: timestampSchema,
});
const prevShardSchema = z.object({ status: z.string().optional(), ingest: z.string().optional() });
const PREV_RUNS_SCAN = 10;

export type CarrySource = Readonly<{ runId: string; decisions: readonly VisualDecision[] }>;

/** 持ち越しの比べる相手の run。今回より前に始まった、集計を終えた最新の毎日の見守り。そのシャードを取り込めていなければ、さかのぼらずに持ち越さない */
export async function findCarrySource(db: Firestore, run: RunDoc, siteId: string): Promise<CarrySource | undefined> {
  const snap = await db.collection("runs")
    .where("kind", "==", "daily").where("siteIds", "array-contains", siteId).where("startedAt", "<", run.startedAt)
    .orderBy("startedAt", "desc").limit(PREV_RUNS_SCAN).get();
  const prev = snap.docs.find((d) => d.get("state") === "finalized" || d.get("state") === "notified");
  if (prev === undefined) return undefined;
  const shard = await prev.ref.collection("shards").doc(shardId(siteId, run.env)).get();
  const s = prevShardSchema.parse(shard.data() ?? {});
  if (s.status !== "ok" || s.ingest !== "ok") return undefined;
  // siteId でも絞るのは、別のサイトの承認の文書の崩れで、このシャードを取り込めなくしないため（等価の条件だけなので複合インデックスは要らない）
  const approvals = await db.collection("approvals").where("runId", "==", prev.id).where("siteId", "==", siteId).get();
  const decisions = approvals.docs.flatMap((d) => {
    const a = approvalDocSchema.parse(d.data());
    return a.resultId === undefined ? [] : [{ resultId: a.resultId, scope: a.scope, decision: a.decision, atMillis: a.at.toMillis() }];
  });
  return { runId: prev.id, decisions };
}

/** 前回の run の、同じ結果の文書。無ければ undefined */
export async function readPrevResult(db: Firestore, runId: string, resultId: string): Promise<z.output<typeof prevResultSchema> | undefined> {
  const snap = await runRef(db, runId).collection("results").doc(resultId).get();
  return snap.exists ? prevResultSchema.parse(snap.data()) : undefined;
}

type BeforeCommon = Readonly<{ id: string; url: string; role: string; viewport: Viewport; baselineVersion?: number }>;
/** captured は取り込みが必ず shot を書くので、境界のスキーマで shot を必須にして読む */
export type BeforeResult = BeforeCommon & Readonly<{ status: "captured"; shot: string } | { status: Exclude<ResultDoc["status"], "captured">; shot?: string }>;

const beforeRunSchema = z.object({ state: z.string(), env: z.string() });
const beforeResultSchema = z.object({
  url: z.string(),
  env: z.string(),
  role: z.string(),
  viewport: viewportSchema,
  status: resultStatusSchema,
  // select("images.shot") は、shot の無い文書では images ごと返さない
  images: z.object({ shot: z.string().optional() }).optional(),
  baselineVersion: z.number().int().optional(),
});

/** 「後」の比較元。prepare の組の条件を通った「前」では外れないので、外れれば例外（黙って全ページを new にしない） */
export async function readBefore(db: Firestore, run: RunDoc, siteId: string): Promise<readonly BeforeResult[]> {
  const beforeRunId = run.beforeRunId;
  if (beforeRunId === undefined) throw new Error("「後」の run に beforeRunId がありません");
  const ref = db.collection("runs").doc(beforeRunId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error(`「前」の runs/${beforeRunId} がありません`);
  const b = beforeRunSchema.parse(snap.data());
  if (b.state !== "finalized" && b.state !== "notified") throw new Error(`「前」の runs/${beforeRunId} は ${b.state} です`);
  if (b.env !== run.env) throw new Error(`「前」の runs/${beforeRunId} の環境が ${b.env} です`);
  const shard = prevShardSchema.parse((await ref.collection("shards").doc(shardId(siteId, run.env)).get()).data() ?? {});
  if (shard.status !== "ok" || shard.ingest !== "ok") throw new Error(`「前」の runs/${beforeRunId} のシャードを取り込めていません`);
  const results = await ref.collection("results").where("siteId", "==", siteId)
    .select("url", "env", "role", "viewport", "status", "images.shot", "baselineVersion").get();
  return results.docs.flatMap((d): BeforeResult[] => {
    const r = beforeResultSchema.parse(d.data());
    if (r.env !== run.env) return [];
    const common = { id: d.id, url: r.url, role: r.role, viewport: r.viewport, ...(r.baselineVersion === undefined ? {} : { baselineVersion: r.baselineVersion }) };
    const shot = r.images?.shot;
    if (r.status !== "captured") return [{ ...common, status: r.status, ...(shot === undefined ? {} : { shot }) }];
    if (shot === undefined) throw new Error(`「前」の結果 ${d.id} に画像がありません`);
    return [{ ...common, status: "captured", shot }];
  });
}

// ---- Workflows を通らない実行役が使う読み書き（infra/workflows/vg-run.yaml が直接行うものと同じ条件） ----

/** prepare の結果。無ければ undefined */
export async function readPrepareOutcome(db: Firestore, execId: string): Promise<PrepareOutcomeDoc | undefined> {
  return parseDoc(prepareOutcomeDocSchema, await db.collection("prepareOutcomes").doc(execId).get());
}

const ownsLock = (lock: DocumentSnapshot, runId: string, execId: string): boolean => lock.get("runId") === runId && lock.get("workflowExecution") === execId;

/** 自分のロックがあるシャード（run_capture の selectShards）。shards の status から推し量らないのは、prepare が取ったロックが撮ってよい根拠そのものだから */
export async function ownedShards(db: Firestore, runId: string, execId: string, shards: readonly string[]): Promise<readonly string[]> {
  const owned = await Promise.all(shards.map(async (shard) => ownsLock(await lockRefById(db, shard).get(), runId, execId)));
  return shards.filter((_, i) => owned[i]);
}

export type LockLost = Readonly<{ kind: "lock_lost" }>;

/**
 * 撮影の実行名を、ロックと run に書く（record_execution）。文書の全体を検証しないのは、YAML と同じく、判定に使わない欄の崩れで撮影を止めないため。
 * fenceHolds を使わないのは、取り込みの実行名が記録済みであることも求めるため
 */
export async function recordJobExecution(
  db: Firestore, at: Readonly<{ runId: string; execId: string; shard: string; siteId: string; execution: string }>,
): Result.ResultAsync<void, LockLost> {
  const lock = lockRefById(db, at.shard);
  const run = runRef(db, at.runId);
  return db.runTransaction(async (tx): Result.ResultAsync<void, LockLost> => {
    const [lockSnap, runSnap] = [await tx.get(lock), await tx.get(run)];
    if (!ownsLock(lockSnap, at.runId, at.execId) || runSnap.get("state") !== "active") return Result.fail({ kind: "lock_lost" });
    tx.update(lock, { jobExecution: at.execution });
    tx.update(run, new FieldPath("jobExecutions", at.siteId), at.execution);
    return Result.succeed(undefined);
  });
}

// 次の 2 つがロックを確かめないのは YAML と同じ。どちらも、文書が無ければ update() が例外にする

/** 取り込むシャードの順序つきの一覧（writeIngestShards・noShards） */
export const setIngestShards = async (db: Firestore, runId: string, shards: readonly string[]): Promise<void> => {
  await runRef(db, runId).update({ ingestShards: [...shards] });
};

/** 取り込みの実行名（recordIngest） */
export const recordIngestExecution = async (db: Firestore, runId: string, execution: string): Promise<void> => {
  await runRef(db, runId).update({ ingestExecution: execution });
};

// ---- 本物のアダプタ ----

export type GcpLocation = Readonly<{ project: string; location: string }>;

const WORKFLOW_STATES = ["STATE_UNSPECIFIED", "ACTIVE", "SUCCEEDED", "FAILED", "CANCELLED", "UNAVAILABLE", "QUEUED"] as const;
const GRPC_NOT_FOUND = 5;

export type ExecutionsClientLike = Readonly<{
  executionPath(project: string, location: string, workflow: string, execution: string): string;
  getExecution(request: { name: string }): Promise<readonly [{ state?: string | number | null }, ...unknown[]]>;
}>;

export function workflowsApi(where: GcpLocation & Readonly<{ workflow: string }>, client: ExecutionsClientLike): WorkflowsApi {
  return {
    executionState: async (execId) => {
      try {
        const [execution] = await client.getExecution({ name: client.executionPath(where.project, where.location, where.workflow, execId) });
        const state = typeof execution.state === "number" ? (WORKFLOW_STATES[execution.state] ?? String(execution.state)) : String(execution.state ?? "STATE_UNSPECIFIED");
        return { kind: "state", state };
      } catch (e) {
        if (z.object({ code: z.literal(GRPC_NOT_FOUND) }).safeParse(e).success) return { kind: "not_found" };
        throw e;
      }
    },
  };
}

export type HttpRequest = (opts: Readonly<{ url: string; method: "GET" | "POST"; data?: unknown }>) => Promise<Readonly<{ status: number; data: unknown }>>;

/** GoogleAuth で認証した HTTP の要求。状態コードは呼び出し側で見るので、2xx 以外でも例外にしない */
export type AuthorizedClient = Readonly<{
  request(opts: { url: string; method: "GET" | "POST"; data?: unknown; validateStatus: (status: number) => boolean }): Promise<{ status: number; data: unknown }>;
}>;

export const googleAuthRequest = (auth: AuthorizedClient): HttpRequest => async (opts) => {
  const res = await auth.request({ ...opts, validateStatus: () => true });
  return { status: res.status, data: res.data };
};

const executionListSchema = z.object({ executions: z.array(jobExecutionSchema).optional(), nextPageToken: z.string().optional() });

const httpError = (status: number, data: unknown, what: string): Error => new Error(`${what} が ${status} を返しました: ${JSON.stringify(data).slice(0, 500)}`);

export function cloudRunJobsApi(where: GcpLocation, request: HttpRequest): JobsApi {
  const base = (job: string) => `https://run.googleapis.com/v2/projects/${where.project}/locations/${where.location}/jobs/${job}/executions`;
  return {
    get: async (job, execution) => {
      const res = await request({ url: `${base(job)}/${encodeURIComponent(execution)}`, method: "GET" });
      if (res.status === 404) return { kind: "not_found" };
      if (res.status !== 200) throw httpError(res.status, res.data, `executions.get ${job}/${execution}`);
      return { kind: "found", execution: jobExecutionSchema.parse(res.data) };
    },
    list: async (job) => {
      const executions: JobExecution[] = [];
      let pageToken: string | undefined;
      do {
        const query = new URLSearchParams({ pageSize: "100", ...(pageToken === undefined ? {} : { pageToken }) });
        const res = await request({ url: `${base(job)}?${query}`, method: "GET" });
        if (res.status === 404) return { kind: "job_not_found" };
        if (res.status !== 200) throw httpError(res.status, res.data, `executions.list ${job}`);
        const page = executionListSchema.parse(res.data);
        executions.push(...(page.executions ?? []));
        pageToken = page.nextPageToken === "" ? undefined : page.nextPageToken;
      } while (pageToken !== undefined);
      return { kind: "found", executions };
    },
    cancel: async (job, execution) => {
      const res = await request({ url: `${base(job)}/${encodeURIComponent(execution)}:cancel`, method: "POST", data: {} });
      if (res.status !== 200) throw httpError(res.status, res.data, `executions.cancel ${job}/${execution}`);
    },
  };
}
