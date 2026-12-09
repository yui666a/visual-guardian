import { Result } from "@praha/byethrow";
import { z } from "zod";

export type Log = (event: string, fields: Readonly<Record<string, unknown>>) => void;

/** 設定の値でも、誤記でメンションやコードの書式が効かないよう、全角に置き換える */
export const plainText = (s: string): string => s.replaceAll("@", "＠").replaceAll("`", "｀").replace(/[\r\n]+/g, " ");

const ENV_NAMES = ["VG_MATTERMOST_URL", "VG_MATTERMOST_CHANNEL_ID", "VG_MATTERMOST_TOKEN"] as const;
export type MattermostEnv = Readonly<{ url: string; channelId: string; token: string }>;
// 値を持たないのは、トークンをエラーの文とログに出さないため
export type MattermostEnvError = Readonly<{ kind: "missing_env" | "invalid_env"; names: readonly string[] }>;

export function parseMattermostEnv(env: Readonly<Record<string, string | undefined>>): Result.Result<MattermostEnv, MattermostEnvError> {
  const missing = ENV_NAMES.filter((n) => (env[n] ?? "") === "");
  if (missing.length > 0) return Result.fail({ kind: "missing_env", names: missing });
  const url = z.url({ protocol: /^https$/ }).safeParse(env["VG_MATTERMOST_URL"]);
  // トークンを英数字に限るのは、ヘッダーに入れられない文字があると fetch の例外の文にトークンが出るため
  const invalid = [...(url.success ? [] : ["VG_MATTERMOST_URL"]), ...(/^[A-Za-z0-9]+$/.test(env["VG_MATTERMOST_TOKEN"] ?? "") ? [] : ["VG_MATTERMOST_TOKEN"])];
  if (!url.success || invalid.length > 0) return Result.fail({ kind: "invalid_env", names: invalid });
  return Result.succeed({ url: url.data.replace(/\/+$/, ""), channelId: env["VG_MATTERMOST_CHANNEL_ID"] ?? "", token: env["VG_MATTERMOST_TOKEN"] ?? "" });
}

export type Notifier = Readonly<{
  /** images は添付する PNG。上げられなければテキストだけで投稿する（spec §5.7） */
  postChannel(message: string, images?: readonly Uint8Array[]): Promise<void>;
  /** 起動した人（runs.triggeredBy）あて。人でなければ通知チャンネルに送る */
  postTo(triggeredBy: string, message: string): Promise<void>;
}>;

export type MattermostDeps = Readonly<{
  log: Log;
  /** config の世代の mattermostUsers（キーは小文字のメール）。users/email が 403・404 のときだけ読む */
  loadUsers: () => Promise<Readonly<Record<string, string>>>;
  fetch?: typeof fetch;
  /** 1 つの要求の待ちの上限。既定 30 秒 */
  timeoutMs?: number;
}>;

const REQUEST_TIMEOUT_MS = 30_000;
// 本文に書けるメールの文字。運用チームが入れる ops: の値に括弧や角括弧があると、退避の投稿の宛先にリンクを書けるため
const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/;
const idSchema = z.object({ id: z.string().min(1) });
const uploadSchema = z.object({ file_infos: z.array(idSchema) });

/**
 * ops: の接頭辞を外す。@ を含まなければ人ではない（system:scheduler など）。
 * @ を含めば DM を試す（アポストロフィなど、Workspace のメールに使えても本文に書けない文字があるため、本文に書けるかは shown で分ける）
 */
export function recipientOf(triggeredBy: string): Readonly<{ kind: "none" } | { kind: "person"; email: string; shown: boolean }> {
  const value = triggeredBy.startsWith("ops:") ? triggeredBy.slice("ops:".length) : triggeredBy;
  return value.includes("@") ? { kind: "person", email: value, shown: EMAIL_RE.test(value) } : { kind: "none" };
}

type DmTarget = Readonly<{ kind: "found"; userId: string } | { kind: "unresolved"; reason: "not_found" | "lookup_error" }>;

export function mattermost(env: MattermostEnv, deps: MattermostDeps): Notifier {
  const f = deps.fetch ?? fetch;
  let botId: string | undefined;

  const call = async (method: "GET" | "POST", path: string, body?: unknown): Promise<Readonly<{ status: number; json: unknown }>> => {
    const res = await f(`${env.url}/api/v4${path}`, {
      method,
      headers: { Authorization: `Bearer ${env.token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
    return { status: res.status, json: await res.json().catch(() => undefined) };
  };
  const idOf = (r: Readonly<{ status: number; json: unknown }>, ok: number, what: string): string => {
    if (r.status !== ok) throw new Error(`Mattermost の ${what} が ${r.status} を返しました`);
    const parsed = idSchema.safeParse(r.json);
    if (!parsed.success) throw new Error(`Mattermost の ${what} の応答に id がありません`);
    return parsed.data.id;
  };
  const post = async (channelId: string, message: string): Promise<void> => {
    idOf(await call("POST", "/posts", { channel_id: channelId, message }), 201, "posts");
  };
  // 理由と枚数だけを出すのは、例外の文に Mattermost の URL が入りうるため
  const imageFailed = (reason: string, count: number) => deps.log("image_upload_failed", { severity: "WARNING", reason, count });

  /** 上げた画像の id。上げられなければ空 */
  const upload = async (images: readonly Uint8Array[]): Promise<readonly string[]> => {
    const form = new FormData();
    // channel_id を files より前に置くのは、後に置くとサーバーが本文を先に全て読み溜める旧来の方式に落ちるため
    form.append("channel_id", env.channelId);
    // ファイル名を固定するのは、ページの URL やパスを投稿に出さないため（spec §5.7）
    // new Blob([bytes]) にしないのは、SharedArrayBuffer を背にしうる Uint8Array は BlobPart の型に合わないため（画像は小さいので写す）
    images.forEach((bytes, i) => form.append("files", new Blob([Uint8Array.from(bytes)], { type: "image/png" }), `change-${i + 1}.png`));
    const res = await f(`${env.url}/api/v4/files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.token}` },
      body: form,
      signal: AbortSignal.timeout(deps.timeoutMs ?? REQUEST_TIMEOUT_MS),
    }).catch(() => undefined);
    if (res === undefined) return (imageFailed("request_failed", images.length), []);
    const parsed = uploadSchema.safeParse(await res.json().catch(() => undefined));
    if (res.status !== 201) return (imageFailed(`files_${res.status}`, images.length), []);
    if (!parsed.success || parsed.data.file_infos.length !== images.length) return (imageFailed("files_invalid_response", images.length), []);
    return parsed.data.file_infos.map((i) => i.id);
  };
  const postChannel = async (message: string, images: readonly Uint8Array[] = []): Promise<void> => {
    const fileIds = images.length === 0 ? [] : await upload(images);
    if (fileIds.length > 0) {
      const r = await call("POST", "/posts", { channel_id: env.channelId, message, file_ids: fileIds });
      // 4xx は添付が原因の拒否で投稿は作られていないので、添付を外して 1 回だけ送り直す。5xx は作られた可能性があるので送り直さない
      if (r.status < 400 || r.status >= 500) return void idOf(r, 201, "posts");
      imageFailed(`posts_${r.status}`, images.length);
    }
    await post(env.channelId, message);
  };

  const findUser = async (email: string): Promise<DmTarget> => {
    try {
      botId ??= idOf(await call("GET", "/users/me"), 200, "users/me");
      const r = await call("GET", `/users/email/${encodeURIComponent(email)}`);
      if (r.status === 200) return { kind: "found", userId: idOf(r, 200, "users/email") };
      if (r.status !== 403 && r.status !== 404) return { kind: "unresolved", reason: "lookup_error" };
      const userId = (await deps.loadUsers())[email.toLowerCase()];
      return userId === undefined ? { kind: "unresolved", reason: "not_found" } : { kind: "found", userId };
    } catch {
      return { kind: "unresolved", reason: "lookup_error" };
    }
  };

  return {
    postChannel,
    postTo: async (triggeredBy, message) => {
      const recipient = recipientOf(triggeredBy);
      if (recipient.kind === "none") return postChannel(message);
      const { email, shown } = recipient;
      const target = await findUser(email);
      let reason: "not_found" | "lookup_error" | "dm_failed" = target.kind === "unresolved" ? target.reason : "dm_failed";
      if (target.kind === "found" && botId !== undefined) {
        const sent = await (async () => {
          const channel = idOf(await call("POST", "/channels/direct", [botId, target.userId]), 201, "channels/direct");
          await post(channel, message);
        })().then(() => true, () => false);
        if (sent) return;
        reason = "dm_failed";
      }
      deps.log("dm_unresolved", { severity: "WARNING", reason, ...(shown ? { to: email } : {}) });
      await postChannel(`宛先: ${shown ? plainText(email) : "表示できない宛先"}\n${message}`);
    },
  };
}

/** 環境変数に不備があれば、投稿のたびに例外を投げる notifier を返す（投稿しないモードと、投稿の失敗を記録して続けるモードを止めないため） */
export function notifierFromEnv(env: Readonly<Record<string, string | undefined>>, deps: MattermostDeps): Notifier {
  const parsed = parseMattermostEnv(env);
  if (Result.isSuccess(parsed)) return mattermost(parsed.value, deps);
  const { kind, names } = parsed.error;
  const fail = async (): Promise<never> => {
    throw new Error(`Mattermost の環境変数が${kind === "missing_env" ? "ありません" : "正しくありません"}: ${names.join("、")}`);
  };
  return { postChannel: fail, postTo: fail };
}
