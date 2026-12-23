import type { Firestore } from "@google-cloud/firestore";
import { z } from "zod";
import { deploymentDocSchema } from "./approvals.ts";
import { releaseVersion } from "./manifest.ts";
import type { Deployment } from "./models.ts";
import type { Escape } from "./notifier.ts";
import { NOTIFY_MAX_ATTEMPTS, NOTIFY_RESEND_AFTER_MS } from "./store.ts";

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** 入力された commit SHA を、記録と判定で比べる形（40 桁の小文字の 16 進）にする。合わなければ undefined */
export const normalizeSha = (raw: string): string | undefined => releaseVersion(raw.toLowerCase());

/** 迂回の投稿の本文。理由は利用者の入力なので、メンション・コードの書式・改行を効かせない（リンクや太字を止めないのは、メンションと違ってほかの人に通知が飛ばないため） */
export const bypassMessage = (escape: Escape, siteName: string, sha: string, reason: string): string =>
  `判定を見ずに本番に出しました：${escape(siteName)} ${sha}（理由: ${escape(reason)}）`;

export const deploymentNotifySchema = deploymentDocSchema.extend({
  notifyPending: z.boolean(),
  notifyAttempts: z.number().int().min(0).optional(),
  notifyFailed: z.boolean().optional(),
});
export type DeploymentNotify = z.output<typeof deploymentNotifySchema>;
/** 送り直す迂回の記録。理由の無い記録は送る文を作れないので渡さない */
export type BypassToResend = DeploymentNotify & Readonly<{ bypassReason: string }>;
type Fits<Model, Read extends Model> = Read;
type DeploymentNotifyFits = Fits<Deployment, DeploymentNotify>;

export type BypassResendReport = Readonly<{ deploymentId: string; result: "notified" | "failed" | "gave_up" | "skipped" | "error"; error?: string }>;

/**
 * notifyPending が残った迂回の記録を、記録から 1 時間たったものだけ送り直す。1 件の失敗で残りを止めない。
 * 問い合わせの失敗は deploymentId を * にした 1 件の error として返す（呼ぶ側のほかの送り直しを止めないため）
 */
export async function resendBypassPosts(
  deps: Readonly<{ db: Firestore; now: () => Date }>,
  send: (deploymentId: string, doc: BypassToResend) => Promise<void>,
): Promise<readonly BypassResendReport[]> {
  const pending = await deps.db.collection("deployments").where("notifyPending", "==", true).get().then(
    (snap) => snap,
    (e: unknown) => messageOf(e),
  );
  if (typeof pending === "string") return [{ deploymentId: "*", result: "error", error: pending }];
  const due = deps.now().getTime() - NOTIFY_RESEND_AFTER_MS;
  const reports: BypassResendReport[] = [];
  for (const d of pending.docs) {
    const report = await resendOne(deps.db, d.id, d.data(), due, send).catch((e: unknown): BypassResendReport => ({ deploymentId: d.id, result: "error", error: messageOf(e) }));
    if (report !== undefined) reports.push(report);
  }
  return reports;
}

async function resendOne(
  db: Firestore,
  deploymentId: string,
  data: unknown,
  due: number,
  send: (deploymentId: string, doc: BypassToResend) => Promise<void>,
): Promise<BypassResendReport | undefined> {
  const parsed = deploymentNotifySchema.safeParse(data);
  // 理由の無い迂回は送る文を作れないので、形の崩れとして扱う
  if (!parsed.success || parsed.data.bypassReason === undefined) return { deploymentId, result: "error", error: "deployments の文書を読めません" };
  const doc = { ...parsed.data, bypassReason: parsed.data.bypassReason };
  if (doc.notifyFailed === true || doc.recordedAt.toMillis() > due) return undefined;
  const ref = db.collection("deployments").doc(deploymentId);
  const sent = await send(deploymentId, doc).then(
    () => undefined,
    (e: unknown) => messageOf(e),
  );
  if (sent === undefined) {
    // update で印の欄だけを書くのは、監査ログの出し直しが同時に外す auditPending を上書きしないため
    await ref.update({ notifyPending: false });
    return { deploymentId, result: "notified" };
  }
  const failure = await db.runTransaction(async (tx) => {
    const now = deploymentNotifySchema.safeParse((await tx.get(ref)).data());
    // 重なった送り直しや画面のサーバーが先に送れていれば、失敗の回数に数えない
    if (!now.success || !now.data.notifyPending) return "skipped" as const;
    const attempts = (now.data.notifyAttempts ?? 0) + 1;
    const notifyFailed = attempts >= NOTIFY_MAX_ATTEMPTS;
    tx.update(ref, { notifyAttempts: attempts, ...(notifyFailed ? { notifyFailed: true } : {}) });
    return notifyFailed ? ("gave_up" as const) : ("failed" as const);
  });
  return { deploymentId, result: failure, error: sent };
}
