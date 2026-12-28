import assert from "node:assert/strict";
import { test } from "node:test";
import type { Image, Region } from "@vg/shared/diff";
import { cropBox, notifyBox, notifySheet } from "../src/notify-image.ts";

const RED = [255, 0, 0, 255] as const;
const solid = (width: number, height: number, v = 255): Image => ({ width, height, data: new Uint8Array(width * height * 4).fill(v) });
const at = (img: Image, x: number, y: number) => [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];
const mark = (img: Image, x: number, y: number) => img.data.set(RED, (y * img.width + x) * 4);
const size = (width: number, height: number) => ({ width, height });
const boxOf = (regions: readonly Region[], after: ReturnType<typeof size>, before = after) => notifyBox(regions, before, after);

test("切り出す範囲は、違いの領域を囲んで 100px の余白を付け、画像の端で止める", () => {
  assert.deepEqual(boxOf([{ x: 100, y: 20_000, w: 300, h: 200 }], size(1440, 27_000)), { x0: 0, y0: 19_900, x1: 500, y1: 20_300 });
  assert.deepEqual(boxOf([{ x: 100, y: 100, w: 10, h: 10 }, { x: 800, y: 4000, w: 10, h: 10 }], size(1000, 5000)), { x0: 0, y0: 0, x1: 910, y1: 4110 }, "離れた 2 つの領域");
  assert.equal(boxOf([], size(100, 100)), undefined);
});

test("帯でない領域があれば、高さ全体の右の帯を範囲に入れず、帯だけのときは帯の周りにする", () => {
  assert.deepEqual(boxOf([{ x: 200, y: 300, w: 50, h: 50 }, { x: 1440, y: 0, w: 1, h: 27_000, band: true }], size(1441, 27_000)), { x0: 100, y0: 200, x1: 350, y1: 450 });
  assert.deepEqual(boxOf([{ x: 0, y: 4990, w: 1000, h: 10, band: true }], size(1000, 5000)), { x0: 0, y0: 4890, x1: 1000, y1: 5000 });
});

test("ページが短くなったときは、「前」にだけある部分も範囲に入れ、「後」の無い部分は灰色で出す", () => {
  const [before, after] = [solid(400, 1300), solid(400, 1000)];
  mark(before, 10, 1050);
  const box = boxOf([{ x: 0, y: 999, w: 400, h: 1, band: true }], after, before)!;
  assert.deepEqual(box, { x0: 0, y0: 899, x1: 400, y1: 1100 });
  assert.deepEqual(at(cropBox(before, box), 10, 151), [...RED]);
  assert.deepEqual(at(cropBox(after, box), 10, 151), [225, 229, 234, 255]);
  assert.deepEqual(at(cropBox(after, box), 10, 100), [255, 255, 255, 255]);
});

test("切り出しは同じ位置の画素を写し、長辺が 1,280px を超えれば縮めて、同じ相対位置の画素を写す", () => {
  const small = solid(400, 400, 0);
  mark(small, 150, 150);
  assert.deepEqual(at(cropBox(small, { x0: 50, y0: 50, x1: 251, y1: 251 }), 100, 100), [...RED]);
  const wide = solid(2560, 400, 0);
  mark(wide, 1280, 100);
  const got = cropBox(wide, { x0: 0, y0: 0, x1: 2560, y1: 400 });
  assert.deepEqual([got.width, got.height], [1280, 200]);
  assert.deepEqual([at(got, 640, 50), at(got, 639, 50)], [[...RED], [0, 0, 0, 0]]);
});

test("BEFORE・AFTER・DIFF の順に、縦長の切り出しは横に並べ、横に長い切り出しは縦に積む", () => {
  const color = (width: number, height: number, v: number) => solid(width, height, v);
  const tall = notifySheet(color(300, 400, 10), color(300, 400, 20), color(300, 400, 30));
  assert.deepEqual([tall.width, tall.height], [300 * 3 + 16 * 4, 400 + 52 + 16]);
  assert.deepEqual([0, 1, 2].map((i) => at(tall, 16 + i * 316 + 5, 52 + 5)[0]), [10, 20, 30]);
  const wide = notifySheet(color(1280, 200, 10), color(1280, 200, 20), color(1280, 200, 30));
  assert.deepEqual([wide.width, wide.height], [1280 + 32, 252 * 3 + 16 * 3]);
  assert.deepEqual([0, 1, 2].map((i) => at(wide, 16 + 5, i * 268 + 52 + 5)[0]), [10, 20, 30]);
});

test("いちばん大きい切り出しでも 33MP に届かず、見出しより細い切り出しでも例外にならない", () => {
  const panel = cropBox(solid(1440, 1440), { x0: 0, y0: 0, x1: 1440, y1: 1440 });
  const sheet = notifySheet(panel, panel, panel);
  assert.ok(sheet.width * sheet.height < 33_000_000 / 2);
  const thin = solid(3, 1280);
  assert.equal(notifySheet(thin, thin, thin).height, 1280 + 68);
});
