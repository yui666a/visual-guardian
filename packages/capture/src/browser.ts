import { chromium, devices, type Browser, type BrowserContext, type Request as PwRequest } from "playwright";
import { VIEWPORTS, type SiteConfig, type Viewport } from "@vg/shared/config";
import { USER_AGENT_TAG } from "./urls.ts";

export const FIXED_TIME = "2026-01-01T12:00:00+09:00";

export type ShootSite = Omit<SiteConfig, "environments"> & { baseUrl: string };

// UA は画面幅に合う端末のものを使う。サーバー側で UA を見てスマホ向けの HTML を返すサイト（WordPress の wp_is_mobile など）があるため
const UA_BASE: Record<Viewport, string> = {
  desktop: devices["Desktop Chrome"].userAgent,
  mobile: devices["Pixel 7"].userAgent,
  tablet: devices["Galaxy Tab S4"].userAgent,
};

// 解析タグ・広告。第一者ドメインに置いたものは、サイト設定の block で足す
const TRACKER_HOSTS = [
  "google-analytics.com", "analytics.google.com", "googletagmanager.com", "googletagservices.com",
  "doubleclick.net", "googlesyndication.com", "googleadservices.com", "adservice.google.com",
  "connect.facebook.net", "facebook.com", "bat.bing.com", "clarity.ms", "hotjar.com", "hotjar.io",
  "yjtag.yahoo.co.jp", "b92.yahoo.co.jp", "s.yimg.jp", "ads.yahoo.co.jp", "tr.line.me", "analytics.tiktok.com",
];
const TRACKER_PATHS = ["/gtag/js", "/gtm.js", "/analytics.js", "/collect", "/g/collect", "/j/collect"];

export type Blocked = { url: string; method: string; kind: "write" | "tracker" | "websocket" };

/** ページごとに入れ替える、止めた通信の記録先。 */
export type NetLog = { blocked: Blocked[]; aborted: WeakSet<PwRequest> };

const hostMatches = (host: string, list: string[]) => list.some((h) => host === h || host.endsWith("." + h));

export function isTracker(url: string, block: ShootSite["block"]): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return hostMatches(u.hostname, [...TRACKER_HOSTS, ...block.hosts])
    || [...TRACKER_PATHS, ...block.paths].some((p) => u.pathname === p || u.pathname.startsWith(p.endsWith("/") ? p : p + "/"));
}

function isMainDocument(request: PwRequest): boolean {
  if (!request.isNavigationRequest()) return false;
  try {
    return request.frame().parentFrame() === null;
  } catch {
    // フレームができる前の遷移（ポップアップ）では frame() が例外を投げる。撮るページの本文ではないので、一覧を当てる側に倒す
    return false;
  }
}

// 名前を挙げて外さないのは、VG_ の環境変数に Mattermost の webhook やトークン（投稿の認証情報）が増えても、ブラウザのプロセスに渡さないため
export const browserEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("VG_")));

export function launch(): Promise<Browser> {
  // 撮るサイトの JS は信頼しない入力なので、レンダラーを OS のサンドボックスに閉じ込める（Playwright の既定は false）
  return chromium.launch({ chromiumSandbox: true, env: browserEnv(process.env) });
}

/** 画面幅ごとのコンテキストを作り、書き込みの通信と解析タグを止める（poc.md 3.2-2・3）。 */
export async function newContext(browser: Browser, site: ShootSite, viewport: Viewport): Promise<{ context: BrowserContext; log: NetLog }> {
  const v = VIEWPORTS[viewport];
  const context = await browser.newContext({
    viewport: { width: v.width, height: v.height },
    isMobile: v.mobile,
    hasTouch: v.mobile,
    deviceScaleFactor: 1,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
    reducedMotion: "reduce",
    serviceWorkers: "block",
    userAgent: `${UA_BASE[viewport]} ${USER_AGENT_TAG}`,
  });
  const log: NetLog = { blocked: [], aborted: new WeakSet() };

  await context.route("**/*", async (route, request) => {
    const method = request.method();
    // 解析タグの一覧は、撮るページの本文の文書には当てない（/collect のような名前の固定ページを撮れるように）。iframe の文書には当てる
    const kind = method !== "GET" && method !== "HEAD" ? "write" : !isMainDocument(request) && isTracker(request.url(), site.block) ? "tracker" : null;
    // ページを閉じた後は continue・abort が失敗する。離脱時に送られうる通信は初期化スクリプトで止めているので、失敗は捨ててよい
    if (kind === null) return route.continue().catch(() => {});
    log.blocked.push({ url: request.url(), method, kind });
    log.aborted.add(request);
    await route.abort("blockedbyclient").catch(() => {});
  });
  // ハンドラーで connectToServer を呼ばないので、サーバーにはつながらない。ページの側にも閉じたことを知らせる
  await context.routeWebSocket(/.*/, (ws) => {
    log.blocked.push({ url: ws.url(), method: "WEBSOCKET", kind: "websocket" });
    void ws.close();
  });
  // Worker の中は初期化スクリプトも routeWebSocket も届かない。Playwright 1.64.1 の Chromium で、SharedWorker の fetch の POST と
  // Dedicated Worker の WebSocket の接続がサーバーに届いた（Dedicated Worker の fetch は route で止まる）。生成そのものを止める
  // ページを離れるとき（開き直し・閉じる）に送られる sendBeacon と keepalive の fetch も route を通らず、サーバーに届いた（同じく実測）。
  // sendBeacon は POST しか送らないので、送ったことにして捨てる。keepalive の書き込みは失敗させ、fetchLater は消す
  await context.addInitScript(() => {
    const lock = (obj: object, name: string, value: unknown) => Object.defineProperty(obj, name, { value, configurable: false, writable: false });
    lock(window, "Worker", undefined);
    lock(window, "SharedWorker", undefined);
    lock(window, "fetchLater", undefined);
    lock(Navigator.prototype, "sendBeacon", () => true);
    // 判定は Request に 1 回だけ直してから行い、その Request を渡す（getter や別の realm の Request で、判定と送信の値が食い違わないため）。
    // 使う道具はページの JS が差し替える前に取っておく（Function.prototype.call や Request.prototype の getter を差し替えて判定を欺けないように）
    const NativeRequest = Request;
    const apply = Reflect.apply;
    const getKeepalive = Object.getOwnPropertyDescriptor(Request.prototype, "keepalive")!.get!;
    const getMethod = Object.getOwnPropertyDescriptor(Request.prototype, "method")!.get!;
    // inner の引数と戻り値の型を書かないのは、ページの JS が入れた関数の型を、実行時に確かめられないため
    const guard = (inner: Function) => (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      let r: Request;
      try {
        r = new NativeRequest(input, init);
      } catch (e) {
        return Promise.reject(e);
      }
      // String() で包んで文字列にしないのは、ページの JS が大域の String を差し替えられるため
      const m: unknown = apply(getMethod, r, []);
      if (apply(getKeepalive, r, []) && m !== "GET" && m !== "HEAD") {
        return Promise.reject(new TypeError("visual-guardian: keepalive の書き込みは送らない"));
      }
      return apply(inner, window, [r]);
    };
    // fetch は書き換えられないようにすると、fetch を包むエラー監視の SDK などが strict mode で例外を投げて画面が変わる。
    // 書き換えは受け付け、入れられた関数もこの判定で包む
    let current = guard(window.fetch);
    Object.defineProperty(window, "fetch", {
      configurable: false,
      get: () => current,
      set: (v: unknown) => { current = typeof v === "function" ? guard(v) : current; },
    });
  });
  if (site.fixedClock) await context.clock.install({ time: FIXED_TIME });
  return { context, log };
}
