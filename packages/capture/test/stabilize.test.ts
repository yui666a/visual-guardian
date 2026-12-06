import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { launch, newContext } from "../src/browser.ts";
import { shootPage, type ShootLimits } from "../src/shoot.ts";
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

async function shoot(path: string, limits: Partial<ShootLimits> = {}) {
  const s = testSite({ id: "t", name: "t", kind: "app", baseUrl: fx.baseUrl, pages: { include: ["/"] } });
  const { context, log } = await newContext(browser, s, "desktop");
  try {
    return await shootPage(context, log, s, "desktop", new URL(path, fx.baseUrl).href, undefined, limits);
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
