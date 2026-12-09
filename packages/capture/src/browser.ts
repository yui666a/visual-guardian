import { BlockList, isIP } from "node:net";
import { chromium, devices, type Browser, type BrowserContext, type Request as PwRequest } from "playwright";
import { FIXED_TIME } from "@vg/shared/capture-input";
import { VIEWPORTS, type EnvironmentConfig, type SiteConfig, type Viewport } from "@vg/shared/config";
import { listUrl } from "@vg/shared/manifest";
import { matchAllowPost } from "./allow-post.ts";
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

export type Blocked = { url: string; method: string; kind: "write" | "tracker" | "websocket" | "internal" | "navigation" };

/** ページごとに入れ替える、止めた通信の記録先。 */
export type NetLog = { blocked: Blocked[]; aborted: WeakSet<PwRequest> };

/** 通信の一覧の 1 行（spec §6）。本文・ヘッダーは持たず、url はクエリ・フラグメント・ユーザー情報を落として 2,048 文字で切った値（listUrl）。 */
export type RequestLogEntry = Readonly<{
  method: string;
  url: string;
  decision: "allowed" | "blocked";
  reason?: Blocked["kind"] | "login" | "allow_post";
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

const METADATA_HOSTS = new Set(["metadata.google.internal", "metadata"]);
const subnets = (list: readonly (readonly [string, number, "ipv4" | "ipv6"])[]) => {
  const b = new BlockList();
  for (const [net, prefix, family] of list) b.addSubnet(net, prefix, family);
  return b;
};
// IPv4 の規則は IPv4 射影の IPv6（[::ffff:a9fe:a9fe]）にも当たる。10 進・16 進の IPv4 は URL が 169.254.169.254 の形に直す
const INTERNAL = subnets([
  ["0.0.0.0", 8, "ipv4"], ["10.0.0.0", 8, "ipv4"], ["169.254.0.0", 16, "ipv4"], ["172.16.0.0", 12, "ipv4"], ["192.168.0.0", 16, "ipv4"],
  ["::", 128, "ipv6"], ["fe80::", 10, "ipv6"], ["fc00::", 7, "ipv6"],
]);
const LOOPBACK = subnets([["127.0.0.0", 8, "ipv4"], ["::1", 128, "ipv6"]]);

const isLoopbackHost = (host: string) => {
  const ip = host.replace(/^\[(.*)\]$/, "$1");
  const family = isIP(ip);
  return host === "localhost" || host.endsWith(".localhost") || (family !== 0 && LOOPBACK.check(ip, family === 4 ? "ipv4" : "ipv6"));
};

/**
 * メタデータサーバー・リンクローカル・プライベート・ループバックの宛先か。名前で引くのはメタデータサーバーと localhost だけで、
 * 名前の解決の結果（DNS リバインディング）は route から見えないので扱わない。
 * allowLoopback は、撮るサイトそのものが手元（localhost）にあるときに、手元の別のポートの通信を通すため
 */
export function isInternalUrl(url: string, allowLoopback: boolean): boolean {
  if (!URL.canParse(url)) return false;
  const host = new URL(url).hostname.replace(/\.$/, "");
  if (METADATA_HOSTS.has(host)) return true;
  if (isLoopbackHost(host)) return !allowLoopback;
  const ip = host.replace(/^\[(.*)\]$/, "$1");
  const family = isIP(ip);
  return family !== 0 && INTERNAL.check(ip, family === 4 ? "ipv4" : "ipv6");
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

/** 画面幅ごとのコンテキストを作り、書き込みの通信と解析タグを止める（spec §5.3）。onRequest には route を通った全ての要求が届く（止める要求は止めた後に）。
 * onRequest は例外を投げない関数にする。投げると、その要求は送られずに止まり、Playwright の route の拒否が処理されずにプロセスごと落ちる。
 */
export async function newContext(
  browser: Browser,
  site: ShootSite,
  viewport: Viewport,
  opts: { onRequest?: (entry: RequestLogEntry) => void } = {},
): Promise<{ context: BrowserContext; log: NetLog; gate: Gate }> {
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
  const baseOrigin = new URL(site.baseUrl).origin;
  const allowLoopback = isLoopbackHost(new URL(site.baseUrl).hostname);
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

  await context.route("**/*", async (route, request) => {
    const method = request.method();
    const url = request.url();
    const entry = { method, url: listUrl(url) };
    // 本文を別の origin へ移すのを止めるのは、移った先で同じ origin の fetch としてメタデータサーバーに届かせない（DNS リバインディング）ため。
    // goto の転送の先は route を通らないので、転送で移ったページはこれまでどおり off_origin になる。
    // 本文の遷移を blockedbyclient で止めないのは、Chromium がエラーページに切り替え、撮るページの文書が消えるため（aborted は切り替えない）
    const mainDocument = isMainDocument(request);
    const guard = isInternalUrl(url, allowLoopback) ? "internal" : mainDocument && URL.canParse(url) && new URL(url).origin !== baseOrigin ? "navigation" : null;
    if (guard !== null) {
      log.blocked.push({ url, method, kind: guard });
      log.aborted.add(request);
      await route.abort(mainDocument ? "aborted" : "blockedbyclient").catch(() => {});
      opts.onRequest?.({ ...entry, decision: "blocked", reason: guard });
      return;
    }
    // 解析タグの一覧は、撮るページの本文の文書には当てない（/collect のような名前の固定ページを撮れるように）。iframe の文書には当てる。
    // メソッドで分けずに先に当てるのは、block に書いた第一者の計測の POST を「注意あり」の write にしないため
    const kind = !mainDocument && isTracker(url, site.block) ? "tracker" : method === "GET" || method === "HEAD" ? null : "write";
    if (kind === "write" && method === "POST") {
      if (isLoginTarget(url)) {
        opts.onRequest?.({ ...entry, decision: "allowed", reason: "login" });
        return route.continue().catch(() => {});
      }
      const body = request.postDataBuffer();
      // 不正な UTF-8 を U+FFFD に読み替えて判定すると、不正なバイトを捨てるサーバーと読み方が食い違うので、読めない本文は止める
      let text: string | null = null;
      try {
        text = body && new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
      } catch {
        text = null;
      }
      // Cookie はページの JS が送る直前にも書けるので、ここで見ても防ぎきれない（issue #72）。先に置いた Cookie だけを止める。
      // 名前が空の Cookie は値だけで送られ、PHP はその値（最初の = より前）を名前として読むので、そこを名前として扱う
      const cookieNames = site.allowPost.length > 0 ? (await context.cookies(url).catch(() => null))?.map((c) => (c.name === "" ? c.value.split("=")[0] : c.name)) : [];
      const allowed = cookieNames && matchAllowPost(site.allowPost, site.baseUrl, { url, headers: request.headers(), body: text, cookieNames });
      if (allowed) {
        opts.onRequest?.({ ...entry, decision: "allowed", reason: "allow_post", matchedBy: allowed.matchedBy });
        // 判定したバイト列だけを送る。Playwright は本文のうちバイト列でない部分（File など）を postDataBuffer から落とすため
        return route.continue({ postData: body ?? undefined }).catch(() => {});
      }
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
  });
  if (site.fixedClock) await context.clock.install({ time: FIXED_TIME });
  return { context, log, gate };
}
