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
.note { color: #59636e; font-size: 0.9rem; }
.warn { color: #9a3412; }
.box { border: 1px solid #d0d7de; border-radius: 6px; padding: 0.5rem 1rem; }
.box.warn { border-color: #f0b37e; background: #fff8f2; }
.badge { display: inline-block; font-size: 0.8rem; padding: 0 0.5rem; border-radius: 999px; background: #eef1f4; }
.badge.warn { background: #ffe7d1; }
.comment { white-space: pre-wrap; overflow-wrap: anywhere; }
.decide textarea { width: 100%; box-sizing: border-box; font-size: 1rem; }
.buttons { display: flex; flex-wrap: wrap; gap: 1rem; }
.buttons button { min-height: 44px; padding: 0.5rem 1rem; font-size: 1rem; }
input[data-pick], input[data-select-all] { width: 24px; height: 24px; margin: 0 0.5rem 0 0; vertical-align: middle; }
table { border-collapse: collapse; width: 100%; display: block; overflow-x: auto; }
th, td { border-bottom: 1px solid #d0d7de; padding: 0.25rem 0.5rem; text-align: left; white-space: nowrap; }
dl.meta { display: grid; grid-template-columns: max-content 1fr; gap: 0.25rem 1rem; }
dl.meta dd { margin: 0; }
ul.results li, ul.decisions li { margin-bottom: 0.5rem; }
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
`;

/** `/static/app.js`。スライダーの値を「前」の画像の切り抜きに写すだけ（style の個々の欄への代入は CSP の style-src に止められない） */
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
`;
