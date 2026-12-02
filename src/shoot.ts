import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { BrowserContext, Page } from "playwright";
import { FIXED_TIME, type Blocked, type NetLog } from "./browser.ts";
import { MAX_PIXELS, MAX_SHOTS, MAX_WIDTH_FACTOR, VIEWPORTS, type SiteConfig, type Viewport } from "./config.ts";
import { compare, decodePng, drawRegions, encodePng, type Image } from "./diff.ts";

const PAGE_TIMEOUT_MS = 60_000;
const IMAGE_WAIT_MS = 10_000;
// JS の遅延読み込み（lazysizes など）は、スクロールを間引いて見てから差し替え、読み込み中の画像が多いあいだは判定を飛ばす。
// 一律の待ちでは画像の多い画面で通り過ぎるので、画面ごとに見えている画像が読み込み終わるまで止まる（上限付き）
const SCROLL_PAUSE_MS = 300;
const SCROLL_STEP_MAX_MS = 3_000;
const MAX_RETRIES = 2;
const LIST_LIMIT = 50;

export type UnconfirmedReason = "http_error" | "off_origin" | "unstable" | "too_tall" | "too_large" | "error";
export type Capped<T> = { total: number; items: T[] };

export type Shot = {
  url: string;
  viewport: Viewport;
  pageKey: string;
  /** 撮れたら ok。撮れた画像があっても、上限で切れたり安定しなかったりしたら unconfirmed */
  status: "ok" | "unconfirmed";
  reason?: UnconfirmedReason;
  httpStatus?: number;
  finalUrl?: string;
  error?: string;
  /** 結果に使う 1 枚（PNG）。too_tall・too_large・unstable でも、撮れた最後の 1 枚を残す */
  image?: Buffer;
  /** unstable のとき、最後の 1 枚に直前の 1 枚との差の赤枠を描いたもの（PNG） */
  unstableDiff?: Buffer;
  shots: number;
  blocked: Capped<Blocked>;
  failedResources: Capped<string>;
  consoleErrors: Capped<string>;
};

export function pageKey(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 32);
}

function cap<T>(items: T[]): Capped<T> {
  return { total: items.length, items: items.slice(0, LIST_LIMIT) };
}

/** 再試行してよい、そのページだけの失敗。 */
type PageFailure = { kind: "page_failure"; error: string; httpStatus?: number };

// Playwright が公開するエラーのクラスは TimeoutError だけで、種類では見分けられない。ページを操作する範囲から出た例外は全てページの失敗にする
const pageFailure = (e: unknown): PageFailure => ({ kind: "page_failure", error: e instanceof Error ? e.message.split("\n")[0] : String(e) });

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
async function measure(page: Page, removeCss: string): Promise<{ w: number; h: number }> {
  const size = await page.evaluate((css) => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(style);
    const b = document.body, d = document.documentElement;
    const w = Math.max(b?.scrollWidth ?? 0, b?.offsetWidth ?? 0, b?.clientWidth ?? 0, d.clientWidth, d.scrollWidth, d.offsetWidth);
    const h = Math.max(b?.scrollHeight ?? 0, b?.offsetHeight ?? 0, b?.clientHeight ?? 0, d.clientHeight, d.scrollHeight, d.offsetHeight);
    style.remove();
    return { w, h };
  }, removeCss);
  // 戻り値の型を信じないのは、サイトの JS が Math.max などを書き換えられるため
  if (!Number.isFinite(size.w) || !Number.isFinite(size.h)) throw new Error("ページの大きさを測れませんでした");
  return size;
}

/** 最下部まで画面の高さずつ送って遅延読み込みを発火させ、先頭に戻してフォントと画像を待つ。 */
async function settle(page: Page, maxHeight: number): Promise<void> {
  await page.evaluate(async ([limit, waitMs, pauseMs, stepMaxMs]) => {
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
  }, [maxHeight, IMAGE_WAIT_MS, SCROLL_PAUSE_MS, SCROLL_STEP_MAX_MS] as const);
}

type Raw = { png: Buffer; clip: { w: number; h: number }; after: { w: number; h: number }; httpStatus: number };
type Capture = { image: Image; png: Buffer; cut: "none" | "too_tall" | "too_large"; httpStatus: number };

/** ここから出た例外はページの失敗になる。撮った画像の処理は、誤りがあれば run を止めるように、ここに入れない。 */
async function captureOnce(page: Page, site: SiteConfig, viewport: Viewport, url: string, removeCss: string): Promise<Raw | PageFailure | { reason: "http_error" | "off_origin"; httpStatus?: number; finalUrl: string }> {
  if (site.fixedClock) await page.clock.setSystemTime(FIXED_TIME);
  const res = await page.goto(url, { waitUntil: "load", timeout: PAGE_TIMEOUT_MS });
  const status = res?.status() ?? 0;
  const finalUrl = page.url();
  if (new URL(finalUrl).origin !== new URL(site.baseUrl).origin) return { reason: "off_origin", httpStatus: status, finalUrl };
  if (status >= 500) return { kind: "page_failure", error: `HTTP ${status}`, httpStatus: status };
  if (status >= 400) return { reason: "http_error", httpStatus: status, finalUrl };

  const maxH = site.threshold.maxHeightPx[viewport];
  const vw = VIEWPORTS[viewport].width;
  await settle(page, maxH);
  const before = await measure(page, removeCss);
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
  const after = await measure(page, removeCss);
  return { png, clip: { w: clipW, h: clipH }, after, httpStatus: status };
}

function toCapture({ png, clip, after, httpStatus }: Raw, maxH: number): Capture {
  const image = decodePng(png);
  const cutW = image.width >= clip.w && after.w > clip.w;
  const cutH = image.height >= clip.h && after.h > clip.h;
  const cut = !cutW && !cutH ? "none" : cutH && !cutW && clip.h === maxH ? "too_tall" : "too_large";
  return { image, png, cut, httpStatus };
}

/** 1 ページを 1 つの画面幅で撮る（poc.md 3.2-4〜7）。log はこのページのあいだだけ使う。ブラウザが落ちたら例外を投げる。 */
export async function shootPage(context: BrowserContext, log: NetLog, site: SiteConfig, viewport: Viewport, url: string): Promise<Shot> {
  const browser = context.browser();
  if (!browser) throw new Error("ブラウザの無いコンテキストでは撮れません");
  const gone = () => new Error(`撮影中にブラウザが落ちました（${viewport} ${url}）`);
  if (!browser.isConnected()) throw gone();
  // 撮影の例外を待つだけにしない。Playwright 1.64.1 では、newPage の最中にブラウザが落ちると newPage が返らない（実測）
  const disconnected = Promise.withResolvers<undefined>();
  const onDisconnected = () => disconnected.resolve(undefined);
  browser.once("disconnected", onDisconnected);
  try {
    const shot = await Promise.race([shootWithRetries(context, log, site, viewport, url), disconnected.promise]);
    if (!shot || !browser.isConnected()) throw gone();
    return shot;
  } finally {
    browser.off("disconnected", onDisconnected);
  }
}

async function shootWithRetries(context: BrowserContext, log: NetLog, site: SiteConfig, viewport: Viewport, url: string): Promise<Shot> {
  const base: Pick<Shot, "url" | "viewport" | "pageKey"> = { url, viewport, pageKey: pageKey(url) };
  let lastError = "";
  let lastStatus: number | undefined;
  let lastRecords: Pick<Shot, "blocked" | "failedResources" | "consoleErrors"> = { blocked: cap([]), failedResources: cap([]), consoleErrors: cap([]) };
  attempts: for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const failed: string[] = [];
    const consoleErrors: string[] = [];
    const records = () => ({ blocked: cap([...log.blocked]), failedResources: cap(failed), consoleErrors: cap(consoleErrors) });
    const fail = (f: PageFailure) => {
      lastError = f.error;
      lastStatus = f.httpStatus;
      lastRecords = records();
    };
    try {
      const page = await context.newPage().catch(pageFailure);
      if ("kind" in page) {
        fail(page);
        continue;
      }
      const removeCss = await buildRemoveCss(page, site.ignore.filter((i) => i.mode === "remove").map((i) => i.selector)).catch(pageFailure);
      if (typeof removeCss !== "string") {
        fail(removeCss);
        continue;
      }
      page.on("requestfailed", (r) => {
        if (log.aborted.has(r)) return;
        // 画像と動画の打ち切りは、ページの JS が差し替えるたびに起きるので数えない
        if (r.failure()?.errorText === "net::ERR_ABORTED" && ["image", "media"].includes(r.resourceType())) return;
        failed.push(`${r.failure()?.errorText ?? "failed"} ${r.url()}`);
      });
      page.on("response", (r) => {
        // 本文の文書のステータスは captureOnce が見る
        if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) return;
        if (r.status() >= 400) failed.push(`HTTP ${r.status()} ${r.url()}`);
      });
      page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text().slice(0, 500)); });
      let prev: Capture | undefined;
      for (let n = 1; n <= MAX_SHOTS; n++) {
        // 記録するのは、結果に使う最後の 1 回を開いてから撮り終えるまでの通信だけ（開き直しで前の読み込みが打ち切られた分を数えない）
        log.blocked.length = 0;
        failed.length = 0;
        consoleErrors.length = 0;
        const raw = await captureOnce(page, site, viewport, url, removeCss).catch(pageFailure);
        if ("kind" in raw) {
          fail(raw);
          continue attempts;
        }
        if ("reason" in raw) {
          return { ...base, status: "unconfirmed", reason: raw.reason, httpStatus: raw.httpStatus, finalUrl: raw.finalUrl, shots: n - 1, ...records() };
        }
        const got = toCapture(raw, site.threshold.maxHeightPx[viewport]);
        if (prev) {
          const d = compare(prev.image, got.image, site.threshold);
          if (!d.changed) return finish(base, got, n, page.url(), records());
          if (n === MAX_SHOTS) {
            return {
              ...base, status: "unconfirmed", reason: "unstable", finalUrl: page.url(), image: got.png,
              unstableDiff: encodePng(drawRegions(got.image, d.regions)), shots: n, ...records(),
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
  return {
    ...base, status: "unconfirmed", reason: lastStatus ? "http_error" : "error", httpStatus: lastStatus, error: lastError,
    shots: 0, ...lastRecords,
  };
}

function finish(base: Pick<Shot, "url" | "viewport" | "pageKey">, got: Capture, shots: number, finalUrl: string, rec: Pick<Shot, "blocked" | "failedResources" | "consoleErrors">): Shot {
  const reason = got.cut === "none" ? undefined : got.cut;
  return { ...base, status: reason ? "unconfirmed" : "ok", ...(reason ? { reason } : {}), httpStatus: got.httpStatus, finalUrl, image: got.png, shots, ...rec };
}

/** 画面幅ごとに 1 ページずつ順に撮る。ページの間は 1 秒待つ。 */
export async function shootAll(
  contexts: Map<Viewport, { context: BrowserContext; log: NetLog }>,
  site: SiteConfig,
  urls: string[],
  onShot: (shot: Shot) => Promise<void>,
): Promise<void> {
  let first = true;
  for (const url of urls) {
    for (const viewport of site.viewports) {
      if (!first) await sleep(1000);
      first = false;
      const c = contexts.get(viewport)!;
      await onShot(await shootPage(c.context, c.log, site, viewport, url));
    }
  }
}
