import { Result } from "@praha/byethrow";
import { mattermostTransport, parseMattermostEnv, plainText, type MattermostDeps } from "./mattermost.ts";

export type Log = (event: string, fields: Readonly<Record<string, unknown>>) => void;

/** 投稿の種類。失敗のログの post と同じ値 */
export type PostEvent = "summary" | "stopped" | "rejected" | "version_changed" | "overdue" | "check_unconfirmed" | "bypass" | "deploy_recorded" | "before_invalidated";
/** url は、本文に載せた結果画面へのリンク */
export type PostMeta = Readonly<{ event: PostEvent; runId?: string; deploymentId?: string; url?: string }>;
export type Escape = (fragment: string) => string;
export type PersonFailure = "not_found" | "lookup_error" | "dm_failed";

/** 通知先ごとの配送。宛先の方針（人でなければチャンネル、DM が届かなければチャンネル）は notifierOf が持つ */
export type Transport = Readonly<{
  /** 設定や利用者の入力から来た断片の、メンションと書式を効かなくする。本文の全体に当てないのは、改行も潰すため。例外は投げない（投稿の失敗を受ける範囲の外で呼ぶ） */
  escape: Escape;
  /** 通知チャンネルに投稿する。images は添付する PNG。上げられなければテキストだけで投稿する（spec §5.7） */
  post(text: string, images: readonly Uint8Array[], meta: PostMeta): Promise<void>;
  /** 本人あてに送る。例外は投げず、届かなかった理由を返す */
  postPerson(email: string, text: string, meta: PostMeta): Result.ResultAsync<void, PersonFailure>;
}>;

export type Notifier = Readonly<{
  escape: Escape;
  postChannel(message: string, meta: PostMeta, images?: readonly Uint8Array[]): Promise<void>;
  /** 起動した人（runs.triggeredBy）あて。人でなければ通知チャンネルに送る */
  postTo(triggeredBy: string, message: string, meta: PostMeta): Promise<void>;
}>;

// 本文に書けるメールの文字。運用チームが入れる ops: の値に括弧や角括弧があると、退避の投稿の宛先にリンクを書けるため
const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/;

/**
 * ops: の接頭辞を外す。@ を含まなければ人ではない（system:scheduler など）。
 * @ を含めば DM を試す（アポストロフィなど、Workspace のメールに使えても本文に書けない文字があるため、本文に書けるかは shown で分ける）
 */
export function recipientOf(triggeredBy: string): Readonly<{ kind: "none" } | { kind: "person"; email: string; shown: boolean }> {
  const value = triggeredBy.startsWith("ops:") ? triggeredBy.slice("ops:".length) : triggeredBy;
  return value.includes("@") ? { kind: "person", email: value, shown: EMAIL_RE.test(value) } : { kind: "none" };
}

export function notifierOf(transport: Transport, log: Log): Notifier {
  const postChannel: Notifier["postChannel"] = async (message, meta, images = []) => transport.post(message, images, meta);
  return {
    escape: transport.escape,
    postChannel,
    postTo: async (triggeredBy, message, meta) => {
      const recipient = recipientOf(triggeredBy);
      if (recipient.kind === "none") return postChannel(message, meta);
      const { email, shown } = recipient;
      const sent = await transport.postPerson(email, message, meta);
      if (Result.isSuccess(sent)) return;
      log("dm_unresolved", { severity: "WARNING", reason: sent.error, ...(shown ? { to: email } : {}) });
      await postChannel(`宛先: ${shown ? transport.escape(email) : "表示できない宛先"}\n${message}`, meta);
    },
  };
}

/** 環境変数に不備があれば、投稿のたびに例外を投げる notifier を返す（投稿しないモードと、投稿の失敗を記録して続けるモードを止めないため） */
export function notifierFromEnv(env: Readonly<Record<string, string | undefined>>, deps: MattermostDeps): Notifier {
  const parsed = parseMattermostEnv(env);
  if (Result.isSuccess(parsed)) return notifierOf(mattermostTransport(parsed.value, deps), deps.log);
  const { kind, names } = parsed.error;
  const fail = async (): Promise<never> => {
    throw new Error(`Mattermost の環境変数が${kind === "missing_env" ? "ありません" : "正しくありません"}: ${names.join("、")}`);
  };
  // escape を例外にしないのは、文の組み立てが投稿の失敗を受ける範囲の外にあり、撮影の準備やコミット済みの記録まで失敗に見せるため
  return { escape: plainText, postChannel: fail, postTo: fail };
}
