import type { Image, Region } from "@vg/shared/diff";

// 通知に添付する画像。違いの周りを「前」「後」「違い」の 3 枚から同じ範囲で切り出し、見出しを付けて 1 枚に並べる（spec §5.7）。
// 3 枚を別々に添付しないのは、変化が 2 件以上あるときに、どの 3 枚が同じページのものか、並びだけでは分からなくなるため。
// 画素を扱うので、diff.ts と同じく命令的なループで書く（docs/development.md「規範から外すとき」）

const MARGIN_PX = 100;
/** 1 枚分の長辺。3 枚並べても、Mattermost が拒否する大きさ（既定で約 33MP）に届かない */
const PANEL_MAX_SIDE_PX = 1_280;

type Size = Readonly<{ width: number; height: number }>;
/** 切り出す範囲。右端・下端は含まない */
export type Box = Readonly<{ x0: number; y0: number; x1: number; y1: number }>;

/** 切り出す範囲の 1 辺の上限。縮めても半分までにして、赤枠（太さ 3px）の線が間引きで消えず、文字が読めるようにする */
const BOX_MAX_SIDE_PX = PANEL_MAX_SIDE_PX * 2;

/**
 * いちばん大きい違いの周りに余白を付けた範囲。上限に収まるあいだ、ほかの違いも含めて広げる。領域が無ければ undefined。
 * 全ての違いを必ず囲まないのは、縦に長いページの上と下が変わったときに、縮みすぎて何も読めなくなるため（残りは結果の画面で見せる）。
 * 帯を後回しにするのは、右の帯は画像の高さ全体を覆うので、幅が 1px 変わっただけでページの端だけを切り出すことになるため
 */
export function notifyBox(regions: readonly Region[], before: Size, after: Size): Box | undefined {
  const width = Math.max(before.width, after.width);
  const height = Math.max(before.height, after.height);
  const inner = regions.filter((r) => r.band !== true);
  // 帯は「後」の端に詰めてあるので、「前」にだけある部分まで広げる。無くなった部分を「前」の側に写すため
  const spans: readonly Box[] = inner.length > 0
    ? inner.map((r) => ({ x0: r.x, y0: r.y, x1: r.x + r.w, y1: r.y + r.h }))
    : regions.map((r) => ({ x0: r.x, y0: r.y, x1: r.x > 0 ? width : r.x + r.w, y1: r.y > 0 ? height : r.y + r.h }));
  const area = (b: Box) => (b.x1 - b.x0) * (b.y1 - b.y0);
  const limit = BOX_MAX_SIDE_PX - MARGIN_PX * 2;
  const [largest, ...others] = spans.toSorted((p, q) => area(q) - area(p));
  if (largest === undefined) return undefined;
  const box = others.reduce((b, r) => {
    const grown = { x0: Math.min(b.x0, r.x0), y0: Math.min(b.y0, r.y0), x1: Math.max(b.x1, r.x1), y1: Math.max(b.y1, r.y1) };
    return grown.x1 - grown.x0 <= limit && grown.y1 - grown.y0 <= limit ? grown : b;
  }, { ...largest, x1: Math.min(largest.x1, largest.x0 + limit), y1: Math.min(largest.y1, largest.y0 + limit) });
  return {
    x0: Math.max(0, box.x0 - MARGIN_PX),
    y0: Math.max(0, box.y0 - MARGIN_PX),
    x1: Math.min(width, box.x1 + MARGIN_PX),
    y1: Math.min(height, box.y1 + MARGIN_PX),
  };
}

type Color = readonly [number, number, number, number];
const OUTSIDE: Color = [225, 229, 234, 255];
const PAPER: Color = [255, 255, 255, 255];
const INK: Color = [28, 36, 48, 255];

/** 範囲を切り出し、長辺が PANEL_MAX_SIDE_PX を超えれば最近傍で間引く。画像の外は灰色にする（ページの白地と見分けるため） */
export function cropBox(img: Image, box: Box): Image {
  const w = box.x1 - box.x0;
  const h = box.y1 - box.y0;
  const scale = Math.min(1, PANEL_MAX_SIDE_PX / Math.max(w, h));
  const width = Math.max(1, Math.round(w * scale));
  const height = Math.max(1, Math.round(h * scale));
  const data = new Uint8Array(width * height * 4);
  for (let oy = 0; oy < height; oy++) {
    const sy = box.y0 + Math.floor((oy * h) / height);
    for (let ox = 0; ox < width; ox++) {
      const sx = box.x0 + Math.floor((ox * w) / width);
      const k = (sy * img.width + sx) * 4;
      data.set(sx < img.width && sy < img.height ? img.data.subarray(k, k + 4) : OUTSIDE, (oy * width + ox) * 4);
    }
  }
  return { width, height, data };
}

// 見出しの字。フォントを読まないのは、取り込みが画素だけを扱い、文字を描く依存を持たないため
const GLYPHS: Readonly<Record<string, readonly string[]>> = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  D: ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
};
const DOT_PX = 4;
const LABEL_HEIGHT_PX = 52;
const GAP_PX = 16;
/** いちばん長い見出し（BEFORE）が収まる幅 */
const CELL_MIN_WIDTH_PX = 6 * 6 * DOT_PX;

/** 同じ大きさに切り出した 3 枚を、見出しを付けて並べる。横に長い切り出しは縦に積む（横に並べると、縮めて表示されたときに読めないため） */
export function notifySheet(before: Image, after: Image, diff: Image): Image {
  const panels = [["BEFORE", before], ["AFTER", after], ["DIFF", diff]] as const;
  const stacked = after.width / after.height > 16 / 9;
  const cellW = Math.max(after.width, CELL_MIN_WIDTH_PX);
  const cellH = after.height + LABEL_HEIGHT_PX;
  const width = (stacked ? cellW : cellW * 3 + GAP_PX * 2) + GAP_PX * 2;
  const height = (stacked ? cellH * 3 + GAP_PX * 2 : cellH) + GAP_PX;
  const data = new Uint8Array(width * height * 4);
  const fill = (x0: number, y0: number, w: number, h: number, color: Color) => {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) data.set(color, (y * width + x) * 4);
  };
  fill(0, 0, width, height, PAPER);
  panels.forEach(([label, img], i) => {
    const left = GAP_PX + (stacked ? 0 : i * (cellW + GAP_PX));
    const top = stacked ? i * (cellH + GAP_PX) : 0;
    [...label].forEach((ch, n) => (GLYPHS[ch] ?? []).forEach((row, gy) => [...row].forEach((dot, gx) => {
      if (dot === "1") fill(left + (n * 6 + gx) * DOT_PX, top + 12 + gy * DOT_PX, DOT_PX, DOT_PX, INK);
    })));
    // 白いページでも画像の端が分かるよう、1px の枠で囲む
    fill(left - 1, top + LABEL_HEIGHT_PX - 1, img.width + 2, img.height + 2, INK);
    for (let y = 0; y < img.height; y++) data.set(img.data.subarray(y * img.width * 4, (y + 1) * img.width * 4), ((top + LABEL_HEIGHT_PX + y) * width + left) * 4);
  });
  return { width, height, data };
}
