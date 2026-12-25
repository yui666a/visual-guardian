import { viewportSchema, type SiteConfig } from "@vg/shared/config";
import { RUN_KIND_NAMES, type RunKind } from "@vg/shared/models";
import { coolsAt, needsCleanup, type SiteForm } from "@vg/shared/site-edit";
import type { Retired } from "@vg/shared/site-generation";
import { html } from "hono/html";
import type { BasicStatus } from "./site-secrets.ts";
import { buttonClass, layout, REQUIRED, VIEWPORT_TEXT, type Html } from "./views.ts";

export const SITES_PATH = "/sites";
export const sitePath = (siteId: string, tail = "settings"): string => `/sites/${encodeURIComponent(siteId)}/${tail}`;

/** 送られてきた値を文にする。知らない値はそのまま出す */
export const viewportText = (v: string): string => {
  const known = viewportSchema.safeParse(v);
  return known.success ? VIEWPORT_TEXT[known.data] : v;
};
export const MIGRATING_TEXT = "移行が済むまで変更できません。デプロイ担当が枠への移行を終えると、ここから変えられるようになります。";
export const CONFIG_UNREADABLE_TEXT = "サイト設定を読めませんでした。しばらくしてから開き直してください。";
const NO_SLOT_TEXT = "空いている枠がありません。エンジニアに枠の追加を頼んでください。";

const day = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" });
const minute = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

/** 毎日の見守りは本番だけを撮るので、本番の無いサイトを「見守り中」と出さない */
export function stateText(site: Pick<SiteConfig, "state" | "environments">): string {
  if (site.state === "onboarding") return "準備中（毎朝は撮りません）";
  if (site.state === "paused") return "停止中（毎朝は撮りません）";
  return site.environments.prod === undefined ? "使用中（毎朝の撮影はありません）" : "見守り中";
}

/** tone は枠の種類。ok は済んだこと、danger は失敗、warn は注意か成否の分からないこと、info はどれでもない案内 */
export type Notice = Readonly<{ tone: "ok" | "info" | "warn" | "danger"; text: string }>;
const noticeLine = (n: Notice): Html => html`<p class="${n.tone === "info" ? "box" : `box ${n.tone}`}" role="status">${n.text}</p>`;

// ---- 使えなくなる「前」 ----

export type PendingBefore = Readonly<{ runId: string; kind: RunKind; startedAt: Date; by: string }>;
export const BEFORES_TEXT = "この変更をすると、更新前・デプロイ前に撮ってある次の「前」が、「後」と比べられなくなります。これから「後」を撮る・撮り直す予定や、直した版を同じ「前」で確かめ直す予定が無いことを、撮った人に確かめてください。";

/** 出した「前」の ID を一緒に送らせるのは、確かめているあいだに撮られた「前」を、出さずに捨てないため */
const beforesField = (befores: readonly PendingBefore[]): Html => html`<fieldset><legend>使えなくなる「前」</legend>
${befores.map((b) => hidden("shownBefores", b.runId))}
<ul>${befores.map((b) => html`<li><a href="/runs/${encodeURIComponent(b.runId)}">${RUN_KIND_NAMES[b.kind]}</a>（${minute.format(b.startedAt)}、${b.by}）</li>`)}</ul>
<label class="choice"><input type="checkbox" name="dropBefores" value="yes" required><span>使えなくなってよい（撮った人に確かめました）${REQUIRED}</span></label>
</fieldset>`;

const hidden = (name: string, value: string): Html => html`<input type="hidden" name="${name}" value="${value}">`;
const hostOf = (site: SiteConfig): string => {
  const url = (site.environments.prod ?? site.environments.stg)?.baseUrl;
  return url === undefined ? "" : new URL(url).origin;
};

// ---- 一覧 ----

export type SitesPageInput = Readonly<{
  sites: readonly SiteConfig[];
  beforeSlots: boolean;
  slots: readonly string[];
  free: readonly string[];
  staticEgressSlots: readonly string[];
  retired: readonly Retired[];
  notice?: Notice;
  now: Date;
}>;

/** 空きに戻るのを待っている枠。同じ枠の記録は 1 行にまとめ、一番遅い条件を出す */
function waitingSlots(input: SitesPageInput): readonly Readonly<{ slot: string; records: readonly Retired[]; cleanup: boolean; until: Date; fixedIp: boolean }>[] {
  const using = new Set(input.sites.map((s) => s.slot));
  return input.slots.flatMap((slot) => {
    if (using.has(slot) || input.free.includes(slot)) return [];
    const records = input.retired.filter((r) => r.slot === slot);
    const until = new Date(Math.max(0, ...records.map((r) => coolsAt(r).getTime())));
    return [{ slot, records, cleanup: records.some(needsCleanup), until, fixedIp: input.staticEgressSlots.includes(slot) }];
  });
}

export function sitesPage(input: SitesPageInput): Html {
  const waiting = waitingSlots(input);
  return layout("サイト", html`<h1>サイト</h1>
${input.notice === undefined ? "" : html`${noticeLine(input.notice)}`}
${input.beforeSlots
  ? html`<p class="box warn">${MIGRATING_TEXT}</p>`
  : html`<p>空き枠：${input.free.length} / ${input.slots.length}</p>
${input.free.length === 0 ? html`<p class="box warn">${NO_SLOT_TEXT}</p>` : html`<p class="buttons"><a class="button primary" href="/sites/new">サイトを足す</a></p>`}`}
${input.sites.length === 0 ? html`<p>サイトはまだありません</p>` : html`<table>
<thead><tr><th>名前</th><th>状態</th><th>URL</th><th>枠</th></tr></thead>
<tbody>
${input.sites.map((s) => html`<tr><td data-label="名前"><a href="${sitePath(s.id)}">${s.name}</a></td><td data-label="状態"><span class="${s.state !== "active" ? "badge warn" : s.environments.prod === undefined ? "badge" : "badge ok"}">${stateText(s)}</span></td><td data-label="URL"><span class="url">${hostOf(s)}</span></td><td data-label="枠">${s.slot}</td></tr>`)}
</tbody>
</table>`}
${waiting.length === 0 ? "" : html`<h2>空きに戻るのを待っている枠</h2>
<ul>
${waiting.map((w) => html`<li><strong>${w.slot}</strong>${w.records.length === 0 ? "" : html`（${w.records.map((r) => `${r.siteId}：${day.format(new Date(r.removedAt))}`).join("、")}）`}
${w.until > input.now ? html`<br>${day.format(w.until)} までは使いません（前のサイトの画像が消えるのを待ちます）` : ""}
${w.cleanup ? html`<br>デプロイ担当が、名前が <code>vg-${w.slot}-</code> で始まるシークレット（<code>vg-${w.slot}-prod-basic</code> は除く）を消してデプロイした後に、空きに戻ります` : ""}
${w.fixedIp ? html`<br>固定の IP の枠です。デプロイ担当が <code>static_egress_slots</code> から外すまで使いません` : ""}</li>`)}
</ul>`}`);
}

// ---- フォーム ----

/** 送った内容の誤り。detailsOpen は、詳細の欄の誤りのとき（閉じたままだと、誤りの場所が見えない） */
export type FormProblems = Readonly<{ texts: readonly string[]; detailsOpen: boolean; link?: Readonly<{ href: string; text: string }> }>;

const problemsBlock = (p: FormProblems | undefined): Html | "" => p === undefined ? "" : html`<section class="box danger" role="alert" tabindex="-1" data-problems>
<h2>保存できませんでした</h2>
<ul>${p.texts.map((t) => html`<li class="comment">${t}</li>`)}</ul>
${p.link === undefined ? "" : html`<p><a href="${p.link.href}">${p.link.text}</a></p>`}
</section>`;

/** 値は、送った内容を出し直すときも入れない */
const credentialFields = (attrs: Html, required = false): Html => html`<p><label>ユーザー名${required ? REQUIRED : ""}<br><input type="text" name="basicUser" autocomplete="off" autocapitalize="none" autocorrect="off" maxlength="1000" ${attrs}></label></p>
<p><label>パスワード${required ? REQUIRED : ""}<br><input type="password" name="basicPassword" autocomplete="new-password" maxlength="1000" ${attrs}></label></p>`;
const basicAuthFields = (form: SiteForm, note: Html): Html => html`<fieldset><legend>Basic 認証（本番）</legend>
<label class="choice"><input type="checkbox" name="basicAuth" value="on"${form.basicAuth ? html` checked` : ""} aria-describedby="basic-note"> 要る</label>
${credentialFields(html`aria-describedby="basic-note"`)}
<div class="note" id="basic-note">${note}</div>
</fieldset>`;
export const JUST_SET_TEXT = "入れた直後の撮影が Basic 認証で失敗したら、数分おいて撮り直してください。";

const commonFields = (form: SiteForm, basicNote: Html): Html => html`<p><label>名前${REQUIRED}<br><input type="text" name="name" value="${form.name}" required></label></p>
<p><label>URL<br><input type="url" name="url" value="${form.url}" placeholder="https://www.example.com" aria-describedby="url-note"></label><br><span class="note" id="url-note">本番のサイトの、https:// からドメインまで</span></p>
${basicAuthFields(form, basicNote)}
<fieldset><legend>画面の幅（1 つ以上）${REQUIRED}</legend>
${(["desktop", "mobile", "tablet"] as const).map((v) => html`<label class="choice"><input type="checkbox" name="viewports" value="${v}"${form.viewports.includes(v) ? html` checked` : ""}> ${VIEWPORT_TEXT[v]}</label>`)}
</fieldset>`;

const detailsField = (form: SiteForm, note: Html): Html => html`<p><label>設定（YAML）<br><textarea name="details" rows="14" spellcheck="false" autocapitalize="none" autocorrect="off" class="code" aria-describedby="details-note">${form.details}</textarea></label></p>
<div class="note" id="details-note">${note}
<p>パスワードは書かないでください（<code>login.password</code> に書くのは、入力欄のセレクタです）。書き方は設定の見本（config/sites/example.yaml）と同じです。</p></div>`;

export type NewSiteForm = SiteForm & Readonly<{ siteId: string; dataClass: string }>;

export function newSitePage(input: Readonly<{ form: NewSiteForm; key: string; free: number; problems?: FormProblems; blocked?: string }>): Html {
  const { form } = input;
  const title = "サイトを足す";
  if (input.blocked !== undefined) return layout(title, html`<h1>${title}</h1><p class="box warn">${input.blocked}</p><p><a class="button" href="${SITES_PATH}">サイトの一覧に戻る</a></p>`);
  if (input.free === 0) return layout(title, html`<h1>${title}</h1><p class="box warn">${NO_SLOT_TEXT}</p><p><a class="button" href="${SITES_PATH}">サイトの一覧に戻る</a></p>`);
  return layout(title, html`<h1>${title}</h1>
${problemsBlock(input.problems)}
<form method="post" action="/sites/new" class="decide" data-decide data-guard="${input.problems === undefined ? "" : "unsaved"}" data-no-enter autocomplete="off">
${hidden("key", input.key)}
${commonFields(form, html`<p>ブラウザがページの前にユーザー名とパスワードを聞いてくるサイトです。「要る」にしたら、両方を書いてください。${JUST_SET_TEXT}</p>`)}
<fieldset><legend>ログインした人しか見られない情報（個人情報など）が写りますか</legend>
<label class="choice"><input type="radio" name="dataClass" value="public"${form.dataClass === "confidential" ? "" : html` checked`}> 写らない（画像を 90 日残します）</label>
<label class="choice"><input type="radio" name="dataClass" value="confidential"${form.dataClass === "confidential" ? html` checked` : ""}> 写る（画像を 30 日で消します）</label>
<p class="note">足した後は変えられません</p>
</fieldset>
<details${input.problems?.detailsOpen === true || form.details !== "" || form.siteId !== "" ? html` open` : ""}><summary>詳細（サイト id・撮らないページ・無視する部分・STG など）</summary>
<p><label>サイト id<br><input type="text" name="siteId" value="${form.siteId}" pattern="[a-z0-9]{1,20}" autocapitalize="none" autocorrect="off" aria-describedby="id-note"></label><br><span class="note" id="id-note">英小文字と数字で 20 文字まで。空なら URL から作ります。足した後は変えられません</span></p>
${detailsField(form, html`<p>ログインのロールと、STG の Basic 認証は、足した後にサイトの画面で書いてください（名前に、足したときに決まる枠の名前が要ります）。</p>`)}
</details>
<p class="buttons"><button type="submit" class="primary">足して最初の撮影をする</button></p>
</form>`, { script: true });
}

// ---- サイトの画面 ----

export type SitePageInput = Readonly<{
  site: SiteConfig;
  form: SiteForm;
  hash: string;
  captureKey: string;
  beforeSlots: boolean;
  notices: readonly Notice[];
  problems?: FormProblems;
  befores?: readonly PendingBefore[];
  /** 枠の準備が済んでいるか。準備中のサイトだけで使う */
  prepared: boolean;
  basic: BasicStatus;
  /** 準備中のサイトの、一番新しい撮影 */
  lastRunId?: string;
  /** 一番新しい撮影を読めなかった。撮影の前と区別するのは、撮り直しを勧めないため */
  lastRunUnread?: boolean;
}>;

function basicNote({ site, basic }: SitePageInput): Html {
  const used = site.environments.prod?.basicAuthSecret !== undefined;
  const change = html`入れ直すときだけ、両方を書いてください。空なら変えません。URL のドメインを変えるときは、入れ直しが要ります。「要る」を外して保存すると、入れた値は使えなくなります。${JUST_SET_TEXT}`;
  switch (basic.kind) {
    case "unused": return html`<p>ブラウザがページの前にユーザー名とパスワードを聞いてくるサイトです。「要る」にしたら、両方を書いてください。</p>`;
    case "by_hand": return html`<p>設定済み。${change}</p>`;
    case "set": return html`<p>設定済み（${minute.format(basic.at)}、${basic.by}）。${change}</p>`;
    case "unfinished": return used
      ? html`<p class="warn"><strong>まだ入れられていません。</strong>前の操作が途中で失敗しました。両方を入れて保存してください。入れるまで、撮影が Basic 認証で失敗することがあります。</p>`
      : html`<p class="warn"><strong>前に入れた値を、まだ使えなくできていません。</strong>「保存する」を押すと、やり直します。撮影には使いません。</p>`;
  }
}

const prepareBlock = (input: SitePageInput): Html => html`<p><strong>枠の準備が済んでいません。</strong>済むまで、撮影と見守りを始められません。</p>
<form method="post" action="${sitePath(input.site.id, "prepare")}" class="decide" data-decide data-guard autocomplete="off">${hidden("hash", input.hash)}
${input.site.environments.prod?.basicAuthSecret === undefined ? "" : html`<fieldset><legend>準備に使う Basic 認証</legend>${credentialFields(html`required`, true)}</fieldset>`}
<p class="buttons"><button type="submit" class="primary">準備をやり直す</button></p></form>`;

const stopText = (site: SiteConfig): string => (site.environments.prod === undefined ? "使うのを止める" : "見守りを止める");
const stateForm = (input: SitePageInput, state: "active" | "paused", text: string): Html => html`<form method="post" action="${sitePath(input.site.id, "state")}" data-decide>
${hidden("hash", input.hash)}${hidden("state", state)}<button type="submit">${text}</button></form>`;

function stateBlock(input: SitePageInput): Html {
  const { site } = input;
  const prod = site.environments.prod !== undefined;
  const start = prod ? "見守りを始める" : "使い始める";
  const buttons = ((): Html => {
    switch (site.state) {
      case "onboarding":
        return html`${prod ? html`<form method="post" action="${sitePath(site.id, "first-capture")}" data-decide>${hidden("key", input.captureKey)}<button type="submit"${buttonClass(input.lastRunId === undefined && input.lastRunUnread !== true)}>最初の撮影をする</button></form>` : ""}
${stateForm(input, "active", start)}`;
      case "active":
        return stateForm(input, "paused", stopText(site));
      case "paused":
        return stateForm(input, "active", start);
    }
  })();
  const guide = site.state !== "onboarding" ? "" : prod
    ? html`<p>最初の撮影の結果で「新しいページ」を承認してから、「見守りを始める」を押してください。押すまで、毎朝の撮影はなく、通知チャンネルには失敗の知らせのほかは出ません。</p>${input.lastRunId === undefined ? "" : html`<p><a href="/runs/${encodeURIComponent(input.lastRunId)}">一番新しい撮影の結果</a></p>`}`
    : html`<p>本番の URL が無いので、毎朝の撮影はありません。${site.kind === "app"
      ? html`<a href="${sitePath(site.id, "release-check")}">リリース前チェック</a>`
      : html`<a href="${sitePath(site.id, "update?env=stg")}">更新前後チェック</a>`}で使います。「使い始める」を押すまで、結果は通知チャンネルに出ません。</p>`;
  return html`<section class="box"><h2>状態：${stateText(site)}</h2>
${input.beforeSlots ? guide : site.state === "onboarding" && !input.prepared ? prepareBlock(input) : html`${guide}
<div class="buttons">${buttons}</div>`}
</section>`;
}

export function sitePage(input: SitePageInput): Html {
  const { site, form } = input;
  const title = `サイトの設定（${site.name}）`;
  return layout(title, html`<h1>${title}</h1>
<p><a href="${SITES_PATH}">サイトの一覧</a></p>
${input.notices.map((n) => noticeLine(n))}
${problemsBlock(input.problems)}
${stateBlock(input)}
<h2>設定</h2>
<dl class="meta">
<dt>サイト id</dt><dd>${site.id}</dd>
<dt>枠</dt><dd>${site.slot}</dd>
<dt>ログインした人しか見られない情報</dt><dd>${site.dataClass === "confidential" ? "写る（画像を 30 日で消す）" : "写らない（画像を 90 日残す）"}</dd>
</dl>
${input.beforeSlots ? html`<p class="box warn">${MIGRATING_TEXT}</p>` : html`<form method="post" action="${sitePath(site.id)}" class="decide" data-decide data-guard="${input.problems === undefined ? "" : "unsaved"}" autocomplete="off">
${hidden("hash", input.hash)}
${commonFields(form, basicNote(input))}
<details${input.problems?.detailsOpen === true ? html` open` : ""}><summary>詳細（撮らないページ・無視する部分・ログインのロール・STG など）</summary>
${detailsField(form, html`<p>ロールと STG の Basic 認証のシークレットの名前は、<code>vg-${site.slot}-</code> で始めます。</p>`)}
</details>
${input.befores === undefined ? "" : beforesField(input.befores)}
<p class="buttons"><button type="submit" class="primary">保存する</button></p>
</form>
<h2>サイトを外す</h2>
<p><a href="${sitePath(site.id, "remove")}">このサイトを外す</a></p>`}`, { script: true });
}

export function removePage(input: Readonly<{ site: SiteConfig; hash: string; befores?: readonly PendingBefore[] }>): Html {
  const { site } = input;
  const title = `サイトを外す（${site.name}）`;
  return layout(title, html`<h1>${title}</h1>
<section class="box warn">
<p><strong>戻せません。</strong>外すと、このサイトは撮られなくなります。</p>
<ul>
<li>同じサイト id（${site.id}）では、もう足せません（記録と基準の画像が、この id で残るため）</li>
<li>使っていた枠（${site.slot}）は、しばらく空きに戻りません</li>
${site.environments.prod?.basicAuthSecret === undefined ? "" : html`<li>入れた Basic 認証のパスワードは、使えなくなります</li>`}
${site.state === "active" ? html`<li>しばらく止めたいだけなら、<a href="${sitePath(site.id)}">サイトの画面</a>の「${stopText(site)}」を使ってください</li>` : ""}
</ul>
${input.befores === undefined ? "" : html`<p role="alert">${BEFORES_TEXT}</p>`}
<form method="post" action="${sitePath(site.id, "remove")}" class="decide" data-decide>${hidden("hash", input.hash)}${input.befores === undefined ? "" : beforesField(input.befores)}<p class="buttons"><button type="submit" class="danger">外す</button></p></form>
</section>
<p><a class="button" href="${sitePath(site.id)}">外さずに戻る</a></p>`, { script: true });
}

/** 準備中のサイトの撮影の結果。retry は、撮り直せば済む失敗。other は、撮影中か、画面に出ている理由のとおりに待つもの（ほかの撮影との重なり、担当の確認待ちなど） */
export type FirstShot = "shot" | "not_shot" | "retry" | "other";
/** 準備中のサイトの撮影の結果に出す、次にすること */
export function onboardingGuide(site: SiteConfig, result: FirstShot, fixedIp: boolean): Html {
  const screen = html`<a href="${sitePath(site.id)}">サイトの画面</a>`;
  if (result === "other") return html`<section class="box"><p>このサイトは準備中です。設定は${screen}で変えられます。</p></section>`;
  if (result === "shot") return html`<section class="box"><p>このサイトは準備中です。撮れたページを確かめて「新しいページ」を承認したら、${screen}で「見守りを始める」を押してください。</p></section>`;
  if (result === "retry") return html`<section class="box warn"><p>次にすること：${screen}で「最初の撮影をする」を押し直してください。続くときは運用チームに連絡してください。</p></section>`;
  const basic = site.environments.prod?.basicAuthSecret !== undefined;
  return html`<section class="box warn"><p>次にすること：${screen}で URL${basic ? "と Basic 認証" : "と、Basic 認証が要らないか"}を確かめて直し、「最初の撮影をする」を押してください。${basic ? JUST_SET_TEXT : ""}${fixedIp ? "固定の IP から撮るサイトなので、URL を変えた後は、デプロイ担当が許すまで撮れません。" : ""}続くときは運用チームに連絡してください。</p></section>`;
}

// ---- 断る画面 ----

export type NextLink = Readonly<{ href: string; text: string }>;
export const TO_TOP: NextLink = { href: "/", text: "トップに戻る" };
export const SHOW_FAILED_TITLE = "画面を表示できませんでした";
export const START_FAILED_TITLE = "チェックを始められませんでした";
/** 起動は届いて、応答だけが失われたことがある */
export const CHECK_STARTED_TEXT = "押し直す前に、トップの「最近のチェック」に出ていないか確かめてください";

/**
 * 送った内容を読むだけの形で出す。送り直せるフォームにしないのは、押し直すだけでほかの人の変更を上書きできてしまうため。
 * ブラウザの「戻る」を案内しないのは、autocomplete="off" のフォームでは、戻っても書いた内容が残るとは限らないため。
 * title は、設定の変更でない操作のとき
 */
export const refusedPage = (input: Readonly<{ title?: string; text: string; next: NextLink; also?: NextLink; sent?: Readonly<Record<string, string>>; uncertain?: boolean }>): Html => {
  const title = input.title ?? (input.uncertain === true ? "変更できたか分かりません" : "変更できませんでした");
  return layout(title, html`<h1>${title}</h1>
<p class="box ${input.uncertain === true ? "warn" : "danger"}" role="alert">${input.text}</p>
<p class="buttons"><a class="button" href="${input.next.href}">${input.next.text}</a>${input.also === undefined ? "" : html`<a class="button" href="${input.also.href}">${input.also.text}</a>`}</p>
${input.sent === undefined ? "" : html`<h2>送った内容${input.uncertain === true || input.title !== undefined ? "" : "（保存していません）"}</h2>
<dl class="sent">${Object.entries(input.sent).map(([k, v]) => html`<dt>${k}</dt><dd><pre class="code">${v === "" ? "（空）" : v}</pre></dd>`)}</dl>`}`);
};

export const NOT_PREPARED_TEXT = "枠の準備が済んでいません。サイトの画面の「準備をやり直す」を押してください。";
export const notPreparedPage = (siteId: string, sent?: Readonly<Record<string, string>>): Html =>
  refusedPage({ title: START_FAILED_TITLE, text: NOT_PREPARED_TEXT, next: { href: sitePath(siteId), text: "サイトの画面を開く" }, ...(sent === undefined ? {} : { sent }) });

export const lockText = (lock: Readonly<{ holder: string; acquiredAt: Date }>): string =>
  `デプロイ中です。終わってからやり直してください（${lock.holder} が ${minute.format(lock.acquiredAt)} に始めました）。長く続くときは、この人かデプロイ担当に連絡してください。`;
