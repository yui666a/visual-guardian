import { FieldValue, Timestamp, type DocumentSnapshot, type Firestore } from "@google-cloud/firestore";
import { z } from "zod";
import { envSchema, type Env } from "./config.ts";
import {
  captureManifestPath, captureOutDir, lockId,
  type FailReason, type PrepareOutcome, type RejectReason, type Run, type RunKind, type RunState, type RunSummary, type Shard, type ShardLock, type ShardStatus,
} from "./models.ts";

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

// ---- 依存 ----

export type Deps = Readonly<{
  db: Firestore;
  workflows: WorkflowsApi;
  jobs: JobsApi;
  capture: CaptureBucket;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  warn: (event: string, fields: Readonly<Record<string, unknown>>) => void;
}>;

export const captureJobName = (siteId: string): string => `vg-cap-${siteId}`;
export const INGEST_JOB_NAME = "vg-ingest";
const CANCEL_POLL_MS = 5_000;
const CANCEL_POLL_ATTEMPTS = 60;
const MANIFEST_MAX_BYTES = 20 * 1024 * 1024;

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
      throw new AggregateError(errors, `撮影ジョブの取り消しが終わりません: ${pending.map((t) => t.execution).join(", ")}（取り消しの失敗 ${errors.length} 件）`);
    }
    if (i > 0) await deps.sleep(CANCEL_POLL_MS);
    const done = await Promise.all(pending.map((t) => jobExecutionDone(deps, t.job, t.execution)));
    pending = pending.filter((_, k) => !done[k]);
  }
  if (errors.length > 0) throw new AggregateError(errors, `撮影ジョブの取り消しに失敗しました（${errors.length} 件）`);
}

const hasRunArg = (e: JobExecution, runId: string): boolean | undefined => executionArgs(e)?.includes(runId);

// run の文書全体を読まないのは、ほかの run の 1 件の不備で、全ての run の後始末が止まらないようにするため
const jobExecutionsOnlySchema = z.object({ jobExecutions: z.record(z.string(), z.string()).optional() });

async function otherActiveJobExecutions(db: Firestore, runId: string): Promise<ReadonlySet<string>> {
  const active = await db.collection("runs").where("state", "==", "active").get();
  return new Set(
    active.docs.filter((d) => d.id !== runId).flatMap((d) => Object.values(jobExecutionsOnlySchema.parse(d.data()).jobExecutions ?? {}).map(shortExecutionName)),
  );
}

async function cancelCaptureJobs(deps: Deps, runId: string, run: RunDoc, sites: readonly string[]): Promise<void> {
  const others = await otherActiveJobExecutions(deps.db, runId);
  const startedAt = run.startedAt.toMillis();
  const targets: JobRef[] = [];
  for (const siteId of sites) {
    const job = captureJobName(siteId);
    const recorded = run.jobExecutions?.[siteId];
    const names = new Set<string>();
    if (recorded !== undefined && !(await jobExecutionDone(deps, job, shortExecutionName(recorded)))) names.add(shortExecutionName(recorded));
    for (const e of await listExecutions(deps, job)) {
      const name = shortExecutionName(e.name);
      // 引数が読めないときの作成の時刻での絞り込みは、別の環境の run が起動してから実行名を記録するまでの実行を除けず、取り消しうる。
      // 引数が読めることを GCP で確かめられれば、この代わりの経路は要らない
      const ofThisRun = hasRunArg(e, runId) ?? Date.parse(e.createTime) >= startedAt;
      if (ofThisRun && !executionDone(e) && !others.has(name)) names.add(name);
    }
    for (const execution of names) targets.push({ job, execution });
  }
  await cancelAndWait(deps, targets);
}

async function cancelDuplicates(deps: Deps, runId: string, run: RunDoc, sites: readonly string[]): Promise<void> {
  const others = await otherActiveJobExecutions(deps.db, runId);
  const recordedJobs = [
    ...sites.flatMap((siteId) => {
      const recorded = run.jobExecutions?.[siteId];
      return recorded === undefined ? [] : [{ job: captureJobName(siteId), recorded: shortExecutionName(recorded) }];
    }),
    ...(run.ingestExecution === undefined ? [] : [{ job: INGEST_JOB_NAME, recorded: shortExecutionName(run.ingestExecution) }]),
  ];
  const targets: JobRef[] = [];
  for (const { job, recorded } of recordedJobs) {
    for (const e of await listExecutions(deps, job)) {
      const name = shortExecutionName(e.name);
      // 正常に進んでいる run なので、引数が読めない実行を作成の時刻で絞って取り消すことはしない
      if (name !== recorded && hasRunArg(e, runId) === true && !executionDone(e) && !others.has(name)) targets.push({ job, execution: name });
    }
  }
  await cancelAndWait(deps, targets);
}

// ---- 共通の後始末 ----

export type CleanupSteps = "all" | "cancel" | "dedupe";
export type CleanupInput = Readonly<{
  runId: string;
  execId: string;
  steps: CleanupSteps;
  sites?: readonly string[];
  skipLiveness?: boolean;
  assumeNotFoundEnded?: boolean;
  failReason?: FailReason;
}>;
// 失敗を Result にしないのは、run が無い・持ち主が動いているも、呼び出し側が分岐して扱う正規の結果で失敗ではないため
export type CleanupOutcome = Readonly<
  | { kind: "missing" }
  | { kind: "live" }
  | { kind: "unknown"; reason: string }
  // transitioned は、この呼び出しが run を終わりの状態にしたとき true。投稿を書いた側だけが送るため
  | { kind: "done"; state: RunState; transitioned: boolean }
>;

const prereject = z.object({ status: z.literal("prereject"), error: z.enum(["version_mismatch", "bad_version"]) });

async function prerejectReason(deps: Deps, runId: string, run: RunDoc): Promise<"version_mismatch" | "bad_version" | undefined> {
  const [siteId] = run.siteIds;
  const execution = siteId === undefined ? undefined : run.jobExecutions?.[siteId];
  if (!run.kind.startsWith("release-") || run.shards.length !== 1 || siteId === undefined || execution === undefined) return undefined;
  const path = captureManifestPath(captureOutDir(siteId, runId, shortExecutionName(execution), run.env));
  const read = await deps.capture.read(path, MANIFEST_MAX_BYTES);
  if (read.kind !== "found") return undefined;
  const parsed = prereject.safeParse(parseJsonOrUndefined(read.bytes));
  return parsed.success ? parsed.data.error : undefined;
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
  const sites = input.sites ?? run.siteIds;
  if (input.steps === "dedupe") {
    await cancelDuplicates(deps, input.runId, run, sites);
    return { kind: "done", state: run.state, transitioned: false };
  }
  if (input.steps === "cancel") {
    await cancelCaptureJobs(deps, input.runId, run, sites);
    return { kind: "done", state: run.state, transitioned: false };
  }
  let failReason = input.failReason ?? "error";
  if (run.state === "active" && input.skipLiveness !== true && input.execId !== run.workflowExecution) {
    const liveness = await checkWorkflowLiveness(deps.workflows, run.workflowExecution, run.startedAt.toDate(), deps.now(), input.assumeNotFoundEnded === true);
    if (liveness.kind !== "ended") return liveness;
    if (liveness.state === "CANCELLED") failReason = "cancelled";
  }
  if (run.state !== "finalized" && run.state !== "notified") await cancelCaptureJobs(deps, input.runId, run, sites);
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
  return result === undefined ? { kind: "missing" } : { kind: "done", ...result };
}

export type UnlockSiteOutcome = Readonly<{
  siteId: string;
  outcome: CleanupOutcome | { kind: "no_lock" } | { kind: "orphan_lock_deleted" } | { kind: "lock_changed" } | { kind: "error"; message: string };
}>;

// 1 つのサイトの失敗で残りのサイトを解放しないまま終わらないよう、全てのサイトを試す。失敗があったかは呼び出し側が outcome で見て、終了コードにする
export async function unlockSites(
  deps: Deps,
  input: Readonly<{ siteIds: readonly string[]; env: Env; execId: string; assumeNotFoundEnded?: boolean }>,
): Promise<readonly UnlockSiteOutcome[]> {
  const outcomes: UnlockSiteOutcome[] = [];
  for (const siteId of input.siteIds) {
    const outcome = await unlockSite(deps, siteId, input).catch((e: unknown) => ({ kind: "error", message: e instanceof Error ? e.message : String(e) }) as const);
    outcomes.push({ siteId, outcome });
  }
  return outcomes;
}

async function unlockSite(
  deps: Deps,
  siteId: string,
  input: Readonly<{ env: Env; execId: string; assumeNotFoundEnded?: boolean }>,
): Promise<UnlockSiteOutcome["outcome"]> {
  const ref = lockRef(deps.db, siteId, input.env);
  const lock = parseDoc(lockDocSchema, await ref.get());
  if (lock === undefined) return { kind: "no_lock" };
  const outcome = await cleanupRun(deps, { runId: lock.runId, execId: input.execId, steps: "all", assumeNotFoundEnded: input.assumeNotFoundEnded });
  if (outcome.kind !== "missing") return outcome;
  const deleted = await deps.db.runTransaction(async (tx) => {
    const current = parseDoc(lockDocSchema, await tx.get(ref));
    const orphan = current?.runId === lock.runId && !(await tx.get(runRef(deps.db, lock.runId))).exists;
    if (orphan) tx.delete(ref);
    return orphan;
  });
  return deleted ? { kind: "orphan_lock_deleted" } : { kind: "lock_changed" };
}
