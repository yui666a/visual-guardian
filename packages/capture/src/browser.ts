import { chromium, devices, type APIResponse, type Browser, type BrowserContext, type Page, type Request as PwRequest, type Route } from "playwright";
import { FIXED_TIME } from "@vg/shared/capture-input";
import { VIEWPORTS, type EnvironmentConfig, type SiteConfig, type Viewport } from "@vg/shared/config";
import { listUrl } from "@vg/shared/manifest";
import { cookieNamesFromHeader, matchAllowPost } from "./allow-post.ts";
import type { Credentials } from "./secrets.ts";
import { USER_AGENT_TAG } from "./urls.ts";

// apiOrigins・expectedErrors を省略できるのは、PoC が環境の設定を渡さないため（PoC は「注意あり」を作らない）
export type ShootSite = Omit<SiteConfig, "environments"> & { baseUrl: string } & Partial<Pick<EnvironmentConfig, "apiOrigins" | "expectedErrors">>;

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

/** ページごとに入れ替える、止めた通信の記録先。leftOrigin は、トップレベルが別の origin へ移ろうとして止めたページと、その移り先の URL。 */
export type NetLog = { blocked: Blocked[]; aborted: WeakSet<PwRequest>; leftOrigin: WeakMap<Page, string> };

/** 通信の一覧の 1 行（spec §6）。本文・ヘッダーは持たず、url はクエリ・フラグメント・ユーザー情報を落として 2,048 文字で切った値（listUrl）。 */
export type RequestLogEntry = Readonly<{
  method: string;
  url: string;
  decision: "allowed" | "blocked";
  reason?: Blocked["kind"] | "login" | "allow_post" | "redirect" | "navigation";
  matchedBy?: string;
}>;

/** ログインの送信先への POST を通すかどうか。ログインの手順の間だけ開く（spec §5.3）。 */
export type Gate = { openLogin(url: string): void; closeLogin(): void };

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

/** 要求を出したフレームの文書が origin のものか。フレームを持たない要求（ウィンドウができる前のもの）は違うとみなす */
function fromOrigin(request: PwRequest, origin: string): boolean {
  try {
    return URL.parse(request.frame().url())?.origin === origin;
  } catch {
    return false;
  }
}

/** トップレベルを origin の外へ移す遷移の要求なら、そのページを返す。フレームを持たない遷移（ウィンドウができる前のもの。起動引数で起きないはずのもの）は止める側に倒す */
function leavingTopLevel(request: PwRequest, origin: string): { page: Page | null } | null {
  if (!request.isNavigationRequest()) return null;
  try {
    const frame = request.frame();
    return frame.parentFrame() === null && new URL(request.url()).origin !== origin ? { page: frame.page() } : null;
  } catch {
    return { page: null };
  }
}

// 名前を挙げて外さないのは、VG_ の環境変数に Mattermost の webhook やトークン（投稿の認証情報）が増えても、ブラウザのプロセスに渡さないため
export const browserEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("VG_")));

// 版ずれは guard.test.ts で落ちる
const PLAYWRIGHT_DISABLED_FEATURES = [
  "AvoidUnnecessaryBeforeUnloadCheckSync", "DestroyProfileOnBrowserClose", "DialMediaRouteProvider", "GlobalMediaControls", "HttpsUpgrades",
  "LensOverlay", "MediaRouter", "PaintHolding", "ThirdPartyStoragePartitioning", "BlockOriginHeaderModificationOnRedirect",
  "AvoidCorsURLLoaderRestartOnRedirect", "Translate", "AutoDeElevate", "OptimizationHints", "NetworkTimeServiceQuerying", "AimEnabled",
  "msForceBrowserSignIn", "msEdgeUpdateLaunchServicesPreferredVersion",
];

// RenderDocument を止めるのは、ページの JS が始めた遷移の確定と重なった Target.closeTarget を Chromium が成功と返して捨て、page.close が
// 返らず、閉じられないページの JS が動き続けるため（https://github.com/microsoft/playwright/issues/42068 、#392・#388）。
// RenderDocument だけを渡さずに既定の一覧を書き写すのは、--disable-features が後の 1 つだけ効く場合に、Playwright の既定の無効化を外さないため
// （Playwright の公開 API には既定の一覧に足す手段が無く、ignoreDefaultArgs で外して足し直しても既定の文字列を写すことになる）。同じ理由で、この後ろに --disable-features を足さない。
// Chromium 側の修正（issue 536385539）を含む版を同梱する Playwright に上げたら、無効化なしでも shoot.test.ts の「移るのと同時に閉じ」る
// 2 件が通ることを確かめ、guard.test.ts の期待値も直してから外す
//
// --disable-checker-imaging は、Chromium が decoding="async" の大きな静止画（WordPress は既定で付ける）を、展開を待たずに空白で描き、後から描き足す動作を止める。CPU の足りない撮影ジョブでは、展開が撮影に間に合わず写真が空白になる。
// 撮る前に img.decode() を待たないのは、待った後でも空白になるため（CPU 1 つで 3 つの画面幅を同時に撮って実測）。decoding="sync" に書き替えないのは、既に描いた画像では効かないことがあるため
export const LAUNCH_ARGS: readonly string[] = ["--block-new-web-contents", "--disable-checker-imaging", `--disable-features=${[...PLAYWRIGHT_DISABLED_FEATURES, "RenderDocument"].join(",")}`];

export function launch(): Promise<Browser> {
  // 撮るサイトの JS は信頼しない入力なので、レンダラーを OS のサンドボックスに閉じ込める（Playwright の既定は false）。
  // ページに新しいウィンドウを作らせない（spec §5.3）。window.open を差し替えないのは、リンク・フォーム・javascript: の URL
  // からもウィンドウができ、経路を漏れなく並べられないため。headless shell が読む引数なので、起動の形を変えたらテストで確かめ直す
  return chromium.launch({ chromiumSandbox: true, env: browserEnv(process.env), args: [...LAUNCH_ARGS] });
}

/** 画面幅ごとのコンテキストを作り、書き込みの通信と解析タグを止める（spec §5.3）。onRequest には route を通った全ての要求が届く（止める要求は止めた後に）。
 * onRequest は例外を投げない関数にする。投げると、その要求は送られずに止まり、Playwright の route の拒否が処理されずにプロセスごと落ちる。
 */
export async function newContext(
  browser: Browser,
  site: ShootSite,
  viewport: Viewport,
  opts: { onRequest?: (entry: RequestLogEntry) => void; httpCredentials?: Credentials } = {},
): Promise<{ context: BrowserContext; log: NetLog; gate: Gate }> {
  const v = VIEWPORTS[viewport];
  const baseOrigin = new URL(site.baseUrl).origin;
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
    // origin を付けて、ほかのドメインには送らない（spec §6）。send: "always" が効くのは route.fetch（許した POST）だけで、
    // 401 を受けてから送り直して同じ書き込みを 2 回届けないため。ブラウザの要求は 401 を受けてから送る
    ...(opts.httpCredentials ? { httpCredentials: { ...opts.httpCredentials, origin: baseOrigin, send: "always" as const } } : {}),
  });
  const log: NetLog = { blocked: [], aborted: new WeakSet(), leftOrigin: new WeakMap() };
  let loginTarget: URL | null = null;
  const gate: Gate = {
    openLogin(url) {
      const target = new URL(url, site.baseUrl);
      // 設定のスキーマでも弾いているが、送信の直前にも確かめる（spec §6）
      if (target.origin !== baseOrigin) throw new Error(`ログインの送信先が baseUrl と別の origin です: ${target.origin}`);
      loginTarget = target;
    },
    closeLogin() {
      loginTarget = null;
    },
  };
  const isLoginTarget = (url: string) => {
    if (loginTarget === null || !URL.canParse(url)) return false;
    const u = new URL(url);
    return u.origin === loginTarget.origin && u.pathname === loginTarget.pathname;
  };

  /**
   * 許した POST を撮影ジョブが送り、応答をページに返す（spec §5.3）。route.continue で送らないのは、307・308 の転送先への要求が
   * route を通らず、同じ本文がそのまま転送先へ届くため。Cookie は判定に使ったヘッダーを明示して送る（渡さないと送る時点の Cookie を付け直す）。
   * 例外の文は捨てる（Call log に送ったヘッダーが載るため）
   */
  const sendAllowed = async (route: Route, request: PwRequest, headers: Record<string, string>, body: Buffer | null, logged: RequestLogEntry) => {
    let response: APIResponse;
    try {
      response = await route.fetch({ headers, postData: body ?? undefined, maxRedirects: 0 });
    } catch {
      opts.onRequest?.(logged);
      return route.abort("failed").catch(() => {});
    }
    // 本文と通信の記録（Set-Cookie の値を含む）を、コンテキストを閉じるまで撮影ジョブのメモリに残さない
    try {
      if (response.status() === 307 || response.status() === 308) {
        log.blocked.push({ url: request.url(), method: request.method(), kind: "write" });
        log.aborted.add(request);
        await route.abort("blockedbyclient").catch(() => {});
        opts.onRequest?.({ method: logged.method, url: logged.url, decision: "blocked", reason: "redirect" });
        return;
      }
      opts.onRequest?.(logged);
      await route.fulfill({ response }).catch(() => {});
    } finally {
      await response.dispose().catch(() => {});
    }
  };

  await context.route("**/*", async (route, request) => {
    const method = request.method();
    const url = request.url();
    const entry = { method, url: listUrl(url) };
    // トップレベルを別の origin の文書に置き換えさせない（spec §5.3。内部のアドレスに解決させた文書は LNA の外になる）
    const leaving = leavingTopLevel(request, baseOrigin);
    if (leaving) {
      if (leaving.page) log.leftOrigin.set(leaving.page, url);
      log.aborted.add(request);
      await route.abort("blockedbyclient").catch(() => {});
      opts.onRequest?.({ ...entry, decision: "blocked", reason: "navigation" });
      return;
    }
    // 解析タグの一覧は、撮るページの本文の文書には当てない（/collect のような名前の固定ページを撮れるように）。iframe の文書には当てる。
    // メソッドで分けずに先に当てるのは、block に書いた第一者の計測の POST を「注意あり」の write にしないため
    const kind = !isMainDocument(request) && isTracker(url, site.block) ? "tracker" : method === "GET" || method === "HEAD" ? null : "write";
    // 別の origin の文書（第三者の埋め込み）の fetch・XHR が出した POST は通さない。撮影ジョブが送り直すと、ブラウザならその要求に
    // 付けない Basic 認証の値（route.fetch が付ける）を付けて代わりに送ることになるため。フォームの送信で baseUrl の文書のフレームを
    // 遷移させる POST は、遷移するフレームで判定されて通るが、応答はそのフレームに入り、送った側からは読めない
    // 送信先かどうかは 1 回だけ決める（下の await のあいだにゲートが開き閉めされても、判定と送信を食い違わせないため）
    const login = isLoginTarget(url);
    if (kind === "write" && method === "POST" && (login || site.allowPost.length > 0) && fromOrigin(request, baseOrigin)) {
      // 1 回使い切りにし、判定したその場で閉じる。下の await のあいだに来た 2 件目と、送信の後に開いた画面の JS が成功の要素を
      // 待つあいだに送る POST を、送信先へ通さないため（ヘッダーが取れずに送れなかったときも、開け直さずに止める側に倒す）
      if (login) loginTarget = null;
      // ブラウザがこの要求に付けた Cookie を、判定と送信の両方に使う（spec §5.3。ページの JS が後から置いた Cookie を混ぜない）
      const sent = await request.allHeaders().then((h) => h, () => null);
      // HTTP/2 の擬似ヘッダー（:authority など）は送るヘッダーとして渡せない
      const headers = sent && { ...Object.fromEntries(Object.entries(sent).filter(([name]) => !name.startsWith(":"))), cookie: sent.cookie ?? "" };
      const body = request.postDataBuffer();
      if (headers && login) {
        return sendAllowed(route, request, headers, body, { ...entry, decision: "allowed", reason: "login" });
      }
      // 不正な UTF-8 を U+FFFD に読み替えて判定すると、不正なバイトを捨てるサーバーと読み方が食い違うので、読めない本文は止める
      let text: string | null = null;
      try {
        text = body && new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
      } catch {
        text = null;
      }
      const allowed = headers && matchAllowPost(site.allowPost, site.baseUrl, { url, headers, body: text, cookieNames: cookieNamesFromHeader(headers.cookie) });
      // 判定したバイト列だけを送る。Playwright は本文のうちバイト列でない部分（File など）を postDataBuffer から落とすため
      if (headers && allowed) return sendAllowed(route, request, headers, body, { ...entry, decision: "allowed", reason: "allow_post", matchedBy: allowed.matchedBy });
    }
    // ページを閉じた後は continue・abort が失敗する。離脱時に送られうる通信は初期化スクリプトで止めているので、失敗は捨ててよい
    if (kind === null) {
      opts.onRequest?.({ ...entry, decision: "allowed" });
      return route.continue().catch(() => {});
    }
    log.blocked.push({ url, method, kind });
    log.aborted.add(request);
    await route.abort("blockedbyclient").catch(() => {});
    opts.onRequest?.({ ...entry, decision: "blocked", reason: kind });
  });
  // ハンドラーで connectToServer を呼ばないので、サーバーにはつながらない。ページの側にも閉じたことを知らせる
  await context.routeWebSocket(/.*/, (ws) => {
    const kind = isTracker(ws.url(), site.block) ? "tracker" : "websocket";
    log.blocked.push({ url: ws.url(), method: "WEBSOCKET", kind });
    ws.close().catch(() => {});
    opts.onRequest?.({ method: "WEBSOCKET", url: listUrl(ws.url()), decision: "blocked", reason: kind });
  });
  // Worker の中は初期化スクリプトも routeWebSocket も届かない。Playwright 1.64.1 の Chromium で、SharedWorker の fetch の POST と
  // Dedicated Worker の WebSocket の接続がサーバーに届いた（Dedicated Worker の fetch は route で止まる）。生成そのものを止める
  // ページを離れるとき（開き直し・閉じる）に送られる sendBeacon と keepalive の fetch も route を通らず、サーバーに届いた（同じく実測）。
  // sendBeacon は POST しか送らないので、送ったことにして捨てる。keepalive の書き込みは失敗させ、fetchLater は消す
  await context.addInitScript(() => {
    const lock = (obj: object, name: string, value: unknown) => Object.defineProperty(obj, name, { value, configurable: false, writable: false });
    lock(window, "Worker", undefined);
    lock(window, "SharedWorker", undefined);
    // WebTransport（HTTP/3）と WebSocketStream も route と routeWebSocket を通らない（routeWebSocket が差し替えるのは WebSocket だけ）ので、
    // 生成そのものを止める。Worker を消してあるので、Worker の中からも作れない
    lock(window, "WebTransport", undefined);
    lock(window, "WebSocketStream", undefined);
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
    // FedCM の要求はブラウザのプロセスが IdP に送り、route を通るか確かめられない（spec §5.3）。credentials.get を identity の有無で
    // 分けずに常に拒否するのは、ページの JS が渡す options の中身を、判定と送信で同じ値に固定できないため。
    // 最後に置くのは、CredentialsContainer の無い安全でない文脈で何か起きても、前の固定を巻き込まないため。
    // undefined の値で固定せずに消すのは、'IdentityCredential' in window で FedCM の有無を調べるサイトに、無いものを有ると見せないため
    if (typeof CredentialsContainer === "function") {
      Reflect.deleteProperty(window, "IdentityCredential");
      Reflect.deleteProperty(window, "IdentityProvider");
      lock(CredentialsContainer.prototype, "get", () => Promise.reject(new DOMException("visual-guardian: credentials.get は使わない", "NotAllowedError")));
    }
  });
  if (site.fixedClock) await context.clock.install({ time: FIXED_TIME });
  return { context, log, gate };
}
