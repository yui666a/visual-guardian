import { Result } from "@praha/byethrow";
import { z } from "zod";
import { assertNever } from "@vg/shared/assert-never";
import { OUTCOME_LABEL, VIEWPORT_LABEL, formatJst } from "./report.ts";
import { PAGE_OUTCOMES, type RunResult } from "./result.ts";
import { displayUrl, sitemapFailureText } from "../urls.ts";

const URL_LIMIT = 10;

/** 「異常なし」は、ページの結果が 1 件以上あり、全てが unchanged のときだけ。 */
export function isAllClear(r: RunResult): boolean {
  return r.kind === "completed" && r.pages.length > 0 && r.pages.every((p) => p.kind === "unchanged");
}

// コードスパンを閉じさせないよう ` を、メンションにならないよう @ を、同じ URL を表す %xx にする
const code = (url: string) => "`" + displayUrl(url).replaceAll("`", "%60").replaceAll("@", "%40") + "`";

/** 終了コードは「異常なし」で、通知も送れたときだけ 0。 */
export function exitCode(r: RunResult, posted: boolean): 0 | 1 {
  return isAllClear(r) && posted ? 0 : 1;
}

/** 通知の文（poc.md 3.6）。 */
export function buildMessage(r: RunResult): string {
  const reportPath = `${r.siteId}/runs/${r.runId}/report.html`;
  if (r.kind === "sitemap_failed") {
    const f = r.sitemapFailure;
    const location = f.kind === "http_status" ? f.location : undefined;
    const reason = sitemapFailureText(f.kind === "http_status" ? { ...f, location: undefined } : f);
    return [
      `チェックできませんでした（${r.siteName}）：ページの一覧を取得できませんでした`,
      `- ${code(f.url)} ${reason}${location ? ` 転送先 ${code(location)}` : ""}`,
    ].join("\n");
  }
  const head = `チェック結果（${r.siteName}、${formatJst(r.startedAt)}）：`;
  if (isAllClear(r)) return `${head}全 ${r.pages.length} 件異常なし ✅`;
  const counts = PAGE_OUTCOMES
    .map((o) => [o, r.pages.filter((p) => p.kind === o).length] as const)
    .filter(([, n]) => n > 0)
    .map(([o, n]) => `${OUTCOME_LABEL[o]} ${n} 件`);
  const notable = r.pages.filter((p) => p.kind === "changed" || p.kind === "unconfirmed");
  const lines = notable.slice(0, URL_LIMIT).map((p) => `- ${OUTCOME_LABEL[p.kind]}（${VIEWPORT_LABEL[p.viewport]}） ${code(p.url)}`);
  if (notable.length > URL_LIMIT) lines.push(`- ほか ${notable.length - URL_LIMIT} 件`);
  return [`${head}${r.pages.length === 0 ? "撮れたページがありません" : counts.join(" / ")}`, ...lines, `結果の画面: ${code(reportPath)}`].join("\n");
}

const envSchema = z
  .object({
    VG_MATTERMOST_WEBHOOK: z.union([z.literal("").transform(() => undefined), z.url({ protocol: /^https?$/ })]).optional(),
    VG_MATTERMOST_CHANNEL: z.string().transform((s) => s || undefined).optional(),
  })
  .transform((env) => ({ webhook: env.VG_MATTERMOST_WEBHOOK, channel: env.VG_MATTERMOST_CHANNEL }));
/** 投稿先。webhook が無ければ投稿しない。 */
export type NotifyEnv = Readonly<Partial<z.infer<typeof envSchema>>>;
// 値を持たないのは、webhook の URL が投稿の認証情報で、エラーの文に出さないため
export type NotifyEnvError = Readonly<{ kind: "invalid_env"; names: readonly string[] }>;

export function parseNotifyEnv(env: NodeJS.ProcessEnv): Result.Result<NotifyEnv, NotifyEnvError> {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) return Result.fail({ kind: "invalid_env", names: [...new Set(parsed.error.issues.map((i) => String(i.path[0])))] });
  return Result.succeed(parsed.data);
}

export function notifyEnvErrorText(e: NotifyEnvError): string {
  switch (e.kind) {
    case "invalid_env":
      return `環境変数 ${e.names.join("、")} には、http か https の URL を書いてください`;
    default:
      return assertNever(e.kind);
  }
}

/** webhook があれば投稿し（channel があれば webhook の既定のチャンネルの代わりにそこへ）、無ければ標準出力に出す。投稿に失敗したら、文と理由を標準出力に出して false を返す。 */
export async function notify(text: string, { webhook, channel }: NotifyEnv, fetcher: typeof fetch = fetch): Promise<boolean> {
  if (!webhook) {
    console.log(text);
    return true;
  }
  try {
    const res = await fetcher(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(channel ? { text, channel } : { text }),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) return true;
    console.log(`${text}\n（Mattermost への投稿に失敗しました: HTTP ${res.status}）`);
  } catch (err) {
    // 例外の文には webhook の URL（投稿の認証情報）が入ることがあるので、種類と原因のコード（ENOTFOUND など）だけを出す
    const cause = err instanceof Error ? err.cause : undefined;
    const code = typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
    console.log(`${text}\n（Mattermost への投稿に失敗しました: ${err instanceof Error ? err.name : "error"}${typeof code === "string" ? ` ${code}` : ""}）`);
  }
  return false;
}
