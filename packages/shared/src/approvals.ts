import { FieldValue, Timestamp as FirestoreTimestamp, type DocumentReference, type DocumentSnapshot, type Firestore, type Query, type QuerySnapshot, type Transaction } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { z } from "zod";
import { runKindSchema } from "./capture-input.ts";
import { envSchema, viewportSchema, type Env } from "./config.ts";
import { baselineKey, baselineObjectPath, pageKey, type Approval, type Baseline, type Deployment, type ResultDoc, type Run, type RunSummary, type Timestamp, type ApprovalScope, type Decision, type PageRef, type ResultStatus, type RunKind, type RunState } from "./models.ts";

// ---- 入力（web との契約） ----

/**
 * IAP の JWT から web が取り出した値。要求の本文とは別の引数で受ける。sub は JWT の sub をそのまま（accounts.google.com: の接頭辞付き）受けて userSub に記録する。
 * 外さないのは、監査ログを IAP 側の記録と同じ値で突き合わせられるようにするため
 */
export type Decider = Readonly<{ sub: string; email: string }>;

const ID = /^[A-Za-z0-9_-]{1,200}$/;
// Firestore は __.*__ の形を文書 ID に使わせず、読み取りが例外になる
const RESERVED_ID = /^__.*__$/;
const idSchema = z.string().regex(ID).refine((s) => !RESERVED_ID.test(s));

export const COMMENT_MAX_CODE_POINTS = 1_000;

const targetSchema = z.union([
  z.strictObject({ scope: z.enum(["visual", "health", "unconfirmed"]), resultId: idSchema }),
  z.strictObject({ scope: z.literal("run") }),
]);
export type DecisionTarget = z.output<typeof targetSchema>;

// 対になっていないサロゲートを通すと、Firestore への書き込みが利用者の入力の誤りではなく例外になる
export const decisionInputSchema = z.strictObject({
  runId: idSchema,
  target: targetSchema,
  decision: z.enum(["approve", "reject", "waive"]),
  comment: z.string().refine((s) => s.isWellFormed()),
  expectedLatest: idSchema.nullable(),
});
export type DecisionInput = z.output<typeof decisionInputSchema>;

export type BaselineKeptReason = NonNullable<Approval["baselineKept"]>;
export type BaselineEffect = Readonly<
  | { kind: "none" }
  | { kind: "updated"; from?: number; to: number }
  | { kind: "retired"; from: number; to: number }
  | { kind: "kept"; reason: BaselineKeptReason }
>;
export type DecisionOutcome = Readonly<{ auditId: string; baseline: BaselineEffect }>;
export type NotDecidableReason = "not_in_needs_decision" | "run_kind" | "run_state" | "run_sites";
export type DecisionError = Readonly<
  | { kind: "stale"; reason: "latest_changed" | "baseline_advanced" }
  | { kind: "images_expired" }
  | { kind: "already_baselined"; retired: boolean }
  | { kind: "not_found" }
  | { kind: "not_decidable"; reason: NotDecidableReason }
  | { kind: "invalid_input"; reason: "malformed" | "comment_required" | "comment_too_long" | "decision_scope" }
>;

// ---- 最新の判断 ----

/** auditId は approvals の文書 ID（欄の auditId ではない。偽の文書が欄で別の ID を名乗っても、最新の判断を取り違えないため） */
export type DecisionRow = Readonly<{ auditId: string; scope: ApprovalScope; resultId?: string; at: FirestoreTimestamp }>;

export function decisionTargetKey(target: Readonly<{ scope: ApprovalScope; resultId?: string }>): string {
  if (target.scope === "run") return "run";
  // resultId の無い visual などを空の鍵にすると、誰とも一致しない鍵を黙って返すため
  if (target.resultId === undefined) throw new Error(`scope: ${target.scope} の判断に resultId がありません`);
  return `${target.scope}:${target.resultId}`;
}

// ミリ秒に丸めずに比べるのは、同じミリ秒にコミットされた 2 つの判断を、ランダムな auditId の大小ではなく実際の順で並べるため
const newer = (a: DecisionRow, b: DecisionRow): boolean => {
  if (a.at.seconds !== b.at.seconds) return a.at.seconds > b.at.seconds;
  if (a.at.nanoseconds !== b.at.nanoseconds) return a.at.nanoseconds > b.at.nanoseconds;
  return a.auditId > b.auditId;
};

/** 1 つの run の approvals の行から、対象ごとの最新の判断を返す。decide の照合と同じ順（at の降順、同じなら auditId の降順） */
export function latestDecisions<T extends DecisionRow>(rows: readonly T[]): ReadonlyMap<string, T> {
  const latest = new Map<string, T>();
  for (const row of rows) {
    // resultId の無い visual などの行（decide からは作られない形の崩れた文書）は、1 件で画面ごと落とさないよう飛ばす
    if (row.scope !== "run" && row.resultId === undefined) continue;
    const key = decisionTargetKey(row);
    const current = latest.get(key);
    if (current === undefined || newer(row, current)) latest.set(key, row);
  }
  return latest;
}

// ---- 判定に使う文書（境界のスキーマで読んだ値） ----

export type DecisionState = Readonly<{
  run: Readonly<{ kind: RunKind; env: Env; siteIds: readonly string[]; state: RunState }> | undefined;
  summary: Readonly<{ needsDecision: Readonly<Record<"visual" | "health" | "unconfirmed", readonly string[]>>; imagesExpireAt: Readonly<Record<string, Timestamp>> }> | undefined;
  result: ResultView | undefined;
  /** 対象の判断の一覧（runId・resultId・scope の等価で引いたもの） */
  decisions: readonly (DecisionRow & Readonly<{ baselineVersionTo?: number }>)[];
  baseline: BaselineView | undefined;
  /** update-after の「前」の run の startedAt */
  beforeStartedAt: Timestamp | undefined;
}>;

export type ResultView = Readonly<{
  url: string;
  siteId: string;
  env: Env;
  role: string;
  viewport: z.output<typeof viewportSchema>;
  status: ResultStatus;
  baselineKey: string;
  baselineVersion?: number;
  beforeMatchesBaseline?: boolean;
  images: Readonly<{ shot?: string; base?: string; diff?: string }>;
}>;

/** retired の欄が無い文書は live（承認の処理を通さずに作られた既存の基準画像の文書は retired の欄を持たないため） */
export type BaselineView = Readonly<{ version: number; retired: boolean; updatedAt: Timestamp; object: string; generation: string }>;

export type BaselineExpect = Readonly<{ kind: "absent" } | { kind: "present"; version: number; retired: boolean }>;
export const expectOf = (b: BaselineView | undefined): BaselineExpect => (b === undefined ? { kind: "absent" } : { kind: "present", version: b.version, retired: b.retired });

export type BaselineOp = Readonly<
  | { kind: "none" }
  | { kind: "kept"; reason: BaselineKeptReason }
  | { kind: "create"; expect: BaselineExpect; ref: PageRef; url: string; shot: string }
  | { kind: "retire"; version: number }
>;

export type ApprovalFields = Readonly<{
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
}>;

export type Plan = Readonly<{ approval: ApprovalFields; baseline: BaselineOp }>;

// ---- 判定 ----

const ALLOWED: Readonly<Record<ApprovalScope, readonly Decision[]>> = {
  visual: ["approve", "reject"],
  health: ["approve", "reject", "waive"],
  unconfirmed: ["waive"],
  run: ["waive"],
};
export const WAIVABLE_RUN_KINDS: ReadonlySet<RunKind> = new Set(["release-after", "update-after"]);
export const WAIVABLE_RUN_STATES: ReadonlySet<RunState> = new Set(["finalized", "notified", "failed"]);

const fail = (e: DecisionError): Result.Result<never, DecisionError> => Result.fail(e);
const stale = (reason: "latest_changed" | "baseline_advanced") => fail({ kind: "stale", reason });

export const refOf = (r: ResultView): PageRef => ({ siteId: r.siteId, env: r.env, role: r.role, viewport: r.viewport, pageKey: pageKey(r.url) });

/** 見た目の判断で、結果の status ごとに要る画像（計画 3.1「画像の期限」。lifecycle 以外の削除や finalize の遅れで、期限の前でも画像が無いことがある） */
export const requiredImages = (r: ResultView): readonly ("shot" | "base" | "diff")[] =>
  r.status === "changed" ? ["shot", "base", "diff"] : r.status === "new" ? ["shot"] : [];

/** 入力 → 対象 → 期限 → 画面に出した最新の判断 → 基準にした結果 → 基準画像の順に確かめ、書く承認の欄と基準画像への操作を決める */
export function planDecision(state: DecisionState, input: DecisionInput, by: Decider, now: Date): Result.Result<Plan, DecisionError> {
  const { target, decision } = input;
  const comment = input.comment.trim();
  // 1 コードポイントは UTF-16 で 2 単位以下なので、単位の数が上限の 2 倍を超えればコードポイントも上限を超える。巨大な本文を配列に展開する前に弾く
  if (comment.length > COMMENT_MAX_CODE_POINTS * 2 || [...comment].length > COMMENT_MAX_CODE_POINTS) return fail({ kind: "invalid_input", reason: "comment_too_long" });
  if (!ALLOWED[target.scope].includes(decision)) return fail({ kind: "invalid_input", reason: "decision_scope" });
  if (decision === "waive" && comment === "") return fail({ kind: "invalid_input", reason: "comment_required" });

  const { run, summary, result } = state;
  if (run === undefined) return fail({ kind: "not_found" });
  if (target.scope !== "run") {
    if (result === undefined) return fail({ kind: "not_found" });
    // 集計の前に失敗した run の画像は判断できない（§5.5「期限の無い実行」）。撮影中の run はまだ判断の対象でない
    if (summary === undefined) return fail(target.scope === "visual" && run.state === "failed" ? { kind: "images_expired" } : { kind: "not_found" });
    if (!summary.needsDecision[target.scope].includes(target.resultId)) return fail({ kind: "not_decidable", reason: "not_in_needs_decision" });
  } else {
    if (!WAIVABLE_RUN_KINDS.has(run.kind)) return fail({ kind: "not_decidable", reason: "run_kind" });
    if (!WAIVABLE_RUN_STATES.has(run.state)) return fail({ kind: "not_decidable", reason: "run_state" });
    if (run.siteIds.length !== 1) return fail({ kind: "not_decidable", reason: "run_sites" });
  }
  // 基準画像の文書は baselines/{resultId} として読むので、取り込みが書いた鍵と結果の文書 ID が同じことを確かめる
  if (target.scope === "visual" && result !== undefined && result.baselineKey !== target.resultId) throw new Error(`結果の baselineKey（${result.baselineKey}）が結果の ID と違います`);
  if (target.scope === "visual" && result !== undefined) {
    // サイト id は ^[a-z0-9]+$ で constructor なども通るので、自分のキーだけを引く
    const expiresAt = summary !== undefined && Object.hasOwn(summary.imagesExpireAt, result.siteId) ? summary.imagesExpireAt[result.siteId] : undefined;
    if (expiresAt === undefined || now.getTime() >= expiresAt.toMillis()) return fail({ kind: "images_expired" });
  }

  const latest = latestDecisions(state.decisions).get(decisionTargetKey(target));
  if ((latest?.auditId ?? null) !== input.expectedLatest) return stale("latest_changed");
  if (target.scope === "visual" && result !== undefined && state.decisions.some((d) => d.baselineVersionTo !== undefined)) {
    return fail({ kind: "already_baselined", retired: result.status === "missing" });
  }

  const [onlySite] = run.siteIds;
  const approval: ApprovalFields = {
    runId: input.runId,
    ...(target.scope === "run" ? {} : { resultId: target.resultId }),
    siteId: target.scope === "run" || result === undefined ? (onlySite ?? "") : result.siteId,
    env: run.env,
    kind: run.kind,
    scope: target.scope,
    decision,
    comment,
    userSub: by.sub,
    userEmail: by.email,
  };
  if (target.scope !== "visual" || decision !== "approve" || result === undefined) return Result.succeed({ approval, baseline: { kind: "none" } });
  const op = baselineOp(run.kind, run.env, result, state.baseline, state.beforeStartedAt);
  return Result.isFailure(op) ? op : Result.succeed({ approval, baseline: op.value });
}

/** 承認で基準画像に触れる種類（計画 3.1・§5.5）。画面が押す前の説明に使う */
export const touchesBaseline = (kind: RunKind, env: Env): boolean => kind === "daily" || (kind === "update-after" && env === "prod");

/** 基準画像を更新する承認（計画 3.1・§5.5） */
function baselineOp(kind: RunKind, env: Env, r: ResultView, cur: BaselineView | undefined, beforeStartedAt: Timestamp | undefined): Result.Result<BaselineOp, DecisionError> {
  if (!touchesBaseline(kind, env)) return Result.succeed({ kind: "none" });
  const ref = refOf(r);
  // 取り込みとずれた鍵で基準画像を作ると、次の毎日の見守りで見つけられない
  if (baselineKey(ref) !== r.baselineKey) throw new Error(`結果の baselineKey（${r.baselineKey}）が URL から組み立てた鍵と違います`);
  const live = cur !== undefined && !cur.retired;
  const sameVersion = cur !== undefined && cur.version === r.baselineVersion;
  const create = (): Result.Result<BaselineOp, DecisionError> =>
    r.images.shot === undefined ? fail({ kind: "images_expired" }) : Result.succeed({ kind: "create", expect: expectOf(cur), ref, url: r.url, shot: r.images.shot });
  const kept = (reason: BaselineKeptReason): Result.Result<BaselineOp, DecisionError> => Result.succeed({ kind: "kept", reason });

  if (kind === "daily") {
    switch (r.status) {
      case "changed":
        return live && sameVersion ? create() : stale("baseline_advanced");
      case "new":
        return (cur === undefined && r.baselineVersion === undefined) || (cur?.retired === true && sameVersion) ? create() : stale("baseline_advanced");
      case "missing":
        return cur !== undefined && !cur.retired && sameVersion ? Result.succeed({ kind: "retire", version: cur.version }) : stale("baseline_advanced");
      default:
        return Result.succeed({ kind: "none" });
    }
  }
  switch (r.status) {
    case "changed":
      if (r.beforeMatchesBaseline !== true) return kept("before_mismatch");
      return live && sameVersion ? create() : kept("advanced");
    case "new": {
      if (beforeStartedAt === undefined) throw new Error("update-after の「前」の run の startedAt がありません");
      if (cur !== undefined && cur.updatedAt.toMillis() >= beforeStartedAt.toMillis()) return kept("advanced");
      return live ? kept("exists") : create();
    }
    case "missing":
      return kept("missing_after");
    default:
      return Result.succeed({ kind: "none" });
  }
}

/** 書いた版（create は孤児を飛ばした後の v）から、承認の文書に足す欄と戻り値を決める */
export function effectOf(op: BaselineOp, writtenVersion?: number): Readonly<{ fields: Readonly<{ baselineVersionFrom?: number; baselineVersionTo?: number; baselineKept?: BaselineKeptReason }>; effect: BaselineEffect }> {
  switch (op.kind) {
    case "none":
      return { fields: {}, effect: { kind: "none" } };
    case "kept":
      return { fields: { baselineKept: op.reason }, effect: { kind: "kept", reason: op.reason } };
    case "retire":
      return { fields: { baselineVersionFrom: op.version, baselineVersionTo: op.version + 1 }, effect: { kind: "retired", from: op.version, to: op.version + 1 } };
    case "create": {
      if (writtenVersion === undefined) throw new Error("作った版がありません");
      const from = op.expect.kind === "present" ? op.expect.version : undefined;
      return {
        fields: { ...(from === undefined ? {} : { baselineVersionFrom: from }), baselineVersionTo: writtenVersion },
        effect: { kind: "updated", ...(from === undefined ? {} : { from }), to: writtenVersion },
      };
    }
  }
}

/** コミット済みの承認の文書から戻り値を組み立てる（結果の status が missing なら retired。already_baselined の retired と同じ決め方） */
export function effectFromApproval(a: Readonly<{ baselineVersionFrom?: number; baselineVersionTo?: number; baselineKept?: BaselineKeptReason }>, status: ResultStatus | undefined): BaselineEffect {
  if (a.baselineKept !== undefined) return { kind: "kept", reason: a.baselineKept };
  if (a.baselineVersionTo === undefined) return { kind: "none" };
  if (status === "missing" && a.baselineVersionFrom !== undefined) return { kind: "retired", from: a.baselineVersionFrom, to: a.baselineVersionTo };
  return { kind: "updated", ...(a.baselineVersionFrom === undefined ? {} : { from: a.baselineVersionFrom }), to: a.baselineVersionTo };
}

// ---- 監査ログの 1 行 ----

export type AuditLog = (event: string, fields: Readonly<Record<string, unknown>>) => void;
export type AuditLine = Readonly<{ event: "approval" | "deployment"; fields: Readonly<Record<string, unknown>> }>;
export type UnreadableReason = "schema_mismatch" | "audit_id_mismatch";

const timestampSchema = z.instanceof(FirestoreTimestamp);
const keptSchema = z.enum(["before_mismatch", "advanced", "exists", "missing_after"] as const satisfies readonly BaselineKeptReason[]);
// satisfies は各要素が型に含まれるかしか見ないので、models.ts の列挙に値が足されたときの漏れはこの向きの制約で捕まえる
type Covers<Schema, Model extends Schema> = Model;
const scopeSchema = z.enum(["visual", "health", "unconfirmed", "run"] as const satisfies readonly ApprovalScope[]);
const runStateReadSchema = z.enum(["active", "finalized", "notified", "failed", "rejected"] as const satisfies readonly RunState[]);
const resultStatusReadSchema = z.enum(["captured", "unchanged", "changed", "new", "missing", "unconfirmed"] as const satisfies readonly ResultStatus[]);
const decisionSchema = z.enum(["approve", "reject", "waive"] as const satisfies readonly Decision[]);
type EnumsCovered = [
  Covers<z.output<typeof keptSchema>, BaselineKeptReason>,
  Covers<z.output<typeof scopeSchema>, ApprovalScope>,
  Covers<z.output<typeof decisionSchema>, Decision>,
  Covers<z.output<typeof runStateReadSchema>, RunState>,
  Covers<z.output<typeof resultStatusReadSchema>, ResultStatus>,
];

export const approvalDocSchema = z.object({
  auditId: z.string(),
  auditPending: z.boolean(),
  runId: z.string(),
  resultId: z.string().optional(),
  siteId: z.string(),
  env: envSchema,
  kind: runKindSchema,
  scope: scopeSchema,
  decision: decisionSchema,
  comment: z.string(),
  userSub: z.string(),
  userEmail: z.string(),
  at: timestampSchema,
  baselineVersionFrom: z.number().int().optional(),
  baselineVersionTo: z.number().int().optional(),
  baselineKept: keptSchema.optional(),
});
export type ApprovalDoc = z.output<typeof approvalDocSchema>;
type Fits<Model, Read extends Model> = Read;
type ApprovalFits = Fits<Approval, ApprovalDoc>;

export const deploymentDocSchema = z.object({
  auditId: z.string(),
  auditPending: z.boolean(),
  siteId: z.string(),
  sha: z.string(),
  recordedAt: timestampSchema,
  recordedBy: z.object({ sub: z.string(), email: z.string() }),
  bypassReason: z.string().optional(),
  initial: z.boolean().optional(),
});
type DeploymentFits = Fits<Omit<Deployment, "notifyPending" | "notifyAttempts" | "notifyFailed">, z.output<typeof deploymentDocSchema>>;

const iso = (t: FirestoreTimestamp): string => t.toDate().toISOString();
const withReemitted = (reemitted: boolean) => (reemitted ? { reemitted: true } : {});

// 出す欄を列挙するのは、文書に欄が足されたときに、レビューを経ずに消せないログ（保持ロック 400 日）へ流れないようにするため
export function approvalAuditLine(docId: string, data: unknown, reemitted: boolean): Result.Result<AuditLine, UnreadableReason> {
  const parsed = approvalDocSchema.safeParse(data);
  if (!parsed.success) return Result.fail("schema_mismatch");
  const a = parsed.data;
  // 偽の文書が本物の承認の ID を名乗れないようにする
  if (a.auditId !== docId) return Result.fail("audit_id_mismatch");
  return Result.succeed({
    event: "approval",
    fields: {
      severity: "NOTICE",
      auditId: docId,
      runId: a.runId,
      ...(a.resultId === undefined ? {} : { resultId: a.resultId }),
      siteId: a.siteId,
      env: a.env,
      kind: a.kind,
      scope: a.scope,
      decision: a.decision,
      comment: a.comment,
      userSub: a.userSub,
      userEmail: a.userEmail,
      at: iso(a.at),
      ...(a.baselineVersionFrom === undefined ? {} : { baselineVersionFrom: a.baselineVersionFrom }),
      ...(a.baselineVersionTo === undefined ? {} : { baselineVersionTo: a.baselineVersionTo }),
      ...(a.baselineKept === undefined ? {} : { baselineKept: a.baselineKept }),
      ...withReemitted(reemitted),
    },
  });
}

/** デプロイ記録は文書 ID（{siteId}_{uuid}）と auditId が別の値なので照合しない。重複は deploymentId で見分ける */
export function deploymentAuditLine(docId: string, data: unknown, reemitted: boolean): Result.Result<AuditLine, UnreadableReason> {
  const parsed = deploymentDocSchema.safeParse(data);
  if (!parsed.success) return Result.fail("schema_mismatch");
  const d = parsed.data;
  return Result.succeed({
    event: "deployment",
    fields: {
      severity: "NOTICE",
      auditId: d.auditId,
      deploymentId: docId,
      siteId: d.siteId,
      sha: d.sha,
      recordedAt: iso(d.recordedAt),
      recordedBy: { sub: d.recordedBy.sub, email: d.recordedBy.email },
      ...(d.bypassReason === undefined ? {} : { bypassReason: d.bypassReason }),
      ...(d.initial === undefined ? {} : { initial: d.initial }),
      ...withReemitted(reemitted),
    },
  });
}

/** 形の崩れた文書の 1 行。中身は出さず、文書 ID と理由のコードだけを出す */
export const unreadableAuditLine = (event: AuditLine["event"], docId: string, reason: UnreadableReason): AuditLine => ({
  event,
  fields: { severity: "NOTICE", ...(event === "approval" ? { auditId: docId } : { deploymentId: docId }), reemitted: true, unreadable: true, reason },
});

// ---- 記録（Firestore と GCS） ----

export type CopyResult = Readonly<{ kind: "created"; generation: string; createdAt: Date } | { kind: "exists"; createdAt?: Date } | { kind: "source_missing" }>;
export type BaselineFiles = Readonly<{
  /** artifacts の src を baselines の dst に、上書きしない作成（ifGenerationMatch: 0）で写す。消す口は持たない（作ったファイルはどの結果でも消さない） */
  copyFromArtifacts(src: string, dst: string): Promise<CopyResult>;
}>;
export type ArtifactsExists = Readonly<{ exists(path: string): Promise<boolean> }>;

export type ApprovalDeps = Readonly<{
  db: Firestore;
  now: () => Date;
  newAuditId: () => string;
  artifacts: ArtifactsExists;
  baselines: BaselineFiles;
  /** 1 行の JSON.stringify を stdout に書く呼び出しをしてから返す。書き出しの完了は待たない */
  log: AuditLog;
}>;

const FILE_FRESH_MS = 10 * 60 * 1000;
const ORPHANS_MAX = 5;
const RESTARTS_MAX = 5;
export const BATCH_MAX = 100;

const runReadSchema = z.object({
  kind: runKindSchema,
  env: envSchema,
  siteIds: z.array(z.string()),
  state: runStateReadSchema,
  beforeRunId: z.string().optional(),
});
type RunReadFits = Fits<Pick<Run, "kind" | "env" | "siteIds" | "state" | "beforeRunId">, z.output<typeof runReadSchema>>;
const startedAtSchema = z.object({ startedAt: timestampSchema });
const summaryReadSchema = z.object({
  needsDecision: z.object({ visual: z.array(z.string()), health: z.array(z.string()), unconfirmed: z.array(z.string()) }),
  imagesExpireAt: z.record(z.string(), timestampSchema),
});
type SummaryReadFits = Fits<Pick<RunSummary, "needsDecision" | "imagesExpireAt">, z.output<typeof summaryReadSchema>>;
const resultReadSchema = z.object({
  url: z.string(),
  siteId: z.string(),
  env: envSchema,
  role: z.string(),
  viewport: viewportSchema,
  status: resultStatusReadSchema,
  baselineKey: z.string(),
  baselineVersion: z.number().int().optional(),
  beforeMatchesBaseline: z.boolean().optional(),
  images: z.object({ shot: z.string().optional(), base: z.string().optional(), diff: z.string().optional() }),
});
type ResultReadFits = Fits<Pick<ResultDoc, "url" | "siteId" | "env" | "role" | "viewport" | "status" | "baselineKey" | "baselineVersion" | "beforeMatchesBaseline">, Omit<z.output<typeof resultReadSchema>, "images">>;
const baselineReadSchema = z.object({
  version: z.number().int().nonnegative(),
  retired: z.boolean().optional(),
  updatedAt: timestampSchema,
  object: z.string(),
  generation: z.string(),
});
type BaselineReadFits = Fits<Pick<Baseline, "version" | "retired" | "updatedAt" | "object" | "generation">, z.output<typeof baselineReadSchema>>;
const decisionReadSchema = z.object({
  scope: scopeSchema,
  resultId: z.string().optional(),
  at: timestampSchema,
  baselineVersionTo: z.number().int().optional(),
});
const committedReadSchema = approvalDocSchema.pick({ baselineVersionFrom: true, baselineVersionTo: true, baselineKept: true });

type Reader = Readonly<{ get(ref: DocumentReference): Promise<DocumentSnapshot>; query(q: Query): Promise<QuerySnapshot> }>;

const parseSnap = <T>(schema: z.ZodType<T>, snap: DocumentSnapshot): T | undefined => (snap.exists ? schema.parse(snap.data()) : undefined);

const refs = (db: Firestore, input: DecisionInput) => {
  const run = db.collection("runs").doc(input.runId);
  const resultId = input.target.scope === "run" ? undefined : input.target.resultId;
  const approvals = db.collection("approvals").where("runId", "==", input.runId).where("scope", "==", input.target.scope);
  return {
    run,
    summary: db.collection("runSummaries").doc(input.runId),
    result: resultId === undefined ? undefined : run.collection("results").doc(resultId),
    // baselineKey は resultId と同じ形（models.ts）。結果の baselineKey と resultId の照合は planDecision で、URL から組み立てた鍵との照合は baselineOp で行う
    baseline: input.target.scope === "visual" ? db.collection("baselines").doc(input.target.resultId) : undefined,
    decisions: resultId === undefined ? approvals : approvals.where("resultId", "==", resultId),
  };
};

type Snaps = Readonly<{ state: DecisionState; beforeRunId: string | undefined; summaryReadTime: FirestoreTimestamp | undefined }>;

/** 判断の一覧は等価だけのクエリで引く。単一フィールドのインデックスで足り、複合インデックスは要らない */
async function readState(db: Firestore, reader: Reader, input: DecisionInput, beforeStartedAt: Timestamp | undefined): Promise<Snaps> {
  const r = refs(db, input);
  const baselineSnap = r.baseline === undefined ? undefined : await reader.get(r.baseline);
  const runDoc = parseSnap(runReadSchema, await reader.get(r.run));
  const summarySnap = await reader.get(r.summary);
  const result = r.result === undefined ? undefined : parseSnap(resultReadSchema, await reader.get(r.result));
  const decisions = (await reader.query(r.decisions)).docs.map((d) => {
    const parsed = decisionReadSchema.safeParse(d.data());
    if (!parsed.success) throw new Error(`approvals/${d.id} の形が崩れています`);
    return { auditId: d.id, ...parsed.data };
  });
  const b = baselineSnap === undefined ? undefined : parseSnap(baselineReadSchema, baselineSnap);
  return {
    state: {
      run: runDoc === undefined ? undefined : { kind: runDoc.kind, env: runDoc.env, siteIds: runDoc.siteIds, state: runDoc.state },
      summary: parseSnap(summaryReadSchema, summarySnap),
      result,
      decisions,
      baseline: b === undefined ? undefined : { ...b, retired: b.retired === true },
      beforeStartedAt,
    },
    beforeRunId: runDoc?.beforeRunId,
    // 型は必須だが、応答に readTime が無ければ SDK は埋めない
    summaryReadTime: timestampSchema.optional().parse(summarySnap.readTime),
  };
}

const plainReader = (): Reader => ({ get: (ref) => ref.get(), query: (q) => q.get() });
const txReader = (tx: Transaction): Reader => ({ get: (ref) => tx.get(ref), query: (q) => tx.get(q) });

/** 集計の後の run は書き換えないので、「前」の startedAt は 1 回だけ読んで使い続ける */
async function readBeforeStartedAt(db: Firestore, kind: RunKind | undefined, beforeRunId: string | undefined): Promise<Timestamp | undefined> {
  if (kind !== "update-after" || beforeRunId === undefined) return undefined;
  return parseSnap(startedAtSchema, await db.collection("runs").doc(beforeRunId).get())?.startedAt;
}

const sameExpect = (a: BaselineExpect, b: BaselineExpect): boolean =>
  a.kind === "absent" ? b.kind === "absent" : b.kind === "present" && a.version === b.version && a.retired === b.retired;

type PlacedFile = Readonly<{ version: number; generation: string; createdAt: Date; expect: BaselineExpect }>;
type Placement = Readonly<{ kind: "placed"; file: PlacedFile } | { kind: "restart" } | { kind: "source_missing" }>;

/** 4.2-2・3: 次の版に写し、412 なら読み直して、変わっていなければ孤児として版を飛ばす。孤児は消さない */
async function placeFile(deps: ApprovalDeps, op: Extract<BaselineOp, { kind: "create" }>, resultId: string): Promise<Placement> {
  const skipped: { path: string; createdAt: string }[] = [];
  let version = (op.expect.kind === "present" ? op.expect.version : 0) + 1;
  while (skipped.length < ORPHANS_MAX) {
    const path = baselineObjectPath(op.ref, version);
    const copied = await deps.baselines.copyFromArtifacts(op.shot, path);
    if (copied.kind === "source_missing") return { kind: "source_missing" };
    if (copied.kind === "created") return { kind: "placed", file: { version, generation: copied.generation, createdAt: copied.createdAt, expect: op.expect } };
    const cur = parseSnap(baselineReadSchema, await deps.db.collection("baselines").doc(resultId).get());
    const now = cur === undefined ? undefined : { ...cur, retired: cur.retired === true };
    if (!sameExpect(expectOf(now), op.expect)) return { kind: "restart" };
    skipped.push({ path, createdAt: copied.createdAt?.toISOString() ?? "unknown" });
    version++;
  }
  // log の失敗で、孤児が尽きたという例外の文を失わないため
  try {
    deps.log("baseline_orphans_exhausted", { severity: "ERROR", baselineKey: resultId, skipped });
  } catch {}
  throw new Error(`baselines/${resultId} の次の版のファイルが ${ORPHANS_MAX} つ続けて既にあります`);
}

type TxOutcome = Readonly<{ kind: "written"; effect: BaselineEffect } | { kind: "committed"; effect: BaselineEffect } | { kind: "failed"; error: DecisionError }>;

async function commit(
  deps: ApprovalDeps, by: Decider, input: DecisionInput, auditId: string, file: PlacedFile | undefined, beforeStartedAt: Timestamp | undefined,
): Promise<TxOutcome> {
  const { db } = deps;
  const approvalRef = db.collection("approvals").doc(auditId);
  return db.runTransaction(async (tx): Promise<TxOutcome> => {
    const existing = await tx.get(approvalRef);
    if (existing.exists) {
      // コミットの応答が失われて SDK が関数をやり直した。外の変数に持った計画は中断された別の試行のものでありうるので、文書から組み立てる
      const r = refs(db, input);
      const status = r.result === undefined ? undefined : parseSnap(resultReadSchema, await tx.get(r.result))?.status;
      return { kind: "committed", effect: effectFromApproval(committedReadSchema.parse(existing.data()), status) };
    }
    const { state, summaryReadTime } = await readState(db, txReader(tx), input, beforeStartedAt);
    if (input.target.scope === "visual" && summaryReadTime === undefined) throw new Error(`runSummaries/${input.runId} の読み取りに readTime がありません`);
    const now = summaryReadTime?.toDate() ?? deps.now();
    const planned = planDecision(state, input, by, now);
    if (Result.isFailure(planned)) return { kind: "failed", error: planned.error };
    const { approval, baseline: op } = planned.value;
    if (op.kind === "create") {
      if (file === undefined || !sameExpect(op.expect, file.expect)) return { kind: "failed", error: { kind: "stale", reason: "baseline_advanced" } };
      // 試行ごとに確かめる。SDK は期限切れのトランザクションも関数を呼び直すので、止まっていたインスタンスが後で再開しても、手で消されたファイルを指す版をコミットしない
      if (now.getTime() - file.createdAt.getTime() > FILE_FRESH_MS) throw new Error(`作ってから 10 分を超えた基準画像のファイルでは書きません: ${baselineObjectPath(op.ref, file.version)}`);
    }
    const { fields, effect } = effectOf(op, file?.version);
    tx.create(approvalRef, { ...approval, ...fields, auditId, auditPending: true, at: FieldValue.serverTimestamp() });
    if ((op.kind === "create" || op.kind === "retire") && input.target.scope === "visual") {
      const baselineRef = db.collection("baselines").doc(input.target.resultId);
      const source = { sourceResultPath: `runs/${input.runId}/results/${input.target.resultId}`, approvedBy: by.email, updatedAt: FieldValue.serverTimestamp() };
      if (op.kind === "retire") tx.update(baselineRef, { version: op.version + 1, retired: true, ...source });
      else if (file !== undefined) tx.set(baselineRef, { url: op.url, version: file.version, object: baselineObjectPath(op.ref, file.version), generation: file.generation, retired: false, ...source });
    }
    return { kind: "written", effect };
  });
}

/** トランザクションの後の出力。ここでの例外は decide の結果を変えない（auditPending が残り、check-daily が出し直す） */
async function emitAfterCommit(deps: ApprovalDeps, auditId: string): Promise<void> {
  const ref = deps.db.collection("approvals").doc(auditId);
  try {
    const line = approvalAuditLine(auditId, (await ref.get()).data(), false);
    if (Result.isFailure(line)) throw new Error(line.error);
    deps.log(line.value.event, line.value.fields);
    await ref.update({ auditPending: false });
  } catch (e) {
    // ここでの失敗を投げないのは、log そのものが壊れていても、コミット済みの判断を失敗に見せないため（印が残り、出し直しで拾う）
    try {
      deps.log("audit_emit_failed", { severity: "WARNING", auditId, error: e instanceof Error ? e.message : String(e) });
    } catch {}
  }
}

function assertDecider(by: Decider): void {
  if (by.sub === "" || by.email === "") throw new Error("判断した人（sub とメール）がありません");
}

/** 判定 → 画像の確かめ → 基準画像のファイルの写し → トランザクションで立て直して記録 → 監査ログ。入力は信頼境界の外の値、by は IAP で検証した値 */
export async function decide(deps: ApprovalDeps, by: Decider, raw: unknown): Result.ResultAsync<DecisionOutcome, DecisionError> {
  assertDecider(by);
  const parsed = decisionInputSchema.safeParse(raw);
  if (!parsed.success) return Result.fail({ kind: "invalid_input", reason: "malformed" });
  const input = parsed.data;
  // 画面は次の判断でこの ID を expectedLatest に入れて送り返すので、入力と同じ書式でなければ、その対象に二度と判断を記録できなくなる
  const auditId = deps.newAuditId();
  if (!idSchema.safeParse(auditId).success) throw new Error(`監査 ID が入力の ID の書式に合いません: ${JSON.stringify(auditId)}`);
  let beforeStartedAt: Timestamp | undefined;
  let beforeRead = false;
  for (let restart = 0; restart < RESTARTS_MAX; restart++) {
    const read = await readState(deps.db, plainReader(), input, beforeStartedAt);
    // 「前」の startedAt を使うのは本番の update-after の new の承認だけ。ほかの判断まで「前」の run の崩れで止めないため
    const needsBefore = input.target.scope === "visual" && input.decision === "approve" && read.state.run?.env === "prod" && read.state.result?.status === "new";
    if (!beforeRead && needsBefore) {
      beforeStartedAt = await readBeforeStartedAt(deps.db, read.state.run?.kind, read.beforeRunId);
      beforeRead = true;
    }
    const state: DecisionState = { ...read.state, beforeStartedAt };
    const { result } = state;
    const planned = planDecision(state, input, by, deps.now());
    if (Result.isFailure(planned)) return planned;
    if (input.target.scope === "visual" && result !== undefined && !(await imagesPresent(deps, result))) return Result.fail({ kind: "images_expired" });
    const op = planned.value.baseline;
    let file: PlacedFile | undefined;
    if (op.kind === "create") {
      const placed = await placeFile(deps, op, input.target.scope === "run" ? "" : input.target.resultId);
      if (placed.kind === "restart") continue;
      if (placed.kind === "source_missing") return Result.fail({ kind: "images_expired" });
      file = placed.file;
    }
    const out = await commit(deps, by, input, auditId, file, beforeStartedAt);
    if (out.kind === "failed") return Result.fail(out.error);
    await emitAfterCommit(deps, auditId);
    return Result.succeed({ auditId, baseline: out.effect });
  }
  throw new Error(`baselines の状態が読み直すたびに変わり、${RESTARTS_MAX} 回で確定しませんでした`);
}

async function imagesPresent(deps: ApprovalDeps, r: ResultView): Promise<boolean> {
  for (const k of requiredImages(r)) {
    const path = r.images[k];
    if (path === undefined || !(await deps.artifacts.exists(path))) return false;
  }
  return true;
}

export type BatchItem = Readonly<
  | { index: number; kind: "recorded"; outcome: DecisionOutcome }
  | { index: number; kind: "failed"; error: DecisionError }
  | { index: number; kind: "unknown"; message: string }
>;
export type BatchReport = Readonly<{ recorded: number; stale: number; items: readonly BatchItem[] }>;

/** 1 件ずつ順に CAS を行う。1 件の例外は記録できたか分からない unknown にして続ける */
export async function decideBatch(deps: ApprovalDeps, by: Decider, inputs: readonly unknown[]): Promise<BatchReport> {
  assertDecider(by);
  if (inputs.length > BATCH_MAX) throw new Error(`一括の判断は 1 回 ${BATCH_MAX} 件までです: ${inputs.length} 件`);
  const items: BatchItem[] = [];
  for (const [index, raw] of inputs.entries()) {
    const item = await decide(deps, by, raw).then(
      (r): BatchItem => (Result.isSuccess(r) ? { index, kind: "recorded", outcome: r.value } : { index, kind: "failed", error: r.error }),
      (e: unknown): BatchItem => ({ index, kind: "unknown", message: e instanceof Error ? e.message : String(e) }),
    );
    items.push(item);
  }
  return {
    recorded: items.filter((i) => i.kind === "recorded").length,
    stale: items.filter((i) => i.kind === "failed" && i.error.kind === "stale").length,
    items,
  };
}

// ---- GCS の本物のアダプタ ----

const HTTP_PRECONDITION_FAILED = 412;
const HTTP_NOT_FOUND = 404;
const errorCode = (e: unknown): number | undefined => z.object({ code: z.number() }).safeParse(e).data?.code;

type ObjectMeta = Readonly<{ generation?: string | number | null; timeCreated?: string | null }>;
// 写し先を CopyFileLike にしないのは、本物の File.copy の引数（string | Bucket | File）に CopyFileLike を代入できず、本物の Bucket を渡せないため。
// unknown にした引数に本物を代入できるのはメソッドの書き方の引数が双方向に比べられるからで、copy を関数型の欄にすると通らない
export type CopyFileLike = Readonly<{
  copy(dest: unknown, options: { preconditionOpts: { ifGenerationMatch: number } }): Promise<unknown>;
  getMetadata(): Promise<readonly [ObjectMeta, ...unknown[]]>;
  exists(): Promise<readonly [boolean, ...unknown[]]>;
}>;
export type CopyBucketLike = Readonly<{ file(name: string): CopyFileLike }>;

const createdAtOf = (m: ObjectMeta, path: string): Date => {
  const t = m.timeCreated === undefined || m.timeCreated === null ? Number.NaN : Date.parse(m.timeCreated);
  if (Number.isNaN(t)) throw new Error(`${path} の作成時刻が取れません`);
  return new Date(t);
};

// 写しの応答から generation を取らないのは、@google-cloud/storage の File.copy が写し先の metadata を埋めないため
export function baselineFilesApi(artifacts: CopyBucketLike, baselines: CopyBucketLike): BaselineFiles {
  return {
    copyFromArtifacts: async (src, dst) => {
      const target = baselines.file(dst);
      try {
        await artifacts.file(src).copy(target, { preconditionOpts: { ifGenerationMatch: 0 } });
      } catch (e) {
        const code = errorCode(e);
        // 写し先のバケットの誤りなどの 404 を、画像の保存期間切れとして黙って返さない
        if (code === HTTP_NOT_FOUND) {
          if ((await artifacts.file(src).exists())[0]) throw e;
          return { kind: "source_missing" };
        }
        if (code !== HTTP_PRECONDITION_FAILED) throw e;
        // 412 の後に手作業や古い基準画像の削除で消えていても、孤児として飛ばせばよい（作成時刻はログにしか使わない）
        const meta = await target.getMetadata().then(([m]) => m, (e2: unknown) => {
          if (errorCode(e2) === HTTP_NOT_FOUND) return undefined;
          throw e2;
        });
        return meta === undefined ? { kind: "exists" } : { kind: "exists", createdAt: createdAtOf(meta, dst) };
      }
      const [meta] = await target.getMetadata();
      const g = meta.generation;
      if (g === undefined || g === null || g === "") throw new Error(`${dst} の generation が取れません`);
      return { kind: "created", generation: String(g), createdAt: createdAtOf(meta, dst) };
    },
  };
}

export const artifactsExistsApi = (bucket: CopyBucketLike): ArtifactsExists => ({
  exists: async (path) => (await bucket.file(path).exists())[0],
});

// ---- 監査ログの出し直し（check-daily の手順 5） ----

export type ResendItem = Readonly<
  | { collection: "approvals" | "deployments"; docId: string; result: "emitted" }
  | { collection: "approvals" | "deployments"; docId: string; result: "failed"; reason: UnreadableReason | "write_failed" }
  /** コレクションの問い合わせそのものの失敗。detail は例外の文（文書の欄の値は入らない） */
  | { collection: "approvals" | "deployments"; docId: "*"; result: "failed"; reason: "query_failed"; detail: string }
>;

const RESEND_TARGETS = [
  { collection: "approvals", event: "approval", lineOf: approvalAuditLine },
  { collection: "deployments", event: "deployment", lineOf: deploymentAuditLine },
] as const;

/**
 * auditPending が残った承認とデプロイ記録を、reemitted: true の 1 行で出し直して印を外す。1 件の失敗で残りを止めない。
 * 形の崩れた文書は中身を出さずに unreadable の 1 行だけを出し、印は外さない（印が外れるまで毎回出る）
 */
export async function resendAuditLogs(deps: Pick<ApprovalDeps, "db" | "log">): Promise<readonly ResendItem[]> {
  const items: ResendItem[] = [];
  for (const { collection, event, lineOf } of RESEND_TARGETS) {
    // 問い合わせの失敗も 1 件の失敗として返して次のコレクションへ進む。片方の一時的な失敗で、もう片方の出し直しと失敗の報告を落とさないため
    const pending = await deps.db.collection(collection).where("auditPending", "==", true).get().then(
      (snap) => snap,
      (e: unknown) => e instanceof Error ? e.message : String(e),
    );
    if (typeof pending === "string") {
      items.push({ collection, docId: "*", result: "failed", reason: "query_failed", detail: pending });
      continue;
    }
    for (const d of pending.docs) {
      const item = await resendOne(deps, collection, event, d.id, () => lineOf(d.id, d.data(), true), () => d.ref.update({ auditPending: false }));
      items.push(item);
    }
  }
  return items;
}

async function resendOne(
  deps: Pick<ApprovalDeps, "log">,
  collection: ResendItem["collection"],
  event: AuditLine["event"],
  docId: string,
  lineOf: () => Result.Result<AuditLine, UnreadableReason>,
  clear: () => Promise<unknown>,
): Promise<ResendItem> {
  try {
    const line = lineOf();
    if (Result.isFailure(line)) {
      const u = unreadableAuditLine(event, docId, line.error);
      deps.log(u.event, u.fields);
      return { collection, docId, result: "failed", reason: line.error };
    }
    deps.log(line.value.event, line.value.fields);
    // update で印の欄だけを書くのは、デプロイ記録の通知の欄を同時に更新する送り直しを上書きしないため
    await clear();
    return { collection, docId, result: "emitted" };
  } catch {
    return { collection, docId, result: "failed", reason: "write_failed" };
  }
}
