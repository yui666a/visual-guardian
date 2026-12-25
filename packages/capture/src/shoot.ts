import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { Result } from "@praha/byethrow";
import { errors, type BrowserContext, type Page, type Request as PwRequest, type Response as PwResponse } from "playwright";
import { assertNever } from "@vg/shared/assert-never";
import { launch, newContext, type Blocked, type NetLog, type RequestLogEntry, type ShootSite } from "./browser.ts";
import { ANON_ROLE, credentialUseHash, isProdBasicSecret, MAX_PIXELS, MAX_SHOTS, MAX_WIDTH_FACTOR, secretName, VIEWPORTS, type EnvironmentConfig, type Viewport } from "@vg/shared/config";
import { compare, decodePng, drawRegions, encodePng, type Image, type Region } from "@vg/shared/diff";
import { captureImagePath, captureOutDir, pageKey, shardId } from "@vg/shared/models";
import type { Browser } from "playwright";
import { FIXED_TIME, parseCaptureInput, type CaptureInput } from "@vg/shared/capture-input";
import {
  capList, encodeManifest, isCandidateSelector, LIST_KEYS, LIST_MAX_ITEMS, listUrl, MANIFEST_LISTS_MAX_BYTES, pageHasImage, releaseVersion, TEXT_MAX, truncateText,
  type CaptureUnconfirmedReason, type FailedResource, type HealthIssue, type IgnoreCandidate, type Manifest, type ManifestPage,
} from "@vg/shared/manifest";
import { rulePath } from "./allow-post.ts";
import type { Sink } from "./sink.ts";
import { sitemapErrorOf, collectUrls, fetchVersion, rejectsBasicAuth, V1_COLLECT, withBasicAuth, type Fetcher, type VersionFailure } from "./urls.ts";
import type { Credentials, SecretSource } from "./secrets.ts";
import { logIn, successSelector, type LoginTimeouts, type Role } from "./login.ts";

export const tryDecode = (png: Buffer) => {
  try {
    return decodePng(png);
  } catch {
    return undefined;
  }
};

const PAGE_TIMEOUT_MS = 60_000;
const IMAGE_WAIT_MS = 10_000;
// JS の遅延読み込み（lazysizes など）は、スクロールを間引いて見てから差し替え、読み込み中の画像が多いあいだは判定を飛ばす。
// 一律の待ちでは画像の多い画面で通り過ぎるので、画面ごとに見えている画像が読み込み終わるまで止まる（上限付き）
const SCROLL_PAUSE_MS = 300;
const SCROLL_STEP_MAX_MS = 3_000;
const MAX_RETRIES = 2;
const PAGE_CLOSE_LIMIT_MS = 10_000;
const MAX_IGNORE_CANDIDATES = 50;

/** ページの JS に止められうる処理の、Node 側の期限。テストで短くする。settleMs を渡さなければ、ページの高さの上限から決める（settleLimitMs）。 */
export type ShootLimits = Readonly<{ settleMs?: number; imagesMs: number; measureMs: number; candidatesMs: number; loginCheckMs: number }>;
/**
 * ログインが切れたかを確かめる手がかり（spec §5.2-2）。url はログインのページの絶対 URL、success はその画面幅の成功の要素のセレクタ、
 * password はログインのフォームのパスワードの入力欄のセレクタ
 */
export type LoginCheck = Readonly<{ url: string; success: string; password: string }>;
/**
 * リリース前チェックの各ページの版の確認（spec §5.1）。headers は確かめる origin → 版のヘッダーの名前、expected は期待する版、
 * waitMs はヘッダーの読み取りを待つ上限（過ぎたら版が違うものとして扱う）。readHeader は読み取りの失敗と遅れをテストで起こすための差し替え口
 */
export type VersionCheck = Readonly<{
  headers: ReadonlyMap<string, string>;
  expected: string;
  waitMs: number;
  readHeader?: (r: PwResponse, name: string) => Promise<string | null>;
}>;
/** ignoreCandidates は、安定しないページで ignore の候補を探すか。PoC は候補を使わないので、既定では探さない。 */
export type ShootOptions = Partial<ShootLimits> & Readonly<{ ignoreCandidates?: boolean; loginCheck?: LoginCheck; versionCheck?: VersionCheck }>;
const DEFAULT_LIMITS: ShootLimits = { imagesMs: IMAGE_WAIT_MS, measureMs: 10_000, candidatesMs: 10_000, loginCheckMs: 10_000 };

/**
 * settle の中の待ちの合計の上限（段の数 × 1 段の待ちの上限 + 画像の待ち）に、1 分の余裕を足した値。段の高さを画面の高さの半分で数えるのは、
 * スマホ幅でページが viewport の meta で拡大すると、settle が実際に送る innerHeight が画面の高さより小さくなるため。
 */
export const settleLimitMs = (maxHeight: number, viewportHeight: number): number =>
  Math.ceil(maxHeight / Math.max(200, viewportHeight / 2)) * (SCROLL_PAUSE_MS + SCROLL_STEP_MAX_MS) + IMAGE_WAIT_MS + 60_000;

/** 結果に使う最後の 1 回の通信の記録。切る前の全件で、URL もそのまま。 */
export type NetRecord = Readonly<{ failed: readonly FailedResource[]; blocked: readonly Blocked[] }>;

export type Capped<T> = { total: number; items: T[] };

type ShotRecord = Readonly<{
  url: string;
  viewport: Viewport;
  httpStatus?: number;
  finalUrl?: string;
  error?: string;
  shots: number;
  /** error が Playwright の TimeoutError（ページを操作する処理の時間切れ。読み込み・撮影と、settle・測定・時計の巻き戻しの期限）か、画像の読み込みの時間切れによるものか。 */
  timedOut?: boolean;
  blocked: Capped<Blocked>;
  failedResources: Capped<string>;
  consoleErrors: Capped<string>;
  net?: NetRecord;
  ignoreCandidates?: readonly IgnoreCandidate[];
  /** 版の確認（ShootOptions の versionCheck）で、版のヘッダーが無いか違う応答を受けた */
  versionMismatch?: boolean;
}>;

/** 1 ページを 1 つの画面幅で撮った結果。image は、撮れた最後の 1 枚（PNG）。unstableDiff は、直前の 1 枚との差の赤枠を描いたもの（PNG）。 */
export type Shot = ShotRecord & (
  | Readonly<{ kind: "ok"; image: Buffer }>
  | Readonly<{ kind: "unconfirmed"; reason: "unstable"; image: Buffer; unstableDiff: Buffer }>
  | Readonly<{ kind: "unconfirmed"; reason: "too_tall" | "too_large"; image: Buffer }>
  | Readonly<{ kind: "unconfirmed"; reason: "http_error" | "off_origin" | "error" | "logged_out" }>
);
export type UnconfirmedReason = Extract<Shot, { kind: "unconfirmed" }>["reason"];

function cap<T>(items: T[]): Capped<T> {
  return { total: items.length, items: items.slice(0, LIST_MAX_ITEMS) };
}

/** 再試行してよい、そのページだけの失敗（poc.md 3.2-7 の「ページの失敗」と 5xx）。 */
type PageFailure = Readonly<{ kind: "server_error"; httpStatus: number }> | Readonly<{ kind: "page_error"; message: string; timedOut: boolean }>
  | Readonly<{ kind: "images_pending"; urls: readonly string[] }>;

// Playwright が公開するエラーのクラスは TimeoutError だけで、ほかの種類では見分けられない。ページを操作する範囲から出た例外は全てページの失敗にする
const tryOnPage = <T>(operate: () => Promise<T>): Result.ResultAsync<T, PageFailure> => Result.try({
  try: operate,
  catch: (e): PageFailure => ({ kind: "page_error", message: e instanceof Error ? e.message.split("\n")[0] : String(e), timedOut: e instanceof errors.TimeoutError }),
});

/** ms を過ぎたら TimeoutError で失敗する。負けた側の失敗は捨てる（ページを閉じた後に返る evaluate の例外を、処理されない拒否にしないため）。 */
function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  work.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new errors.TimeoutError(`${what}が ${ms}ms で終わりませんでした`)), ms);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

const withoutHash = (url: string): string => url.split("#", 1)[0]!;
/** リダイレクトの前の、ページが求めた URL。img の属性の URL と突き合わせるため、転送先は使わない */
const requestedUrl = (r: PwRequest): string => {
  const from = r.redirectedFrom();
  return from ? requestedUrl(from) : withoutHash(r.url());
};

const isMainNavigation = (r: PwRequest, page: Page): boolean => {
  try {
    return r.isNavigationRequest() && r.frame() === page.mainFrame();
  } catch {
    return false;
  }
};

/**
 * remove の selector から CSS を作る。selector として読めないものは例外にする。サイトの JS が結果を変えられないように、サイトを開く前の page で呼ぶ。
 * page.locator で要素を引いて隠さないのは、後から JS が入れた要素、iframe の中、疑似要素に効かないため。
 * 記号の有無で弾かないのは、[data-x="a;b"] のような正しい selector まで弾き、閉じ忘れの a /* は通してしまうため。
 */
async function buildRemoveCss(page: Page, selectors: string[]): Promise<string> {
  return page.evaluate((list) => list.map((selector) => {
    const css = `${selector} { display: none !important; }`;
    const sheet = new CSSStyleSheet();
    // 目印を要素の名前にしないのは、同じ名前の selector まで弾くため。:not(*) はどの要素にも当たらない
    sheet.replaceSync(":not(*) {}");
    const rule = sheet.cssRules[0];
    if (rule instanceof CSSStyleRule) rule.selectorText = selector;
    const isSelector = rule instanceof CSSStyleRule && rule.selectorText !== ":not(*)";
    // selectorText だけで済ませないのは、閉じ忘れ（a /*）も補って受け付けるため
    sheet.replaceSync(`${css}\nvg-end {}`);
    if (!isSelector || sheet.cssRules.length !== 2) throw new Error(`ignore の selector を CSS として読めません: ${JSON.stringify(selector)}`);
    return css;
  }).join("\n"), selectors);
}

/** remove を当てた状態で、Playwright の全画面の撮影と同じ式でページの大きさを測る。 */
async function measure(page: Page, removeCss: string, limitMs: number): Promise<{ w: number; h: number }> {
  const size = await withTimeout(page.evaluate((css) => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(style);
    const b = document.body, d = document.documentElement;
    const w = Math.max(b?.scrollWidth ?? 0, b?.offsetWidth ?? 0, b?.clientWidth ?? 0, d.clientWidth, d.scrollWidth, d.offsetWidth);
    const h = Math.max(b?.scrollHeight ?? 0, b?.offsetHeight ?? 0, b?.clientHeight ?? 0, d.clientHeight, d.scrollHeight, d.offsetHeight);
    style.remove();
    return { w, h };
  }, removeCss), limitMs, "ページの大きさの測定");
  // 戻り値の型を信じないのは、サイトの JS が Math.max などを書き換えられるため
  if (!Number.isFinite(size.w) || !Number.isFinite(size.h)) throw new Error("ページの大きさを測れませんでした");
  return size;
}

/**
 * 最下部まで画面の高さずつ送って遅延読み込みを発火させ、先頭に戻してフォントと画像を待つ。
 * 待っても読み込み終わらなかった、撮る範囲に見えている画像の URL の候補を返す。ignored（ignore の selector）に当たる画像は、写らないので除く。
 */
async function settle(page: Page, maxHeight: number, limitMs: number, imagesMs: number, ignored: string[]): Promise<string[]> {
  // 中の待ちはページの setTimeout を使うので、ページの JS が差し替えると返らない。Node 側の期限で打ち切る
  const unfinished: unknown = await withTimeout(page.evaluate(async ([limit, waitMs, pauseMs, stepMaxMs, ignoredSelectors]) => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    // data-src を持ち仮の data: 画像を出している画像は、complete でも差し替え待ちとみなす
    const swapping = (img: HTMLImageElement) => (img.dataset.src || img.dataset.srcset) && img.currentSrc.startsWith("data:");
    // 横スライダーの画面外のスライドは、lazysizes が読み込まないので待たない
    const acrossView = (r: DOMRect) => r.right > 0 && r.left < window.innerWidth;
    const inView = (img: HTMLImageElement) => {
      const r = img.getBoundingClientRect();
      return img.getClientRects().length > 0 && r.bottom > 0 && r.top < window.innerHeight && acrossView(r);
    };
    const step = Math.max(200, window.innerHeight);
    // scroll-behavior: smooth のテーマでも、その場で目的の位置に移す
    for (let y = 0; y < Math.min(document.documentElement.scrollHeight, limit); y += step) {
      window.scrollTo({ top: y, behavior: "instant" });
      const until = Date.now() + stepMaxMs;
      await sleep(pauseMs);
      while (Date.now() < until && [...document.images].some((img) => inView(img) && (!img.complete || swapping(img)))) await sleep(100);
    }
    window.scrollTo({ top: 0, behavior: "instant" });
    // 隠れた要素の中の loading="lazy" の画像は読み込みが始まらず、いつまでも complete にならない。描画の枠が無い lazy 画像は待たず、残りも期限を付けて待つ
    // スクロールしていない範囲の画像は差し替えが起きないので、差し替え待ちにしない
    const scrolled = (img: HTMLImageElement) => img.getBoundingClientRect().top + window.scrollY < limit;
    const pending = [...document.images].filter((img) => {
      const visible = img.getClientRects().length > 0;
      return !img.complete && (visible || img.loading !== "lazy") || swapping(img) && visible && scrolled(img) && acrossView(img.getBoundingClientRect());
    });
    const images = Promise.all(pending.map((img) => new Promise((r) => {
      img.addEventListener("load", r, { once: true });
      img.addEventListener("error", r, { once: true });
    })));
    await Promise.race([Promise.all([document.fonts.ready, images]), new Promise((r) => setTimeout(r, waitMs))]);
    const isIgnored = (img: HTMLImageElement) => ignoredSelectors.some((selector) => {
      try {
        return img.closest(selector) !== null;
      } catch {
        // mask の selector は Playwright の書式でもよく、CSS として読めないことがある
        return false;
      }
    });
    // currentSrc だけを返さないのは、Chromium では応答が届き始めるまで空のため。srcset は空白で分けるだけにし、"300w" などが混ざってもよい
    const candidates = (img: HTMLImageElement) => {
      const sources = img.parentElement?.localName === "picture" ? [...img.parentElement.querySelectorAll("source")] : [];
      return [img.currentSrc, img.src, ...[img, ...sources].flatMap((e) => e.srcset.split(/\s+/).map((u) => u.replace(/,+$/, "")))]
        .flatMap((u) => (u !== "" && URL.canParse(u, document.baseURI) ? [new URL(u, document.baseURI).href] : []));
    };
    return [...document.images]
      .filter((img) => !img.complete && img.getClientRects().length > 0 && scrolled(img) && acrossView(img.getBoundingClientRect()) && !isIgnored(img))
      .flatMap(candidates);
  }, [maxHeight, imagesMs, SCROLL_PAUSE_MS, SCROLL_STEP_MAX_MS, ignored] as const), limitMs, "スクロールと読み込みの待ち");
  // 戻り値の型を信じないのは、サイトの JS が Array.prototype.map などを書き換えられるため
  return Array.isArray(unfinished) ? unfinished.filter((u) => typeof u === "string") : [];
}

/**
 * 開いたページがログインしている画面か（spec §5.2-2）。ログインのページへのリダイレクト（クエリは見ない）と、URL を変えずにログインの
 * フォームを出す画面を捕まえる。成功の要素は表示（visible）ではなく DOM にあるか（attached）で見る。スマホ幅ではメニューが隠れるため
 */
async function signedIn(page: Page, check: LoginCheck, ms: number): Promise<boolean> {
  return !onLoginUrl(page, check) && (await attached(page, check.success, ms));
}

async function showsLoginForm(page: Page, check: LoginCheck, ms: number): Promise<boolean> {
  return onLoginUrl(page, check) || (await attached(page, check.password, ms));
}

/** クエリは見ない（/login?return_to=… へのリダイレクトを捕まえるため） */
function onLoginUrl(page: Page, check: LoginCheck): boolean {
  const now = URL.parse(page.url());
  const login = new URL(check.url);
  return now !== null && now.origin === login.origin && now.pathname === login.pathname;
}

/** 時間切れだけを「無い」とみなす。ページが落ちた失敗まで「無い」にすると、ログイン切れに化けて本番へログインし直すため */
const attached = (page: Page, selector: string, ms: number): Promise<boolean> =>
  page.locator(selector).first().waitFor({ state: "attached", timeout: ms }).then(() => true, (e: unknown) => {
    if (e instanceof errors.TimeoutError) return false;
    throw e;
  });

type Raw = Readonly<{ kind: "captured"; png: Buffer; clip: { w: number; h: number }; after: { w: number; h: number }; httpStatus: number }>;
/** 撮らずに、そのページの結果を決める。 */
type Skipped = Readonly<{ kind: "skipped"; reason: "http_error" | "off_origin" | "logged_out"; httpStatus: number; finalUrl: string }>;
type Capture = { image: Image; png: Buffer; cut: "none" | "too_tall" | "too_large"; httpStatus: number };

/** ここから出た例外はページの失敗になる。撮った画像の処理は、誤りがあれば run を止めるように、ここに入れない。 */
async function captureOnce(page: Page, site: ShootSite, viewport: Viewport, url: string, removeCss: string, limits: ShootLimits & ShootOptions, loading: ReadonlyMap<PwRequest, string>): Result.ResultAsync<Raw | Skipped, PageFailure> {
  // 前の文書の中で評価されるので、ページの JS に止められうる
  if (site.fixedClock) await withTimeout(page.clock.setSystemTime(FIXED_TIME), limits.measureMs, "時計の巻き戻し");
  const res = await page.goto(url, { waitUntil: "load", timeout: PAGE_TIMEOUT_MS });
  const status = res?.status() ?? 0;
  const finalUrl = page.url();
  if (new URL(finalUrl).origin !== new URL(site.baseUrl).origin) return Result.succeed({ kind: "skipped", reason: "off_origin", httpStatus: status, finalUrl });
  if (status >= 500) return Result.fail({ kind: "server_error", httpStatus: status });
  // ログインの画面を撮った画像を結果にしない（基準画像がログインの画面になると、その後は毎日「異常なし」になる）。
  // 4xx では、ログインのフォームが出ているときだけにする。セッションが切れると 401・403 でフォームを返す業務システムがある一方で、
  // 権限の低いロールが開いたページの 403 にはナビの無いエラーの画面が出るため
  if (limits.loginCheck) {
    const loggedOut = status >= 400 ? await showsLoginForm(page, limits.loginCheck, limits.loginCheckMs) : !(await signedIn(page, limits.loginCheck, limits.loginCheckMs));
    if (loggedOut) return Result.succeed({ kind: "skipped", reason: "logged_out", httpStatus: status, finalUrl });
  }
  if (status >= 400) return Result.succeed({ kind: "skipped", reason: "http_error", httpStatus: status, finalUrl });

  const maxH = site.threshold.maxHeightPx[viewport];
  const vw = VIEWPORTS[viewport].width;
  const unfinished = await settle(page, maxH, limits.settleMs ?? settleLimitMs(maxH, VIEWPORTS[viewport].height), limits.imagesMs, site.ignore.map((i) => i.selector));
  // complete でないだけで失敗にしないのは、スクロールする枠の中の遠くにある画像のように、読み込みが始まらない lazy 画像があるため
  const inFlight = new Set(loading.values());
  const missing = [...new Set(unfinished.map(withoutHash))].filter((u) => inFlight.has(u));
  // 空白のまま撮ると、開き直しても同じ空白になったときに「変化あり」と決まり、承認されれば基準画像になる
  if (missing.length > 0) return Result.fail({ kind: "images_pending", urls: missing });
  const before = await measure(page, removeCss, limits.measureMs);
  const clipW = Math.min(before.w, MAX_WIDTH_FACTOR * vw);
  const clipH = Math.min(maxH, Math.floor(MAX_PIXELS / clipW));
  const png = await page.screenshot({
    fullPage: true,
    clip: { x: 0, y: 0, width: clipW, height: clipH },
    animations: "disabled",
    mask: site.ignore.filter((i) => i.mode === "mask").map((i) => page.locator(i.selector)),
    style: removeCss || undefined,
    timeout: PAGE_TIMEOUT_MS,
  });
  // screenshot の style は撮り終えると外れるので、当て直して測る
  const after = await measure(page, removeCss, limits.measureMs);
  // 撮り終えた時点でも成功の要素があるか。開いた直後はナビを手元の利用者情報で先に描き、撮っているあいだに API の 401 で URL を
  // 変えずにログインのフォームへ差し替える SPA がある。初回の撮影でその画像が基準画像になると、その後は毎日「異常なし」になるため。
  // パスワードの欄の有無で判定しないのは、ログインしていてもパスワード変更の画面にはその欄があるため
  // 開いた直後と同じく待って確かめる（撮り終えた直後にナビを描き直す SPA を、ログイン切れと取り違えないため）
  if (limits.loginCheck && !(await attached(page, limits.loginCheck.success, limits.loginCheckMs))) {
    return Result.succeed({ kind: "skipped", reason: "logged_out", httpStatus: status, finalUrl: page.url() });
  }
  return Result.succeed({ kind: "captured", png, clip: { w: clipW, h: clipH }, after, httpStatus: status });
}

function toCapture({ png, clip, after, httpStatus }: Raw, maxH: number): Capture {
  const image = decodePng(png);
  const cutW = image.width >= clip.w && after.w > clip.w;
  const cutH = image.height >= clip.h && after.h > clip.h;
  const cut = !cutW && !cutH ? "none" : cutH && !cutW && clip.h === maxH ? "too_tall" : "too_large";
  return { image, png, cut, httpStatus };
}

/** 1 ページを 1 つの画面幅で撮る（poc.md 3.2-4〜7）。log はこのページのあいだだけ使う。ブラウザが落ちたら例外を投げる。 */
export async function shootPage(
  context: BrowserContext, log: NetLog, site: ShootSite, viewport: Viewport, url: string, baseline?: Image, options: ShootOptions = {},
): Promise<Shot> {
  const browser = context.browser();
  if (!browser) throw new Error("ブラウザの無いコンテキストでは撮れません");
  const gone = () => new Error(`撮影中にブラウザが落ちました（${viewport} ${url}）`);
  if (!browser.isConnected()) throw gone();
  // 撮影の例外を待つだけにしない。Playwright 1.64.1 では、newPage の最中にブラウザが落ちると newPage が返らない（実測）
  const disconnected = Promise.withResolvers<undefined>();
  const onDisconnected = () => disconnected.resolve(undefined);
  browser.once("disconnected", onDisconnected);
  try {
    const shot = await Promise.race([shootWithRetries(context, log, site, viewport, url, baseline, { ...DEFAULT_LIMITS, ...options }), disconnected.promise]);
    if (!shot || !browser.isConnected()) throw gone();
    return shot;
  } finally {
    browser.off("disconnected", onDisconnected);
  }
}

type Records = Pick<Shot, "blocked" | "failedResources" | "consoleErrors" | "net">;
const failedText = (f: FailedResource) => (f.cause === "http_status" ? `HTTP ${f.status} ${f.url}` : `${f.errorText} ${f.url}`);

const UNVERSIONED_TYPES: ReadonlySet<string> = new Set(["font", "image", "media"]);

/** 応答の版のヘッダーを確かめるなら、そのヘッダーの名前（spec §5.1）。確かめない応答は undefined */
export function versionHeaderName(r: Readonly<{ url: string; status: number; resourceType: string }>, headers: ReadonlyMap<string, string>): string | undefined {
  // Basic 認証を前に置いた STG では、認証の前の 401 やリダイレクトの 3xx がヘッダー無しで返るので、2xx だけを見る（spec §5.1）
  if (r.status < 200 || r.status > 299 || UNVERSIONED_TYPES.has(r.resourceType)) return undefined;
  const u = URL.parse(r.url);
  // blob: の URL も作った文書の origin を持つが、ヘッダーの無いページの中の値なので見ない
  return u === null || (u.protocol !== "https:" && u.protocol !== "http:") ? undefined : headers.get(u.origin);
}

/**
 * 版のヘッダーの値が期待する版か。同じ名前のヘッダーが 2 つ付くと headerValue は ", " で連結するので、全ての値が一致することを求める。
 * 大文字を版と認めないのは、versionUrl と同じく 40 桁の小文字の 16 進だけを版とするため
 */
export const matchesVersion = (value: string | null, expected: string): boolean =>
  value !== null && value.split(",").every((v) => v.trim() === expected);

async function shootWithRetries(
  context: BrowserContext, log: NetLog, site: ShootSite, viewport: Viewport, url: string, baseline: Image | undefined, limits: ShootLimits & ShootOptions,
): Promise<Shot> {
  const base: Pick<Shot, "url" | "viewport"> = { url, viewport };
  let lastFailure: PageFailure | undefined;
  let lastRecords: Records = { blocked: cap([]), failedResources: cap([]), consoleErrors: cap([]), net: { failed: [], blocked: [] } };
  let lastMismatch = false;
  attempts: for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    // 開く前に失敗した試行に、前の URL の撮影で止めた通信を付けない
    log.blocked.length = 0;
    const failed: FailedResource[] = [];
    const consoleErrors: string[] = [];
    const records = (): Records => ({
      blocked: cap([...log.blocked]), failedResources: cap(failed.map(failedText)), consoleErrors: cap(consoleErrors),
      net: { failed: [...failed], blocked: [...log.blocked] },
    });
    // 版のヘッダーの読み取り（版が違えば true）。ハンドラーで積み、ページを閉じる前に待つ（閉じた後は読み取りが失敗し、全て違う版に見えるため）
    const headerReads: Promise<boolean>[] = [];
    let readingHeaders = true;
    const versionMismatched = async (): Promise<boolean> => {
      readingHeaders = false;
      const check = limits.versionCheck;
      if (check === undefined || headerReads.length === 0) return false;
      // 上限までに決まらない読み取りを素通りさせない
      return withTimeout(Promise.all(headerReads).then((rs) => rs.some(Boolean)), check.waitMs, "版のヘッダーの読み取り").catch(() => true);
    };
    const mismatch = async () => ((await versionMismatched()) ? { versionMismatch: true as const } : {});
    const fail = async (f: PageFailure) => {
      lastFailure = f;
      lastRecords = records();
      lastMismatch = await versionMismatched();
    };
    try {
      const opened = await tryOnPage(() => context.newPage());
      if (Result.isFailure(opened)) {
        await fail(opened.error);
        continue;
      }
      const page = opened.value;
      const removeCss = await tryOnPage(() => buildRemoveCss(page, site.ignore.filter((i) => i.mode === "remove").map((i) => i.selector)));
      if (Result.isFailure(removeCss)) {
        await fail(removeCss.error);
        continue;
      }
      // 本文の文書の遷移の応答（3xx を除く。文書が切り替わる直前）ごとに番号を進め、要求が始まったときの番号を覚える。
      // 遷移の要求の時点で進めないのは、本文を待つ間も前の文書が動いていて、その間に始まったポーリングまで新しい文書の通信に数えるため。
      // framenavigated で進めないのは、pushState・replaceState の同じ文書の中の遷移でも発火し、アプリ自身の打ち切りを除いてしまうため
      let navigation = 0;
      const startedAt = new WeakMap<PwRequest, number>();
      const responded = new WeakSet<PwRequest>();
      const loadingImages = new Map<PwRequest, string>();
      page.on("request", (r) => {
        startedAt.set(r, navigation);
        if (r.resourceType() === "image") loadingImages.set(r, requestedUrl(r));
      });
      page.on("requestfinished", (r) => loadingImages.delete(r));
      page.on("requestfailed", (r) => {
        loadingImages.delete(r);
        // 本文の遷移が通信の失敗で終わっても、エラーページに切り替わり、前の文書の通信は打ち切られる
        if (isMainNavigation(r, page) && !responded.has(r)) navigation++;
        const errorText = r.failure()?.errorText ?? "failed";
        const counted = countsAsFailed({
          errorText, resourceType: r.resourceType(), abortedByUs: log.aborted.has(r), responded: responded.has(r),
          startedBeforeNavigation: (startedAt.get(r) ?? navigation) < navigation,
        });
        if (counted) failed.push({ cause: "request_failed", method: r.method(), url: r.url(), resourceType: r.resourceType(), errorText });
      });
      page.on("response", (r) => {
        responded.add(r.request());
        const status = r.status();
        const check = limits.versionCheck;
        const header = check && readingHeaders ? versionHeaderName({ url: r.url(), status, resourceType: r.request().resourceType() }, check.headers) : undefined;
        if (check && header !== undefined) {
          headerReads.push((check.readHeader ?? ((res, name) => res.headerValue(name)))(r, header).then((v) => !matchesVersion(v, check.expected), () => true));
        }
        // 本文の文書のステータスは captureOnce が見る
        if (isMainNavigation(r.request(), page)) {
          if (status < 300 || status >= 400) navigation++;
          return;
        }
        // 999 を超える値は HTTP のステータスとして読めないので記録しない（「注意あり」に入れるのは 599 まで。healthIssues）
        if (status >= 400 && status <= 999) failed.push({ cause: "http_status", method: r.request().method(), url: r.url(), resourceType: r.request().resourceType(), status });
      });
      page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(truncateText(m.text(), TEXT_MAX.console)); });
      let prev: Capture | undefined;
      for (let n = 1; n <= MAX_SHOTS; n++) {
        // 記録するのは、結果に使う最後の 1 回を開いてから撮り終えるまでの通信だけ（開き直しで前の読み込みが打ち切られた分を数えない）
        log.blocked.length = 0;
        failed.length = 0;
        consoleErrors.length = 0;
        const visited = Result.pipe(await tryOnPage(() => captureOnce(page, site, viewport, url, removeCss.value, limits, loadingImages)), Result.andThen((inner) => inner));
        // 読み込みの後にページの JS が別の origin へ移そうとしたページは、止めた遷移の後の画面（エラーの画面）を撮るか、
        // 文書が入れ替わって撮る途中の処理が落ちる。どちらも撮り直さずに「別のドメインへ移動した」にする（spec §5.2-2）
        // origin を持たない URL（ブラウザが落ちた後の about:blank など）では見ない。落ちたことを「移動した」と取り違えないため
        const now = URL.parse(page.url());
        const left = log.leftOrigin.has(page) || (now !== null && now.origin !== "null" && now.origin !== new URL(site.baseUrl).origin);
        // 開いた後のログイン切れの判定の後で、ページの JS がログインのページへ移すこともある。ログインの画面を結果にしないため、
        // 撮っている途中（文書が入れ替わって落ちる）か撮り終えた時点で URL がログインのページなら、ログイン切れにする
        const backToLogin = !left && limits.loginCheck !== undefined && onLoginUrl(page, limits.loginCheck);
        if (Result.isFailure(visited) && !left && !backToLogin) {
          if (visited.error.kind === "images_pending") {
            for (const u of visited.error.urls) failed.push({ cause: "request_failed", method: "GET", url: u, resourceType: "image", errorText: "読み込みが時間内に終わりませんでした" });
          }
          await fail(visited.error);
          continue attempts;
        }
        const raw = Result.isSuccess(visited) ? visited.value : undefined;
        // 別のドメインへの移動を先に見る。移ろうとして止めた後の画面では、ログイン切れの判定も外れるため
        if (left) {
          // 止めた後のページの URL はエラーの画面（chrome-error://）なので、移ろうとした先を残す
          const finalUrl = log.leftOrigin.get(page) ?? page.url();
          return { ...base, kind: "unconfirmed", reason: "off_origin", ...(raw ? { httpStatus: raw.httpStatus } : {}), finalUrl, shots: n - 1, ...records(), ...(await mismatch()) };
        }
        if (raw?.kind === "skipped") {
          return { ...base, kind: "unconfirmed", reason: raw.reason, httpStatus: raw.httpStatus, finalUrl: raw.finalUrl, shots: n - 1, ...records(), ...(await mismatch()) };
        }
        if (backToLogin || raw === undefined) {
          return { ...base, kind: "unconfirmed", reason: "logged_out", ...(raw ? { httpStatus: raw.httpStatus } : {}), finalUrl: page.url(), shots: n - 1, ...records(), ...(await mismatch()) };
        }
        const got = toCapture(raw, site.threshold.maxHeightPx[viewport]);
        // 開き直して確かめないのは、基準画像と同じに写った時点で、揺れる場所があっても「異常なし」と決まるため
        if (baseline && !compare(baseline, got.image, site.threshold).changed) return { ...finish(base, got, n, page.url(), records()), ...(await mismatch()) };
        if (prev) {
          const d = compare(prev.image, got.image, site.threshold);
          if (!d.changed) return { ...finish(base, got, n, page.url(), records()), ...(await mismatch()) };
          if (n === MAX_SHOTS) {
            // 候補を探すスクロールで起きる通信を混ぜないため、記録を先に確定させる
            const rec = { ...records(), ...(await mismatch()) };
            return {
              ...base, kind: "unconfirmed", reason: "unstable", finalUrl: page.url(), image: got.png,
              unstableDiff: encodePng(drawRegions(got.image, d.regions)), shots: n, httpStatus: got.httpStatus, ...rec,
              ...(limits.ignoreCandidates ? { ignoreCandidates: await findIgnoreCandidates(page, removeCss.value, d.regions, limits.candidatesMs) } : {}),
            };
          }
        }
        prev = got;
      }
      throw new Error("unreachable");
    } finally {
      // 試行ごとにページを閉じる（残すと JS が動き続け、その通信が次のページの記録に混ざる）。
      // 上限を外さないのは、close が返らない Chromium の不具合（#388。起動引数で止めている）の上流の修正が一度取り消されており、版を上げたときに
      // 返らなくなっても、締め切りとの競争の外で止めないため
      for (const other of context.pages()) await withTimeout(other.close(), PAGE_CLOSE_LIMIT_MS, "ページを閉じる処理").catch(() => {});
    }
  }
  if (!lastFailure) throw new Error("unreachable");
  return { ...failedShot(base, lastFailure, lastRecords), ...(lastMismatch ? { versionMismatch: true as const } : {}) };
}

export { isCandidateSelector } from "@vg/shared/manifest";

/**
 * 差の出た領域の中心にある要素から、ignore に足す候補のセレクタを作る（spec §5.2-5）。帯の領域（大きさの違い）は要素を指さないので除く。
 * ページの JS が結果を壊せるので、形を確かめ、取れなければ空にする（そのページの結果は変えない）。
 */
async function findIgnoreCandidates(page: Page, removeCss: string, regions: readonly Region[], limitMs: number): Promise<IgnoreCandidate[]> {
  const targets = regions.filter((r) => !r.band).slice(0, MAX_IGNORE_CANDIDATES);
  if (targets.length === 0) return [];
  const points = targets.map((r) => [r.x + r.w / 2, r.y + r.h / 2] as const);
  let found: unknown;
  try {
    found = await withTimeout(page.evaluate(([css, list]) => {
      const style = document.createElement("style");
      style.textContent = css;
      document.head.append(style);
      const selectorOf = (el: Element | null): string | null => {
        const parts: string[] = [];
        for (let e = el; e && e !== document.body && e !== document.documentElement && parts.length < 5; e = e.parentElement) {
          if (e.id) {
            parts.unshift(`#${CSS.escape(e.id)}`);
            break;
          }
          let part = e.localName + [...e.classList].map((c) => `.${CSS.escape(c)}`).join("");
          const siblings = e.parentElement ? [...e.parentElement.children].filter((s) => s.localName === e!.localName) : [];
          if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(e) + 1})`;
          parts.unshift(part);
        }
        const selector = parts.join(" > ");
        // 5 段で打ち切ったセレクタや重複した id は、別の要素にも当たりうる。ignore に書くと想定より多くを隠すので、1 つに決まるものだけを返す
        try {
          return parts.length > 0 && document.querySelectorAll(selector).length === 1 ? selector : null;
        } catch {
          return null;
        }
      };
      const out = list.map(([x, y]) => {
        // 固定のヘッダーに覆われにくいように、点を画面の中央に持ってくる
        window.scrollTo({ left: x - window.innerWidth / 2, top: y - window.innerHeight / 2, behavior: "instant" });
        return selectorOf(document.elementFromPoint(x - window.scrollX, y - window.scrollY));
      });
      style.remove();
      return out;
    }, [removeCss, points] as const), limitMs, "ignore の候補の取得");
  } catch {
    return [];
  }
  if (!Array.isArray(found)) return [];
  const seen = new Set<string>();
  const out: IgnoreCandidate[] = [];
  found.forEach((selector: unknown, i) => {
    if (typeof selector !== "string" || !isCandidateSelector(selector) || seen.has(selector) || i >= targets.length) return;
    seen.add(selector);
    const { x, y, w, h } = targets[i];
    out.push({ selector, region: { x, y, w, h } });
  });
  return out;
}

/**
 * requestfailed を「読み込めなかった」に数えるか（spec §5.4）。自分で止めたものは数えない。ERR_ABORTED は、画像・動画（ページの JS が
 * 差し替えるたびに起きる）、最後の遷移より前に始まったもの（開き直しで打ち切られた前の文書の通信）、応答を受けた後のものを数えない。
 * 応答を受けた後を数えないのは、本文の無い応答（Content-Type も無いもの）が、2xx でも応答の後に ERR_ABORTED になり（Chromium で実測）、
 * 正常な API がそのたびに「注意あり」になるため。4xx/5xx はステータスで記録済み。ヘッダーの後にアプリが本文を打ち切った通信は見逃すが、
 * サーバーは応答できているので、表示の崩れの原因としては弱いと見る。
 */
export function countsAsFailed(e: Readonly<{ errorText: string; resourceType: string; abortedByUs: boolean; responded: boolean; startedBeforeNavigation: boolean }>): boolean {
  if (e.abortedByUs) return false;
  if (e.errorText !== "net::ERR_ABORTED") return true;
  return !(e.resourceType === "image" || e.resourceType === "media" || e.startedBeforeNavigation || e.responded);
}

const isApiCall = (resourceType: string) => resourceType === "fetch" || resourceType === "xhr";

/**
 * ページの通信の記録から、「注意あり」の原因を作る（spec §5.4）。止めた書き込みと WebSocket、読み込めなかった画像・CSS、
 * 画像・CSS・スクリプトの 4xx/5xx、baseUrl と apiOrigins の origin の fetch・XHR の 4xx/5xx と失敗。4xx/5xx は expectedErrors に当たれば除く。
 */
export function healthIssues(net: NetRecord, site: Pick<ShootSite, "baseUrl" | "apiOrigins" | "expectedErrors">): HealthIssue[] {
  const baseOrigin = new URL(site.baseUrl).origin;
  const apiOrigins = new Set([baseOrigin, ...(site.apiOrigins ?? []).map((a) => (typeof a === "string" ? a : a.origin))]);
  const originOf = (url: string) => (URL.canParse(url) ? new URL(url).origin : null);
  const expected = (f: Extract<FailedResource, { cause: "http_status" }>) => {
    if (!URL.canParse(f.url)) return false;
    const u = new URL(f.url);
    return (site.expectedErrors ?? []).some((x) =>
      (x.origin ?? baseOrigin) === u.origin && (x.method === undefined || x.method === f.method) && rulePath(x.path, u.origin) === u.pathname && x.status === f.status);
  };
  const issues: HealthIssue[] = [];
  for (const f of net.failed) {
    const api = isApiCall(f.resourceType) && apiOrigins.has(originOf(f.url) ?? "");
    if (f.cause === "request_failed") {
      if (api || f.resourceType === "image" || f.resourceType === "stylesheet") issues.push(f);
    } else if (f.status <= 599 && (api || ["image", "stylesheet", "script"].includes(f.resourceType)) && !expected(f)) {
      issues.push(f);
    }
  }
  // 止めた書き込みを後ろに置くのは、一覧を 50 件で切ったときに、件数の多くなりがちな止めた通信で API の失敗を押し出さないため
  for (const b of net.blocked) if (b.kind !== "tracker") issues.push({ cause: "blocked", reason: b.kind, method: b.method, url: b.url });
  return issues;
}

function failedShot(base: Pick<Shot, "url" | "viewport">, f: PageFailure, rec: Records): Shot {
  const failed = { ...base, kind: "unconfirmed", shots: 0, ...rec } as const;
  switch (f.kind) {
    case "server_error":
      return { ...failed, reason: "http_error", httpStatus: f.httpStatus, error: `HTTP ${f.httpStatus}` };
    case "page_error":
      return { ...failed, reason: "error", error: f.message, timedOut: f.timedOut };
    case "images_pending":
      return { ...failed, reason: "error", error: `画像の読み込みが時間内に終わりませんでした（${f.urls.length} 件）`, timedOut: true };
    default:
      return assertNever(f);
  }
}

function finish(base: Pick<Shot, "url" | "viewport">, got: Capture, shots: number, finalUrl: string, rec: Records): Shot {
  const taken = { ...base, httpStatus: got.httpStatus, finalUrl, image: got.png, shots, ...rec };
  return got.cut === "none" ? { ...taken, kind: "ok" } : { ...taken, kind: "unconfirmed", reason: got.cut };
}

/** 1 ページずつ、全ての画面幅を同時に撮る。ページの間は 1 秒待つ。baselineOf は基準画像の PNG を返す（無ければ undefined）。 */
export async function shootAll(
  contexts: Map<Viewport, { context: BrowserContext; log: NetLog }>,
  site: ShootSite,
  urls: string[],
  baselineOf: (url: string, viewport: Viewport) => Promise<Buffer | undefined>,
  onShot: (shot: Shot, baselinePng: Buffer | undefined) => Promise<void>,
): Promise<void> {
  for (const [i, url] of urls.entries()) {
    if (i > 0) await sleep(1000);
    const shots = await Promise.all(site.viewports.map(async (viewport) => {
      const c = contexts.get(viewport)!;
      const png = await baselineOf(url, viewport);
      // 読めない基準画像は無いものとして撮る。judgeShot も同じく「新しいページ」にする
      return { shot: await shootPage(c.context, c.log, site, viewport, url, png && tryDecode(png)), png };
    }));
    for (const { shot, png } of shots) await onShot(shot, png);
  }
}

// ---- v1 の撮影ジョブ（計画 2.1-4。入力は config.json、出力は自分の実行名のフォルダ。Firestore には触れない）

export const TASK_TIMEOUT_MS = 3 * 60 * 60_000;
export const TASK_MARGIN_MS = 10 * 60_000;

/** task の締め切り（epoch ms）。task が始まってからの時間（プロセスの経過時間）で数える。timeout は Job の定義（infra/run.tf）と同じ値。 */
export const taskDeadline = (nowMs: number, uptimeMs: number): number => nowMs - uptimeMs + TASK_TIMEOUT_MS - TASK_MARGIN_MS;
const REQUEST_LOG_MAX_BYTES = 5 * 1024 * 1024;

const LOGIN_GONE_WAIT_MS = 200;

/** ブラウザが落ちたら例外にする。Playwright 1.64.1 では、newPage の最中にブラウザが落ちると newPage が返らない（shootPage と同じ） */
async function whileConnected<T>(browser: Browser, work: Promise<T>): Promise<T> {
  const gone = Promise.withResolvers<undefined>();
  const onGone = () => gone.resolve(undefined);
  browser.once("disconnected", onGone);
  try {
    const done = await Promise.race([work.then((value) => ({ value })), gone.promise]);
    // ブラウザが閉じかけていると、ページの操作の失敗が切断の知らせより先に届き、ログインの失敗に見える。知らせを少しだけ待ってから決める
    if (done) await Promise.race([gone.promise, sleep(LOGIN_GONE_WAIT_MS)]);
    if (!done || !browser.isConnected()) throw new Error("ログイン中にブラウザが落ちました");
    return done.value;
  } finally {
    browser.off("disconnected", onGone);
  }
}

/** 撮る単位。login はロールのとき（画面幅は 1 つずつ） */
type Unit = Readonly<{ role: string; viewports: readonly Viewport[]; login?: Role }>;
type RoleFailure = "login_failed" | "pin_mismatch";
/** ロールごとの状態。failed が付いたら、そのロールの残りを全てその理由の「確認できなかった」にする */
type RoleState = { credentials?: Credentials; failed?: RoleFailure; loggedOutInRow: number };
const MAX_LOGGED_OUT_IN_ROW = 3;

export type JobLog = (event: string, fields?: Readonly<Record<string, unknown>>) => void;

export type CaptureJobArgs = Readonly<{
  runId: string;
  slot: string;
  execution: string;
  imageDigest: string | undefined;
  config: Uint8Array;
  /** 出力フォルダ（captureOutDir）を受けて、そこに書く Sink を返す。 */
  openSink: (outDir: string) => Sink;
  /** この時刻（epoch ms）を過ぎたら、撮っていない URL を timeout にして閉じる。 */
  deadline: number;
  /** 出力先への 1 回の書き込み（Sink.put）にかかりうる最長の時間。締め切りのこれだけ前からは画像を書かない（GCS が詰まっても余白にはみ出さないため）。 */
  writeLimitMs: number;
  log: JobLog;
  /** ログインと Basic 認証のシークレットを読む口。読む設定が無ければ使わない */
  secrets?: SecretSource;
  /** ログインの手順の時間切れ。テストで短くする */
  loginTimeouts?: LoginTimeouts;
  fetcher?: Fetcher;
  launchBrowser?: () => Promise<Browser>;
  limits?: Partial<ShootLimits>;
  requestLogMaxBytes?: number;
  listsMaxBytes?: number;
  /** リリース前チェックの「後」の版の待ち合わせ。テストで短くする */
  versionWait?: Partial<VersionWait>;
  /** サイトへの最初の要求の前に、baseUrl につながるのを待つ口。つながらなければ false。固定の IP から出すサイトだけが渡す */
  egressWait?: (url: string) => Promise<boolean>;
  /** 撮ってよい origin。固定の IP から出す枠だけが渡す */
  egressOrigins?: readonly string[];
}>;

/** 撮らずに終える理由。manifest を書かないので、そのシャードは「撮影ジョブの失敗」になる。 */
export type CaptureRefusal = Readonly<{
  kind: "invalid_config" | "run_mismatch" | "slot_mismatch" | "digest_mismatch" | "fixed_time_mismatch" | "unknown_env" | "unsupported" | "basic_auth_failed" | "egress_origin_mismatch";
  message: string;
}>;

export const ID = /^[A-Za-z0-9-]{1,100}$/;

function checkInput(a: CaptureJobArgs, input: CaptureInput): CaptureRefusal | undefined {
  const refuse = (kind: CaptureRefusal["kind"], message: string): CaptureRefusal => ({ kind, message });
  // パスの組み立てに使うので、/ や .. を含む値を通さない
  if (!ID.test(a.runId) || !ID.test(a.execution)) return refuse("run_mismatch", "runId か実行名が不正です");
  if (input.runId !== a.runId) return refuse("run_mismatch", "config.json の runId が引数と違います");
  if (input.site.slot !== a.slot) return refuse("slot_mismatch", "config.json のサイトの枠がこのジョブの枠と違います");
  if (a.imageDigest === undefined || input.imageDigest !== a.imageDigest) return refuse("digest_mismatch", "VG_IMAGE_DIGEST が config.json の imageDigest と違います");
  if (Date.parse(input.fixedTime) !== Date.parse(FIXED_TIME)) return refuse("fixed_time_mismatch", "config.json の fixedTime が撮影の固定の日時と違います");
  const env = input.site.environments[input.env];
  if (!env) return refuse("unknown_env", `サイトに ${input.env} の環境がありません`);
  if (isRelease(input.kind) && env.versionUrl === undefined) return refuse("unsupported", "versionUrl の無い環境ではリリース前チェックを撮れません");
  return undefined;
}

function unconfirmedReason(shot: Shot): CaptureUnconfirmedReason | undefined {
  if (shot.kind === "ok") return undefined;
  switch (shot.reason) {
    case "unstable":
    case "too_tall":
    case "too_large":
    case "off_origin":
    case "logged_out":
      return shot.reason;
    case "http_error": {
      const status = shot.httpStatus ?? 0;
      // 600 以上の独自のステータスは 4xx・5xx ではないので、開けなかったページとして扱う
      return status === 403 ? "denied" : status >= 400 && status <= 499 ? "http_4xx" : status >= 500 && status <= 599 ? "http_5xx" : "page_error";
    }
    case "error":
      return shot.timedOut ? "timeout" : "page_error";
    default:
      return assertNever(shot);
  }
}

const cleanFailed = (f: FailedResource): FailedResource => ({
  ...f,
  method: truncateText(f.method, TEXT_MAX.method),
  url: listUrl(f.url),
  resourceType: truncateText(f.resourceType, TEXT_MAX.resourceType),
  ...(f.cause === "request_failed" ? { errorText: truncateText(f.errorText, TEXT_MAX.errorText) } : {}),
});
const cleanIssue = (i: HealthIssue): HealthIssue =>
  i.cause === "blocked" ? { ...i, method: truncateText(i.method, TEXT_MAX.method), url: listUrl(i.url) } : cleanFailed(i);

type PageLists = { [K in (typeof LIST_KEYS)[number]]: readonly ManifestPage[K]["items"][number][] } & { consoleTotal: number };

/** 一覧を LIST_KEYS の順に、残りの予算（manifest の全ページの合計）から切る（spec §5.2-6）。 */
function capPage(lists: PageLists, budget: { remaining: number }): Pick<ManifestPage, (typeof LIST_KEYS)[number]> {
  const out: Partial<Pick<ManifestPage, (typeof LIST_KEYS)[number]>> = {};
  for (const key of LIST_KEYS) {
    const { capped, bytes } = capList<unknown>(lists[key], budget.remaining);
    budget.remaining -= bytes;
    (out as Record<string, unknown>)[key] = key === "console" ? { ...capped, total: Math.max(capped.total, lists.consoleTotal) } : capped;
  }
  return out as Pick<ManifestPage, (typeof LIST_KEYS)[number]>;
}

const EMPTY_LISTS: PageLists = { healthIssues: [], blockedRequests: [], failedResources: [], console: [], ignoreCandidates: [], consoleTotal: 0 };

function pageLists(shot: Shot, site: ShootSite): PageLists {
  const net = shot.net ?? { failed: [], blocked: [] };
  return {
    healthIssues: healthIssues(net, site).map(cleanIssue),
    blockedRequests: net.blocked.map((b) => ({ reason: b.kind, method: truncateText(b.method, TEXT_MAX.method), url: listUrl(b.url) })),
    failedResources: net.failed.map(cleanFailed),
    console: shot.consoleErrors.items.map((c) => truncateText(c, TEXT_MAX.console)),
    consoleTotal: shot.consoleErrors.total,
    ignoreCandidates: (shot.ignoreCandidates ?? []).map((c) => ({ selector: truncateText(c.selector, TEXT_MAX.selector), region: c.region })),
  };
}

/** 通信の一覧（requests.ndjson）を、上限のバイト数まで溜める。超えた行からは書かない（spec §6・計画 3.2）。 */
function requestLog(maxBytes: number, log: JobLog) {
  const lines: string[] = [];
  let bytes = 0;
  let truncated = false;
  return {
    add(entry: RequestLogEntry) {
      if (truncated) return;
      const line = `${JSON.stringify(entry)}\n`;
      const size = Buffer.byteLength(line);
      if (bytes + size > maxBytes) {
        truncated = true;
        log("request_log_truncated", { maxBytes });
        return;
      }
      lines.push(line);
      bytes += size;
    },
    text: () => lines.join(""),
  };
}

type Deadline = Readonly<{ kind: "deadline" }>;
const untilDeadline = (deadline: number) => {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<Deadline>((resolve) => { timer = setTimeout(() => resolve({ kind: "deadline" }), Math.max(0, deadline - Date.now())); });
  return { promise, cancel: () => clearTimeout(timer) };
};

// ---- リリース前チェックの版の確認（spec §5.1、計画 2.1-4・2.3）。更新前後チェックは版を確かめない（#70）

const isRelease = (kind: CaptureInput["kind"]): kind is "release-before" | "release-after" => kind === "release-before" || kind === "release-after";

export type VersionWait = Readonly<{ intervalMs: number; holdMs: number; timeoutMs: number }>;
const VERSION_WAIT: VersionWait = { intervalMs: 5_000, holdMs: 30_000, timeoutMs: 10 * 60_000 };
const HEADER_WAIT_MS = 10_000;

/** versionUrl を 1 回読んだ値。recorded は manifest に入れる形（40 桁の版か、前後の空白を除いて切った値）、取得の失敗ならどちらも無い */
// failure は取得の失敗の種類（ログで原因を追うため。本文は持たない）
type VersionRead = Readonly<{ version?: string; recorded?: string; failure?: VersionFailure }>;

async function readVersion(url: string, fetcher: Fetcher): Promise<VersionRead> {
  const got = await fetchVersion(url, fetcher);
  if (Result.isFailure(got)) return { failure: got.error };
  const version = releaseVersion(got.value);
  return version === undefined ? { recorded: truncateText(got.value.trim(), TEXT_MAX.version) } : { version, recorded: version };
}

/**
 * releaseId が続けて返るまで待つ。最初の一致から holdMs たった読み取りでも一致すれば成功。1 回でも違えば数え直す。
 * 回数で数えないのは、読み取りにかかる時間で間隔が延びても、一致が続いた時間を spec の 30 秒にそろえるため。
 * 失敗は最後に読んだ、一致しなかった値（一致が続く途中で上限に達したときに、入力した版を「STG が返した版」として出さないため）
 */
async function waitForRelease(url: string, fetcher: Fetcher, releaseId: string, wait: VersionWait): Result.ResultAsync<void, VersionRead> {
  const start = Date.now();
  let since: number | undefined;
  let lastOther: VersionRead | undefined;
  for (;;) {
    const at = Date.now();
    const read = await readVersion(url, fetcher);
    if (read.version === releaseId) {
      since ??= at;
      if (at - since >= wait.holdMs) return Result.succeed();
    } else {
      since = undefined;
      lastOther = read;
    }
    if (Date.now() - start >= wait.timeoutMs) return Result.fail(lastOther ?? read);
    await sleep(wait.intervalMs);
  }
}

/** 版のヘッダーを確かめる origin と名前。baseUrl の origin と、apiOrigins のうち versionHeader を書いたもの */
export function versionHeaders(env: EnvironmentConfig): ReadonlyMap<string, string> {
  const headers = new Map<string, string>();
  if (env.versionHeader !== undefined) headers.set(new URL(env.baseUrl).origin, env.versionHeader);
  for (const o of env.apiOrigins) if (typeof o !== "string" && o.versionHeader !== undefined) headers.set(o.origin, o.versionHeader);
  return headers;
}

/**
 * 撮影ジョブの 1 つの task（1 シャード）。入力を受け付けないときは失敗を返し、何も書かない。撮らずに終える版の確認の拒否は manifest.json だけを書く。撮ったときは画像・requests.ndjson・manifest.json の順に書く。
 * ブラウザが落ちたとき、manifest が契約に合わないとき、requests.ndjson・manifest.json を書けないときは例外を投げる（manifest を書かないので、そのシャードは「撮影ジョブの失敗」になる）。
 * ただし manifest.json の書き込みが時間の上限で打ち切られたときは、裏で続いた書き込みが後から成功すると manifest は残り、そのシャードは取り込まれる。
 */
export async function runCaptureJob(a: CaptureJobArgs): Result.ResultAsync<Manifest["status"], CaptureRefusal> {
  const parsed = parseCaptureInput(a.config);
  if (Result.isFailure(parsed)) return Result.fail({ kind: "invalid_config", message: parsed.error.message });
  const input = parsed.value;
  const refusal = checkInput(a, input);
  if (refusal) return Result.fail(refusal);

  const { environments, ...rest } = input.site;
  const env = environments[input.env]!;
  const site: ShootSite = { ...rest, baseUrl: env.baseUrl, apiOrigins: env.apiOrigins, expectedErrors: env.expectedErrors };
  const { origin } = new URL(env.baseUrl);
  // 固定の IP の許可を、デプロイ担当が確かめていない宛先に使わない
  if (a.egressOrigins && !a.egressOrigins.includes(origin)) {
    return Result.fail({ kind: "egress_origin_mismatch", message: "固定の IP から撮ってよい origin に、baseUrl の origin がありません（static_egress_slots）" });
  }
  if (a.egressWait && !(await a.egressWait(site.baseUrl))) a.log("egress_wait_timeout", { severity: "WARNING", target: "site" });
  // 読めなければ撮らずに撮影ジョブの失敗にする。全ページが 401 で写った結果を作らず、失敗のアラートで気づくため（spec §6）
  let credentials: Credentials | undefined;
  if (env.basicAuthSecret !== undefined) {
    const name = env.basicAuthSecret;
    const read = a.secrets ? await a.secrets.read(name, [origin], isProdBasicSecret(name) ? undefined : credentialUseHash(input.site, input.env)) : Result.fail({ kind: "unreadable" as const, name });
    if (Result.isFailure(read)) {
      a.log("basic_auth_failed", { severity: "ERROR", secret: name, kind: read.error.kind, ...("code" in read.error ? { code: read.error.code } : {}) });
      return Result.fail({ kind: "basic_auth_failed", message: `Basic 認証のシークレット ${name} を使えません（${read.error.kind}）` });
    }
    credentials = read.value;
  }
  const sink = a.openSink(captureOutDir(a.slot, input.site.id, a.runId, a.execution, input.env));
  const head = { runId: input.runId, shardId: shardId(input.site.id, input.env), imageDigest: input.imageDigest };
  const writeManifest = async (m: Manifest) => {
    const encoded = encodeManifest(m);
    if (Result.isFailure(encoded)) throw new Error(`manifest.json が契約に合いません: ${encoded.error.issues.join(" / ")}`);
    await sink.put("manifest.json", encoded.value, "application/json");
  };

  const fetcher = credentials ? withBasicAuth(a.fetcher ?? fetch, new URL(site.baseUrl).origin, credentials) : a.fetcher ?? fetch;
  // 値が通らない（パスワードの期限切れなど）と、全ページが 401 で写るか、サイトマップの失敗に見える。サイトの種類によらず、
  // サイトマップの取得より前に 1 回だけ確かめて撮影ジョブの失敗にする（spec §6）。それ以外の応答は止めず、ページごとの結果に残す
  if (credentials && (await rejectsBasicAuth(site.baseUrl, fetcher))) {
    a.log("basic_auth_failed", { severity: "ERROR", secret: env.basicAuthSecret, kind: "rejected" });
    return Result.fail({ kind: "basic_auth_failed", message: `Basic 認証のシークレット ${env.basicAuthSecret} の値が通りません（401）` });
  }

  const versionUrl = isRelease(input.kind) && env.versionUrl !== undefined ? new URL(env.versionUrl, site.baseUrl).href : undefined;
  let expected: string | undefined;
  if (versionUrl !== undefined && input.kind === "release-before") {
    const read = await readVersion(versionUrl, fetcher);
    if (read.version === undefined) {
      a.log("version_prereject", { error: "bad_version", ...read.failure });
      await writeManifest({ ...head, status: "prereject", error: "bad_version" });
      return Result.succeed("prereject");
    }
    expected = read.version;
  } else if (versionUrl !== undefined && input.releaseId !== undefined) {
    const waited = await waitForRelease(versionUrl, fetcher, input.releaseId, { ...VERSION_WAIT, ...a.versionWait });
    if (Result.isFailure(waited)) {
      a.log("version_prereject", { error: "version_mismatch", ...waited.error.failure });
      const observed = waited.error.recorded;
      await writeManifest({ ...head, status: "prereject", error: "version_mismatch", ...(observed === undefined ? {} : { observedVersion: observed }) });
      return Result.succeed("prereject");
    }
    expected = input.releaseId;
  }
  const headers = versionHeaders(env);
  const versionCheck: VersionCheck | undefined =
    expected !== undefined && headers.size > 0 ? { headers, expected, waitMs: HEADER_WAIT_MS } : undefined;
  const collected = await collectUrls(site, new Set(input.baselineUrls), fetcher, V1_COLLECT);
  if (Result.isFailure(collected)) {
    const f = collected.error;
    a.log("sitemap_failed", { kind: f.kind, url: listUrl(f.url), ...(f.kind === "http_status" ? { status: f.status, ...(f.location === undefined ? {} : { location: listUrl(f.location) }) } : {}) });
    await writeManifest(f.kind === "too_many_urls"
      ? { ...head, status: "sitemap_failed", error: "too_many_urls", urlCount: f.count }
      : { ...head, status: "sitemap_failed", error: sitemapErrorOf(f, site.baseUrl) });
    return Result.succeed("sitemap_failed");
  }
  const urls = collected.value;

  const requests = requestLog(a.requestLogMaxBytes ?? REQUEST_LOG_MAX_BYTES, a.log);
  const budget = { remaining: a.listsMaxBytes ?? MANIFEST_LISTS_MAX_BYTES };
  const pages: ManifestPage[] = [];
  const addPage = (url: string, role: string, viewport: Viewport, fields: Partial<ManifestPage>, lists: PageLists) =>
    pages.push({ url, role, viewport, ...fields, ...capPage(lists, budget) });
  // 撮る単位。ログインの無いサイトは 1 ページを全ての画面幅で同時に撮る。ロールは画面幅も順に撮る（同じアカウントで同時にログインすると、
  // 後からのログインで前のセッションを切る業務システムがあるため。spec §4）
  const units: Unit[] = site.roles.length === 0
    ? [{ role: ANON_ROLE, viewports: site.viewports }]
    : site.roles.flatMap((login) => site.viewports.map((v) => ({ role: login.id, viewports: [v], login })));
  const markUnit = (unit: Unit, from: number, unconfirmedReason: "timeout" | RoleFailure) => {
    for (const url of urls.selected.slice(from)) for (const v of unit.viewports) addPage(url, unit.role, v, { unconfirmedReason }, EMPTY_LISTS);
  };
  // 締め切りで timeout にしたページを 1 つ以上持つ URL
  const timedOutUrls = new Set<string>();
  const deadlineFrom = (k: number, from: number) => {
    for (const [j, unit] of units.entries()) {
      if (j < k) continue;
      const failed = roles.get(unit.role)?.failed;
      if (!failed) for (const url of urls.selected.slice(j === k ? from : 0)) timedOutUrls.add(url);
      markUnit(unit, j === k ? from : 0, failed ?? "timeout");
    }
  };
  // 締め切りの、書き込み 1 回の最長の時間だけ前からは画像を書かない。余白の 10 分は requests.ndjson と manifest.json の書き込みに残す
  const tooLateToWrite = () => Date.now() >= a.deadline - a.writeLimitMs;
  const roles = new Map<string, RoleState>();
  const roleState = async (login: Role): Promise<RoleState> => {
    const known = roles.get(login.id);
    if (known) return known;
    const origins = [site.baseUrl, login.login.url, login.login.postUrl ?? login.login.url].map((u) => new URL(u, site.baseUrl).origin);
    const name = secretName(login.secret, input.env);
    const read = a.secrets ? await a.secrets.read(name, origins, credentialUseHash(input.site, input.env)) : Result.fail({ kind: "unreadable" as const, name });
    if (Result.isFailure(read)) a.log("login_failed", { severity: "ERROR", role: login.id, kind: read.error.kind, ...("code" in read.error ? { code: read.error.code } : {}) });
    const state: RoleState = Result.isSuccess(read) ? { credentials: read.value, loggedOutInRow: 0 } : { failed: read.error.kind === "pin_mismatch" ? "pin_mismatch" : "login_failed", loggedOutInRow: 0 };
    roles.set(login.id, state);
    return state;
  };

  let started = 0;
  let finished = 0;
  const browser = await (a.launchBrowser ?? launch)();
  try {
    started = performance.now();
    units: for (const [k, unit] of units.entries()) {
      // 書き込みに間に合わない時刻から、本番へのログインを送らない。ログインの無い単位は、書き込みの要らない結果（404 など）を残せるので撮る。
      // 失敗の分かっているロールは、締め切りより先にその理由にする（3 日続いたときのアラートから漏らさないため）
      // まだ読んでいないロールのシークレットは、締め切りを確かめてから読む（読む時間で書き込みの余白を削らないため）
      if (unit.login && !roles.has(unit.role) && tooLateToWrite()) {
        deadlineFrom(k, 0);
        break;
      }
      const state = unit.login ? await roleState(unit.login) : undefined;
      if (state?.failed) {
        markUnit(unit, 0, state.failed);
        continue;
      }
      if (unit.login && tooLateToWrite()) {
        deadlineFrom(k, 0);
        break;
      }
      // 画面幅をまたいで数えないのは、別の画面幅の先頭のページが、前の画面幅の末尾と続けて数えられて打ち切られないため
      if (state) state.loggedOutInRow = 0;
      const opened = new Map<Viewport, Awaited<ReturnType<typeof newContext>>>();
      try {
        for (const v of unit.viewports) opened.set(v, await newContext(browser, site, v, { onRequest: requests.add, ...(credentials ? { httpCredentials: credentials } : {}) }));
        const signIn = async (v: Viewport): Promise<boolean> => {
          if (!unit.login || !state?.credentials) return true;
          const failed = await whileConnected(browser, logIn(opened.get(v)!.context, opened.get(v)!.gate, site.baseUrl, unit.login, v, state.credentials, a.loginTimeouts));
          if (failed === undefined) return true;
          a.log("login_failed", { severity: "ERROR", role: unit.role, viewport: v, kind: failed });
          // 失敗を繰り返すと撮影用アカウントがロックされるので、そのロールは他の画面幅でも試さない（spec §5.2-2）
          state.failed = "login_failed";
          return false;
        };
        const shoot = async (v: Viewport, url: string): Promise<Shot | "login_failed" | "deadline"> => {
          const c = opened.get(v)!;
          const loginCheck = unit.login && { url: new URL(unit.login.login.url, site.baseUrl).href, success: successSelector(unit.login, v), password: unit.login.login.password };
          const options = { ...a.limits, ignoreCandidates: true, ...(loginCheck ? { loginCheck } : {}), ...(versionCheck ? { versionCheck } : {}) };
          const first = await shootPage(c.context, c.log, site, v, url, undefined, options);
          if (!state || first.kind !== "unconfirmed" || first.reason !== "logged_out") {
            if (state) state.loggedOutInRow = 0;
            return first;
          }
          // 書き込みに間に合わない時刻からは、本番へログインし直さない。撮れなかったのは締め切りのためなので、このページはタイムアウトにする
          if (tooLateToWrite()) return "deadline";
          // セッションが生きたままログインのページを開くと、ログイン済みの利用者を追い出す業務システム（Devise・Laravel など）では
          // フォームが出ずにログインの失敗になる。ナビを持たないページで、セッションが有効でもログインし直すことがあるため
          await c.context.clearCookies().catch(() => {});
          if (!(await signIn(v))) return "login_failed";
          const again = await shootPage(c.context, c.log, site, v, url, undefined, options);
          if (again.kind === "unconfirmed" && again.reason === "logged_out") {
            // ナビを持たないページが多いと、ページごとに本番へログインの送信を繰り返すので、続いたら打ち切る
            if (++state.loggedOutInRow >= MAX_LOGGED_OUT_IN_ROW) state.failed = "login_failed";
          } else {
            state.loggedOutInRow = 0;
          }
          return again;
        };
        // 最初のログインを締め切りと競わせないのは、締め切りの writeLimitMs 前までに始めるので、締め切りをはみ出すのは
        // ログインの手順の上限（LOGIN_TIMEOUTS の時間切れで約 330 秒と、ページを閉じる上限の 10 秒）− writeLimitMs（240 秒）までで、単位の終わりにコンテキストを閉じる上限（10 秒）を足しても、その後の requests.ndjson と
        // manifest.json の書き込み（それぞれ最長 writeLimitMs）と合わせても、締め切りの後の余白（TASK_MARGIN_MS）に収まるため。
        // ログインの時間切れを延ばすときは、この見積もりも直す
        if (!(await Promise.all(unit.viewports.map(signIn))).every(Boolean)) {
          markUnit(unit, 0, "login_failed");
          continue;
        }
        for (const [i, url] of urls.selected.entries()) {
          if (k > 0 || i > 0) await sleep(1000);
          const limit = untilDeadline(a.deadline);
          const work = Promise.all(unit.viewports.map(async (v) => ({ v, shot: await shoot(v, url) })));
          // 締め切りに負けた撮影は待たずにブラウザを閉じるので、その後に投げる例外は捨てる
          work.catch(() => {});
          const done = await Promise.race([work, limit.promise]).finally(limit.cancel);
          if ("kind" in done) {
            deadlineFrom(k, i);
            break units;
          }
          let skippedImage = false;
          for (const { v, shot } of done) {
            if (shot === "login_failed") {
              addPage(url, unit.role, v, { unconfirmedReason: "login_failed" }, EMPTY_LISTS);
              continue;
            }
            if (shot === "deadline") {
              timedOutUrls.add(url);
              addPage(url, unit.role, v, { unconfirmedReason: "timeout" }, EMPTY_LISTS);
              continue;
            }
            // 版の混ざったページは、写った理由にかかわらず判定に使わない（spec §5.1）
            let reason = shot.versionMismatch === true ? "version_changed" : unconfirmedReason(shot);
            let error = shot.error;
            // 書き込みの要らない結果（404・off_origin など）は、締め切りの近くでも撮れた結果として残す
            if (pageHasImage(reason) && "image" in shot && (skippedImage ||= tooLateToWrite())) {
              timedOutUrls.add(url);
              addPage(url, unit.role, v, { unconfirmedReason: "timeout" }, EMPTY_LISTS);
              continue;
            }
            if (pageHasImage(reason) && "image" in shot) {
              // 1 枚の書き込みの失敗でシャード全体を「撮影ジョブの失敗」にせず、そのページだけを画像の無い page_error にする
              const put = await sink.put(captureImagePath("", { pageKey: pageKey(url), role: unit.role, viewport: v }), shot.image, "image/png")
                .then(() => undefined, (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0]);
              if (put !== undefined) {
                reason = "page_error";
                error = `画像を書けませんでした: ${put}`;
              }
            }
            if (error !== undefined && (reason === "timeout" || reason === "page_error")) a.log("page_failed", { url: listUrl(url), role: unit.role, viewport: v, reason, error });
            addPage(url, unit.role, v, {
              ...(shot.httpStatus !== undefined && shot.httpStatus >= 100 && shot.httpStatus <= 999 ? { httpStatus: shot.httpStatus } : {}),
              ...(reason ? { unconfirmedReason: reason } : {}),
              ...(error !== undefined ? { error: truncateText(error, TEXT_MAX.pageError) } : {}),
            // 版の混ざったページの ignore の候補は、旧版と新版の違いを指しうる。ignore に書くと本物の変化が写らなくなるので出さない
            }, shot.versionMismatch === true ? { ...pageLists(shot, site), ignoreCandidates: [] } : pageLists(shot, site));
          }
          if (skippedImage || tooLateToWrite()) {
            deadlineFrom(k, i + 1);
            break units;
          }
          if (state?.failed) {
            markUnit(unit, i + 1, state.failed);
            continue units;
          }
        }
      } finally {
        // 上限を外さないのは、版を上げたときに返らなくなっても、締め切りとの競争の外で task の timeout まで止めないため。返らなくても最後の browser.close で片付く
        for (const c of opened.values()) await withTimeout(c.context.close(), PAGE_CLOSE_LIMIT_MS, "コンテキストを閉じる処理").catch(() => {});
      }
    }
    finished = performance.now();
  } finally {
    await browser.close().catch(() => {});
  }
  const shootSeconds = (finished - started) / 1000;
  if (timedOutUrls.size > 0) a.log("task_deadline", { timedOutUrls: timedOutUrls.size });

  // 閉じる直前の版の読み取りを書き込みと並べるのは、読み取りの上限を書き込みの上限に重ね、締め切りの後の余白の見積もりを変えないため
  const [, atClose] = await Promise.all([
    sink.put("requests.ndjson", requests.text(), "application/x-ndjson"),
    versionUrl === undefined ? undefined : readVersion(versionUrl, fetcher),
  ]);
  const shot = {
    ...head, urls: urls.all, urlCount: urls.all.length, offOriginUrlCount: urls.offOriginCount,
    skippedUrlCount: urls.skippedCount, shootSeconds, pages, ...(input.kind === "release-before" && expected !== undefined ? { stgVersionBefore: expected } : {}),
  };
  if (atClose !== undefined && atClose.version !== expected) {
    a.log("version_changed", { versionAtClose: atClose.version ?? "unreadable", ...atClose.failure });
    await writeManifest({ ...shot, status: "version_changed", ...(atClose.recorded === undefined ? {} : { versionAtClose: atClose.recorded }) });
    return Result.succeed("version_changed");
  }
  await writeManifest({ ...shot, status: "ok" });
  return Result.succeed("ok");
}
