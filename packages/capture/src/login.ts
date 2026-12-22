import { errors, type BrowserContext, type ElementHandle, type Page } from "playwright";
import type { SiteConfig, Viewport } from "@vg/shared/config";
import type { Gate } from "./browser.ts";
import type { Credentials } from "./secrets.ts";

export type Role = SiteConfig["roles"][number];

/** 決まった種類だけを返す。Playwright の例外の文には、Call log に入力した値が載るため（spec §6） */
export type LoginFailure = "login_page_failed" | "login_page_moved" | "login_form_missing" | "login_form_rejected" | "login_success_on_login_page" | "login_timeout" | "login_not_confirmed";

/** その画面幅で、ログインしている画面にだけある要素のセレクタ（spec §4.1。スキーマで画面幅ごとの指定が揃っている） */
export const successSelector = (role: Role, viewport: Viewport): string => {
  const success = role.login.success;
  return typeof success === "string" ? success : success[viewport]!;
};

/**
 * 入力欄がログインのページの文書（メインフレーム）にあり、パスワードの欄が input[type=password] で、フォームの送信先（action を書いた
 * フォームなら）がログインの送信先と同じ origin とパスか。設定のセレクタで、パスワードを別の欄や別の送信先へ向けさせないため（spec §6）
 */
async function acceptsCredentials(page: Page, username: ElementHandle, password: ElementHandle, loginUrl: URL, postUrl: URL): Promise<boolean> {
  const main = page.mainFrame();
  if ((await username.ownerFrame()) !== main || (await password.ownerFrame()) !== main) return false;
  // 要素の文書がログインのページか。要素を取る直前の URL の確認と、要素を取るあいだに遷移した文書の要素を取り違えないため
  return password.evaluate((el, [other, login, post]) => {
    const onLogin = (e: Element) => e.ownerDocument.location.origin === new URL(login).origin && e.ownerDocument.location.pathname === new URL(login).pathname;
    if (!(el instanceof HTMLInputElement) || el.type !== "password" || !onLogin(el) || !(other instanceof Element) || !onLogin(other)) return false;
    const form = el.form;
    if (!form?.hasAttribute("action")) return true;
    const action = new URL(form.action);
    const target = new URL(post);
    return action.origin === target.origin && action.pathname === target.pathname;
  }, [username, loginUrl.href, postUrl.href] as const);
}

/** ms を過ぎたら TimeoutError で失敗する（ページの JS がメインスレッドを止めると、要素の評価が返らないため） */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  work.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new errors.TimeoutError("ログインの入力欄の確かめが終わりませんでした")), ms); });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

const PAGE_CLOSE_LIMIT_MS = 10_000;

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
    // 成功の要素がログインのページにもある設定（共通のヘッダーなど）では、送信の前から成功と判定してしまう。設定の誤りとしてログインの失敗にする
    if ((await page.locator(successSelector(role, viewport)).count()) > 0) return "login_success_on_login_page";
    if (!onLoginPage()) return "login_page_moved";
    const postUrl = new URL(role.login.postUrl ?? role.login.url, baseUrl);
    // 入力する要素を先に取り、確かめた要素にだけ入力する。セレクタはフレームをまたげる（>> internal:control=enter-frame）ので、
    // ページの URL を確かめても、別の origin の iframe の欄に入力しうるため。要素は文書に結び付くので、確かめた後に遷移されても別の文書には入力しない
    const username = await page.locator(role.login.username).first().elementHandle({ timeout: timeouts.stepMs });
    const password = await page.locator(role.login.password).first().elementHandle({ timeout: timeouts.stepMs });
    // ページの中の確かめ（acceptsCredentials）は移った先の文書の JS に偽られうるので、要素を取った後にブラウザの外でも確かめる。
    // その後に遷移すれば要素は使えなくなり、入力は例外になる
    if (!onLoginPage()) return "login_page_moved";
    if (!(await within(acceptsCredentials(page, username, password, loginUrl, postUrl), timeouts.stepMs))) return "login_form_rejected";
    await username.fill(credentials.username, { timeout: timeouts.stepMs });
    await password.fill(credentials.password, { timeout: timeouts.stepMs });
    if (!onLoginPage()) return "login_page_moved";
    gate.openLogin(postUrl.href);
    await page.locator(role.login.submit).click({ timeout: timeouts.stepMs });
    const signedIn = await page.locator(successSelector(role, viewport)).first().waitFor({ state: "attached", timeout: timeouts.stepMs })
      .then(() => true, () => false);
    return signedIn ? undefined : "login_not_confirmed";
  } catch (e) {
    return e instanceof errors.TimeoutError ? "login_timeout" : "login_page_failed";
  } finally {
    gate.closeLogin();
    // 上限を外さないのは、close が返らない Chromium の不具合（#388。起動引数で止めている）の上流の修正が一度取り消されており、版を上げたときに
    // 返らなくなっても止めないため
    await within(page.close(), PAGE_CLOSE_LIMIT_MS).catch(() => {});
  }
}
