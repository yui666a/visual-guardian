import { Result } from "@praha/byethrow";
import { mattermostTransport, parseMattermostEnv, plainText, type MattermostDeps } from "./mattermost.ts";
import { parseWebhookEnv, webhookTransport } from "./webhook.ts";

export type Log = (event: string, fields: Readonly<Record<string, unknown>>) => void;

/** 投稿の種類。失敗のログの post と同じ値 */
export type PostEvent = "summary" | "stopped" | "rejected" | "version_changed" | "overdue" | "check_unconfirmed" | "bypass" | "deploy_recorded" | "before_invalidated";
/** url は、本文に載せた結果画面へのリンク */
export type PostMeta = Readonly<{ event: PostEvent; runId?: string; deploymentId?: string; url?: string }>;
export type Escape = (fragment: string) => string;
export type PersonFailure = "not_found" | "lookup_error" | "dm_failed";

/** 通知先ごとの配送。宛先の方針（人でなければチャンネル、DM が届かなければチャンネル）は notifierOf が持つ */
export type Transport = Readonly<{
  /** 設定や利用者の入力から来た断片の、メンションと書式を効かなくする。本文の全体に当てないのは、改行も潰すため */
  escape: Escape;
  /** 通知チャンネルに投稿する。images は添付する PNG。上げられない・添付できない通知先ではテキストだけで投稿する（spec §5.7） */
  post(text: string, meta: PostMeta, images: readonly Uint8Array[]): Promise<void>;
  /** 本人あてに送る。例外は投げず、届かなかった理由を返す。本人あての手段が無い通知先は持たない */
  postPerson?: (email: string, text: string, meta: PostMeta) => Result.ResultAsync<void, PersonFailure>;
}>;

export type Notifier = Readonly<{
  escape: Escape;
  postChannel(message: string, meta: PostMeta, images?: readonly Uint8Array[]): Promise<void>;
  /**
   * 起動した人（runs.triggeredBy）あて。人でなければ通知チャンネルに送る。
   * siteNotify は、対象のサイトに通知を切っていない（notify: true）ものがあるか。本人あての手段が無い通知先で、通知チャンネルに出してよいかを決める
   */
  postTo(triggeredBy: string, message: string, meta: PostMeta, siteNotify: boolean): Promise<void>;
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
  const postChannel: Notifier["postChannel"] = async (message, meta, images = []) => transport.post(message, meta, images);
  return {
    escape: transport.escape,
    postChannel,
    postTo: async (triggeredBy, message, meta, siteNotify) => {
      const recipient = recipientOf(triggeredBy);
      if (recipient.kind === "none") return postChannel(message, meta);
      const { email, shown } = recipient;
      if (transport.postPerson !== undefined) {
        // 約束に反して例外を投げる配送でも、退避とログを抜かさないため
        const sent = await transport.postPerson(email, message, meta).catch(() => Result.fail("dm_failed" as const));
        if (Result.isSuccess(sent)) return;
        log("dm_unresolved", { severity: "WARNING", reason: sent.error, ...(shown ? { to: email } : {}) });
      } else if (!siteNotify) {
        // 例外にしないのは、送らないと決めたもので、送り直しても結果が変わらないため
        const { event: post, runId, deploymentId } = meta;
        return log("person_post_skipped", { severity: "INFO", post, ...(runId === undefined ? {} : { runId }), ...(deploymentId === undefined ? {} : { deploymentId }) });
      }
      await postChannel(`宛先: ${shown ? transport.escape(email) : "表示できない宛先"}\n${message}`, meta);
    },
  };
}

/** 手元用。送るはずの内容をログに出す。本人あてがあるのは、既定の通知先（Mattermost）と同じ宛先になるようにするため */
function localTransport(log: Log): Transport {
  const write = (text: string, { event: post, ...meta }: PostMeta, images: number, to?: string) =>
    log("notify_local", { severity: "INFO", post, ...meta, ...(to === undefined ? {} : { to }), text, images });
  return {
    escape: plainText,
    post: async (text, meta, images) => write(text, meta, images.length),
    postPerson: async (email, text, meta) => {
      write(text, meta, 0, email);
      return Result.succeed();
    },
  };
}

// 値を持たないのは、投稿の認証情報（トークンなど）をエラーの文とログに出さないため
export type EnvError = Readonly<{ kind: "missing_env" | "invalid_env"; names: readonly string[] }>;

function transportFromEnv(env: Readonly<Record<string, string | undefined>>, deps: MattermostDeps): Result.Result<Transport, EnvError> {
  // 無いのを誤りにしないのは、この変数を渡さない前の Terraform と新しいイメージが組になっても、投稿を続けるため
  switch (env["VG_NOTIFY_KIND"] || "mattermost") {
    case "mattermost":
      return Result.pipe(parseMattermostEnv(env), Result.map((e) => mattermostTransport(e, deps)));
    case "webhook":
      return Result.pipe(parseWebhookEnv(env), Result.map((url) => webhookTransport(url, deps)));
    default:
      return Result.fail({ kind: "invalid_env", names: ["VG_NOTIFY_KIND"] });
  }
}

/**
 * VG_PLATFORM=local では通知の環境変数を読まない（端末に残った設定で、手元の確認を本物の通知先に投稿しないため）。
 * 環境変数に不備があれば、投稿のたびに例外を投げる notifier を返す（投稿しないモードと、投稿の失敗を記録して続けるモードを止めないため）
 */
export function notifierFromEnv(env: Readonly<Record<string, string | undefined>>, deps: MattermostDeps): Notifier {
  if (env["VG_PLATFORM"] === "local") return notifierOf(localTransport(deps.log), deps.log);
  const transport = transportFromEnv(env, deps);
  if (Result.isSuccess(transport)) return notifierOf(transport.value, deps.log);
  const { kind, names } = transport.error;
  const fail = async (): Promise<never> => {
    throw new Error(`通知の環境変数が${kind === "missing_env" ? "ありません" : "正しくありません"}: ${names.join("、")}`);
  };
  // escape を例外にしないのは、投稿の失敗のログに、環境変数の不備ではなくエスケープの失敗として出るのを防ぐため
  return { escape: plainText, postChannel: fail, postTo: fail };
}
