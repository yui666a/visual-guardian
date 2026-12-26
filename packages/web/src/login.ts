import { Result } from "@praha/byethrow";
import type { Context, Hono } from "hono";
import { contextStorage } from "hono/context-storage";
import { getCookie, setCookie } from "hono/cookie";
import type { Warn } from "./data.ts";
import { page, plain, type WebEnv } from "./http.ts";
import type { MattermostLoginConfig } from "./login-env.ts";
import { challengeOf, newBrowser, newState, readBrowser, readSession, readState, SESSION_TTL_MS, signSession, verifierOf, type LoginStart } from "./login-token.ts";
import { deniedPage, expiredFormPage, loggedOutPage, misconfiguredPage, movingPage, rejectedPage, stalePage, unconfirmedPage } from "./login-views.ts";
import { callbackUrl, type Identify, type LoginFailure } from "./mattermost-login.ts";

export type MattermostLogin = Readonly<{ config: MattermostLoginConfig; identify: Identify }>;

const SESSION_COOKIE = "vg_session";
const BROWSER_COOKIE = "vg_login";
const BROWSER_TTL_SEC = 30 * 24 * 60 * 60;
// Strict にしないのは、DM のリンクと Mattermost からの戻りで cookie が付かなくなるため
const COOKIE = { prefix: "host", httpOnly: true, secure: true, sameSite: "Lax", path: "/" } as const;

const CALLBACK = "/auth/callback";
const LOGGED_OUT = "/auth/logged-out";
/** 外から届く code を Mattermost に送る前に見る形。Mattermost の code は英数字だけ */
const CODE_PATTERN = /^[A-Za-z0-9]{1,128}$/;

const pathOf = (c: Context): string => {
  const url = new URL(c.req.url);
  return url.pathname + url.search;
};
const wantsPage = (c: Context): boolean => {
  const dest = c.req.header("sec-fetch-dest");
  return dest === undefined ? (c.req.header("accept") ?? "").includes("text/html") : dest === "document";
};
// HEAD を GET とみなさないのは、hono が HEAD を GET の処理に回し、callback の code を使ってしまうため
const isPage = (c: Context): boolean => c.req.method === "GET" && wantsPage(c);
const isRead = (c: Context): boolean => c.req.method === "GET" || c.req.method === "HEAD";
/** 届いた値をログに出さないのは、ログインしていない人が、運用チームの読むログに任意の文字列を書けるため */
const kindOf = (value: string | undefined): string => (value === undefined ? "missing" : value === "null" ? "null" : "other");

/** Mattermost のログインで守る middleware と経路を置く。これより後に足した経路には、確かめた利用者のある要求だけが届く */
export function installLogin(app: Hono<WebEnv>, { config, identify }: MattermostLogin, deps: Readonly<{ now: () => number; warn: Warn }>): void {
  const key = config.sessionKey;
  const ownHost = new URL(config.origin).host;
  // 相対の Location にしないのは、// で始まるパスが別のホストを指すため
  const own = (path: string): string => `${config.origin}${path}`;

  const sessionOf = (c: Context) => readSession(key, config.origin, getCookie(c, SESSION_COOKIE, "host"), deps.now());
  const setSession = (c: Context, value: string, maxAge: number) => setCookie(c, SESSION_COOKIE, value, { ...COOKIE, maxAge });

  // 303 で送らないのは、フォームの送信から続くリダイレクトを、Chrome が CSP の form-action で止めるため
  const startLogin = async (c: Context, start: LoginStart): Promise<Response> => {
    const browser = readBrowser(getCookie(c, BROWSER_COOKIE, "host")) ?? newBrowser();
    setCookie(c, BROWSER_COOKIE, browser, { ...COOKIE, maxAge: BROWSER_TTL_SEC });
    const state = newState(key, browser, start, deps.now());
    const url = new URL(`${config.mattermostUrl}/oauth/authorize`);
    url.search = new URLSearchParams({
      response_type: "code", client_id: config.clientId, redirect_uri: callbackUrl(config.origin), scope: "user",
      state, code_challenge: challengeOf(verifierOf(key, browser, state)), code_challenge_method: "S256",
    }).toString();
    // 設定の文字列をそのまま使わないのは、ヘッダーに入れられない文字があると、全員のログインが 500 になるため
    c.header("refresh", `0; url=${url.href}`);
    return page(c, movingPage(url.href));
  };

  const failed = async (c: Context, f: LoginFailure, start: LoginStart): Promise<Response> => {
    if (f.retry && !start.retry) {
      deps.warn("web_login_retried", { severity: "INFO", reason: f.reason });
      return startLogin(c, { path: start.path, retry: true });
    }
    const again = own(start.path);
    switch (f.outcome) {
      case "stale":
        deps.warn("web_login_callback_invalid", { severity: "INFO", reason: f.reason });
        return page(c, stalePage(again), 400);
      case "unconfirmed":
        deps.warn("web_login_callback_invalid", { severity: "INFO", reason: f.reason });
        return page(c, unconfirmedPage(again), 502);
      case "failed":
        deps.warn("web_login_failed", { severity: "ERROR", reason: f.reason });
        return page(c, unconfirmedPage(again), 502);
      case "misconfigured":
        deps.warn("web_login_failed", { severity: "ERROR", reason: f.reason });
        return page(c, misconfiguredPage(again), 502);
    }
  };

  app.use("*", contextStorage());

  // code と state の入った URL を、画面が読む CSS の要求の Referer に載せないため
  app.use(CALLBACK, async (c, next) => {
    await next();
    c.res.headers.set("referrer-policy", "no-referrer");
    c.res.headers.set("cache-control", "no-store");
  });

  app.use("*", async (c, next) => {
    const host = c.req.header("host");
    if (host === ownHost) return next();
    if (isPage(c)) return c.redirect(own(pathOf(c)), 302);
    deps.warn("origin_rejected", { severity: "WARNING", host: kindOf(host) });
    return plain(c, 403, "この操作は受け付けられません。画面を開き直してください");
  });

  app.get(CALLBACK, async (c, next) => {
    if (c.req.method !== "GET") return next();
    const browser = readBrowser(getCookie(c, BROWSER_COOKIE, "host"));
    const value = c.req.query("state");
    const state = browser === undefined ? undefined : readState(key, browser, value, deps.now());
    if (sessionOf(c) !== undefined) return c.redirect(own(state?.path ?? "/"), 303);

    const invalid = (reason: string) => deps.warn("web_login_callback_invalid", { severity: "INFO", reason });
    const again = own(state?.path ?? "/");
    // state より先に見るのは、許可しなかったときの戻りに state が付かないため
    const error = c.req.query("error");
    if (error === "access_denied") {
      invalid("denied");
      return page(c, deniedPage(again), 403);
    }
    if (error !== undefined) {
      invalid(error === "server_error" ? "server_error" : "other_error");
      return page(c, stalePage(again), 400);
    }
    if (browser === undefined || value === undefined || state?.kind !== "ok") {
      invalid(state === undefined ? "state_mismatch" : "state_expired");
      return page(c, stalePage(again), 400);
    }
    const code = c.req.query("code") ?? "";
    if (!CODE_PATTERN.test(code)) {
      invalid("code_shape");
      return page(c, stalePage(again), 400);
    }

    const verdict = await identify(code, verifierOf(key, browser, value));
    if (Result.isFailure(verdict)) return failed(c, verdict.error, state);
    const { user } = verdict.value;
    if (verdict.value.kind === "rejected") {
      deps.warn("web_login_rejected", { severity: "WARNING", sub: user.sub, reason: verdict.value.reason });
      return page(c, rejectedPage(verdict.value.reason, user.email, again), 403);
    }
    deps.warn("web_login", { severity: "INFO", sub: user.sub, email: user.email });
    setSession(c, signSession(key, config.origin, user, deps.now()), SESSION_TTL_MS / 1000);
    return c.redirect(again, 303);
  });

  app.get(LOGGED_OUT, async (c, next) => {
    if (c.req.method !== "GET") return next();
    return sessionOf(c) === undefined ? page(c, loggedOutPage()) : c.redirect(own("/"), 303);
  });

  // セッションが無くても受けるのは、期限の切れた画面で押した人にログインを求めないため
  app.post("/auth/logout", (c) => {
    const origin = c.req.header("origin");
    if (origin !== config.origin) {
      deps.warn("origin_rejected", { severity: "WARNING", origin: kindOf(origin) });
      return plain(c, 403, "この操作は受け付けられません。画面を開き直してください");
    }
    const user = sessionOf(c);
    // セッションの無いログアウトを記録しないのは、外の誰でも、消せない監査ログに行を足せるため
    if (user !== undefined) deps.warn("web_logout", { severity: "INFO", sub: user.sub, email: user.email });
    setSession(c, "", 0);
    c.header("clear-site-data", '"cache"');
    c.header("cache-control", "no-store");
    return c.redirect(own(LOGGED_OUT), 303);
  });

  app.use("*", async (c, next) => {
    // ログイン前の画面が使う CSS。中身は公開のリポジトリにある
    if (c.req.method === "GET" && c.req.path === "/static/app.css") return next();
    const user = sessionOf(c);
    if (user === undefined) {
      if (isPage(c)) return startLogin(c, { path: pathOf(c), retry: false });
      if (!isRead(c) && wantsPage(c)) return page(c, expiredFormPage(), 401);
      return plain(c, 401, "ログインが切れています。画面を開き直してください");
    }
    const origin = c.req.header("origin");
    // Host から組み立てた origin と比べないのは、IAP の前段が無く、Host を決めるのが要求を送る側のため
    if (!isRead(c) && origin !== config.origin) {
      deps.warn("origin_rejected", { severity: "WARNING", origin: origin ?? null, path: c.req.path });
      return plain(c, 403, "この操作は受け付けられません。画面を開き直してください");
    }
    c.set("user", user);
    c.set("logout", true);
    await next();
  });
}
