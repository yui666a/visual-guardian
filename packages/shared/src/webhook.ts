import { Result } from "@praha/byethrow";
import { z } from "zod";
import { plainText } from "./mattermost.ts";
import type { EnvError, Transport } from "./notifier.ts";

const ENV_NAME = "VG_NOTIFY_WEBHOOK_URL";

export function parseWebhookEnv(env: Readonly<Record<string, string | undefined>>): Result.Result<string, EnvError> {
  if ((env[ENV_NAME] ?? "") === "") return Result.fail({ kind: "missing_env", names: [ENV_NAME] });
  const url = z.url({ protocol: /^https$/ }).safeParse(env[ENV_NAME]);
  // 利用者名やパスワードを含む URL を通さないのは、fetch が受け付けず、投稿のたびに理由の分からない TypeError になるため
  return url.success && new URL(url.data).username === "" && new URL(url.data).password === "" ? Result.succeed(url.data) : Result.fail({ kind: "invalid_env", names: [ENV_NAME] });
}

export type WebhookDeps = Readonly<{
  fetch?: typeof fetch;
  /** 要求の待ちの上限。既定 30 秒 */
  timeoutMs?: number;
}>;

const REQUEST_TIMEOUT_MS = 30_000;

/** 失敗は `HTTP <番号>` か、例外の種類と原因のコード（ENOTFOUND など）。例外の文を返さないのは、webhook の URL（投稿の認証情報）が入ることがあるため */
export async function sendWebhook(url: string, body: Readonly<Record<string, unknown>>, deps: WebhookDeps = {}): Result.ResultAsync<void, string> {
  try {
    const res = await (deps.fetch ?? fetch)(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      // 転送を追わないのは、POST が GET に変わり、投稿されていないのに 200 で成功に見えるため（307・308 では本文が別の宛先に送られる）
      redirect: "manual",
      signal: AbortSignal.timeout(deps.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
    // 失敗を無視するのは、番号を受け取った時点で投稿の成否は決まっていて、投稿できたものを失敗と記録しないため
    await res.body?.cancel().catch(() => {});
    return res.ok ? Result.succeed() : Result.fail(`HTTP ${res.status}`);
  } catch (e) {
    const cause = e instanceof Error ? e.cause : undefined;
    const code = typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
    return Result.fail(`${e instanceof Error ? e.name : "error"}${typeof code === "string" ? ` ${code}` : ""}`);
  }
}

/** `{ text }` を受ける webhook（Slack と Mattermost の Incoming Webhook など）。画像と本人あては送れない */
export const webhookTransport = (url: string, deps: WebhookDeps): Transport => ({
  // &lt; に置き換えないのは、受け手が Slack とは限らず、ほかの受け手ではそのまま見えるため。< が無ければ Slack のメンションとリンクの書式は成り立たない
  escape: (s) => plainText(s).replaceAll("<", "＜").replaceAll(">", "＞"),
  post: async (text, _images, { event, runId, url: link }) => {
    const sent = await sendWebhook(url, { text, event, runId, url: link }, deps);
    if (Result.isFailure(sent)) throw new Error(`webhook への投稿に失敗しました: ${sent.error}`);
  },
});
