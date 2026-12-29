import assert from "node:assert/strict";
import { test } from "node:test";
import { compare, decodePng, drawRegions, encodePng, type DiffOptions, type Image } from "../src/diff.ts";

const OPT = { pixelThreshold: 0.1, shiftTolerancePx: 1, dilatePx: 8, minRegionPx: 400 } as const satisfies DiffOptions;
type RGB = readonly [number, number, number];
const WHITE = [255, 255, 255] as const satisfies RGB;
const BLACK = [0, 0, 0] as const satisfies RGB;

function blank(width: number, height: number, c: RGB = WHITE): Image {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set([...c, 255], i * 4);
  return { width, height, data };
}
function fill(img: Image, x: number, y: number, w: number, h: number, c: RGB): Image {
  for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) img.data.set([...c, 255], (yy * img.width + xx) * 4);
  return img;
}
const withRect = (dx: number, dy: number) => fill(blank(300, 300), 100 + dx, 100 + dy, 60, 40, BLACK);

test("同じ画像は変化なし", () => {
  assert.deepEqual(compare(withRect(0, 0), withRect(0, 0), OPT), { changed: false, sizeChanged: false, regions: [] });
});

test("1px のずれは差から外す（縦・横・斜め）", () => {
  for (const [dx, dy] of [[1, 0], [0, 1], [1, 1], [-1, 0]]) {
    assert.equal(compare(withRect(0, 0), withRect(dx, dy), OPT).changed, false, `${dx},${dy}`);
  }
});

test("2px のずれは、ずれと垂直な辺が 200px 以上なら拾い、未満なら拾わない", () => {
  // 横に 2px ずらすと、左右の縁に 2×高さ の差が 1 本ずつ残る。2 本は膨張（8px）でつながらないので、1 本の面積 2×高さ が minRegionPx（400）に届くかで決まる
  const rect = (h: number, dx: number) => fill(blank(300, 400), 100 + dx, 50, 60, h, BLACK);
  assert.equal(compare(rect(200, 0), rect(200, 2), OPT).changed, true, "60×200 は拾う");
  assert.equal(compare(rect(199, 0), rect(199, 2), OPT).changed, false, "60×199 は拾わない");
  assert.equal(compare(withRect(0, 0), withRect(2, 0), OPT).changed, false, "60×40 は拾わない");
});

test("白地に加わった 1px の線は、外接矩形が minRegionPx 以上なら拾い、未満なら拾わない", () => {
  const base = blank(500, 50);
  assert.equal(compare(base, fill(blank(500, 50), 10, 20, 400, 1, BLACK), OPT).changed, true, "1×400 は拾う");
  assert.equal(compare(base, fill(blank(500, 50), 10, 20, 399, 1, BLACK), OPT).changed, false, "1×399 は拾わない");
  const gone = compare(fill(blank(500, 50), 10, 20, 400, 1, BLACK), base, OPT);
  assert.equal(gone.changed, true, "線の消失も拾う");
  assert.deepEqual(gone.regions, [{ x: 10, y: 20, w: 400, h: 1 }]);
});

test("2 色の境界に加わった中間色の 1px の線", () => {
  // 上半分が黒、下半分が白の境界に灰色の線を足す。pixelmatch はこれをアンチエイリアスとみなして外す（拾わない）
  const before = fill(blank(500, 40), 0, 0, 500, 20, BLACK);
  const after = fill(fill(blank(500, 40), 0, 0, 500, 20, BLACK), 0, 20, 500, 1, [128, 128, 128]);
  const r = compare(before, after, OPT);
  assert.equal(r.changed, false);
});

/** 細かい模様の画像。contrast は模様の濃淡の幅で、平均の色は変えない */
function pattern(contrast: number): Image {
  const img = blank(200, 100);
  for (let y = 30; y < 70; y++) {
    for (let x = 40; x < 160; x++) {
      const v = 128 + ((x >> 1) + (y >> 1)) % 2 * 2 * contrast - contrast;
      fill(img, x, y, 1, 1, [v, v, v]);
    }
  }
  return img;
}

test("輪郭の鮮明さだけが違う画像は変化なし", () => {
  assert.equal(compare(pattern(20), pattern(60), OPT).changed, false);
  assert.equal(compare(pattern(60), pattern(20), OPT).changed, false);
});

test("細かい模様が消えて平均の色が変われば変化あり", () => {
  assert.equal(compare(pattern(60), blank(200, 100), OPT).changed, true);
});

test("消えた模様の隣で鮮明さだけが変わっていても、領域は全体の外接矩形のまま", () => {
  const after = fill(pattern(20), 80, 30, 80, 40, WHITE);
  assert.deepEqual(compare(pattern(60), after, OPT).regions, compare(pattern(60), fill(pattern(20), 40, 30, 120, 40, WHITE), OPT).regions);
});

test("pixelThreshold を超える淡い 1px の線は、加わっても消えても拾う", () => {
  const faint = fill(blank(600, 60), 20, 30, 500, 1, [221, 221, 221]);
  assert.equal(compare(blank(600, 60), faint, OPT).changed, true);
  assert.equal(compare(faint, blank(600, 60), OPT).changed, true);
});

test("minRegionPx の境界: 20×20 は拾い、20×19 は拾わない", () => {
  const base = blank(200, 200);
  assert.equal(compare(base, fill(blank(200, 200), 50, 50, 20, 20, BLACK), OPT).changed, true);
  assert.equal(compare(base, fill(blank(200, 200), 50, 50, 20, 19, BLACK), OPT).changed, false);
});

test("近い差は膨張で 1 つの領域にまとまり、外接矩形は元の差の画素で測る", () => {
  const after = fill(fill(blank(200, 200), 10, 10, 15, 15, BLACK), 30, 10, 15, 15, BLACK);
  const r = compare(blank(200, 200), after, OPT);
  assert.deepEqual(r.regions, [{ x: 10, y: 10, w: 35, h: 15 }]);
});

test("高さだけが違う: 重なる範囲で比べ、下の帯を領域にする（1px でも変化あり）", () => {
  const r = compare(blank(100, 200), blank(100, 201), OPT);
  assert.equal(r.changed, true);
  assert.equal(r.sizeChanged, true);
  assert.deepEqual(r.regions, [{ x: 0, y: 200, w: 100, h: 1, band: true }]);
});

test("幅だけが違う: 右の帯を領域にする", () => {
  const r = compare(blank(100, 50), blank(103, 50), OPT);
  assert.deepEqual(r.regions, [{ x: 100, y: 0, w: 3, h: 50, band: true }]);
});

test("「後」が幅も高さも大きい: 右下の角は右の帯に含め、下の帯は重なる幅だけ", () => {
  const r = compare(blank(100, 50), blank(110, 60), OPT);
  assert.deepEqual(r.regions, [
    { x: 100, y: 0, w: 10, h: 60, band: true },
    { x: 0, y: 50, w: 100, h: 10, band: true },
  ]);
});

test("「前」にしかない帯は「後」の右端・下端に接する 1px の帯にする", () => {
  const r = compare(blank(110, 60), blank(100, 50), OPT);
  assert.deepEqual(r.regions, [
    { x: 99, y: 0, w: 1, h: 50, band: true },
    { x: 0, y: 49, w: 100, h: 1, band: true },
  ]);
});

test("幅が「前」のほうが広く、高さは「後」のほうが高い", () => {
  const r = compare(blank(110, 50), blank(100, 60), OPT);
  assert.deepEqual(r.regions, [
    { x: 99, y: 0, w: 1, h: 50, band: true },
    { x: 0, y: 50, w: 100, h: 10, band: true },
  ]);
});

test("領域は件数で切らず、帯は minRegionPx に関わらず最後に並ぶ", () => {
  const after = blank(1000, 1000);
  for (let i = 0; i < 60; i++) fill(after, (i % 10) * 90 + 5, Math.floor(i / 10) * 90 + 5, 25, 25, BLACK);
  const r = compare(blank(1000, 999), after, OPT);
  assert.equal(r.regions.length, 61);
  assert.deepEqual(r.regions.at(-1), { x: 0, y: 999, w: 1000, h: 1, band: true });
});

test("drawRegions は「後」の画像の大きさのまま赤枠を描き、元の画像を変えない", () => {
  const after = blank(50, 50);
  const drawn = drawRegions(after, [{ x: 10, y: 10, w: 5, h: 5 }, { x: 49, y: 0, w: 1, h: 50, band: true }]);
  assert.equal(drawn.width, 50);
  assert.deepEqual([...drawn.data.subarray((9 * 50 + 9) * 4, (9 * 50 + 9) * 4 + 4)], [255, 0, 0, 255]);
  assert.deepEqual([...after.data.subarray((9 * 50 + 9) * 4, (9 * 50 + 9) * 4 + 4)], [255, 255, 255, 255]);
});

test("drawRegions は画像の全面を覆う領域でも、画像の端に枠を描く", () => {
  const drawn = drawRegions(blank(20, 20), [{ x: 0, y: 0, w: 20, h: 20 }]);
  assert.deepEqual([...drawn.data.subarray(0, 4)], [255, 0, 0, 255]);
  assert.deepEqual([...drawn.data.subarray((19 * 20 + 19) * 4, (19 * 20 + 19) * 4 + 4)], [255, 0, 0, 255]);
});

test("PNG の読み書きで画素が変わらない", () => {
  const img = withRect(0, 0);
  assert.deepEqual(decodePng(encodePng(img)).data, Buffer.from(img.data));
});
