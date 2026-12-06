import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Result } from "@praha/byethrow";
import type { Browser } from "playwright";
import { launch, newContext } from "../src/browser.ts";
import { parseSite, type SiteInput } from "@vg/shared/config";
import { decodePng } from "@vg/shared/diff";
import { shootPage, type Shot } from "../src/shoot.ts";
import { startFixture } from "./fixture/server.ts";

// 消す対象は赤、残す対象は青。どれも高さ 1000px なので、消えた数がページの高さに出る
const BODY = `<!doctype html><html><head><meta charset="utf-8"><style>
  body { margin: 0 } .r, .before::before { display: block; height: 1000px; background: #f00; content: "" } .keep { height: 1000px; background: #00f }
</style></head><body>
<div class="r" data-x="a}b;{"></div><div class="r sm:hidden"></div><div class="r 日本語"></div>
<div class="before"></div><vg-unset class="r"></vg-unset><div class="r"><img alt="" src="data:,"></div><div class="keep"></div><div class="r last"></div>
</body></html>`;

let fx: Awaited<ReturnType<typeof startFixture>>;
let browser: Browser;
before(async () => {
  fx = await startFixture({ "/": (_q, r) => { r.writeHead(200, { "content-type": "text/html; charset=utf-8" }); r.end(BODY); } });
  browser = await launch();
});
after(async () => { await browser?.close(); await fx?.close(); });

const imageOf = (s: Shot) => {
  assert.ok("image" in s, `画像が無い: ${s.kind}`);
  return s.image;
};
const reasonOf = (s: Shot) => s.kind === "unconfirmed" ? s.reason : undefined;

const shootWithRemove = (...selectors: string[]) => shootWithIgnore(selectors.map((selector) => ({ selector, mode: "remove" }) as const satisfies NonNullable<SiteInput["ignore"]>[number]));

async function shootWithIgnore(ignore: SiteInput["ignore"]): Promise<{ shot: Shot; hits: number }> {
  const s = Result.unwrap(parseSite({ id: "t", name: "t", baseUrl: fx.baseUrl, pages: { include: ["/"] }, ignore } as const satisfies SiteInput));
  const { context, log } = await newContext(browser, s, "desktop");
  const before = fx.hits.length;
  try {
    return { shot: await shootPage(context, log, s, "desktop", fx.baseUrl), hits: fx.hits.length - before };
  } finally {
    await context.close();
  }
}

for (const selector of [
  "x {} h1 { color: red } y", "h1 { color: red; & y", "a}", "@media print", " ",
  "text=foo", ".a >> .b",
  "a /*", '[a="b', ":is(a", ":where(&,&[", "--x:is(",
]) {
  test(`remove に CSS の selector でない ${JSON.stringify(selector)} を書くと、サイトを開かずに error にし、理由に selector を残す`, async () => {
    const { shot, hits } = await shootWithRemove(".keep", selector, ".last");
    assert.deepEqual([shot.kind, reasonOf(shot), hits], ["unconfirmed", "error", 0]);
    assert.ok(shot.error?.endsWith(`ignore の selector を CSS として読めません: ${JSON.stringify(selector)}`), shot.error);
  });
}

test("どの要素にも当たらない :not(*) は、検査の目印と同じなので受け付けない", async () => {
  const { shot, hits } = await shootWithRemove(":not(*)");
  assert.deepEqual([shot.kind, reasonOf(shot), hits], ["unconfirmed", "error", 0]);
});

test("CSS の記号を含む selector や疑似要素も、その要素だけを消し、後ろの remove も効く", async () => {
  const { shot } = await shootWithRemove('[data-x="a}b;{"]', ".sm\\:hidden", ".日本語", ".none, .before::before", "vg-unset", ":has(> img):not(body, html)", ".last");
  assert.equal(shot.kind, "ok");
  const img = decodePng(imageOf(shot));
  assert.equal(img.height, 1000, "残るのは青の 1000px だけ");
  for (let i = 0; i < img.data.length; i += 4) assert.deepEqual([...img.data.subarray(i, i + 3)].join(), "0,0,255");
});

test("mask には Playwright だけの selector も書ける", async () => {
  const { shot } = await shootWithIgnore([{ selector: "css=.keep >> visible=true", mode: "mask" }, { selector: ".r, .before", mode: "remove" }]);
  assert.equal(shot.kind, "ok");
  const { data } = decodePng(imageOf(shot));
  assert.notEqual([...data.subarray(0, 3)].join(), "0,0,255", "青が塗られている");
});
