import { matchesGlob } from "node:path";
import { Result } from "@praha/byethrow";
import { assertNever } from "@vg/shared/assert-never";
import { AUTO_SITEMAP, SITEMAP_CANDIDATES } from "@vg/shared/config";
import type { ShootSite } from "./browser.ts";
import { canonicalUrl } from "@vg/shared/models";
import { MAX_URLS as V1_MAX_URLS } from "@vg/shared/manifest";
import type { Credentials } from "./secrets.ts";

export const USER_AGENT_TAG = "visual-guardian";
const MAX_SITEMAPS = 50;
const MAX_URLS = 5000;
const MAX_SITEMAP_BYTES = 10 * 1024 * 1024;
const SITEMAP_TIMEOUT_MS = 30_000;

export type SitemapFailure =
  | Readonly<{ kind: "http_status"; url: string; status: number; location?: string }>
  | Readonly<{ kind: "too_many_urls"; url: string; count: number }>
  | Readonly<{ kind: "network" | "too_large" | "empty" | "too_many_sitemaps"; url: string }>
  /**
   * badChild は、一覧は読めたが、中の子サイトマップの URL を読めなかったこと。その値を url に入れないのは、認証情報を含みうるため。
   * cutOff は、本文が空か、一覧の途中で切れていること
   */
  | Readonly<{ kind: "not_sitemap"; url: string; badChild?: true; cutOff?: true }>;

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

async function readCapped(res: Response, maxBytes: number): Promise<string | null> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    size += next.value.byteLength;
    if (size > maxBytes) {
      // 取り消しの完了は待たない。tee された本文などでは、他の読み手が終わるまで解決しないため
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(next.value);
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
    xml = await readCapped(res, MAX_SITEMAP_BYTES);
  } catch {
    return Result.fail({ kind: "network", url });
  }
  return xml === null ? Result.fail({ kind: "too_large", url }) : Result.succeed(xml);
}

/**
 * v1 の撮影の集め方（spec §5.2-1）。PoC と違う所を 1 つずつ名前で持つ。
 * 子サイトマップの URL にページの正規化を当てないのは、取得に使うだけで、ページの同一性に関わらないため。読めない子サイトマップを
 * 読み飛ばさないのは、そこに載ったページが全て「見つからなくなった」ように見え、一括承認で基準画像を消しうるため。基準画像がある URL を
 * origin を含めずパスとクエリで突き合わせるのは、pageKey と同じ単位にして、baseUrl の origin を書き換えても先に取るため。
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
    return Result.isSuccess(href) ? href.value : null;
  },
  sitemapUrl: (raw, _base, siteBase) => normalizeUrl(raw, siteBase),
  failOnBadSitemapUrl: true,
  excludeBeforeLimit: true,
  matchBaselineByPath: true,
  maxUrls: V1_MAX_URLS,
};

/**
 * Basic 認証の値を、origin への要求にだけ付ける fetcher にする（spec §6）。値を付けた要求はリダイレクトを追わせない
 * （呼び出し側の指定に頼ると、書き忘れたときに別の origin への転送先へ値が届きうるため）
 */
export function withBasicAuth(fetcher: Fetcher, origin: string, credentials: Credentials): Fetcher {
  const value = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`, "utf8").toString("base64")}`;
  // 読めない origin で例外のままにするのは、スキーマを通った baseUrl から作る値なので、読めないのはプログラムの誤りのときだけだから
  const bound = new URL(origin).origin;
  return (url, init) => {
    if (URL.parse(url)?.origin !== bound) return fetcher(url, init);
    const headers = new Headers(init.headers);
    headers.set("authorization", value);
    return fetcher(url, { ...init, headers, redirect: "manual" });
  };
}

// versionUrl は 40 桁の SHA を返す（spec §5.1）。HTML のエラーページなどを丸ごと読まないため、4KiB までしか読まない
const MAX_VERSION_BYTES = 4 * 1024;
const VERSION_TIMEOUT_MS = 30_000;

export type BasicAuth = Readonly<{ origin: string; credentials: Credentials }>;

export type VersionFailure = Readonly<{ kind: "http_status"; status: number } | { kind: "network" | "too_large" }>;

/**
 * url を 1 回取り、Basic 認証の challenge の付いた 401 が返ったか（本文は読まない。リダイレクトは追わない）。通信の失敗は false。
 * 401 だけで決めないのは、Basic 認証の内側のアプリが、ログインしていない要求に自分で 401 を返すことがあるため。
 * 401 には WWW-Authenticate が必ず付き、スキームの名前は大文字小文字を区別せず、challenge はカンマで並ぶ（RFC 9110 §15.5.2・§11.1・§11.6.1）
 */
export async function rejectsBasicAuth(url: string, fetcher: Fetcher): Promise<boolean> {
  try {
    const res = await fetcher(url, { redirect: "manual", signal: AbortSignal.timeout(VERSION_TIMEOUT_MS), headers: { "user-agent": USER_AGENT_TAG } });
    void res.body?.cancel().catch(() => {});
    // 引用符の中（realm="a, basic b" など）を challenge の区切りと読まないよう、先に quoted-string を消す
    const challenges = (res.headers.get("www-authenticate") ?? "").replace(/"(?:[^"\\]|\\.)*"/g, '""');
    return res.status === 401 && /(?:^|,)\s*basic(?:\s|,|$)/i.test(challenges);
  } catch {
    return false;
  }
}

/**
 * versionUrl の本文を、そのまま返す（値の形は呼び出し側が releaseVersion で確かめる）。リダイレクトは追わず、3xx は失敗にする
 * （別の origin への転送で Basic 認証の値を送らないため。spec §5.2-1）。4KiB を超える本文は、切って返さずに失敗にする
 */
export async function fetchVersion(url: string, fetcher: Fetcher, basicAuth?: BasicAuth): Result.ResultAsync<string, VersionFailure> {
  const send = basicAuth ? withBasicAuth(fetcher, basicAuth.origin, basicAuth.credentials) : fetcher;
  let res: Response;
  try {
    res = await send(url, { redirect: "manual", signal: AbortSignal.timeout(VERSION_TIMEOUT_MS), headers: { "user-agent": USER_AGENT_TAG } });
  } catch {
    return Result.fail({ kind: "network" });
  }
  if (res.status < 200 || res.status >= 300) {
    void res.body?.cancel().catch(() => {});
    return Result.fail({ kind: "http_status", status: res.status });
  }
  let body: string | null;
  try {
    body = await readCapped(res, MAX_VERSION_BYTES);
  } catch {
    return Result.fail({ kind: "network" });
  }
  return body === null ? Result.fail({ kind: "too_large" }) : Result.succeed(body);
}

const pathAndQuery = (href: string) => (URL.canParse(href) ? new URL(href).pathname + new URL(href).search : href);

/** parseSitemap が読めなかった本文が、一覧でないのではなく、届き損ねた一覧らしいか */
const isCutOff = (xml: string): boolean =>
  xml.trim() === "" || /<(?:[\w.-]+:)?(?:urlset|sitemapindex)(?:[\s>]|$)/.test(xml) || (/^\s*</.test(xml) && !/<[A-Za-z_][\w.:-]*[\s/>]/.test(xml));

const isRedirectStatus = (status: number): boolean => status >= 300 && status < 400;
/** 画面から足した人が直す場所を分かるように、別の origin への転送（www の有無の誤りなど）と 401 だけを見分ける */
export function sitemapErrorOf(e: SitemapFailure, baseUrl: string): "moved_origin" | "auth_required" | "fetch_failed" {
  if (e.kind === "http_status" && e.status === 401) return "auth_required";
  const to = redirectOf(e);
  return to !== undefined && URL.canParse(to) && new URL(to).origin !== new URL(baseUrl).origin ? "moved_origin" : "fetch_failed";
}

const redirectOf = (e: SitemapFailure): string | undefined => (e.kind === "http_status" && isRedirectStatus(e.status) ? e.location : undefined);
const MAX_SITEMAP_REDIRECTS = 3;

/**
 * 候補の場所に一覧が無いと分かる失敗。5xx・通信の失敗・途中で切れた一覧を含めないのは、一時的な失敗で別の一覧に切り替わると、
 * その回だけ多くのページが見つからなくなったように見えるため
 */
const sitemapAbsent = (e: SitemapFailure, url: string): boolean =>
  e.url === url && ((e.kind === "not_sitemap" && e.badChild !== true && e.cutOff !== true) || (e.kind === "http_status" && (isRedirectStatus(e.status) || e.status === 404 || e.status === 410)));

/** サイトマップと include から URL を集め、除外と並べ替えをして maxPages 件を選ぶ（poc.md 3.2-1）。 */
export async function collectUrls(
  site: ShootSite, baselineUrls: Set<string>, fetcher: Fetcher = fetch, mode: CollectMode = POC_COLLECT,
): Result.ResultAsync<Collected, SitemapFailure> {
  if (site.pages.sitemap === AUTO_SITEMAP) {
    // 別の origin への転送を追わないのは、撮る URL の一覧を、サイトの外のページに決めさせないため
    const sameOrigin = (url: string): boolean => URL.parse(url)?.origin === new URL(site.baseUrl).origin;
    const at = async (sitemap: string, redirects = 0): Result.ResultAsync<Collected, SitemapFailure & { absent: boolean }> => {
      const got = await collectUrls({ ...site, pages: { ...site.pages, sitemap } }, baselineUrls, fetcher, mode);
      if (Result.isSuccess(got)) return got;
      const e = got.error;
      const absent = sitemapAbsent(e, new URL(sitemap, site.baseUrl).href);
      const to = redirectOf(e);
      if (absent && to !== undefined && sameOrigin(to) && redirects < MAX_SITEMAP_REDIRECTS) return at(to, redirects + 1);
      return Result.fail({ ...e, absent });
    };
    const absences: SitemapFailure[] = [];
    for (const candidate of SITEMAP_CANDIDATES) {
      const got = await at(candidate);
      if (Result.isSuccess(got)) return got;
      const { absent, ...failure } = got.error;
      if (!absent) return Result.fail(failure);
      absences.push(failure);
    }
    // 転送を先に見るのは、www の有無を間違えた URL で、転送先だけが手がかりになるため
    const [first] = absences;
    const reason = absences.find((e) => !sameOrigin(redirectOf(e) ?? site.baseUrl)) ?? first;
    if (reason === undefined) throw new Error("サイトマップの候補がありません");
    return Result.fail(reason);
  }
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
      if (!parsed) return Result.fail({ kind: "not_sitemap", url, ...(isCutOff(got.value) ? { cutOff: true } : {}) });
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
            if (mode.failOnBadSitemapUrl) return Result.fail({ kind: "not_sitemap", url, badChild: true });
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
