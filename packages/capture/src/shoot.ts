import { setTimeout as sleep } from "node:timers/promises";
import { Result } from "@praha/byethrow";
import { errors, type BrowserContext, type Page, type Request as PwRequest } from "playwright";
import { assertNever } from "@vg/shared/assert-never";
import { FIXED_TIME, type Blocked, type NetLog, type ShootSite } from "./browser.ts";
import { MAX_PIXELS, MAX_SHOTS, MAX_WIDTH_FACTOR, VIEWPORTS, type Viewport } from "@vg/shared/config";
import { compare, decodePng, drawRegions, encodePng, type Image, type Region } from "@vg/shared/diff";
import type { FailedResource, HealthIssue, IgnoreCandidate } from "./contract-draft.ts";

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
const LIST_LIMIT = 50;
const MAX_IGNORE_CANDIDATES = 50;
const SELECTOR_MAX_CHARS = 1_024;

/** ページの JS に止められうる処理の、Node 側の期限。テストで短くする。 */
export type ShootLimits = Readonly<{ settleMs: number; measureMs: number; candidatesMs: number }>;
const DEFAULT_LIMITS: ShootLimits = { settleMs: 5 * 60_000, measureMs: 10_000, candidatesMs: 10_000 };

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
  /** error が Playwright の TimeoutError（ページの読み込みか、settle・測定の期限）によるものか。 */
  timedOut?: boolean;
  blocked: Capped<Blocked>;
  failedResources: Capped<string>;
  consoleErrors: Capped<string>;
  net?: NetRecord;
  ignoreCandidates?: readonly IgnoreCandidate[];
}>;

/** 1 ページを 1 つの画面幅で撮った結果。image は、撮れた最後の 1 枚（PNG）。unstableDiff は、直前の 1 枚との差の赤枠を描いたもの（PNG）。 */
export type Shot = ShotRecord & (
  | Readonly<{ kind: "ok"; image: Buffer }>
  | Readonly<{ kind: "unconfirmed"; reason: "unstable"; image: Buffer; unstableDiff: Buffer }>
  | Readonly<{ kind: "unconfirmed"; reason: "too_tall" | "too_large"; image: Buffer }>
  | Readonly<{ kind: "unconfirmed"; reason: "http_error" | "off_origin" | "error" }>
);
export type UnconfirmedReason = Extract<Shot, { kind: "unconfirmed" }>["reason"];

function cap<T>(items: T[]): Capped<T> {
  return { total: items.length, items: items.slice(0, LIST_LIMIT) };
}

/** 再試行してよい、そのページだけの失敗（poc.md 3.2-7 の「ページの失敗」と 5xx）。 */
type PageFailure = Readonly<{ kind: "server_error"; httpStatus: number }> | Readonly<{ kind: "page_error"; message: string; timedOut: boolean }>;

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

/** 最下部まで画面の高さずつ送って遅延読み込みを発火させ、先頭に戻してフォントと画像を待つ。 */
async function settle(page: Page, maxHeight: number, limitMs: number): Promise<void> {
  // 中の待ちはページの setTimeout を使うので、ページの JS が差し替えると返らない。Node 側の期限で打ち切る
  await withTimeout(page.evaluate(async ([limit, waitMs, pauseMs, stepMaxMs]) => {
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
  }, [maxHeight, IMAGE_WAIT_MS, SCROLL_PAUSE_MS, SCROLL_STEP_MAX_MS] as const), limitMs, "スクロールと読み込みの待ち");
}

type Raw = Readonly<{ kind: "captured"; png: Buffer; clip: { w: number; h: number }; after: { w: number; h: number }; httpStatus: number }>;
/** 撮らずに、そのページの結果を決める。 */
type Skipped = Readonly<{ kind: "skipped"; reason: "http_error" | "off_origin"; httpStatus: number; finalUrl: string }>;
type Capture = { image: Image; png: Buffer; cut: "none" | "too_tall" | "too_large"; httpStatus: number };

/** ここから出た例外はページの失敗になる。撮った画像の処理は、誤りがあれば run を止めるように、ここに入れない。 */
async function captureOnce(page: Page, site: ShootSite, viewport: Viewport, url: string, removeCss: string, limits: ShootLimits): Result.ResultAsync<Raw | Skipped, PageFailure> {
  // 前の文書の中で評価されるので、ページの JS に止められうる
  if (site.fixedClock) await withTimeout(page.clock.setSystemTime(FIXED_TIME), limits.measureMs, "時計の巻き戻し");
  const res = await page.goto(url, { waitUntil: "load", timeout: PAGE_TIMEOUT_MS });
  const status = res?.status() ?? 0;
  const finalUrl = page.url();
  if (new URL(finalUrl).origin !== new URL(site.baseUrl).origin) return Result.succeed({ kind: "skipped", reason: "off_origin", httpStatus: status, finalUrl });
  if (status >= 500) return Result.fail({ kind: "server_error", httpStatus: status });
  if (status >= 400) return Result.succeed({ kind: "skipped", reason: "http_error", httpStatus: status, finalUrl });

  const maxH = site.threshold.maxHeightPx[viewport];
  const vw = VIEWPORTS[viewport].width;
  await settle(page, maxH, limits.settleMs);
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
  context: BrowserContext, log: NetLog, site: ShootSite, viewport: Viewport, url: string, baseline?: Image, limits: Partial<ShootLimits> = {},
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
    const shot = await Promise.race([shootWithRetries(context, log, site, viewport, url, baseline, { ...DEFAULT_LIMITS, ...limits }), disconnected.promise]);
    if (!shot || !browser.isConnected()) throw gone();
    return shot;
  } finally {
    browser.off("disconnected", onDisconnected);
  }
}

type Records = Pick<Shot, "blocked" | "failedResources" | "consoleErrors" | "net">;
const failedText = (f: FailedResource) => (f.cause === "http_status" ? `HTTP ${f.status} ${f.url}` : `${f.errorText} ${f.url}`);

async function shootWithRetries(
  context: BrowserContext, log: NetLog, site: ShootSite, viewport: Viewport, url: string, baseline: Image | undefined, limits: ShootLimits,
): Promise<Shot> {
  const base: Pick<Shot, "url" | "viewport"> = { url, viewport };
  let lastFailure: PageFailure | undefined;
  let lastRecords: Records = { blocked: cap([]), failedResources: cap([]), consoleErrors: cap([]), net: { failed: [], blocked: [] } };
  attempts: for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const failed: FailedResource[] = [];
    const consoleErrors: string[] = [];
    const records = (): Records => ({
      blocked: cap([...log.blocked]), failedResources: cap(failed.map(failedText)), consoleErrors: cap(consoleErrors),
      net: { failed: [...failed], blocked: [...log.blocked] },
    });
    const fail = (f: PageFailure) => {
      lastFailure = f;
      lastRecords = records();
    };
    try {
      const opened = await tryOnPage(() => context.newPage());
      if (Result.isFailure(opened)) {
        fail(opened.error);
        continue;
      }
      const page = opened.value;
      const removeCss = await tryOnPage(() => buildRemoveCss(page, site.ignore.filter((i) => i.mode === "remove").map((i) => i.selector)));
      if (Result.isFailure(removeCss)) {
        fail(removeCss.error);
        continue;
      }
      // 本文の文書の遷移の応答（3xx を除く。文書が切り替わる直前）ごとに番号を進め、要求が始まったときの番号を覚える。
      // 遷移の要求の時点で進めないのは、本文を待つ間も前の文書が動いていて、その間に始まったポーリングまで新しい文書の通信に数えるため。
      // framenavigated で進めないのは、pushState・replaceState の同じ文書の中の遷移でも発火し、アプリ自身の打ち切りを除いてしまうため
      let navigation = 0;
      const startedAt = new WeakMap<PwRequest, number>();
      const responded = new WeakSet<PwRequest>();
      page.on("request", (r) => startedAt.set(r, navigation));
      page.on("requestfailed", (r) => {
        // 本文の遷移が通信の失敗で終わっても、エラーページに切り替わり、前の文書の通信は打ち切られる
        if (isMainNavigation(r, page)) navigation++;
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
        // 本文の文書のステータスは captureOnce が見る
        if (isMainNavigation(r.request(), page)) {
          if (status < 300 || status >= 400) navigation++;
          return;
        }
        // 599 を超える独自のステータス（999 など）は 4xx/5xx ではないので記録しない
        if (status >= 400 && status <= 599) failed.push({ cause: "http_status", method: r.request().method(), url: r.url(), resourceType: r.request().resourceType(), status });
      });
      page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text().slice(0, 500)); });
      let prev: Capture | undefined;
      for (let n = 1; n <= MAX_SHOTS; n++) {
        // 記録するのは、結果に使う最後の 1 回を開いてから撮り終えるまでの通信だけ（開き直しで前の読み込みが打ち切られた分を数えない）
        log.blocked.length = 0;
        failed.length = 0;
        consoleErrors.length = 0;
        const visited = Result.pipe(await tryOnPage(() => captureOnce(page, site, viewport, url, removeCss.value, limits)), Result.andThen((inner) => inner));
        if (Result.isFailure(visited)) {
          fail(visited.error);
          continue attempts;
        }
        const raw = visited.value;
        if (raw.kind === "skipped") {
          return { ...base, kind: "unconfirmed", reason: raw.reason, httpStatus: raw.httpStatus, finalUrl: raw.finalUrl, shots: n - 1, ...records() };
        }
        const got = toCapture(raw, site.threshold.maxHeightPx[viewport]);
        // 開き直して確かめないのは、基準画像と同じに写った時点で、揺れる場所があっても「異常なし」と決まるため
        if (baseline && !compare(baseline, got.image, site.threshold).changed) return finish(base, got, n, page.url(), records());
        if (prev) {
          const d = compare(prev.image, got.image, site.threshold);
          if (!d.changed) return finish(base, got, n, page.url(), records());
          if (n === MAX_SHOTS) {
            // 候補を探すスクロールで起きる通信を混ぜないため、記録を先に確定させる
            const rec = records();
            return {
              ...base, kind: "unconfirmed", reason: "unstable", finalUrl: page.url(), image: got.png,
              unstableDiff: encodePng(drawRegions(got.image, d.regions)), shots: n, ...rec,
              ignoreCandidates: await findIgnoreCandidates(page, removeCss.value, d.regions, limits.candidatesMs),
            };
          }
        }
        prev = got;
      }
      throw new Error("unreachable");
    } finally {
      // window.open で開かれたページも閉じる（残すと JS が動き続け、その通信が次のページの記録に混ざる）
      for (const other of context.pages()) await other.close().catch(() => {});
    }
  }
  if (!lastFailure) throw new Error("unreachable");
  return failedShot(base, lastFailure, lastRecords);
}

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
    if (typeof selector !== "string" || selector === "" || selector.length > SELECTOR_MAX_CHARS || seen.has(selector) || i >= targets.length) return;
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
      (x.origin ?? baseOrigin) === u.origin && (x.method === undefined || x.method === f.method) && x.path === u.pathname && x.status === f.status);
  };
  const issues: HealthIssue[] = net.blocked.flatMap((b): HealthIssue[] =>
    b.kind === "tracker" ? [] : [{ cause: "blocked", reason: b.kind, method: b.method, url: b.url }]);
  for (const f of net.failed) {
    const api = isApiCall(f.resourceType) && apiOrigins.has(originOf(f.url) ?? "");
    if (f.cause === "request_failed") {
      if (api || f.resourceType === "image" || f.resourceType === "stylesheet") issues.push(f);
    } else if ((api || ["image", "stylesheet", "script"].includes(f.resourceType)) && !expected(f)) {
      issues.push(f);
    }
  }
  return issues;
}

function failedShot(base: Pick<Shot, "url" | "viewport">, f: PageFailure, rec: Records): Shot {
  const failed = { ...base, kind: "unconfirmed", shots: 0, ...rec } as const;
  switch (f.kind) {
    case "server_error":
      return { ...failed, reason: "http_error", httpStatus: f.httpStatus, error: `HTTP ${f.httpStatus}` };
    case "page_error":
      return { ...failed, reason: "error", error: f.message, timedOut: f.timedOut };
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
