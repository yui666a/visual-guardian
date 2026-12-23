import { setTimeout as sleep } from "node:timers/promises";
import { FieldValue, Timestamp as FirestoreTimestamp, type Firestore, type Query, type Transaction } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { z } from "zod";
import { COMMENT_MAX_CODE_POINTS, decisionTargetKey, deploymentAuditLine, deploymentDocSchema, latestDecisions, type Decider } from "@vg/shared/approvals";
import type { SiteConfig } from "@vg/shared/config";
import { bypassMessage, normalizeSha } from "@vg/shared/deployments";
import { deploymentId, timestampSchema, type Deployment, type RunState, type Timestamp } from "@vg/shared/models";
import { recipientOf, type Notifier, type PostMeta } from "@vg/shared/notifier";
import {
  BEFORE_VALID_MS, deployedSinceBefore, releaseStatus, resultState,
  type LatestDeployment, type ReleaseApproval, type ReleaseDocs, type ReleaseRun, type ReleaseStatus, type ReleaseSummary,
} from "@vg/shared/release";
import { deploymentGuardDocSchema } from "@vg/shared/store";
import { approvalViewSchema, summaryViewSchema } from "./data.ts";
import { KEY_PATTERN } from "./launch.ts";

export type Log = (event: string, fields: Readonly<Record<string, unknown>>) => void;
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ---- 判定に使う読み取り（レーン仕様 4 章） ----

const runStateSchema = z.enum(["active", "finalized", "notified", "failed", "rejected"] as const satisfies readonly RunState[]);
// satisfies は部分集合しか見ないので、RunState に値が足されたときの漏れは逆向きの制約で捕まえる（approvals.ts と同じ）
type Covers<Schema, Model extends Schema> = Model;
type RunStateCovered = Covers<z.output<typeof runStateSchema>, RunState>;
// runViewSchema を使わないのは、判定に関係しない欄の崩れで、そのサイトの判定と記録を止めないため
const releaseRunSchema = z
  .object({ siteIds: z.array(z.string()), state: runStateSchema, startedAt: timestampSchema, completedAt: timestampSchema.optional(), releaseId: z.string().optional() })
  .refine((r) => (r.state !== "finalized" && r.state !== "notified") || r.completedAt !== undefined, "集計済みの run に completedAt がありません");

type DeploymentDoc = z.output<typeof deploymentDocSchema>;
export type LatestRecord = Readonly<{ id: string; doc: DeploymentDoc }>;
export type ReleaseRead = Readonly<{
  /** 読み直した記録の文書（二度押し）。key を渡したときだけ */
  existing: DeploymentDoc | undefined;
  latest: LatestRecord | undefined;
  docs: ReleaseDocs;
}>;

const EMPTY_DOCS: ReleaseDocs = { deploymentGuard: undefined, deployments: new Map(), runs: new Map(), runSummaries: new Map(), approvals: [] };

const isSiteAfter = (data: unknown, siteId: string): boolean => {
  const d = z.object({ kind: z.unknown(), siteIds: z.unknown() }).safeParse(data).data;
  return d?.kind === "release-after" && Array.isArray(d.siteIds) && d.siteIds.includes(siteId);
};

/**
 * 判定に使う文書を、読み取り専用のトランザクションで同じ時点の状態として読む。sha が無ければ、対象の SHA の問い合わせを省く。
 * 形の崩れた文書は例外にする（外すと「大丈夫」に倒れるため）
 */
export async function readReleaseDocs(db: Firestore, siteId: string, sha: string | undefined, key?: string): Promise<ReleaseRead> {
  return db.runTransaction(
    async (tx) => {
      const existingSnap = key === undefined ? undefined : await tx.get(db.collection("deployments").doc(deploymentId(siteId, key)));
      const existing = existingSnap?.exists === true ? deploymentDocSchema.parse(existingSnap.data()) : undefined;
      // store.ts の readLatestDeployment を使わないのは、画面が記録した人と迂回の理由も出すので、記録を全ての欄（deploymentDocSchema）で読むため
      const guardSnap = await tx.get(db.collection("deploymentGuards").doc(siteId));
      const latestDeploymentId = guardSnap.exists ? deploymentGuardDocSchema.parse(guardSnap.data()).latestDeploymentId : undefined;
      if (latestDeploymentId === undefined) return { existing, latest: undefined, docs: EMPTY_DOCS };
      const latestSnap = await tx.get(db.collection("deployments").doc(latestDeploymentId));
      if (!latestSnap.exists) throw new Error(`deploymentGuards/${siteId} が指す deployments/${latestDeploymentId} がありません`);
      const latest = { id: latestDeploymentId, doc: deploymentDocSchema.parse(latestSnap.data()) };
      if (latest.doc.siteId !== siteId) throw new Error(`deploymentGuards/${siteId} が別のサイトの記録 deployments/${latestDeploymentId} を指しています`);
      // 判定の関数はミリ秒に切り捨てて比べるので、問い合わせもミリ秒の境目から読む
      const cutoff = FirestoreTimestamp.fromMillis(latest.doc.recordedAt.toMillis());
      const runs = db.collection("runs");
      const after = runs.where("kind", "==", "release-after");
      const site = after.where("siteIds", "array-contains", siteId);
      // completedAt の欠けた集計済みの run は、区切りより前に始まっていればどの問い合わせにも当たらない。Firestore は欄の欠けを条件にできず、集計は必ず completedAt を書く（store.ts）ので、手で壊した文書のために全件を読むことはしない
      const queries: Query[] = [
        site.where("completedAt", ">=", cutoff).orderBy("completedAt", "desc"),
        site.where("startedAt", ">=", cutoff).orderBy("startedAt", "desc"),
        runs.where("state", "==", "active"),
        ...(sha === undefined ? [] : [after.where("releaseId", "==", sha)]),
      ];
      const raw = new Map<string, unknown>();
      for (const snap of await Promise.all(queries.map((q) => tx.get(q)))) for (const d of snap.docs) raw.set(d.id, d.data());
      // 読む前に全ての run を検証するのは、崩れた run で投げたときに、ほかの run の読み取りをトランザクションの後に残さないため
      const runDocs = new Map<string, ReleaseRun>(
        [...raw].filter(([, data]) => isSiteAfter(data, siteId)).map(([id, data]) => {
          const r = releaseRunSchema.parse(data);
          return [id, { kind: "release-after", siteIds: r.siteIds, state: r.state, startedAt: r.startedAt, completedAt: r.completedAt, releaseId: r.releaseId }];
        }),
      );
      const ids = [...runDocs.keys()];
      const snaps = await Promise.all(ids.map((id) => Promise.all([tx.get(db.collection("runSummaries").doc(id)), tx.get(db.collection("approvals").where("runId", "==", id))])));
      const summaries = new Map<string, ReleaseSummary>();
      const approvals: ReleaseApproval[] = [];
      snaps.forEach(([summarySnap, approvalSnap], i) => {
        const id = ids[i] ?? "";
        if (summarySnap.exists) summaries.set(id, summaryViewSchema.parse(summarySnap.data()));
        for (const a of approvalSnap.docs) approvals.push({ ...approvalViewSchema.parse(a.data()), auditId: a.id, runId: id });
      });
      return {
        existing,
        latest,
        docs: { deploymentGuard: { latestDeploymentId }, deployments: new Map([[latest.id, latest.doc]]), runs: runDocs, runSummaries: summaries, approvals },
      };
    },
    { readOnly: true },
  );
}

const DEFAULT_SHA_SCAN = 10;

/** そのサイトで最後に「後」を撮ったリリース ID。拒否で終わった「後」は撮っていないので飛ばす */
export async function defaultSha(db: Firestore, siteId: string): Promise<string | undefined> {
  const snap = await db.collection("runs").where("kind", "==", "release-after").where("siteIds", "array-contains", siteId).orderBy("startedAt", "desc").limit(DEFAULT_SHA_SCAN).get();
  for (const d of snap.docs) {
    const r = z.object({ state: z.string(), releaseId: z.string() }).safeParse(d.data()).data;
    const sha = r === undefined || r.state === "rejected" ? undefined : normalizeSha(r.releaseId);
    if (sha !== undefined) return sha;
  }
  return undefined;
}

// ---- 判定の画面に出すもの ----

export type ProgressRow = Readonly<{ runId: string; state: RunState; startedAt: Timestamp; decided: number; total: number; waived: boolean }>;
export type ReleaseView = Readonly<{
  latest: LatestRecord | undefined;
  /** 渡された SHA を正規化できなかった（判定しない） */
  invalidSha: boolean;
  /** 判定の対象。既定も無ければ undefined */
  sha: string | undefined;
  /** 記録が無いか、SHA が無ければ undefined */
  status: ReleaseStatus | undefined;
  /** 対象の SHA の「後」（拒否を除く）の新しい順 */
  progress: readonly ProgressRow[];
  /** 判定で読んだ run の開始時刻（未完了の行に、どのチェックかを時刻で出すため） */
  startedAt: ReadonlyMap<string, Timestamp>;
  /** key を渡したときだけ。そのキーの記録が既にあるか（判定と同じ時点で読む） */
  keyRecorded?: boolean;
}>;

/** rawSha は画面の ?sha= の値。空か無ければ既定の SHA を使い、正規化できなければ判定しない */
export async function releaseView(db: Firestore, siteId: string, rawSha: string | undefined, now: Date, key?: string): Promise<ReleaseView> {
  const given = rawSha === undefined || rawSha === "" ? undefined : normalizeSha(rawSha);
  const invalidSha = rawSha !== undefined && rawSha !== "" && given === undefined;
  const target = invalidSha ? undefined : (given ?? (await defaultSha(db, siteId)));
  const read = await readReleaseDocs(db, siteId, target, key);
  const keyRecorded = key === undefined ? {} : { keyRecorded: read.existing !== undefined };
  if (read.latest === undefined || target === undefined) return { latest: read.latest, invalidSha, sha: target, status: undefined, progress: [], startedAt: new Map(), ...keyRecorded };
  const status = releaseStatus(siteId, target, read.docs, now);
  const progress = [...read.docs.runs]
    .filter(([, r]) => r.releaseId === target && r.state !== "rejected")
    .sort(([, a], [, b]) => b.startedAt.toMillis() - a.startedAt.toMillis())
    .map(([runId, r]): ProgressRow => {
      const latest = latestDecisions(read.docs.approvals.filter((a) => a.runId === runId));
      const visual = read.docs.runSummaries.get(runId)?.needsDecision.visual ?? [];
      return {
        runId,
        state: r.state,
        startedAt: r.startedAt,
        decided: visual.filter((id) => resultState(latest, "visual", id) === "settled").length,
        total: visual.length,
        waived: latest.get(decisionTargetKey({ scope: "run" }))?.decision === "waive",
      };
    });
  const startedAt = new Map([...read.docs.runs].map(([id, r]) => [id, r.startedAt]));
  return { latest: read.latest, invalidSha, sha: target, status, progress, startedAt, ...keyRecorded };
}

// ---- 「本番に出した」の入力（レーン仕様 3.1） ----

export type DeploymentInput = Readonly<{ sha: string; key: string; expected: string | undefined; reason: string | undefined }>;
export type FormError = "invalid_sha" | "malformed" | "reason_too_long";
const UUID = /^[0-9a-f-]{36}$/;

/** フォームの本文から読むのは sha・expectedDeploymentId・key・bypassReason だけ（時刻や判定の結果はフォームから受け取らない） */
export function parseDeploymentForm(body: Readonly<Record<string, unknown>>, siteId: string): Result.Result<DeploymentInput, FormError> {
  const { key, expectedDeploymentId: expected, sha, bypassReason } = body;
  if (typeof key !== "string" || !KEY_PATTERN.test(key)) return Result.fail("malformed");
  const expectedId = expected === undefined || expected === "" ? undefined : expected;
  if (expectedId !== undefined && (typeof expectedId !== "string" || !expectedId.startsWith(`${siteId}_`) || !UUID.test(expectedId.slice(siteId.length + 1)))) return Result.fail("malformed");
  if (bypassReason !== undefined && typeof bypassReason !== "string") return Result.fail("malformed");
  // フォームの送信は改行を CRLF にするので、maxlength で止めた長さをコードポイントの数え方で超えさせない
  const reason = bypassReason?.replaceAll("\r\n", "\n").trim();
  if (reason !== undefined && !reason.isWellFormed()) return Result.fail("malformed");
  const normalized = typeof sha === "string" ? normalizeSha(sha) : undefined;
  if (normalized === undefined) return Result.fail("invalid_sha");
  // UTF-16 の長さで先に打ち切るのは、上限の無い入力をコードポイントの配列に展開しないため（approvals.ts と同じ）
  if (reason !== undefined && (reason.length > COMMENT_MAX_CODE_POINTS * 2 || [...reason].length > COMMENT_MAX_CODE_POINTS)) return Result.fail("reason_too_long");
  return Result.succeed({ sha: normalized, key, expected: expectedId, reason: reason === "" ? undefined : reason });
}

/** 判定の画面へ戻すときの SHA。導入時のフォーム（最新の記録の ID が空）の SHA は今の本番の版で、判定の対象ではないので付けない */
export const returnSha = (body: Readonly<Record<string, unknown>>): string | undefined =>
  typeof body["sha"] === "string" && typeof body["expectedDeploymentId"] === "string" && body["expectedDeploymentId"] !== "" ? normalizeSha(body["sha"]) : undefined;

// ---- 記録（レーン仕様 3.2） ----

export type DeployDeps = Readonly<{
  db: Firestore;
  now: () => Date;
  newAuditId: () => string;
  notifier: Notifier;
  log: Log;
  /** コミットの後の処理（監査ログ・投稿・DM）を打ち切るまでの時間 */
  postCommitTimeoutMs: number;
}>;
/** recorded_reason_dropped は、画面を描いた後に判定が完了に変わり、書いた迂回の理由を記録も投稿もしなかったとき */
export type RecordOutcome = "recorded" | "recorded_reason_dropped" | "recorded_initial" | "reason_required" | "stale" | "initial_exists" | "key_conflict";

/** 二度押しの 2 本目にも、1 本目と同じく理由を記録しなかったことを返す（後の応答の画面が出るため） */
const sameRecord = (doc: DeploymentDoc, siteId: string, input: DeploymentInput): RecordOutcome =>
  doc.siteId !== siteId || doc.sha !== input.sha
    ? "key_conflict"
    : doc.initial === true ? "recorded_initial" : doc.bypassReason === undefined && input.reason !== undefined ? "recorded_reason_dropped" : "recorded";

export type NotifiedSite = Pick<SiteConfig, "name" | "notify">;

/** 記録の処理（コミットまで）の例外は投げたまま返す。コミットの後の失敗は記録を取り消さずにログだけを出す */
export async function recordDeployment(deps: DeployDeps, by: Decider, siteId: string, site: NotifiedSite, input: DeploymentInput): Promise<RecordOutcome> {
  if (by.sub === "" || by.email === "") throw new Error("記録した人（sub とメール）がありません");
  const { db } = deps;
  const id = deploymentId(siteId, input.key);
  const ref = db.collection("deployments").doc(id);
  const first = await ref.get();
  if (first.exists) return sameRecord(deploymentDocSchema.parse(first.data()), siteId, input);

  const read = await readReleaseDocs(db, siteId, input.sha, input.key);
  if (read.existing !== undefined) return sameRecord(read.existing, siteId, input);
  const guardId = read.latest?.id;
  if (guardId !== input.expected) return input.expected === undefined ? "initial_exists" : "stale";
  const initial = guardId === undefined;
  const bypass = !initial && releaseStatus(siteId, input.sha, read.docs, deps.now()).blockers.length > 0;
  if (bypass && input.reason === undefined) return "reason_required";

  const guardRef = db.collection("deploymentGuards").doc(siteId);
  // コミットの応答だけが失われると SDK がコールバックを呼び直す。そのとき見える記録が自分の書いたものなら、二度押しではなく記録できた扱いにして後処理を抜かさない
  const mine = new Map<string, LatestDeployment>();
  const written = await db.runTransaction(async (tx: Transaction) => {
    const again = await tx.get(ref);
    if (again.exists) {
      const doc = deploymentDocSchema.parse(again.data());
      return mine.has(doc.auditId) ? { kind: "written" as const, previous: mine.get(doc.auditId) } : { kind: "done" as const, outcome: sameRecord(doc, siteId, input) };
    }
    const g = await tx.get(guardRef);
    const now = g.exists ? deploymentGuardDocSchema.parse(g.data()).latestDeploymentId : undefined;
    if (now !== guardId) return { kind: "done" as const, outcome: initial ? ("initial_exists" as const) : ("stale" as const) };
    const previous: LatestDeployment = now === undefined ? undefined : deploymentDocSchema.parse((await tx.get(db.collection("deployments").doc(now))).data());
    const auditId = deps.newAuditId();
    mine.set(auditId, previous);
    tx.create(ref, {
      auditId,
      auditPending: true,
      notifyPending: bypass,
      siteId,
      sha: input.sha,
      recordedAt: FieldValue.serverTimestamp(),
      recordedBy: { sub: by.sub, email: by.email },
      ...(bypass ? { bypassReason: input.reason } : {}),
      ...(initial ? { initial: true } : {}),
    } satisfies Omit<Deployment, "recordedAt"> & { recordedAt: FieldValue });
    tx.set(guardRef, { latestDeploymentId: id }, { merge: true });
    return { kind: "written" as const, previous };
  });
  if (written.kind === "done") return written.outcome;

  const after = afterCommit(deps, { id, siteId, site, sha: input.sha, by, initial, bypassReason: bypass ? input.reason : undefined, previous: written.previous });
  const timer = new AbortController();
  const timedOut = await Promise.race([after.then(() => false), sleep(deps.postCommitTimeoutMs, true, { signal: timer.signal })]);
  timer.abort();
  if (timedOut) safeLog(deps.log, "post_commit_timeout", { severity: "WARNING", deploymentId: id });
  return initial ? "recorded_initial" : !bypass && input.reason !== undefined ? "recorded_reason_dropped" : "recorded";
}

/** log そのものの例外で、コミット済みの記録を失敗に見せない */
function safeLog(log: Log, event: string, fields: Readonly<Record<string, unknown>>): void {
  try {
    log(event, fields);
  } catch {}
}

type Committed = Readonly<{
  id: string;
  siteId: string;
  site: NotifiedSite;
  sha: string;
  by: Decider;
  initial: boolean;
  bypassReason: string | undefined;
  previous: LatestDeployment;
}>;

async function afterCommit(deps: DeployDeps, c: Committed): Promise<void> {
  const ref = deps.db.collection("deployments").doc(c.id);
  let recordedAt: Timestamp | undefined;
  try {
    const data: unknown = (await ref.get()).data();
    const line = deploymentAuditLine(c.id, data, false);
    if (Result.isFailure(line)) throw new Error(line.error);
    recordedAt = deploymentDocSchema.parse(data).recordedAt;
    deps.log(line.value.event, line.value.fields);
    await ref.update({ auditPending: false });
  } catch (e) {
    safeLog(deps.log, "audit_emit_failed", { severity: "WARNING", deploymentId: c.id, error: messageOf(e) });
  }
  // Promise.resolve().then で包み、文の組み立てもその中で行うのは、同期で投げる notifier やエスケープでもコミット済みの記録を例外にしないため
  const send = (meta: PostMeta, f: (meta: PostMeta) => Promise<void>) =>
    Promise.resolve(meta).then(f).catch((e: unknown) => safeLog(deps.log, "notify_post_failed", { severity: "ERROR", post: meta.event, deploymentId: c.id, error: messageOf(e) }));
  const name = () => deps.notifier.escape(c.site.name);
  const tasks: Promise<void>[] = [
    send({ event: "deploy_recorded", deploymentId: c.id }, (meta) =>
      deps.notifier.postTo(c.by.email, `${name()}の${c.initial ? "導入時の記録を作りました" : "本番デプロイを記録しました"}（${c.sha}）。次のリリース前チェックは『デプロイ前を撮る』から`, meta, c.site.notify),
    ),
  ];
  const reason = c.bypassReason;
  if (reason !== undefined) {
    const meta: PostMeta = { event: "bypass", deploymentId: c.id };
    tasks.push(
      Promise.resolve().then(() => deps.notifier.postChannel(bypassMessage(deps.notifier.escape, c.site.name, c.sha, reason), meta)).then(
        // 送れた後の印の失敗は投稿の失敗ではないので分ける。印が残れば check-daily がもう一度送る（少なくとも 1 回）
        () => ref.update({ notifyPending: false }).then(
          () => {},
          (e: unknown) => safeLog(deps.log, "bypass_mark_failed", { severity: "WARNING", deploymentId: c.id, error: messageOf(e) }),
        ),
        (e: unknown) => safeLog(deps.log, "notify_post_failed", { severity: "ERROR", post: meta.event, deploymentId: c.id, error: messageOf(e) }),
      ),
    );
  }
  // 記録の時刻が分からなければ、「前」の窓と期限を決められない
  const at = recordedAt;
  if (at !== undefined) {
    tasks.push(
      lookupBefores(deps, c, at).then((targets) => {
        const text = (runId: string) =>
          c.initial
            ? `${name()}のリリース前チェックの『前』（run: ${runId}）は、導入時の記録の版と違うため使えません。本番の版を含む版で『デプロイ前を撮る』から`
            : `${name()}のリリース前チェックの『前』（run: ${runId}）は使えなくなりました（本番に別の版が出ました）。本番に出た版を含む版に戻してから『デプロイ前を撮る』から`;
        return Promise.allSettled(targets.map((t) => send({ event: "before_invalidated", runId: t.runId, deploymentId: c.id }, (meta) => deps.notifier.postTo(t.triggeredBy, text(t.runId), meta, c.site.notify)))).then(() => {});
      }),
    );
  }
  await Promise.allSettled(tasks);
}

const BEFORE_LOOKBACK_MS = 2 * BEFORE_VALID_MS;

async function lookupBefores(deps: DeployDeps, c: Committed, recordedAt: Timestamp): Promise<readonly InvalidatedBefore[]> {
  const snap = await Promise.resolve()
    .then(() =>
      deps.db
        .collection("runs")
        .where("kind", "==", "release-before")
        .where("siteIds", "array-contains", c.siteId)
        .where("env", "==", "stg")
        .where("startedAt", ">=", FirestoreTimestamp.fromMillis(recordedAt.toMillis() - BEFORE_LOOKBACK_MS))
        .orderBy("startedAt", "desc")
        .get(),
    )
    .catch((e: unknown) => {
      safeLog(deps.log, "before_lookup_failed", { severity: "WARNING", deploymentId: c.id, error: messageOf(e) });
      return undefined;
    });
  if (snap === undefined) return [];
  return invalidatedBefores(
    snap.docs.map((d) => ({ runId: d.id, data: d.data() })),
    { sha: c.sha, recordedAt },
    c.previous,
    c.by.email,
    (runId) => safeLog(deps.log, "before_unreadable", { severity: "WARNING", runId }),
  );
}

const beforeSchema = z.object({ state: runStateSchema, startedAt: timestampSchema, completedAt: timestampSchema.optional(), stgVersionBefore: z.string().optional(), triggeredBy: z.string() });
export type InvalidatedBefore = Readonly<{ runId: string; triggeredBy: string }>;

/** この記録で使えなくなった期限内の「前」のうち、記録した本人以外の人が撮ったもの（レーン仕様 3.3） */
export function invalidatedBefores(
  befores: readonly Readonly<{ runId: string; data: unknown }>[],
  current: NonNullable<LatestDeployment>,
  previous: LatestDeployment,
  recorderEmail: string,
  unreadable: (runId: string) => void,
): readonly InvalidatedBefore[] {
  return befores.flatMap(({ runId, data }) => {
    const parsed = beforeSchema.safeParse(data);
    if (!parsed.success) {
      unreadable(runId);
      return [];
    }
    const b = parsed.data;
    if (b.state !== "finalized" && b.state !== "notified") return [];
    if (b.completedAt === undefined || current.recordedAt.toMillis() - b.completedAt.toMillis() > BEFORE_VALID_MS) return [];
    if (!deployedSinceBefore(b, current) || deployedSinceBefore(b, previous)) return [];
    const to = recipientOf(b.triggeredBy);
    if (to.kind !== "person" || to.email.toLowerCase() === recorderEmail.toLowerCase()) return [];
    return [{ runId, triggeredBy: b.triggeredBy }];
  });
}

// ---- 画面の口 ----

export type ReleasePort = Readonly<{
  /** key は記録できたか分からなかったときに引き継ぐ候補（そのキーの記録があるかも読む） */
  view(siteId: string, rawSha: string | undefined, key?: string): Promise<ReleaseView>;
  /** 本文の検証から記録まで。記録の処理の例外は投げたまま返す（呼ぶ側が unknown にする） */
  record(by: Decider, siteId: string, site: NotifiedSite, body: Readonly<Record<string, unknown>>): Promise<RecordOutcome | FormError>;
}>;

export const releasePort = (deps: DeployDeps): ReleasePort => ({
  view: (siteId, rawSha, key) => releaseView(deps.db, siteId, rawSha, deps.now(), key),
  record: async (by, siteId, site, body) => {
    const parsed = parseDeploymentForm(body, siteId);
    return Result.isFailure(parsed) ? parsed.error : recordDeployment(deps, by, siteId, site, parsed.value);
  },
});
