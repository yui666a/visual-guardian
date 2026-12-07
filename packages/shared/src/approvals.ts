import { Timestamp as FirestoreTimestamp } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { z } from "zod";
import { runKindSchema } from "./capture-input.ts";
import { envSchema, viewportSchema, type Env } from "./config.ts";
import { baselineKey, baselineObjectPath, pageKey, type Approval, type Deployment, type Timestamp, type ApprovalScope, type Decision, type PageRef, type ResultStatus, type RunKind, type RunState } from "./models.ts";

// ---- 入力（web との契約） ----

/** IAP の JWT から web が取り出した値。要求の本文とは別の引数で受ける */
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

export type DecisionRow = Readonly<{ auditId: string; scope: ApprovalScope; resultId?: string; at: FirestoreTimestamp }>;

export const decisionTargetKey = (target: Readonly<{ scope: ApprovalScope; resultId?: string }>): string =>
  target.scope === "run" ? "run" : `${target.scope}:${target.resultId ?? ""}`;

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

/** retired の欄が無い文書（dev-adopt が作るもの）は live */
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
const WAIVABLE_RUN_KINDS: ReadonlySet<RunKind> = new Set(["release-after", "update-after"]);
const WAIVABLE_RUN_STATES: ReadonlySet<RunState> = new Set(["finalized", "notified", "failed"]);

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

/** 基準画像を更新する承認（計画 3.1・§5.5） */
function baselineOp(kind: RunKind, env: Env, r: ResultView, cur: BaselineView | undefined, beforeStartedAt: Timestamp | undefined): Result.Result<BaselineOp, DecisionError> {
  const touchesBaseline = kind === "daily" || (kind === "update-after" && env === "prod");
  if (!touchesBaseline) return Result.succeed({ kind: "none" });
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
const decisionSchema = z.enum(["approve", "reject", "waive"] as const satisfies readonly Decision[]);
type EnumsCovered = [
  Covers<z.output<typeof keptSchema>, BaselineKeptReason>,
  Covers<z.output<typeof scopeSchema>, ApprovalScope>,
  Covers<z.output<typeof decisionSchema>, Decision>,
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
