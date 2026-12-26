import { html } from "hono/html";
import type { RejectReason } from "./mattermost-login.ts";
import { layout, type Html } from "./views.ts";

// ログインの前に出す画面。app.js を読み込まないのは、ログインの前に答える経路を CSS だけにするため

const retryLink = (href: string): Html => html`<p><a class="button" href="${href}">もう一度ログインする</a></p>`;

/** 移動は応答の Refresh ヘッダーで始まる。リンクは、それを止めているブラウザのため */
export const movingPage = (href: string): Html =>
  layout("ログイン", html`<h1>Mattermost に移動しています</h1>
<p>移動しないときは、次のリンクを開いてください。</p>
<p><a class="button" href="${href}">Mattermost でログインする</a></p>`);

export const expiredFormPage = (): Html =>
  layout("ログインが切れています", html`<h1>ログインが切れています</h1>
<div class="box danger" role="alert"><p><strong>送った内容は記録していません。</strong>次の順に進むと、同じ内容を送り直せます。</p>
<ol>
<li><a class="button" href="/" target="_blank" rel="noopener">別のタブでログインする</a>（同じ人でログインしてください。送り直した内容は、ログインした人の名前で記録されます）</li>
<li>このタブに戻り、画面を再読み込みします。</li>
<li>ブラウザがもう一度送るかを確かめるので、送ることを選びます。</li>
</ol>
<p>その前に「戻る」やほかのリンクを押すと、書いた内容は消えます。</p></div>`);

const REJECT_TEXT = {
  not_member: "このアカウントは、この画面を使えるチームのメンバーではありません。",
  guest: "ゲストのアカウントでは、この画面を使えません。",
  bot: "ボットのアカウントでは、この画面を使えません。",
  deactivated: "このアカウントは無効になっています。",
  email: "このアカウントのメールアドレスが空か、使えない形です。",
} as const satisfies Readonly<Record<RejectReason, string>>;

export const rejectedPage = (reason: RejectReason, email: string, href: string): Html =>
  layout("この画面を使えません", html`<h1>この画面を使えません</h1>
<div class="box danger" role="alert"><p>${REJECT_TEXT[reason]}</p>
<p>ログインしたアカウント: ${email === "" ? "（メールアドレスなし）" : email}</p></div>
<p>使う必要があるときは、運用チームに連絡してください。使えるようになった後や、Mattermost からログアウトして別のアカウントに替えた後は、もう一度ログインしてください。</p>
${retryLink(href)}`);

export const deniedPage = (href: string): Html =>
  layout("ログインしていません", html`<h1>ログインしていません</h1>
<p class="box">Mattermost で許可しなかったので、ログインしていません。この画面を使うには、許可が要ります。</p>
${retryLink(href)}`);

export const stalePage = (href: string): Html =>
  layout("ログインできませんでした", html`<h1>ログインできませんでした</h1>
<p class="box danger" role="alert">ログインの途中で時間がたったか、ほかのタブのログインと重なりました。</p>
${retryLink(href)}`);

export const unconfirmedPage = (href: string): Html =>
  layout("Mattermost に確かめられませんでした", html`<h1>Mattermost に確かめられませんでした</h1>
<p class="box danger" role="alert">しばらくしてから、もう一度ログインしてください。続くときは運用チームに連絡してください。</p>
${retryLink(href)}`);

export const misconfiguredPage = (href: string): Html =>
  layout("ログインの設定に誤りがあります", html`<h1>ログインの設定に誤りがあります</h1>
<p class="box danger" role="alert">このまま待っても直りません。運用チームに連絡してください。</p>
${retryLink(href)}`);

export const loggedOutPage = (): Html =>
  layout("ログアウトしました", html`<h1>ログアウトしました</h1>
<p class="box">Mattermost にはログインしたままです。この端末でこの画面を開くと、同じ人のまま入り直します。端末を離れるときは、Mattermost からもログアウトしてください。</p>
<p><a class="button" href="/">もう一度ログインする</a></p>`);
