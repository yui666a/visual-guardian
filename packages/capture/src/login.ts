import { errors, type BrowserContext } from "playwright";
import type { SiteConfig, Viewport } from "@vg/shared/config";
import type { Gate } from "./browser.ts";
import type { Credentials } from "./secrets.ts";

export type Role = SiteConfig["roles"][number];

/** 決まった種類だけを返す。Playwright の例外の文には、Call log に入力した値が載るため（spec §6） */
export type LoginFailure = "login_page_failed" | "login_page_moved" | "login_form_missing" | "login_timeout" | "login_not_confirmed";

/** その画面幅で、ログインしている画面にだけある要素のセレクタ（spec §4.1。スキーマで画面幅ごとの指定が揃っている） */
export const successSelector = (role: Role, viewport: Viewport): string => {
  const success = role.login.success;
  return typeof success === "string" ? success : success[viewport]!;
};

export type LoginTimeouts = Readonly<{ pageMs: number; stepMs: number }>;
export const LOGIN_TIMEOUTS: LoginTimeouts = { pageMs: 60_000, stepMs: 30_000 };

/**
 * ログインのページを別のページで開いて入力・送信し、成功の要素が DOM に付くまで待つ（spec §5.2-2）。ページは撮らずに閉じ、セッションは
 * コンテキストの Cookie にだけ残る。ログインの送信先への POST は、この手順のあいだだけ通す（spec §5.3）
 */
export async function logIn(
  context: BrowserContext, gate: Gate, baseUrl: string, role: Role, viewport: Viewport, credentials: Credentials, timeouts: LoginTimeouts = LOGIN_TIMEOUTS,
): Promise<LoginFailure | undefined> {
  const loginUrl = new URL(role.login.url, baseUrl);
  const page = await context.newPage().catch(() => undefined);
  if (!page) return "login_page_failed";
  // 入力と送信の直前に確かめる。同じ origin のリダイレクトで別のサイトへ移ったページ（リダイレクトの後の要求は route を通らない）に、
  // パスワードを入力・送信しないため（spec §6）
  const onLoginPage = () => {
    const now = URL.parse(page.url());
    return now !== null && now.origin === loginUrl.origin && now.pathname === loginUrl.pathname;
  };
  try {
    await page.goto(loginUrl.href, { waitUntil: "load", timeout: timeouts.pageMs });
    // 欄が無いこと（セレクタの書き誤りなど）を、入力の時間切れ（サーバーが遅い）と分けて残す
    const attached = (selector: string) => page.locator(selector).first().waitFor({ state: "attached", timeout: timeouts.stepMs }).then(() => true, () => false);
    if (!(await attached(role.login.username)) || !(await attached(role.login.password))) return onLoginPage() ? "login_form_missing" : "login_page_moved";
    if (!onLoginPage()) return "login_page_moved";
    await page.locator(role.login.username).fill(credentials.username, { timeout: timeouts.stepMs });
    await page.locator(role.login.password).fill(credentials.password, { timeout: timeouts.stepMs });
    if (!onLoginPage()) return "login_page_moved";
    gate.openLogin(new URL(role.login.postUrl ?? role.login.url, baseUrl).href);
    await page.locator(role.login.submit).click({ timeout: timeouts.stepMs });
    const signedIn = await page.locator(successSelector(role, viewport)).first().waitFor({ state: "attached", timeout: timeouts.stepMs })
      .then(() => true, () => false);
    return signedIn ? undefined : "login_not_confirmed";
  } catch (e) {
    return e instanceof errors.TimeoutError ? "login_timeout" : "login_page_failed";
  } finally {
    gate.closeLogin();
    await page.close().catch(() => {});
  }
}
