import { BATCH_MAX } from "@vg/shared/approvals";

/**
 * 比較の画面の上部を固定する画面の大きさ。CSS と app.js の両方で使う。
 * 狭い・低い画面（スマホ、小さいノート PC、拡大表示）で固定すると、判断の欄が画像を見る場所を埋めるので固定しない
 */
const STICKY_MEDIA = "(min-width: 1024px) and (min-height: 700px)";

/** `/static/app.css`。Dockerfile は src だけを写すので、別のファイルにせず定数で持つ */
export const APP_CSS = `
:root { color-scheme: light; font-family: system-ui, -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif; line-height: 1.6; }
[hidden] { display: none !important; }
body { margin: 0; color: #1f2328; background: #fff; }
header { padding: 0.75rem 1rem; border-bottom: 1px solid #d0d7de; }
header a { color: inherit; font-weight: bold; text-decoration: none; }
main { padding: 1rem; max-width: 1400px; margin: 0 auto; }
h1 { font-size: 1.4rem; }
h2 { font-size: 1.2rem; margin-top: 2rem; }
h3 { font-size: 1rem; }
a { color: #0969da; }
.url, code { overflow-wrap: anywhere; word-break: break-all; }
.url { direction: ltr; unicode-bidi: isolate; }
.note { color: #59636e; font-size: 0.9rem; }
.warn { color: #9a3412; }
.box { border: 1px solid #d0d7de; border-radius: 6px; padding: 0.5rem 1rem; }
.box.warn { border-color: #f0b37e; background: #fff8f2; }
.badge { display: inline-block; font-size: 0.8rem; padding: 0 0.5rem; border-radius: 999px; background: #eef1f4; }
.badge.warn { background: #ffe7d1; }
.comment { white-space: pre-wrap; overflow-wrap: anywhere; }
.decide textarea, .decide input[type="text"] { width: 100%; box-sizing: border-box; font-size: 1rem; }
.buttons { display: flex; flex-wrap: wrap; gap: 1rem; }
.buttons button { min-height: 44px; padding: 0.5rem 1rem; font-size: 1rem; }
input[data-pick], input[data-select-all] { width: 24px; height: 24px; margin: 0 0.5rem 0 0; vertical-align: middle; }
table { border-collapse: collapse; width: 100%; display: block; overflow-x: auto; }
th, td { border-bottom: 1px solid #d0d7de; padding: 0.25rem 0.5rem; text-align: left; white-space: nowrap; }
dl.meta { display: grid; grid-template-columns: max-content 1fr; gap: 0.25rem 1rem; }
dl.meta dd { margin: 0; }
ul.results li, ul.decisions li { margin-bottom: 0.5rem; }
.review { border-bottom: 1px solid #d0d7de; padding-bottom: 0.5rem; margin-bottom: 1rem; }
.review h1 { margin: 0.25rem 0; }
.pager { display: flex; flex-wrap: wrap; align-items: center; gap: 0 1rem; }
.pager a, .pager-end { display: inline-flex; align-items: center; min-height: 44px; }
.pager-end { color: #59636e; }
.pager [data-nav-status] { flex-basis: 100%; margin: 0; }
.review-scope h2 { margin-top: 1rem; }
.compare > input { position: absolute; opacity: 0; pointer-events: none; }
.tabs { display: flex; gap: 0.5rem; margin-bottom: 0.5rem; }
.tabs label { padding: 0.5rem 1rem; border: 1px solid #d0d7de; border-radius: 6px; cursor: pointer; }
.views figure { margin: 0; }
.views img, .slider-frame img { display: block; width: 100%; height: auto; }
.views figure { display: none; }
#v-before:checked ~ .views .f-before, #v-after:checked ~ .views .f-after, #v-diff:checked ~ .views .f-diff { display: block; }
#v-before:checked ~ .tabs label[for="v-before"], #v-after:checked ~ .tabs label[for="v-after"], #v-diff:checked ~ .tabs label[for="v-diff"] { background: #0969da; color: #fff; }
#v-before:focus-visible ~ .tabs label[for="v-before"], #v-after:focus-visible ~ .tabs label[for="v-after"], #v-diff:focus-visible ~ .tabs label[for="v-diff"] { outline: 2px solid #0969da; outline-offset: 2px; }
.slider { display: none; }
@media (min-width: 768px) {
  .tabs, .compare > input { display: none; }
  .views { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 0.5rem; }
  .views figure { display: block; }
  .slider { display: block; margin-top: 1rem; }
  .slider-frame { position: relative; max-height: 80vh; overflow: auto; border: 1px solid #d0d7de; }
  .slider-frame .slider-top { position: absolute; top: 0; left: 0; }
  .slider input[type="range"] { width: 100%; }
  .slider-ends { margin: 0.25rem 0 0; font-size: 0.9rem; }
}
@media ${STICKY_MEDIA} {
  html { scroll-padding-top: var(--review-h, 0px); }
  .review { position: sticky; top: 0; z-index: 2; background: #fff; max-height: 50vh; overflow-y: auto; }
  .review-decide { display: flex; gap: 1rem; align-items: flex-start; }
  .review-scope { flex: 1 1 0; min-width: 0; }
  .slider-frame { max-height: calc(100vh - var(--review-h, 0px) - 6rem); }
}
`;

/**
 * `/static/app.js`。スライダー、一括承認、判断のフォームの二度押しの防止と書きかけの保存、比較の画面の前後の結果への移動。
 * DOM には textContent と createElement だけで書く（撮影から来た URL を HTML として解釈させないため）。
 * JS の中でテンプレートリテラルを使わないのは、この TS のテンプレートの中に置くため（差し込むのは 1 回に送る件数の上限と、上部を固定する画面の大きさだけ）
 */
export const APP_JS = `
for (const slider of document.querySelectorAll("[data-slider]")) {
  const top = slider.querySelector(".slider-top");
  const range = slider.querySelector('input[type="range"]');
  if (top === null || range === null) continue;
  const apply = () => { top.style.clipPath = "inset(0 " + (100 - Number(range.value)) + "% 0 0)"; };
  range.addEventListener("input", apply);
  apply();
  slider.hidden = false;
}

// Firefox は再読み込みの後もスクリプトで変えた無効の状態と選択を引き継ぐので、押せないボタンや選んでいない結果の選択を残さない
for (const b of document.querySelectorAll("form[data-decide] button, [data-batch-start]")) b.disabled = false;
for (const c of document.querySelectorAll("input[data-pick], input[data-select-all]")) {
  c.disabled = false;
  c.checked = false;
}
for (const el of document.querySelectorAll("[data-js]")) el.hidden = false;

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
if ((done === "recorded" || done === "recorded_reason_dropped" || done === "recorded_initial") && sent !== null) delete drafts[sent];
store.set(DRAFTS, JSON.stringify(drafts));
for (const form of forms) {
  const comment = textOf(form);
  const saved = drafts[keyOf(form)];
  if (comment !== null && typeof saved === "string" && comment.value === "") comment.value = saved;
}
let sending = false;
for (const form of forms) {
  form.addEventListener("submit", (e) => {
    // 別のフォームを続けて送ると、前の送信の結果が画面に出ないまま上書きされるので、画面の全てのフォームで 1 回だけにする
    if (sending) {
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
    // 送信のイベントの中で無効にすると、押したボタンの decision がフォームのデータから落ちる
    setTimeout(() => {
      for (const b of form.querySelectorAll("button")) b.disabled = true;
    });
  });
}
// 前後の結果への移動は go の 1 か所で扱う。送信中に移ると、送った判断の結果（古くなった・期限切れの文）が出ないまま遷移で打ち切られる
const navStatus = document.querySelector("[data-nav-status]");
let leaving = false;
/**
 * 書きかけ。送信中と移ると決めた後は、その遷移で確認を出さないために偽にする。
 * 数えるのは判断のフォームのコメント欄だけ（textOf が拾うリリースの画面の迂回の理由には、離れるときの確認を広げない）
 */
const dirty = () => !sending && !leaving && forms.some((f) => (fieldOf(f, "comment")?.value ?? "") !== "");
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
const KEY_NAV = new Map([["ArrowLeft", "prev"], ["ArrowRight", "next"]]);
addEventListener("keydown", (e) => {
  const nav = KEY_NAV.get(e.key);
  if (nav === undefined || e.defaultPrevented || e.repeat || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  // 入力欄・画像の切り替え（ラジオ）・スライダー（range）と、横にスクロールしうる枠は、矢印キーを自分で使う
  const t = e.target;
  if (t instanceof HTMLElement && (t.isContentEditable || t.closest("input, textarea, select, .slider-frame") !== null)) return;
  const link = document.querySelector('a[data-nav="' + nav + '"]');
  if (link instanceof HTMLAnchorElement) go(link);
});

addEventListener("pageshow", (e) => {
  if (!e.persisted) return;
  sending = false;
  leaving = false;
  if (navStatus !== null) navStatus.textContent = "";
  for (const b of document.querySelectorAll("form[data-decide] button")) b.disabled = false;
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
        try {
          const res = await fetch(batch.dataset.batch, { method: "POST", headers: { "content-type": "application/json" }, body });
          if (res.ok) report = await res.json();
        } catch {
          report = null;
        }
        if (!isReport(report)) {
          status.textContent = "途中で止まりました（" + sentCount + " / " + picked.length + " 件まで送りました）。開き直して判断の記録を確かめてください";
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

// 固定した上部の高さを CSS に渡す（フォーカスと、スライダーの枠の下端を、上部の下に隠さないため）。
// 使う CSS は固定の @media の中だけなので、固定でないときに値が残っても効かない。
// 末尾に置くのは、古いブラウザで matchMedia の addEventListener が無く止まっても、ほかの初期化を巻き込まないため
const review = document.querySelector(".review");
if (review instanceof HTMLElement) {
  const measure = () => document.documentElement.style.setProperty("--review-h", review.offsetHeight + "px");
  measure();
  if (typeof ResizeObserver === "function") new ResizeObserver(measure).observe(review);
  matchMedia("${STICKY_MEDIA}").addEventListener("change", measure);
}
`;
