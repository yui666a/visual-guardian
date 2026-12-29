import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";

// 画素を扱う処理は map や filter で書かず、型付き配列を命令的なループで書き換える。
// 40MP の画像では、画素ごとの関数の呼び出しと中間の配列が時間とメモリに効くため（docs/development.md「規範から外すとき」）

/** RGBA で 1 画素 4 バイト。 */
export type Image = { width: number; height: number; data: Uint8Array };
export type Region = { x: number; y: number; w: number; h: number; band?: true };
export type DiffOptions = { pixelThreshold: number; shiftTolerancePx: number; dilatePx: number; minRegionPx: number };
/** regions は面積の大きい順で、帯を最後に並べる。件数は切らない（保存するときに切る）。 */
export type DiffResult = { changed: boolean; sizeChanged: boolean; regions: Region[] };

export function decodePng(buf: Buffer): Image {
  const png = PNG.sync.read(buf);
  return { width: png.width, height: png.height, data: png.data };
}

export function encodePng(img: Image): Buffer {
  // new PNG に大きさを渡すと画像全体のバッファを確保してしまうので、空で作ってから入れる
  const png = new PNG();
  png.width = img.width;
  png.height = img.height;
  png.data = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength);
  return PNG.sync.write(png);
}

function crop(img: Image, w: number, h: number): Uint8Array {
  if (img.width === w && img.height === h) return img.data;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) out.set(img.data.subarray(y * img.width * 4, (y * img.width + w) * 4), y * w * 4);
  return out;
}

// pixelmatch 8.0.0 の colorDeltaOpaque と同じ式（OKLab の HyAB 距離、明度は toe 補正）。pixelmatch は colorDelta を公開していない。
// 立方根は pixelmatch の表引きの近似ではなく Math.cbrt で求める。差は閾値の境界のごくわずかな画素にしか出ない。
// 撮影の画像は不透明なので、半透明の画素の合成（市松模様）は写さない。
const LIN = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  LIN[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
const TOE_K1 = 0.206;
const TOE_K2 = 0.03;
const TOE_K3 = (1 + TOE_K1) / (1 + TOE_K2);

function lms(d: Uint8Array, k: number): [number, number, number, number] {
  const r = LIN[d[k]], g = LIN[d[k + 1]], b = LIN[d[k + 2]];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const x = TOE_K3 * L - TOE_K1;
  return [l, m, s, 0.5 * (x + Math.sqrt(x * x + 4 * TOE_K2 * TOE_K3 * L))];
}

/** 2 画素の色の差が閾値以下か。 */
export function colorClose(d1: Uint8Array, k1: number, d2: Uint8Array, k2: number, threshold: number): boolean {
  if (d1[k1] === d2[k2] && d1[k1 + 1] === d2[k2 + 1] && d1[k1 + 2] === d2[k2 + 2]) return true;
  const [l1, m1, s1, lr1] = lms(d1, k1);
  const [l2, m2, s2, lr2] = lms(d2, k2);
  const rest = threshold - Math.abs(lr1 - lr2);
  if (rest < 0) return false;
  const dl = l1 - l2, dm = m1 - m2, ds = s1 - s2;
  const da = 1.9779984951 * dl - 2.428592205 * dm + 0.4505937099 * ds;
  const db = 0.0259040371 * dl + 0.7827717662 * dm - 0.808675766 * ds;
  return da * da + db * db <= rest * rest;
}

function hasCloseNeighbor(src: Uint8Array, dst: Uint8Array, w: number, h: number, x: number, y: number, t: number, threshold: number): boolean {
  const k = (y * w + x) * 4;
  for (let ny = Math.max(0, y - t); ny <= Math.min(h - 1, y + t); ny++) {
    for (let nx = Math.max(0, x - t); nx <= Math.min(w - 1, x + t); nx++) {
      if (colorClose(src, k, dst, (ny * w + nx) * 4, threshold)) return true;
    }
  }
  return false;
}

// 1px の線は、この幅の正方形で平均すると 1/7 の濃さになる。平均の色の差の閾値も 1/7 にして、pixelThreshold で見つかる 1px の線を消さない
const MEAN_RADIUS = 3;
const MEAN_SIZE = 2 * MEAN_RADIUS + 1;

/** 差のある画素の印。SHARPNESS_DIFF は、周りの平均の色が同じ画素 */
const SHARPNESS_DIFF = 1;
const COLOR_DIFF = 2;

/** 画素の周りの正方形の平均の色を out に書く。画像の端では、はみ出した分を除いて平均する。 */
function meanColor(src: Uint8Array, w: number, h: number, x: number, y: number, out: Uint8Array): void {
  const x0 = Math.max(0, x - MEAN_RADIUS), x1 = Math.min(w - 1, x + MEAN_RADIUS);
  const y0 = Math.max(0, y - MEAN_RADIUS), y1 = Math.min(h - 1, y + MEAN_RADIUS);
  let r = 0, g = 0, b = 0;
  for (let ny = y0; ny <= y1; ny++) {
    for (let k = (ny * w + x0) * 4; k <= (ny * w + x1) * 4; k += 4) {
      r += src[k];
      g += src[k + 1];
      b += src[k + 2];
    }
  }
  const n = (x1 - x0 + 1) * (y1 - y0 + 1);
  out[0] = Math.round(r / n);
  out[1] = Math.round(g / n);
  out[2] = Math.round(b / n);
}

/** 0 とそれ以外のマスクを、縦と横それぞれ ±r の範囲に広げる（正方形の膨張を 1 次元 2 回に分ける）。 */
function dilate(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r === 0) return mask.slice();
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let last = -Infinity;
    for (let x = 0; x < w; x++) {
      if (mask[row + x]) last = x;
      if (x - last <= r) tmp[row + x] = 1;
    }
    last = Infinity;
    for (let x = w - 1; x >= 0; x--) {
      if (mask[row + x]) last = x;
      if (last - x <= r) tmp[row + x] = 1;
    }
  }
  const out = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    let last = -Infinity;
    for (let y = 0; y < h; y++) {
      if (tmp[y * w + x]) last = y;
      if (y - last <= r) out[y * w + x] = 1;
    }
    last = Infinity;
    for (let y = h - 1; y >= 0; y--) {
      if (tmp[y * w + x]) last = y;
      if (last - y <= r) out[y * w + x] = 1;
    }
  }
  return out;
}

/**
 * 膨張したマスクの連結成分（4 近傍）ごとに、元の差の画素の外接矩形を返す。半数以上の画素で周りの平均の色が同じ成分は返さない。
 * 縮小した画像は、同じファイルでも撮るたびに輪郭の鮮明さが変わりうるため。画素ごとに外さないのは、文字の差し替えの領域が割れて minRegionPx を下回るため。
 * 走査線の塗りつぶしで、再帰を使わない。 */
function components(grown: Uint8Array, orig: Uint8Array, w: number, h: number): Region[] {
  const regions: Region[] = [];
  const stack: number[] = [];
  for (let start = 0; start < w * h; start++) {
    if (!grown[start]) continue;
    let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
    let differing = 0, colored = 0;
    stack.push(start);
    while (stack.length > 0) {
      const i = stack.pop()!;
      if (!grown[i]) continue;
      const y = (i / w) | 0;
      const row = y * w;
      let l = i - row, r = l;
      while (l > 0 && grown[row + l - 1]) l--;
      while (r < w - 1 && grown[row + r + 1]) r++;
      for (let x = l; x <= r; x++) {
        grown[row + x] = 0;
        if (orig[row + x]) {
          differing++;
          if (orig[row + x] === COLOR_DIFF) colored++;
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
      for (const ny of [y - 1, y + 1]) {
        if (ny < 0 || ny >= h) continue;
        const nrow = ny * w;
        for (let x = l; x <= r; x++) {
          if (grown[nrow + x] && (x === l || !grown[nrow + x - 1])) stack.push(nrow + x);
        }
      }
    }
    if (colored * 2 > differing) regions.push({ x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 });
  }
  return regions;
}

/** 2 枚を比べる（poc.md 3.3）。領域は「後」の座標で返す。 */
export function compare(before: Image, after: Image, opt: DiffOptions): DiffResult {
  const w = Math.min(before.width, after.width);
  const h = Math.min(before.height, after.height);
  const sizeChanged = before.width !== after.width || before.height !== after.height;
  let regions: Region[] = [];

  if (w > 0 && h > 0) {
    const a = crop(before, w, h);
    const b = crop(after, w, h);
    const out = new Uint8Array(w * h * 4);
    const count = pixelmatch(a, b, out, w, h, { threshold: opt.pixelThreshold, diffMask: true });
    if (count > 0) {
      const mask = new Uint8Array(w * h);
      const t = opt.shiftTolerancePx;
      const meanA = new Uint8Array(3), meanB = new Uint8Array(3);
      for (let i = 0; i < w * h; i++) {
        if (out[i * 4 + 3] === 0) continue;
        const x = i % w, y = (i / w) | 0;
        const shifted = t > 0
          && hasCloseNeighbor(a, b, w, h, x, y, t, opt.pixelThreshold)
          && hasCloseNeighbor(b, a, w, h, x, y, t, opt.pixelThreshold);
        if (shifted) continue;
        meanColor(a, w, h, x, y, meanA);
        meanColor(b, w, h, x, y, meanB);
        mask[i] = colorClose(meanA, 0, meanB, 0, opt.pixelThreshold / MEAN_SIZE) ? SHARPNESS_DIFF : COLOR_DIFF;
      }
      regions = components(dilate(mask, w, h, opt.dilatePx), mask, w, h).filter((r) => r.w * r.h >= opt.minRegionPx);
    }
  }
  regions.sort((p, q) => q.w * q.h - p.w * p.h);

  // はみ出した帯。右の帯は広いほうの画像の高さ全体を覆い、右下の角を含む。下の帯は重なる幅だけ。
  const bands: Region[] = [];
  if (before.width !== after.width) {
    const wide = before.width > after.width ? before : after;
    bands.push({ x: w, y: 0, w: wide.width - w, h: wide.height, band: true });
  }
  if (before.height !== after.height) {
    const tall = before.height > after.height ? before : after;
    bands.push({ x: 0, y: h, w, h: tall.height - h, band: true });
  }
  // 「前」にしかない帯は、「後」の右端・下端に接する 1px 以上の帯に詰める
  for (const r of bands) {
    if (r.x >= after.width) { r.x = after.width - 1; r.w = 1; }
    if (r.y >= after.height) { r.y = after.height - 1; r.h = 1; }
    r.w = Math.min(r.w, after.width - r.x);
    r.h = Math.min(r.h, after.height - r.y);
  }

  return { changed: sizeChanged || regions.length > 0, sizeChanged, regions: [...regions, ...bands] };
}

/** 「後」の画像に領域の赤枠（太さ 3px）を描いた画像を返す。枠は領域の外側に描き、画像からはみ出す辺は画像の端に寄せる。 */
export function drawRegions(after: Image, regions: Region[]): Image {
  const data = after.data.slice();
  const { width: W, height: H } = after;
  const cx = (x: number) => Math.min(W - 1, Math.max(0, x));
  const cy = (y: number) => Math.min(H - 1, Math.max(0, y));
  const paint = (x: number, y: number) => {
    const k = (y * W + x) * 4;
    data[k] = 255; data[k + 1] = 0; data[k + 2] = 0; data[k + 3] = 255;
  };
  for (const r of regions) {
    for (let t = 1; t <= 3; t++) {
      const x0 = cx(r.x - t), x1 = cx(r.x + r.w - 1 + t), y0 = cy(r.y - t), y1 = cy(r.y + r.h - 1 + t);
      for (let x = x0; x <= x1; x++) { paint(x, y0); paint(x, y1); }
      for (let y = y0; y <= y1; y++) { paint(x0, y); paint(x1, y); }
    }
  }
  return { width: W, height: H, data };
}
