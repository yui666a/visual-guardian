import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { launch, newContext } from "../src/browser.ts";
import { isCandidateSelector, settleLimitMs, shootPage, type ShootOptions } from "../src/shoot.ts";
import { startFixture } from "./fixture/server.ts";
import { testSite } from "./site.ts";

const COLORS = ["#f00", "#00f", "#0a0", "#000"];
const html = (r: ServerResponse, body: string) => {
  r.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  r.end(`<!doctype html><html><body style="margin:0">${body}</body></html>`);
};
const PAGES = {
  // 開くたびに色の変わる要素が、ページの下の方（画面の外）にある
  "/banner.html": (_q: IncomingMessage, r: ServerResponse, n: number) => html(r, `<header id="top" style="position:fixed;top:0;height:80px;width:100%;background:#eee"></header>
    <div style="height:2000px"></div><main><section><div class="slide current" style="width:300px;height:300px;background:${COLORS[n % 4]}"></div></section></main>`),
  // 撮り終えた後に候補を探すと、ページの JS が止める
  "/stuck-candidates.html": (_q: IncomingMessage, r: ServerResponse, n: number) => html(r, `<div style="width:300px;height:300px;background:${COLORS[n % 4]}"></div>
    <script>Document.prototype.elementFromPoint = function () { for (;;) {} }</script>`),
  "/stable.html": (_q: IncomingMessage, r: ServerResponse) => html(r, `<h1>同じ</h1>`),
  // ページの JS が setTimeout を壊すと、スクロールと待ちが返らない
  "/stuck.html": (_q: IncomingMessage, r: ServerResponse) => html(r, `<div style="height:3000px"></div><script>window.setTimeout = () => 0</script>`),
};

let fx: Awaited<ReturnType<typeof startFixture>>;
let browser: Browser;
before(async () => { fx = await startFixture(PAGES); browser = await launch(); });
after(async () => { await browser?.close(); await fx?.close(); });

async function shoot(path: string, options: ShootOptions = {}) {
  const s = testSite({ id: "t", name: "t", kind: "app", baseUrl: fx.baseUrl, pages: { include: ["/"] } });
  const { context, log } = await newContext(browser, s, "desktop");
  try {
    return await shootPage(context, log, s, "desktop", new URL(path, fx.baseUrl).href, undefined, { ignoreCandidates: true, ...options });
  } finally {
    await context.close();
  }
}

test("安定しないページは、差の出た場所の要素のセレクタを、領域と一緒に ignore の候補にする", async () => {
  const shot = await shoot("/banner.html");
  assert.equal(shot.kind === "unconfirmed" && shot.reason, "unstable");
  assert.ok(shot.ignoreCandidates && shot.ignoreCandidates.length > 0);
  const [first] = shot.ignoreCandidates;
  assert.equal(first.selector, "main > section > div.slide.current");
  assert.deepEqual(Object.keys(first.region), ["x", "y", "w", "h"]);
  assert.ok(first.region.y >= 2000, `ページの座標: ${first.region.y}`);
});

test("安定したページには ignore の候補を付けない", async () => {
  const shot = await shoot("/stable.html");
  assert.equal(shot.kind, "ok");
  assert.equal(shot.ignoreCandidates, undefined);
});

test("ページの JS が待ちを返らなくしても、期限で打ち切り、再試行の後に時間切れの失敗にする", { timeout: 60_000 }, async () => {
  const t0 = Date.now();
  const shot = await shoot("/stuck.html", { settleMs: 1_000 });
  assert.equal(shot.kind === "unconfirmed" && shot.reason, "error");
  assert.equal(shot.timedOut, true);
  assert.match(shot.error ?? "", /1000ms/);
  assert.ok(Date.now() - t0 < 30_000);
});

test("候補を探す処理をページの JS が止めても、期限で打ち切って候補なしの unstable にする", { timeout: 60_000 }, async () => {
  const shot = await shoot("/stuck-candidates.html", { candidatesMs: 1_000 });
  assert.equal(shot.kind === "unconfirmed" && shot.reason, "unstable");
  assert.deepEqual(shot.ignoreCandidates, []);
});

test("ignore の候補を探すのは、頼まれたときだけ（PoC は探さない）", async () => {
  const shot = await shoot("/banner.html", { ignoreCandidates: false });
  assert.equal(shot.kind === "unconfirmed" && shot.reason, "unstable");
  assert.equal(shot.ignoreCandidates, undefined);
});

test("候補に受け付けるのは、作ったセレクタの形だけで、全体に当たる値や形の違う値は捨てる", () => {
  const ok = ["#\\31  > span", "#top", "main > section > div.slide.current", "div:nth-of-type(2)", "#a\\:b > span.x\\.y", "a > b > c > d > e", "#\\31 ", "div.\\32 col", "foreignObject", "div.見出し"];
  for (const s of ok) assert.ok(isCandidateSelector(s), s);
  const ng = ["", "*", "html", "body", "HTML", "body > div", "div, html", "#a,html", "div.x,body", "#a~*", "#a+b", "#a[x]", "div *", "a > b > c > d > e > f", "[data-x]", "div:not(.a)", "#a\"b", "#a\\\rb", "#\\31", "x".repeat(1_025)];
  for (const s of ng) assert.ok(!isCandidateSelector(s), s);
});

test("ページの JS が細工した長い文字列を候補に出しても、形の確かめはすぐに終わる", () => {
  const t0 = performance.now();
  for (const n of [10, 50, 140]) assert.equal(isCandidateSelector("#" + "\\111111".repeat(n) + "!"), false);
  assert.ok(performance.now() - t0 < 100, `${performance.now() - t0}ms`);
});

test("settle の期限は、高さの上限まで画面の高さずつ送ったときの待ちの合計に余裕を足した値で、高い上限でも正常なページを切らない", () => {
  // スマホ幅（高さ 844）で、スキーマが許す最大の高さ（40MP / 390）まで送る
  const worst = Math.ceil(102_564 / 844) * 3_300 + 10_000;
  assert.ok(settleLimitMs(102_564, 844) > worst);
});
