import { BATCH_MAX } from "@vg/shared/approvals";

/**
 * 比較の画面の帯と画像の領域を 1 画面に収める（画像は領域の中でスクロールし、判断と詳細はその下に続く）画面の大きさ。
 * 狭い・低い画面（スマホ、小さい窓、拡大表示）では収めず、帯・画像・判断と詳細の欄を HTML の順のまま縦に積んでページ全体をスクロールさせる
 * （帯にボタンの無い判断が要る結果は、views.ts がその欄を画像より前に置く）
 */
const APP_MEDIA = "(min-width: 1024px) and (min-height: 500px)";

/** 比較の画面の「2 枚」を左右に並べる（これより狭ければ縦に並べる）画面の幅。CSS と、最初に「2 枚」を選ぶ app.js の両方で使う */
const SIDE_MEDIA = "(min-width: 768px)";

/** `/static/app.css`。Dockerfile は src だけを写すので、別のファイルにせず定数で持つ */
export const APP_CSS = `
:root {
  color-scheme: light; font-family: system-ui, -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif; line-height: 1.6;
  --ink: #1c2430; --muted: #535e6c; --page: #f4f6f8; --surface: #ffffff; --line: #d5dbe2; --control: #6b7685;
  --accent: #1f5cb8; --accent-strong: #17468d; --accent-soft: #e9f0fb;
  --ok: #1a6638; --ok-soft: #e6f4eb; --warn: #8a4300; --warn-soft: #fff1de; --danger: #b0231b; --danger-strong: #861912; --danger-soft: #fdecea; --quiet-soft: #e9edf1;
  --s1: 0.25rem; --s2: 0.5rem; --s3: 1rem; --s4: 1.5rem; --s5: 2.5rem; --radius: 8px; --page-width: 1120px;
}
[hidden] { display: none !important; }
body { margin: 0; color: var(--ink); background: var(--page); }
:focus-visible { outline: 3px solid var(--ink); outline-offset: 2px; }
header { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s1) var(--s3); padding: var(--s2) max(var(--s3), calc((100% - var(--page-width)) / 2)); background: var(--surface); border-bottom: 1px solid var(--line); }
h1, h2, ul.status strong, ul.sites a, .box, td[data-label="サイト"], td > a:not([href^="/runs/"]) { min-width: 0; overflow-wrap: anywhere; }
header > a { display: inline-flex; align-items: center; min-height: 44px; color: inherit; font-weight: bold; text-decoration: none; }
header .account { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s1) var(--s2); margin-left: auto; font-size: 0.875rem; overflow-wrap: anywhere; }
main { padding: var(--s4) var(--s3) var(--s5); max-width: var(--page-width); margin: 0 auto; }
h1 { font-size: 1.5rem; line-height: 1.4; margin: 0 0 var(--s3); }
h2 { font-size: 1.2rem; line-height: 1.4; margin: var(--s5) 0 var(--s2); }
h3 { font-size: 1rem; margin: var(--s4) 0 var(--s2); }
a { color: var(--accent); text-underline-offset: 0.15em; }
a:hover { color: var(--accent-strong); text-decoration-thickness: 2px; }
code, pre.code { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 0.875rem; }
.url, code { overflow-wrap: anywhere; word-break: break-all; }
.url { direction: ltr; unicode-bidi: isolate; }
.note { color: var(--muted); font-size: 0.875rem; }
.warn { color: var(--warn); }
.box { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); padding: var(--s3) var(--s4); margin: var(--s3) 0; }
.box > :first-child, .box > form > :first-child { margin-top: 0; }
.box > :last-child, .box > form > :last-child { margin-bottom: 0; }
.box.ok, .box.warn, .box.danger { border-left-width: 6px; color: var(--ink); }
.box.ok { background: var(--ok-soft); border-color: var(--ok); }
.box.warn { background: var(--warn-soft); border-color: var(--warn); }
.box.danger { background: var(--danger-soft); border-color: var(--danger); }
.badge { display: inline-block; font-size: 0.875rem; line-height: 1.5; padding: 0 0.6rem; border-radius: 999px; color: var(--ink); background: var(--quiet-soft); overflow-wrap: anywhere; }
.badge.ok { color: var(--ok); background: var(--ok-soft); }
.badge.warn { color: var(--warn); background: var(--warn-soft); }
.badge.danger { color: var(--danger); background: var(--danger-soft); }
.comment { white-space: pre-wrap; overflow-wrap: anywhere; }
button, a.button { display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box; min-height: 44px; padding: var(--s2) var(--s3); border: 1px solid var(--accent); border-radius: var(--radius); font: inherit; font-weight: bold; line-height: 1.3; text-decoration: none; cursor: pointer; color: var(--accent); background: var(--surface); }
button:hover:not(:disabled), a.button:hover { color: var(--accent-strong); background: var(--accent-soft); }
button.primary, a.button.primary { color: var(--surface); background: var(--accent); }
button.primary:hover:not(:disabled), a.button.primary:hover { color: var(--surface); background: var(--accent-strong); }
button.danger { color: var(--surface); background: var(--danger); border-color: var(--danger); box-shadow: inset 0 0 0 2px var(--danger), inset 0 0 0 4px var(--surface); }
button.danger:hover:not(:disabled) { color: var(--surface); background: var(--danger-strong); }
@media (forced-colors: active) { button.primary, a.button.primary { border-width: 3px; } button.danger { border: 5px double; } }
button:disabled { color: var(--muted); background: var(--quiet-soft); border-color: var(--line); box-shadow: none; cursor: default; }
.buttons { display: flex; flex-wrap: wrap; gap: var(--s2) var(--s3); }
input, textarea { font: inherit; color: inherit; accent-color: var(--accent); }
input[type="text"], input[type="url"], input[type="password"], textarea { width: 100%; box-sizing: border-box; min-height: 44px; padding: var(--s2) 0.75rem; border: 1px solid var(--control); border-radius: 6px; background: var(--surface); }
input[type="checkbox"], input[type="radio"] { flex: none; width: 24px; height: 24px; margin: 0; }
.req { font-size: 0.875rem; font-weight: bold; color: var(--danger); }
:is(main, section) > form.decide { max-width: 46rem; }
fieldset { min-width: 0; margin: var(--s3) 0; padding: var(--s2) var(--s3) var(--s3); border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); }
legend { padding: 0 var(--s1); font-weight: bold; }
.choice { display: inline-flex; align-items: center; gap: var(--s2); min-height: 44px; margin-right: var(--s4); }
.choice > span { min-width: 0; overflow-wrap: anywhere; }
summary { min-height: 44px; box-sizing: border-box; padding: 0.6rem 0; cursor: pointer; }
.decide textarea.code { font-family: ui-monospace, Menlo, Consolas, monospace; }
pre.code { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; }
dl.sent dt { font-weight: bold; }
dl.sent dd { margin: 0 0 var(--s3); padding: var(--s2) var(--s3); background: var(--surface); border: 1px solid var(--line); border-radius: 6px; }
table { border-collapse: collapse; width: 100%; background: var(--surface); border: 1px solid var(--line); }
th, td { min-width: 3em; border-bottom: 1px solid var(--line); padding: var(--s2) 0.75rem; text-align: left; vertical-align: top; }
th { background: var(--quiet-soft); font-size: 0.875rem; }
td > a[href^="/runs/"] { white-space: nowrap; }
@media (min-width: 1120px) { td > .badge { white-space: nowrap; } }
dl.meta { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--s1) var(--s3); margin: var(--s3) 0; }
dl.meta dt { color: var(--muted); }
dl.meta dd { margin: 0; overflow-wrap: anywhere; }
ul.status, ul.sites, ul.results { list-style: none; margin: var(--s2) 0 var(--s3); padding: 0; }
ul.status li, ul.results li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s1) var(--s3); padding: 0.75rem var(--s3); background: var(--surface); border: 1px solid var(--line); }
ul.status li + li, ul.results li + li { border-top: 0; }
ul.status li { min-height: 44px; box-sizing: border-box; }
ul.status strong { flex: 0 1 14rem; }
ul.status.todo li { border-left: 6px solid var(--warn); }
ul.sites { display: flex; flex-wrap: wrap; gap: var(--s2); }
ul.sites li { display: flex; flex-wrap: wrap; align-items: center; padding: 0 var(--s3); background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); }
ul.sites a { display: inline-flex; align-items: center; min-height: 44px; }
.lead { font-size: 1.2rem; font-weight: bold; margin: var(--s2) 0; }
ul.results .note, ul.results .url { flex: 0 1 auto; }
ul.results .url { flex-basis: 100%; }
ul.results:has([data-pick]:not([hidden])) li { position: relative; padding-left: 3.25rem; }
ul.results:has([data-pick]:not([hidden])) [data-pick] { position: absolute; left: var(--s3); top: 0.75rem; }
[data-js] > label:has([data-select-all]) { display: inline-flex; align-items: center; gap: var(--s2); min-height: 44px; padding-left: var(--s3); }
ul.decisions li { margin-bottom: var(--s2); }
@media (max-width: 1023px) {
  .box { padding: var(--s3); }
  table, tbody, tr, td { display: block; }
  table { background: none; border: 0; }
  thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  tr { margin-bottom: var(--s2); padding: var(--s2) var(--s3); background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); }
  td { display: grid; grid-template-columns: 8rem minmax(0, 1fr); gap: var(--s2); padding: var(--s1) 0; border: 0; overflow-wrap: anywhere; }
  td::before { content: attr(data-label); color: var(--muted); font-size: 0.875rem; }
  td > .badge { justify-self: start; }
  td:not([data-label]) { display: block; }
  dl.meta { grid-template-columns: fit-content(8rem) minmax(0, 1fr); }
}
.vh { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.pager { display: flex; flex-wrap: wrap; align-items: center; gap: 0 var(--s2); }
.pager a, .pager-end { position: relative; display: inline-flex; align-items: center; justify-content: center; width: 44px; height: 44px; box-sizing: border-box; border: 1px solid var(--control); border-radius: 50%; color: var(--ink); font-size: 1.5rem; line-height: 1; text-decoration: none; }
.pager a:hover { background: var(--accent-soft); }
.pager-end { border-color: var(--line); color: var(--muted); }
.pager [data-nav-status] { flex-basis: 100%; margin: 0; }
body:has(.review) { background: var(--surface); }
body:has(.review) > header { padding-inline: 1rem; }
body:has(.review) main { max-width: none; padding: 0; }
.review > [data-notice] { margin: 0.5rem 1rem; }
.bar { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 1rem; border-bottom: 1px solid var(--line); padding: 0.25rem 1rem 0.5rem; }
.bar p { margin: 0; }
.bar h1 { display: inline; margin: 0; font-size: 1.2rem; }
.bar-list, .bar-jump { display: inline-flex; align-items: center; min-height: 44px; }
.bar-page { flex: 1 1 100%; min-width: 0; }
.bar-status { display: flex; flex-wrap: wrap; align-items: center; gap: 0 0.75rem; }
.bar-decide .buttons { gap: 0.5rem; }
.bar-decide button { border-radius: 999px; padding-inline: 1.25rem; }
.views-switch { display: none; flex-wrap: wrap; gap: 0; border: 0; border-radius: 22px; margin: 0; padding: 0; min-width: 0; background: var(--quiet-soft); }
.views-switch legend { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.views-switch label { position: relative; display: inline-flex; align-items: center; min-height: 44px; box-sizing: border-box; padding: 0 1rem; border: 1px solid transparent; border-radius: 22px; cursor: pointer; }
.views-switch input, .tools input[type="checkbox"] { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
.stage figure { margin: 0; }
.stage img { display: block; max-width: 100%; height: auto; }
.stage figcaption, .slider-head { position: sticky; top: 0; z-index: 1; background: var(--surface); }
.stage figcaption { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0 0.5rem; min-height: 53px; box-sizing: border-box; padding: 0.25rem 1rem; border-bottom: 1px solid var(--line); font-weight: bold; }
.stage figcaption .note { font-weight: normal; }
.slider-ends { padding: 0 1rem; }
.stage > p { margin: 0.5rem 1rem; }
.tools { display: none; flex-wrap: wrap; align-items: center; gap: 0.25rem; }
.tools label { position: relative; display: inline-flex; align-items: center; min-height: 44px; box-sizing: border-box; padding: 0 0.75rem; border: 1px solid var(--control); border-radius: 6px; font-weight: normal; cursor: pointer; }
.shot { position: relative; display: inline-grid; max-width: 100%; vertical-align: top; }
.paint, .dim { display: none; position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
.paint { opacity: 0.6; }
.paint canvas { position: absolute; min-width: 4px; min-height: 4px; }
.f-slider { display: none; max-width: 100%; }
.slider-head { width: 0; min-width: 100%; }
.slider-head input { display: block; width: 100%; margin: 0; }
.slider-ends { font-size: 0.9rem; }
.slider-frame { display: inline-grid; max-width: 100%; vertical-align: top; }
.slider-frame img { grid-area: 1 / 1; }
.slider-frame .slider-top { width: 0; min-width: 100%; }
.side { box-sizing: border-box; padding: 0 1rem 1rem; border-top: 1px solid var(--line); }
.side h2 { margin-top: 1rem; }
@supports selector(:has(*)) {
  .views-switch, .tools { display: flex; }
  .shot > img { grid-area: 1 / 1; }
  .review:has(.views-switch) .stage > figure { display: none; }
  .review:has([value="side"]:checked) .stage > figure,
  .review:has([value="before"]:checked) .f-before,
  .review:has([value="after"]:checked) .f-after,
  .review:has([value="diff"]:checked) .f-diff { display: block; }
  .review:has([value="slider"]:checked) .f-slider { display: inline-block; }
  .f-after:not(:has([name="diff"]:checked)) .frames, .shot[data-paint="done"] .frames { display: none; }
  .f-after:has([name="diff"]:checked) [data-paint="done"] .paint,
  .f-after:has([name="spotlight"]:checked) .dim { display: block; }
  .views-switch label:has(:checked) { background: var(--surface); border-color: var(--control); font-weight: bold; }
  .tools label:has(:checked) { background: var(--accent-soft); border-color: var(--accent); color: var(--accent-strong); font-weight: bold; }
  :is(.views-switch, .tools) label:has(:focus-visible) { outline: 3px solid var(--ink); outline-offset: 2px; }
  @media (forced-colors: active) {
    .views-switch label:has(:checked) { border: 3px solid Highlight; padding: 0 calc(1rem - 2px); }
    .tools label:has(:checked) { border: 3px solid Highlight; padding: 0 calc(0.75rem - 2px); }
  }
  @media ${SIDE_MEDIA} {
    .review:has([value="side"]:checked) .stage { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; }
    .review:has([value="side"]:checked) .stage > p { grid-column: 1 / -1; }
    .review:has([value="side"]:checked) .f-before { align-self: stretch; border-right: 1px solid var(--line); }
  }
}
@media ${APP_MEDIA} {
  body:has(.review) { height: 100vh; height: 100dvh; display: flex; flex-direction: column; }
  body:has(.review) > header { padding: 0 1rem; }
  body:has(.review) > header :is(a, button) { min-height: 32px; padding-block: 0; }
  body:has(.review) main { flex: 1; min-height: 0; margin: 0; display: flex; flex-direction: column; }
  /* 最後の行は、下に判断と詳細が続くと分かるよう、欄の見出しだけを最初の画面に残す高さ。残りは行からはみ出してページのスクロールで見る */
  .review { flex: 1; min-height: 0; display: grid; grid-template-rows: auto auto minmax(20rem, 1fr) 3.5rem; grid-template-columns: minmax(0, 1fr); }
  .bar { grid-row: 1; display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto auto; padding-bottom: 0.25rem; }
  .bar-list { grid-column: 1; }
  .bar-page { grid-column: 2; }
  .views-switch { grid-column: 3; flex-wrap: nowrap; }
  .views-switch label { padding-inline: 0.75rem; white-space: nowrap; }
  .pager { grid-column: 4; max-width: 20rem; }
  .pager > span { white-space: nowrap; }
  .bar-decide { grid-column: 5; max-width: 15rem; }
  .bar-decide .buttons { justify-content: flex-end; flex-wrap: nowrap; }
  .bar-decide .note { line-height: 1.4; text-align: right; }
  .bar h1 { white-space: nowrap; }
  .bar-jump { min-height: 32px; }
  .to-stage { display: none; }
  .bar-url:has(a) { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
  .bar-url a:focus-visible { outline-offset: -2px; }
  .review > [data-notice] { grid-row: 2; }
  .stage { grid-row: 3; min-height: 0; overflow: auto; }
  .side { grid-row: 4; align-self: start; }
  .side > section { max-width: 60rem; }
}
@media ${APP_MEDIA} and (max-width: 1279px) {
  .bar { grid-template-columns: auto minmax(0, 1fr) auto auto; }
  .bar-list { grid-row: 1; }
  .bar-page { grid-row: 1; grid-column: 2 / 4; }
  .bar-decide { grid-row: 1; grid-column: 4; }
  .views-switch { grid-row: 2; grid-column: 1 / 3; justify-self: start; }
  .pager { grid-row: 2; grid-column: 3 / 5; justify-self: end; }
}
`;

/**
 * `/static/app.js`。スライダー、一括承認、判断のフォームの二度押しの防止と書きかけの保存、比較の画面の前後の結果への移動・画像の表示の切り替え・違いの色付けと注目。
 * DOM には textContent と createElement だけで書く（撮影から来た URL を HTML として解釈させないため）。
 * JS の中でテンプレートリテラルを使わないのは、この TS のテンプレートの中に置くため（差し込むのは 1 回に送る件数の上限と、「2 枚」を左右に並べる画面の幅だけ）
 */
export const APP_JS = `
for (const slider of document.querySelectorAll("[data-slider]")) {
  const top = slider.querySelector(".slider-top");
  const range = slider.querySelector('input[type="range"]');
  if (top === null || range === null) continue;
  const apply = () => { top.style.clipPath = "inset(0 " + (100 - Number(range.value)) + "% 0 0)"; };
  range.addEventListener("input", apply);
  apply();
}

// Firefox は再読み込みの後もスクリプトで変えた無効の状態と選択を引き継ぐので、押せないボタンや選んでいない結果の選択を残さない
for (const b of document.querySelectorAll("[data-batch-start]")) b.disabled = false;
for (const c of document.querySelectorAll("input[data-pick], input[data-select-all]")) {
  c.disabled = false;
  c.checked = false;
}
for (const el of document.querySelectorAll("[data-js]")) el.hidden = false;

// 誤りの要約に置くのは、フォームを出し直した画面で、保存できなかったことに気づけるようにするため
document.querySelector("[data-problems]")?.focus();

// 結果の文を出した後に done を外すのは、再読み込みや URL の共有で同じ文を出し続けないため。
// 記録できたか分からないときに引き継いだ冪等キー（key）も外し、後日その URL から開いた画面に古いキーを持たせない
const here = new URL(location.href);
const done = here.searchParams.get("done");
if (done !== null) {
  here.searchParams.delete("done");
  here.searchParams.delete("key");
  history.replaceState(history.state, "", here.pathname + here.search + here.hash);
}

// 使えない環境で例外を投げても、スクリプトの残り（二度押しの防止、一括承認）を止めない
const store = {
  get(key) {
    try {
      return sessionStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      sessionStorage.setItem(key, value);
    } catch {}
  },
  remove(key) {
    try {
      sessionStorage.removeItem(key);
    } catch {}
  },
};
const DRAFTS = "vg-drafts";
const SENT = "vg-sent";
const forms = [...document.querySelectorAll("form[data-decide]")];
const fieldOf = (form, name) => {
  const el = form.elements.namedItem(name);
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : null;
};
// 比較の画面の帯のボタンはフォームの外にあり、form 属性で結び付くので、子孫でなく form.elements で拾う
const buttonsOf = (form) => [...form.elements].filter((el) => el instanceof HTMLButtonElement);
for (const form of forms) for (const b of buttonsOf(form)) b.disabled = false;
const textOf = (form) => fieldOf(form, "comment") ?? fieldOf(form, "bypassReason");
const keyOf = (form) => [form.getAttribute("action"), fieldOf(form, "scope")?.value ?? "", fieldOf(form, "resultId")?.value ?? ""].join("|");
const readDrafts = () => {
  try {
    const v = JSON.parse(store.get(DRAFTS) ?? "{}");
    return typeof v === "object" && v !== null ? v : {};
  } catch {
    return {};
  }
};
// 書きかけを戻すのは送った後に戻った画面（done がある）だけ。後日開いた画面に古い理由を戻し、気づかずに記録させないため
const drafts = done === null ? {} : readDrafts();
const sent = store.get(SENT);
store.remove(SENT);
if (/^(?:recorded|recorded_reason_dropped|recorded_initial|(?:next|all_done)(?:[.].+)?)$/.test(done ?? "") && sent !== null) delete drafts[sent];
store.set(DRAFTS, JSON.stringify(drafts));
for (const form of forms) {
  const comment = textOf(form);
  const saved = drafts[keyOf(form)];
  if (comment !== null && typeof saved === "string" && comment.value === "") comment.value = saved;
}
let sending = false;
// 判断を記録して次の結果へ移った画面では、同じ位置に同じボタンがある。前の画面のつもりの連打で、見ていない結果を承認させない（承認は戻せない）
const movedNext = /^next(?:[.]|$)/.test(done ?? "");
const shownAt = performance.now();
const SETTLE_MS = 800;
// 送信のイベントの時刻で決めないのは、縦に長い画像の処理が続くあいだの押下は、遅れて届くため
let pressedAt = Infinity;
addEventListener("click", (e) => {
  pressedAt = e.timeStamp;
}, { capture: true });
// 設定のフォーム。unsaved は、送った内容を保存せずに出し直した画面で、最初の値も書きかけになる
const guards = forms.filter((f) => f.dataset.guard !== undefined);
const edited = (form) => form.dataset.guard === "unsaved" || [...form.elements].some((el) =>
  el instanceof HTMLTextAreaElement ? el.value !== el.defaultValue
  : el instanceof HTMLInputElement && el.type !== "hidden" && (el.type === "checkbox" || el.type === "radio" ? el.checked !== el.defaultChecked : el.value !== el.defaultValue));
for (const form of forms) {
  form.addEventListener("submit", (e) => {
    if (movedNext && pressedAt - shownAt < SETTLE_MS) {
      e.preventDefault();
      return;
    }
    // 別のフォームを続けて送ると、前の送信の結果が画面に出ないまま上書きされるので、画面の全てのフォームで 1 回だけにする
    if (sending) {
      e.preventDefault();
      return;
    }
    if (guards.some((f) => f !== form && edited(f)) && !confirm("書きかけの設定は保存されていません。保存せずに続けますか")) {
      e.preventDefault();
      return;
    }
    sending = true;
    syncDraftGuard();
    const all = {};
    for (const f of forms) {
      const c = textOf(f);
      if (c !== null && c.value !== "") all[keyOf(f)] = c.value;
    }
    store.set(DRAFTS, JSON.stringify(all));
    store.set(SENT, keyOf(form));
    // 次の結果へ移ると、送らなかった欄の書きかけを戻す画面を通らずに失うので、この結果に留まる
    if (forms.some((f) => f !== form && (textOf(f)?.value ?? "") !== "")) {
      const stay = document.createElement("input");
      stay.type = "hidden";
      stay.name = "stay";
      stay.value = "1";
      form.append(stay);
    }
    // 送信のイベントの中で無効にすると、押したボタンの decision がフォームのデータから落ちる
    setTimeout(() => {
      for (const b of buttonsOf(form)) b.disabled = true;
    });
  });
}
// ---- 比較の画面の画像の領域・表示の切り替え ----
const stage = document.querySelector(".stage");
// preventScroll を付けるのは、狭い画面でフォーカスのたびにページを画像の位置へ動かさないため
const focusStage = () => {
  if (stage instanceof HTMLElement) stage.focus({ preventScroll: true });
};
// 前後の結果へ移った先では、そのまま ↓ や Space で画像を送れるよう、画像の領域にフォーカスを置く。
// 画像の領域が最初の画面に無いとき（狭い画面で、判断の欄が先か帯が高い）に状態の見出しへ置くのは、
// 画面の外にフォーカスを置くと、フォーカスが見えず、読み上げも判断の欄を飛ばした先から始まるため。
// 一覧などから開いたときに置かないのは、読み上げの位置を先頭から動かさないため。
// 印に移る先のパスを入れるのは、遷移が確定せずに残った印で、後から別の経路で開いた画面のフォーカスを動かさないため
const FOCUS = "vg-focus";
if (store.get(FOCUS) === location.pathname || movedNext) {
  const heading = document.querySelector(".bar h1");
  if (stage instanceof HTMLElement && stage.getBoundingClientRect().top < innerHeight) focusStage();
  else if (heading instanceof HTMLElement) heading.focus({ preventScroll: true });
}
store.remove(FOCUS);

const VIEW = "vg-view";
// マウスやタッチで選んだ後にフォーカスを切り替えに残すと、次の ← → が前後の結果への移動でなくなる。
// click の detail で見分けないのは、label 経由の click の detail がブラウザごとに確かでないため
let byPointer = false;
for (const box of document.querySelectorAll(".views-switch, .tools")) {
  box.addEventListener("pointerdown", () => {
    byPointer = true;
  });
  box.addEventListener("keydown", () => {
    byPointer = false;
  });
}
const views = [...document.querySelectorAll('.views-switch input[name="view"]')];
const viewSwitch = document.querySelector(".views-switch");
if (viewSwitch !== null) {
  const pick = (value) => {
    const radio = views.find((v) => v.value === value);
    if (radio !== undefined) radio.checked = true;
    return radio !== undefined;
  };
  // ここで選んだ表示を覚えないのは、利用者が選んでいない既定で、次の結果の既定（幅で変わる）を上書きしないため
  if (!pick(store.get(VIEW) ?? "") && matchMedia("${SIDE_MEDIA}").matches) pick("side");
  for (const v of views) {
    v.addEventListener("change", () => store.set(VIEW, v.value));
    v.addEventListener("click", () => {
      if (byPointer) {
        focusStage();
        // 画像の領域が画面の外にあると（狭い画面で、判断の欄が先か帯が高い）、切り替えても画面の中で何も変わらないので、画面に入れる。
        // 滑らかに動かさないのは、動きを減らす設定（prefers-reduced-motion）の利用者にも同じ動きで済ませるため。
        // 見えているときに動かさないのは、見比べている位置を保つため。
        // キーボードで選んだとき（byPointer が偽）に動かさないのは、切り替えと画像が同じ画面に入らない配置では、
        // フォーカスのある切り替えが画面の外へ出て、次の矢印キーでまた切り替えへ戻る、を繰り返すため（画像へは帯のリンクで移れる）
        if (stage instanceof HTMLElement && (stage.getBoundingClientRect().top >= innerHeight || stage.getBoundingClientRect().bottom <= 0)) stage.scrollIntoView();
      }
      if (spotlight?.checked) reveal(byPointer);
      byPointer = false;
    });
  }
}

// ---- 違いの色付けと注目 ----
const tools = document.querySelector(".tools");
const spotlight = tools?.querySelector('input[name="spotlight"]') ?? null;
/** 暗くしていない所が画像の領域に 1 つも見えていなければ、いちばん上の違いまで送る。画面全体が暗いだけに見せないため */
const reveal = (byUser) => {
  if (!(stage instanceof HTMLElement)) return;
  const holes = [...document.querySelectorAll(".dim [data-hole]")].map((el) => [el, el.getBoundingClientRect()]);
  const area = stage.getBoundingClientRect();
  const top = Math.max(0, area.top);
  const bottom = Math.min(innerHeight, area.bottom);
  if (holes.length === 0 || holes[0][1].width === 0 || holes.some(([, r]) => r.bottom > top && r.top < bottom)) return;
  const [el, r] = holes.reduce((p, q) => (q[1].top < p[1].top ? q : p));
  if (stage.scrollHeight > stage.clientHeight) stage.scrollTop += r.top - area.top - stage.clientHeight / 3;
  // 開いただけのときにページを動かさないのは、狭い画面で、帯を見る前に画像の途中へ送らないため
  else if (byUser) el.scrollIntoView({ block: "center" });
};
for (const box of tools?.querySelectorAll("input") ?? []) {
  const key = "vg-tool-" + box.name;
  const saved = store.get(key);
  if (saved !== null) box.checked = saved === "on";
  box.addEventListener("change", () => {
    store.set(key, box.checked ? "on" : "off");
    if (box === spotlight && box.checked) reveal(true);
  });
  box.addEventListener("click", () => {
    if (byPointer) focusStage();
    byPointer = false;
  });
}

const loaded = (img) => new Promise((resolve, reject) => {
  const settle = () => (img.naturalWidth > 0 ? resolve() : reject(new Error("画像を読めません")));
  if (img.complete) return settle();
  img.addEventListener("load", settle);
  img.addEventListener("error", settle);
});
/** 領域の外を暗くする SVG。塗り分けを mask にするのは、領域の矩形どうしが重なることがあるため */
const dimLayer = (regions, width, height) => {
  const make = (name, attrs, ...children) => {
    const el = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    el.append(...children);
    return el;
  };
  const pad = 8;
  const svg = make("svg", { viewBox: "0 0 " + width + " " + height, preserveAspectRatio: "none", "aria-hidden": "true" },
    make("mask", { id: "holes", maskUnits: "userSpaceOnUse", x: 0, y: 0, width, height },
      make("rect", { width, height, fill: "#fff" }),
      ...regions.map(([x, y, w, h]) => make("rect", { x: x - pad, y: y - pad, width: w + pad * 2, height: h + pad * 2, rx: 6, fill: "#000" }))),
    make("rect", { width, height, fill: "#000", "fill-opacity": 0.65, mask: "url(#holes)" }),
    ...regions.map(([x, y, w, h]) => make("rect", { "data-hole": "", x, y, width: w, height: h, fill: "none" })));
  svg.classList.add("dim");
  return svg;
};
// 1 枚の canvas にしないのは、縦に長いページがブラウザの canvas の大きさの上限を超えるため
const TILE = 1024;
// 判定（packages/shared/src/diff.ts）と同じ式にしないのは、変化ありの領域の中だけを塗るので、判定をやり直す必要が無いため。圧縮の揺れは無い（PNG）
const CHANNEL_DIFF = 8;
/** 塗った canvas と、塗った画素の数 */
const paintTile = (before, after, [x, y, w, h]) => {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const read = (img) => {
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(img, -x, -y);
    return ctx.getImageData(0, 0, w, h);
  };
  const a = read(before).data;
  const out = read(after);
  const b = out.data;
  let count = 0;
  for (let i = 0; i < b.length; i += 4) {
    const changed = Math.abs(a[i] - b[i]) > CHANNEL_DIFF || Math.abs(a[i + 1] - b[i + 1]) > CHANNEL_DIFF || Math.abs(a[i + 2] - b[i + 2]) > CHANNEL_DIFF || a[i + 3] !== b[i + 3];
    b[i] = 0;
    b[i + 1] = 200;
    b[i + 2] = 60;
    b[i + 3] = changed ? 255 : 0;
    if (changed) count++;
  }
  ctx.putImageData(out, 0, 0);
  return { canvas, count };
};
const shot = document.querySelector(".shot[data-regions]");
const showDiff = async (shot) => {
  const after = shot.querySelector("img");
  const before = document.querySelector(".f-before img");
  const regions = shot.dataset.regions.split(";").map((r) => r.split(",").map(Number));
  await loaded(after);
  const { naturalWidth: width, naturalHeight: height } = after;
  shot.append(dimLayer(regions, width, height));
  if (spotlight?.checked) reveal(false);
  if (before === null) return;
  await loaded(before);
  const layer = document.createElement("div");
  layer.className = "paint";
  for (const [x, y, w, h] of regions) {
    const tiles = [];
    let painted = 0;
    for (let top = y; top < y + h; top += TILE) {
      const tile = [x, top, w, Math.min(TILE, y + h - top)];
      const { canvas, count } = paintTile(before, after, tile);
      tiles.push(canvas);
      painted += count;
      canvas.style.left = (x / width) * 100 + "%";
      canvas.style.top = (top / height) * 100 + "%";
      canvas.style.width = (w / width) * 100 + "%";
      canvas.style.height = (tile[3] / height) * 100 + "%";
      layer.append(canvas);
      // 大きい違いを塗るあいだも、判断と移動の操作を受け付ける
      await new Promise((resolve) => setTimeout(resolve));
    }
    // 1px の帯は、ページが短く・狭くなったことを「後」の端に示す印で、「後」のその画素が変わったわけではない（spec §5.4）。
    // 変わった画素だけを塗ると、印が消えるか途切れる
    if (w > 1 && h > 1 && painted > 0) continue;
    for (const canvas of tiles) {
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "rgb(0, 200, 60)";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
  }
  // 暗くする層より下に置くのは、余白にはみ出す色を残さないため
  shot.insertBefore(layer, shot.querySelector(".dim"));
  shot.dataset.paint = "done";
};
if (shot instanceof HTMLElement) {
  showDiff(shot).catch((e) => {
    // 塗り終えるまで赤枠の画像を隠さないので、塗れなければ赤枠のまま残る
    console.warn("違いを塗れませんでした", e);
  });
}

// 帯のボタンは、画面の外にあるコメント欄の内容も送る。戻した書きかけに気づかずに送らせないため
const draftNote = document.querySelector("[data-draft-note]");
const visualForm = document.getElementById("f-visual");
if (draftNote instanceof HTMLElement && visualForm instanceof HTMLFormElement) {
  const comment = fieldOf(visualForm, "comment");
  const sync = () => {
    draftNote.hidden = (comment?.value ?? "") === "";
  };
  comment?.addEventListener("input", sync);
  sync();
}

// 前後の結果への移動は go の 1 か所で扱う。送信中に移ると、送った判断の結果（古くなった・期限切れの文）が出ないまま遷移で打ち切られる
const navStatus = document.querySelector("[data-nav-status]");
let leaving = false;
/**
 * 書きかけ。送信中と移ると決めた後は、その遷移で確認を出さないために偽にする。
 * 数えるのは判断のフォームのコメント欄と設定のフォームだけ（textOf が拾うリリースの画面の迂回の理由には、離れるときの確認を広げない）
 */
const dirty = () => !sending && !leaving && (forms.some((f) => (fieldOf(f, "comment")?.value ?? "") !== "") || guards.some(edited));
// 一括承認の holdPage と分けるのは、一括承認の終わりで外したときに書きかけの確認まで外さないため
const holdDraft = (e) => {
  if (!dirty()) return;
  e.preventDefault();
  e.returnValue = true;
};
// 常に付けたまま中で判断せず、書きかけがあるあいだだけ付ける。web.dev の bfcache の記事が、beforeunload は条件付きで付けるよう勧めているため
let guarded = false;
const syncDraftGuard = () => {
  const want = dirty();
  if (want === guarded) return;
  guarded = want;
  if (want) addEventListener("beforeunload", holdDraft);
  else removeEventListener("beforeunload", holdDraft);
};
for (const f of forms) fieldOf(f, "comment")?.addEventListener("input", syncDraftGuard);
for (const f of guards) f.addEventListener("input", syncDraftGuard);
syncDraftGuard();
const go = (link) => {
  if (sending) {
    if (navStatus !== null) {
      // 空にしてから入れ直すのは、同じ文でも読み上げ直させるため
      navStatus.textContent = "";
      requestAnimationFrame(() => {
        if (sending) navStatus.textContent = "送信中です。結果が出てから移ってください";
      });
    }
    return;
  }
  if (dirty() && !confirm("書きかけのコメントは送られていません。移りますか")) return;
  leaving = true;
  syncDraftGuard();
  if (link.dataset.nav !== "list") store.set(FOCUS, link.pathname);
  location.assign(link.href);
};
for (const link of document.querySelectorAll("a[data-nav]")) {
  link.addEventListener("click", (e) => {
    // 修飾キー付きは新しいタブに開くので、今の画面を離れず、確認も要らない
    if (e.button !== 0 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    go(link);
  });
}
// サイトを足すフォームは、後から変えられない項目を選ぶ前に Enter で送ると、やり直すのに枠をもう 1 つ使う
for (const form of document.querySelectorAll("form[data-no-enter]")) {
  form.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing && e.target instanceof HTMLInputElement) e.preventDefault();
  });
}
// beforeunload だけに任せないのは、出さないブラウザ（iOS の Safari）があるため
for (const link of guards.length === 0 ? [] : document.querySelectorAll("a[href]")) {
  link.addEventListener("click", (e) => {
    if (e.button !== 0 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !dirty()) return;
    if (!confirm("書きかけの設定は保存されていません。保存せずに移りますか")) {
      e.preventDefault();
      return;
    }
    leaving = true;
    syncDraftGuard();
  });
}
for (const form of document.querySelectorAll("form[data-logout]")) {
  form.addEventListener("submit", (e) => {
    if (sending) {
      e.preventDefault();
      alert("送信中です。結果が出てからログアウトしてください。結果が出なければ、画面を開き直してください");
      return;
    }
    // dirty が数えない迂回の理由も見るのは、画面を離れるリンクと違い、書き直しに戻るのにログインが要るため
    if ((dirty() || forms.some((f) => (textOf(f)?.value ?? "") !== "")) && !confirm("書きかけの内容は送られていません。ログアウトしますか")) {
      e.preventDefault();
      return;
    }
    leaving = true;
    syncDraftGuard();
  });
}
const KEY_NAV = new Map([["ArrowLeft", "prev"], ["ArrowRight", "next"]]);
addEventListener("keydown", (e) => {
  const nav = KEY_NAV.get(e.key);
  if (nav === undefined || e.defaultPrevented || e.repeat || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  // 入力欄・画像の表示の切り替え・スライダーのつまみ（range）は、矢印キーを自分で使う
  const t = e.target;
  if (t instanceof HTMLElement && (t.isContentEditable || t.closest("input, textarea, select") !== null)) return;
  const link = document.querySelector('a[data-nav="' + nav + '"]');
  if (link instanceof HTMLAnchorElement) go(link);
});

addEventListener("pageshow", (e) => {
  if (!e.persisted) return;
  sending = false;
  leaving = false;
  if (navStatus !== null) navStatus.textContent = "";
  for (const form of forms) for (const b of buttonsOf(form)) b.disabled = false;
  syncDraftGuard();
});

for (const all of document.querySelectorAll("input[data-select-all]")) {
  all.addEventListener("change", () => {
    for (const c of document.querySelectorAll("input[data-pick]")) if (c.dataset.section === all.dataset.selectAll && !c.disabled) c.checked = all.checked;
  });
}

const BATCH_SIZE = ${BATCH_MAX};
const batch = document.querySelector("[data-batch]");
const start = batch?.querySelector("[data-batch-start]");
const status = batch?.querySelector("[data-batch-status]");
const list = batch?.querySelector("[data-batch-items]");
const isReport = (r) => typeof r === "object" && r !== null && typeof r.recorded === "number" && typeof r.stale === "number" && Array.isArray(r.items);
// returnValue も入れるのは、preventDefault だけでは確認を出さない古い Chrome・Edge があるため
const holdPage = (e) => {
  e.preventDefault();
  e.returnValue = true;
};
if (batch instanceof HTMLElement && start instanceof HTMLButtonElement && status !== null && list !== null) {
  start.addEventListener("click", async () => {
    // 判断のフォームの送信と排他にするのは、先に始めた側の結果が画面に出ないまま、遷移で後の側が切れるため
    if (sending) {
      status.textContent = "送信中です。結果が出てから押してください";
      return;
    }
    const picked = [...document.querySelectorAll("input[data-pick]")].filter((c) => c.checked);
    if (picked.length === 0) {
      status.textContent = "承認する結果を選んでください";
      return;
    }
    sending = true;
    start.disabled = true;
    for (const c of document.querySelectorAll("input[data-pick], input[data-select-all]")) c.disabled = true;
    list.replaceChildren();
    addEventListener("beforeunload", holdPage);
    let sentCount = 0;
    let recorded = 0;
    let stale = 0;
    let unknown = 0;
    try {
      for (let i = 0; i < picked.length; i += BATCH_SIZE) {
        const chunk = picked.slice(i, i + BATCH_SIZE);
        status.textContent = "送っています（" + sentCount + " / " + picked.length + " 件済み）";
        const body = JSON.stringify({ items: chunk.map((c) => ({ resultId: c.value, expectedLatest: c.dataset.expected ? c.dataset.expected : null })) });
        let report = null;
        let loggedOut = false;
        try {
          const res = await fetch(batch.dataset.batch, { method: "POST", headers: { "content-type": "application/json" }, body });
          loggedOut = res.status === 401;
          if (res.ok) report = await res.json();
        } catch {
          report = null;
        }
        if (!isReport(report)) {
          // 401 の回は 1 件も記録されていないので、記録できたか分からないときの文と分ける
          status.textContent = loggedOut
            ? "ログインが切れたため止まりました（" + sentCount + " / " + picked.length + " 件まで送りました）。この画面を開き直してログインし、残りを承認してください"
            : "途中で止まりました（" + sentCount + " / " + picked.length + " 件まで送りました）。開き直して判断の記録を確かめてください";
          return;
        }
        for (const item of report.items) {
          if (item?.kind === "unknown") unknown++;
          if (typeof item?.text !== "string" || item.text === "") continue;
          const li = document.createElement("li");
          const row = Number.isInteger(item.index) ? chunk[item.index] : undefined;
          // 名前を bdi に入れるのは、戻した URL に右から左の文字が入っても、名前と結果の文の並びを入れ替えて見せないため
          const name = document.createElement("bdi");
          name.textContent = row?.dataset.name ?? "";
          li.append(name, "：" + item.text);
          list.append(li);
        }
        sentCount += chunk.length;
        recorded += report.recorded;
        stale += report.stale;
      }
      const failed = picked.length - recorded - stale - unknown;
      status.textContent = picked.length + " 件のうち " + recorded + " 件を記録しました（古くなった " + stale + " 件、記録できなかった " + failed + " 件、記録できたか確かめられなかった " + unknown + " 件）。開き直すと最新の状態になります";
    } catch {
      status.textContent = "途中で止まりました（" + sentCount + " / " + picked.length + " 件まで送りました）。開き直して判断の記録を確かめてください";
    } finally {
      removeEventListener("beforeunload", holdPage);
      sending = false;
      syncDraftGuard();
    }
  });
}

`;
