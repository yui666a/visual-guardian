import { assertNever } from "./assert-never.ts";
import type { Viewport } from "./config.ts";
import { PAGE_OUTCOMES, type PageOutcome, type PageRecord, type PageResult, type RunResult, type UnconfirmedPage } from "./result.ts";
import type { UnconfirmedReason } from "./shoot.ts";
import type { SitemapFailure } from "./urls.ts";

export const VIEWPORT_LABEL: Record<Viewport, string> = { desktop: "PC", mobile: "スマホ", tablet: "タブレット" };
export const OUTCOME_LABEL: Record<PageOutcome, string> = {
  changed: "変化あり", unconfirmed: "確認できなかった", new: "新しいページ", missing: "見つからなくなった", unchanged: "異常なし",
};
const REASON_LABEL: Record<UnconfirmedReason, string> = {
  http_error: "ページがエラーを返しました",
  off_origin: "別のサイトへ移動しました",
  unstable: "表示が毎回変わり、比べられませんでした（揺れた場所を赤枠で示します）",
  too_tall: "ページが長すぎるため、途中までしか撮れませんでした",
  too_large: "画像が大きすぎるため、途中までしか撮れませんでした",
  error: "読み込めませんでした",
};
const SITEMAP_REASON: Record<SitemapFailure["reason"], string> = {
  http_status: "サーバーがエラーを返しました",
  network: "つながりませんでした",
  too_large: "一覧が大きすぎます",
  not_sitemap: "ページの一覧の形式ではありません",
  empty: "このサイトのページが 1 件も載っていません",
  too_many_sitemaps: "一覧のファイルが多すぎます",
  too_many_urls: "ページが多すぎます（5,000 件超）",
};

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
const e = (s: unknown) => escapeHtml(String(s));

export function sitemapFailureText(f: SitemapFailure): string {
  const status = f.status ? `（${f.status}${f.location ? ` → ${f.location}` : ""}）` : "";
  return `${SITEMAP_REASON[f.reason]}${status}`;
}

/** run のフォルダの中の画像だけを相対パスで参照する、1 枚の HTML（poc.md 3.6）。 */
export function renderReport(r: RunResult): string {
  const pages = r.kind === "completed" ? r.pages : [];
  const counts = PAGE_OUTCOMES.map((o) => [o, pages.filter((p) => p.kind === o).length] as const);
  const summary = r.kind === "sitemap_failed"
    ? `<p class="bad">ページの一覧を取得できなかったため、チェックできませんでした。<br>${e(sitemapFailureText(r.sitemapFailure))}<br><code>${e(r.sitemapFailure.url)}</code></p>`
    : `<ul class="counts">${counts.map(([o, n]) => `<li class="${o}">${OUTCOME_LABEL[o]} <b>${n}</b> 件</li>`).join("")}</ul>`
      + (r.skippedCount ? `<p>件数の上限のため、${r.skippedCount} ページは撮っていません。</p>` : "")
      + (r.offOriginCount ? `<p>別のサイトの URL が ${r.offOriginCount} 件あり、撮っていません。</p>` : "");
  const sections = PAGE_OUTCOMES.map((o) => {
    const group = pages.filter((p) => p.kind === o);
    if (group.length === 0) return "";
    return `<h2>${OUTCOME_LABEL[o]}（${group.length} 件）</h2>${group.map(card).join("")}`;
  }).join("");
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(r.siteName)} のチェック結果</title>
<style>
body{font-family:system-ui,sans-serif;margin:0 auto;padding:16px;max-width:1400px;color:#222;background:#fff}
h1{font-size:1.4em}h2{margin-top:2em;border-bottom:2px solid #ddd}
.counts{display:flex;flex-wrap:wrap;gap:8px;list-style:none;padding:0}.counts li{padding:6px 12px;border-radius:6px;background:#f2f2f2}
.changed b,.bad{color:#c00}.card{border:1px solid #ddd;border-radius:8px;padding:12px;margin:12px 0}
.url{word-break:break-all;font-weight:bold}.imgs{display:flex;gap:8px}.imgs figure{flex:1;margin:0;min-width:0}
.imgs img{width:100%;border:1px solid #ccc}figcaption{font-size:.9em;color:#555}
details{margin-top:8px;font-size:.9em}code{word-break:break-all}
@media (max-width:700px){.imgs{flex-direction:column}}
</style></head><body>
<h1>${e(r.siteName)} のチェック結果</h1>
<p>${e(formatJst(r.startedAt))} 開始</p>
${summary}
${sections}
</body></html>
`;
}

function card(p: PageResult): string {
  switch (p.kind) {
    case "changed":
      return cardHtml(p, [fig(p.files.before, "前（基準）"), fig(p.files.after, "後（今回）"), fig(p.files.diff, "違い（赤枠）")], "", recordHtml(p));
    case "unconfirmed":
      return cardHtml(p, [fig(p.files.after, "今回"), fig(p.files.diff, "揺れた場所（赤枠）")], reasonHtml(p), recordHtml(p));
    case "new":
    case "unchanged":
      return cardHtml(p, [fig(p.files.after, "今回")], "", recordHtml(p));
    case "missing":
      return cardHtml(p, [fig(p.files.before, "前（基準）")], "", "");
    default:
      return assertNever(p);
  }
}

function cardHtml(p: PageResult, figs: string[], reason: string, details: string): string {
  const imgs = figs.join("");
  return `<div class="card"><div class="url">${e(p.url)}</div><div>${e(VIEWPORT_LABEL[p.viewport])}</div>${reason}`
    + (imgs ? `<div class="imgs">${imgs}</div>` : "")
    + (details ? `<details><summary>詳しい記録</summary>${details}</details>` : "")
    + `</div>`;
}

const fig = (file: string | undefined, label: string) =>
  file ? `<figure><img src="${e(file)}" alt="${e(label)}" loading="lazy"><figcaption>${e(label)}</figcaption></figure>` : "";

function reasonHtml(p: UnconfirmedPage): string {
  return `<p>${e(REASON_LABEL[p.reason])}${p.reason === "http_error" && p.httpStatus ? `（${e(p.httpStatus)}）` : ""}${p.finalUrl && p.reason === "off_origin" ? `<br>移動先: <code>${e(p.finalUrl)}</code>` : ""}</p>`;
}

function recordHtml(p: PageRecord): string {
  return [
    list("止めた通信", p.blocked.total, p.blocked.items.map((b) => `${b.method} ${b.url}`)),
    list("読み込めなかったもの", p.failedResources.total, p.failedResources.items),
    list("画面のエラー", p.consoleErrors.total, p.consoleErrors.items),
    p.error ? `<p>詳細: <code>${e(p.error)}</code></p>` : "",
  ].join("");
}

function list(title: string, total: number, items: string[]): string {
  if (!total) return "";
  const more = total > items.length ? `<li>ほか ${total - items.length} 件</li>` : "";
  return `<p>${e(title)}（${total} 件）</p><ul>${items.map((i) => `<li><code>${e(i)}</code></li>`).join("")}${more}</ul>`;
}

export function formatJst(iso: string): string {
  const j = new Date(new Date(iso).getTime() + 9 * 3600_000);
  return `${j.getUTCMonth() + 1}/${j.getUTCDate()} ${String(j.getUTCHours()).padStart(2, "0")}:${String(j.getUTCMinutes()).padStart(2, "0")}`;
}
