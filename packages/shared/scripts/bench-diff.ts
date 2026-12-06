// 40MP の 2 枚の比較にかかる時間とメモリを測る（poc.md Q5）。
// 使い方: node packages/shared/scripts/bench-diff.ts [full|sparse] [same|taller]（taller は「後」を 1px 高くし、切り出しの複製を含めて測る）
import { compare, type Image } from "../src/diff.ts";

const W = 1440;
const HEIGHT = Math.floor(40_000_000 / W);
const mode = process.argv[2] ?? "full";
const size = process.argv[3] ?? "same";

function make(seed: number, H = HEIGHT): Image {
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const k = (y * W + x) * 4;
      // full: 縞の位相をずらして全面に差を出す。sparse: 100 行ごとに 500px の線が 1 本だけ違う
      const v = mode === "full" ? (((x + y + seed * 7) >> 3) & 1) * 255 : (seed && y % 100 === 0 && x < 500 ? 0 : 255);
      data[k] = data[k + 1] = data[k + 2] = v;
      data[k + 3] = 255;
    }
  }
  return { width: W, height: H, data };
}

const a = make(0), b = make(1, size === "taller" ? HEIGHT + 1 : HEIGHT);
const t0 = performance.now();
const r = compare(a, b, { pixelThreshold: 0.1, shiftTolerancePx: 1, dilatePx: 8, minRegionPx: 400 });
const ms = performance.now() - t0;
// maxRSS は KiB 単位の、プロセスの常駐メモリの最大値（OS が記録したもの）
console.log(JSON.stringify({ mode, size, width: W, height: HEIGHT, seconds: +(ms / 1000).toFixed(1), maxRssMiB: Math.round(process.resourceUsage().maxRSS / 1024), regionCount: r.regions.length }));
