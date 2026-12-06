import { matchesGlob } from "node:path";
import { Result } from "@praha/byethrow";
import { assertNever } from "@vg/shared/assert-never";
import type { ShootSite } from "./browser.ts";
import { canonicalUrl, MAX_URLS as V1_MAX_URLS, URL_MAX_BYTES } from "./contract-draft.ts";

export const USER_AGENT_TAG = "visual-guardian";
const MAX_SITEMAPS = 50;
const MAX_URLS = 5000;
const MAX_SITEMAP_BYTES = 10 * 1024 * 1024;
const SITEMAP_TIMEOUT_MS = 30_000;

export type SitemapFailure =
  | Readonly<{ kind: "http_status"; url: string; status: number; location?: string }>
  | Readonly<{ kind: "too_many_urls"; url: string; count: number }>
  | Readonly<{ kind: "network" | "too_large" | "not_sitemap" | "empty" | "too_many_sitemaps"; url: string }>;

export type Collected = Readonly<{ all: string[]; selected: string[]; offOriginCount: number; skippedCount: number }>;

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/** 直列化した href（フラグメント無し、%xx は大文字）。URL として読めなければ null。 */
export function normalizeUrl(raw: string, base: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim(), base);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  u.hash = "";
  return u.href.replace(/%[0-9a-f]{2}/gi, (m) => m.toUpperCase());
}

export function isExcluded(href: string, patterns: string[]): boolean {
  if (patterns.length === 0) return false;
  const { pathname } = new URL(href);
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // 不正な %xx を含むパスは、デコードせずそのまま当てる
  }
  return patterns.some((p) => matchesGlob(decoded, p));
}

/** include、基準画像がある URL、残りの順に並べる。後の 2 つは href の辞書順（同じ origin なのでパスの辞書順と同じ）。 */
export function orderUrls(all: string[], include: string[], baselineUrls: Set<string>): string[] {
  const inAll = new Set(all);
  const head = [...new Set(include)].filter((u) => inAll.has(u));
  const headSet = new Set(head);
  const rest = all.filter((u) => !headSet.has(u)).sort();
  return [...head, ...rest.filter((u) => baselineUrls.has(u)), ...rest.filter((u) => !baselineUrls.has(u))];
}

const PREDEFINED = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"]]);

function decodeXmlText(raw: string): string {
  const s = raw.trim();
  if (s.startsWith("<![CDATA[") && s.endsWith("]]>")) return s.slice(9, -3);
  // 定義済みの 5 つと数値の参照だけを解く。DTD の独自の実体は展開しない
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return PREDEFINED.get(e) ?? m;
  });
}

const isNameEnd = (c: string | undefined) => c === undefined || c === ">" || c === "/" || /\s/.test(c);

/**
 * ルート要素の種類と、ルートと同じ接頭辞の loc だけを返す（画像サイトマップの image:loc を拾わない）。
 * zod のスキーマに通さないのは、応答が XML で、zod では読めないため。形の検証はこの関数が担う。
 * 信頼しない 10MB までの本文を読むので、indexOf で先へ進むだけの線形の走査にする（遅延量指定子の正規表現は、閉じない入力で 2 乗になる）。
 */
export function parseSitemap(xml: string): { kind: "sitemapindex" | "urlset"; locs: string[] } | null {
  let i = 0;
  let root = "";
  while (!root) {
    i = xml.indexOf("<", i);
    if (i < 0) return null;
    if (xml.startsWith("<?", i)) i = xml.indexOf("?>", i);
    else if (xml.startsWith("<!--", i)) i = xml.indexOf("-->", i);
    else if (xml.startsWith("<!", i)) i = xml.indexOf(">", i);
    else {
      const m = /^<([\w.-]+(?::[\w.-]+)?)/.exec(xml.slice(i, i + 200));
      if (!m) return null;
      root = m[1];
      break;
    }
    if (i < 0) return null;
  }
  const colon = root.indexOf(":");
  const prefix = colon < 0 ? "" : root.slice(0, colon + 1);
  const kind = root.slice(colon + 1);
  if (kind !== "sitemapindex" && kind !== "urlset") return null;

  const open = `<${prefix}loc`;
  const close = `</${prefix}loc`;
  const locs: string[] = [];
  for (let at = xml.indexOf(open, i); at >= 0; at = xml.indexOf(open, at)) {
    if (!isNameEnd(xml[at + open.length])) {
      at += open.length;
      continue;
    }
    const gt = xml.indexOf(">", at);
    const end = gt < 0 ? -1 : xml.indexOf(close, gt);
    if (end < 0) return null;
    locs.push(decodeXmlText(xml.slice(gt + 1, end)));
    at = end + close.length;
  }
  return { kind, locs };
}

async function readCapped(res: Response): Promise<string | null> {
  if (!res.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.byteLength;
    // for await を抜けると、反復子の return() が本文を取り消す
    if (size > MAX_SITEMAP_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function fetchSitemap(url: string, fetcher: Fetcher): Result.ResultAsync<string, SitemapFailure> {
  let res: Response;
  try {
    res = await fetcher(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(SITEMAP_TIMEOUT_MS),
      headers: { "user-agent": USER_AGENT_TAG },
    });
  } catch {
    return Result.fail({ kind: "network", url });
  }
  if (res.status < 200 || res.status >= 300) {
    // 取り消しの完了は待たない。tee された本文などでは、他の読み手が終わるまで解決しないため
    void res.body?.cancel().catch(() => {});
    const location = res.headers.get("location");
    return Result.fail({ kind: "http_status", url, status: res.status, ...(location ? { location: normalizeUrl(location, url) ?? "(読めない転送先)" } : {}) });
  }
  let xml: string | null;
  try {
    xml = await readCapped(res);
  } catch {
    return Result.fail({ kind: "network", url });
  }
  return xml === null ? Result.fail({ kind: "too_large", url }) : Result.succeed(xml);
}

/**
 * v1 の撮影の集め方（spec §5.2-1、contract-3）。ページの URL は contract の正規化を通し（2,048 バイトを超えるものと正規化できないものは
 * 数えずに除く）、<loc> はサイトマップの URL ではなく baseUrl を基準に解決し、5,000 件の上限は exclude と origin で絞った後に数える。
 * 子サイトマップの URL は取得に使うだけなので、ページの正規化は当てない。読めない子サイトマップは、読み飛ばさずにサイトマップの失敗にする
 * （そこに載ったページが全て「見つからなくなった」ように見えるのを防ぐため。spec §5.2-1）。基準画像がある URL とは pageKey と同じ
 * パスとクエリで突き合わせる（contract 2.2。baseUrl の origin を書き換えても、基準画像があるページを先に取るため）。
 */
export type CollectMode = Readonly<{
  normalize: (raw: string, base: string, siteBase: string) => string | null;
  sitemapUrl: (raw: string, base: string, siteBase: string) => string | null;
  failOnBadSitemapUrl: boolean;
  excludeBeforeLimit: boolean;
  matchBaselineByPath: boolean;
  maxUrls: number;
}>;

export const POC_COLLECT: CollectMode = {
  normalize: (raw, base) => normalizeUrl(raw, base),
  sitemapUrl: (raw, base) => normalizeUrl(raw, base),
  failOnBadSitemapUrl: false,
  excludeBeforeLimit: false,
  matchBaselineByPath: false,
  maxUrls: MAX_URLS,
};
export const V1_COLLECT: CollectMode = {
  normalize: (raw, _base, siteBase) => {
    const href = canonicalUrl(raw, siteBase);
    return Result.isSuccess(href) && Buffer.byteLength(href.value) <= URL_MAX_BYTES ? href.value : null;
  },
  sitemapUrl: (raw, _base, siteBase) => normalizeUrl(raw, siteBase),
  failOnBadSitemapUrl: true,
  excludeBeforeLimit: true,
  matchBaselineByPath: true,
  maxUrls: V1_MAX_URLS,
};

const pathAndQuery = (href: string) => (URL.canParse(href) ? new URL(href).pathname + new URL(href).search : href);

/** サイトマップと include から URL を集め、除外と並べ替えをして maxPages 件を選ぶ（poc.md 3.2-1）。 */
export async function collectUrls(
  site: ShootSite, baselineUrls: Set<string>, fetcher: Fetcher = fetch, mode: CollectMode = POC_COLLECT,
): Result.ResultAsync<Collected, SitemapFailure> {
  const origin = new URL(site.baseUrl).origin;
  const found = new Set<string>();
  let offOriginCount = 0;
  const normalize = (raw: string, base: string) => mode.normalize(raw, base, site.baseUrl);
  const sitemapUrl = (raw: string, base: string) => mode.sitemapUrl(raw, base, site.baseUrl);
  const counted = (href: string) => !mode.excludeBeforeLimit || !isExcluded(href, site.pages.exclude);

  const include: string[] = [];
  for (const raw of site.pages.include) {
    const href = normalize(raw, site.baseUrl);
    if (href === null) continue;
    if (new URL(href).origin !== origin) offOriginCount++;
    else include.push(href);
  }
  let fromSitemap = 0;

  if (site.pages.sitemap) {
    const start = sitemapUrl(site.pages.sitemap, site.baseUrl);
    if (start === null || new URL(start).origin !== origin) {
      return Result.fail({ kind: "not_sitemap", url: site.pages.sitemap });
    }
    const queue = [start];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const url = queue.shift()!;
      if (visited.has(url)) continue;
      if (visited.size >= MAX_SITEMAPS) return Result.fail({ kind: "too_many_sitemaps", url });
      visited.add(url);
      const got = await fetchSitemap(url, fetcher);
      if (Result.isFailure(got)) return got;
      const parsed = parseSitemap(got.value);
      if (!parsed) return Result.fail({ kind: "not_sitemap", url });
      if (parsed.kind === "urlset") {
        if (parsed.locs.length === 0) return Result.fail({ kind: "empty", url });
        for (const loc of parsed.locs) {
          const href = normalize(loc, url);
          if (href === null) continue;
          if (new URL(href).origin !== origin) offOriginCount++;
          else {
            if (counted(href)) found.add(href);
            fromSitemap++;
          }
        }
        if (found.size > mode.maxUrls) return Result.fail({ kind: "too_many_urls", url, count: found.size });
      } else {
        for (const loc of parsed.locs) {
          const child = sitemapUrl(loc, url);
          if (child === null) {
            if (mode.failOnBadSitemapUrl) return Result.fail({ kind: "not_sitemap", url: loc });
            continue;
          }
          if (new URL(child).origin !== origin) offOriginCount++;
          else if (!visited.has(child)) queue.push(child);
        }
      }
    }
  }

  // サイトマップを書いたサイトで、サイトマップから同じ origin の URL が 1 件も取れなければ失敗にする（include だけで続けると、他の基準画像が全て missing になる）
  if (site.pages.sitemap ? fromSitemap === 0 : include.length === 0) {
    return Result.fail({ kind: "empty", url: site.pages.sitemap ?? site.baseUrl });
  }
  for (const u of include) if (counted(u)) found.add(u);
  if (found.size > mode.maxUrls) return Result.fail({ kind: "too_many_urls", url: site.baseUrl, count: found.size });
  const all = [...found].filter((u) => !isExcluded(u, site.pages.exclude));
  const baselineKeys = new Set([...baselineUrls].map((u) => pathAndQuery(normalize(u, site.baseUrl) ?? u)));
  const hasBaseline = mode.matchBaselineByPath ? new Set(all.filter((u) => baselineKeys.has(pathAndQuery(u)))) : baselineUrls;
  const ordered = orderUrls(all, include, hasBaseline);
  const selected = ordered.slice(0, site.pages.maxPages);
  return Result.succeed({ all, selected, offOriginCount, skippedCount: ordered.length - selected.length });
}

// decodeURIComponent にしないのは、%2F や %3F まで戻すと、別の URL に読めてしまうため。
// 改行や文字の向きを変える文字が出てくるときに戻さないのは、通知の行を崩したり、URL を別物に見せたりするため
export function displayUrl(url: string): string {
  try {
    const decoded = decodeURI(url);
    return /[\p{Cc}\p{Cf}]/u.test(decoded) ? url : decoded;
  } catch {
    return url;
  }
}

export function sitemapFailureText(f: SitemapFailure): string {
  switch (f.kind) {
    case "http_status":
      return `サーバーがエラーを返しました（${f.status}${f.location ? ` → ${f.location}` : ""}）`;
    case "network":
      return "つながりませんでした";
    case "too_large":
      return "一覧が大きすぎます";
    case "not_sitemap":
      return "ページの一覧の形式ではありません";
    case "empty":
      return "このサイトのページが 1 件も載っていません";
    case "too_many_sitemaps":
      return "一覧のファイルが多すぎます";
    case "too_many_urls":
      return "ページが多すぎます（5,000 件超）";
    default:
      return assertNever(f);
  }
}
