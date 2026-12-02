import assert from "node:assert/strict";
import { test } from "node:test";
import { BaselineKey } from "../src/baseline-key.ts";
import { decodePng, encodePng, type DiffOptions, type Image } from "../src/diff.ts";
import { judgeShot } from "../src/judge.ts";
import type { Shot } from "../src/shoot.ts";

const OPT = { pixelThreshold: 0.1, shiftTolerancePx: 0, dilatePx: 0, minRegionPx: 1 } as const satisfies DiffOptions;

function blank(width: number, height: number): Image {
  return { width, height, data: new Uint8Array(width * height * 4).fill(255) };
}
/** 白地に、4px おきに黒い 1px の点を count 個打った PNG。点はそれぞれ別の領域になる。 */
function dots(count: number): Buffer {
  const img = blank(40, 40);
  for (let i = 0; i < count; i++) img.data.set([0, 0, 0, 255], ((((i / 10) | 0) * 4) * 40 + (i % 10) * 4) * 4);
  return encodePng(img);
}
const image = dots(0);

const okShot = {
  url: "https://example.com/a", viewport: "desktop", status: "ok", image, shots: 1, httpStatus: 200,
  blocked: { total: 0, items: [] }, failedResources: { total: 0, items: [] }, consoleErrors: { total: 0, items: [] },
} as const satisfies Shot;

const KEY = BaselineKey.of(okShot.url, okShot.viewport);
const names = (images: readonly { name: string }[]) => images.map((f) => f.name);

test("撮影が確認できなかったページは、基準画像と比べずに unconfirmed とし、理由と撮れた画像・不安定の差の画像を残す", () => {
  const unstableDiff = Buffer.from("diff");
  const shot = { ...okShot, status: "unconfirmed", reason: "unstable", unstableDiff } as const satisfies Shot;
  const { page, images } = judgeShot(shot, dots(1), OPT);
  assert.equal(page.outcome, "unconfirmed");
  assert.equal(page.reason, "unstable");
  assert.deepEqual(page.files, { after: `${KEY}.png`, diff: `${KEY}.diff.png` });
  assert.deepEqual(images, [{ name: `${KEY}.png`, data: image }, { name: `${KEY}.diff.png`, data: unstableDiff }]);
});

test("画像が撮れずに確認できなかったページは、書く画像が無い", () => {
  const { image: _, ...noImage } = okShot;
  const shot = { ...noImage, status: "unconfirmed", reason: "error", error: "timeout" } as const satisfies Shot;
  const { page, images } = judgeShot(shot, undefined, OPT);
  assert.equal(page.outcome, "unconfirmed");
  assert.equal(page.error, "timeout");
  assert.deepEqual(page.files, {});
  assert.deepEqual(images, []);
});

test("基準画像が無い（baselines.json に無い、または画像のファイルが無い）ページは new で、撮った画像だけを残す", () => {
  const { page, images } = judgeShot(okShot, undefined, OPT);
  assert.equal(page.outcome, "new");
  assert.deepEqual(page.files, { after: `${KEY}.png` });
  assert.deepEqual(names(images), [`${KEY}.png`]);
});

test("基準画像が PNG として読めない（途中までしか書かれていない）ページは new で、撮った結果を捨てない", () => {
  const { page, images } = judgeShot(okShot, Buffer.from("\x89PNG\r\n"), OPT);
  assert.equal(page.outcome, "new");
  assert.deepEqual(names(images), [`${KEY}.png`]);
});

test("基準画像と変わらないページは unchanged で、撮った画像だけを残す", () => {
  const { page, images } = judgeShot(okShot, dots(0), OPT);
  assert.equal(page.outcome, "unchanged");
  assert.deepEqual(page.files, { after: `${KEY}.png` });
  assert.deepEqual(names(images), [`${KEY}.png`]);
  assert.equal(page.regions, undefined);
});

test("基準画像から変わったページは changed で、基準画像と差の画像も残し、領域は 50 件で切って総数を regionCount に残す", () => {
  const baseline = dots(60);
  const { page, images } = judgeShot(okShot, baseline, OPT);
  assert.equal(page.outcome, "changed");
  assert.equal(page.regions?.length, 50);
  assert.equal(page.regionCount, 60);
  assert.deepEqual(page.files, { after: `${KEY}.png`, before: `${KEY}.before.png`, diff: `${KEY}.diff.png` });
  assert.deepEqual(names(images), [`${KEY}.png`, `${KEY}.before.png`, `${KEY}.diff.png`]);
  assert.equal(images[1].data, baseline);
  const diff = decodePng(images[2].data);
  assert.deepEqual([diff.width, diff.height], [40, 40]);
});
