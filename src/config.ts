import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { isMissingFile } from "./missing-file.ts";

export const MAX_WIDTH_FACTOR = 4;
export const MAX_PIXELS = 40_000_000;
export const MAX_SHOTS = 4;

export const viewportSchema = z.enum(["desktop", "mobile", "tablet"]);
export type Viewport = z.infer<typeof viewportSchema>;
export const VIEWPORTS = {
  desktop: { width: 1440, height: 900, mobile: false },
  mobile: { width: 390, height: 844, mobile: true },
  tablet: { width: 820, height: 1180, mobile: true },
} as const satisfies Record<Viewport, { width: number; height: number; mobile: boolean }>;

const DEFAULT_MAX_HEIGHT: Record<Viewport, number> = { desktop: 27000, mobile: 60000, tablet: 48000 };
const positiveInt = z.number().int().positive();

const siteSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9]+$/).max(20),
    name: z.string().min(1),
    baseUrl: z.string().refine(isOriginOnly, "http(s) の origin（パスは / だけ）を書いてください"),
    pages: z.strictObject({
      sitemap: z.string().optional(),
      include: z.array(z.string()).default([]),
      exclude: z.array(z.string()).default([]),
      maxPages: positiveInt.default(100),
    }),
    viewports: z
      .array(viewportSchema)
      .min(1)
      .refine((v) => new Set(v).size === v.length, "viewports が重複しています")
      .default(["desktop", "mobile"]),
    ignore: z
      .array(z.strictObject({ selector: z.string().min(1), mode: z.enum(["mask", "remove"]).default("mask") }))
      .default([]),
    block: z
      .strictObject({ hosts: z.array(z.string()).default([]), paths: z.array(z.string()).default([]) })
      .prefault({}),
    fixedClock: z.boolean().default(true),
    threshold: z
      .strictObject({
        pixelThreshold: z.number().min(0).max(1).default(0.1),
        shiftTolerancePx: z.number().int().min(0).default(1),
        dilatePx: z.number().int().min(0).default(8),
        minRegionPx: positiveInt.default(400),
        maxHeightPx: z
          .strictObject({ desktop: positiveInt.optional(), mobile: positiveInt.optional(), tablet: positiveInt.optional() })
          .prefault({}),
      })
      .prefault({}),
  })
  .superRefine((s, ctx) => {
    if (!s.pages.sitemap && s.pages.include.length === 0) {
      ctx.addIssue({ code: "custom", path: ["pages"], message: "sitemap か include のどちらかが必要です" });
    }
    if (s.pages.maxPages * s.viewports.length > 600) {
      ctx.addIssue({ code: "custom", path: ["pages", "maxPages"], message: "maxPages × 画面幅の数は 600 以下にしてください" });
    }
    for (const v of viewportSchema.options) {
      const h = s.threshold.maxHeightPx[v] ?? DEFAULT_MAX_HEIGHT[v];
      if (VIEWPORTS[v].width * h > MAX_PIXELS) {
        ctx.addIssue({ code: "custom", path: ["threshold", "maxHeightPx", v], message: `画面幅 × maxHeightPx が ${MAX_PIXELS} を超えます` });
      }
    }
  })
  .transform((s) => ({
    ...s,
    threshold: {
      ...s.threshold,
      maxHeightPx: { ...DEFAULT_MAX_HEIGHT, ...s.threshold.maxHeightPx } as Record<Viewport, number>,
    },
  }));

export type SiteConfig = z.output<typeof siteSchema>;

function isOriginOnly(s: string): boolean {
  try {
    const u = new URL(s);
    return (u.protocol === "http:" || u.protocol === "https:") && u.pathname === "/" && !u.search && !u.hash && !u.username && !u.password;
  } catch {
    return false;
  }
}

export function parseSite(input: unknown): SiteConfig {
  return siteSchema.parse(input);
}

/** ファイル名（拡張子を除く）と id が一致しない設定は弾く。--site で指定した id とファイルが食い違わないため。 */
export async function loadSite(path: string): Promise<SiteConfig> {
  const site = parseSite(parse(await readFile(path, "utf8")));
  if (basename(path, ".yaml") !== site.id) throw new Error(`${basename(path)} の id が ${site.id} になっています`);
  return site;
}

/** サイト設定の置き場所。example.yaml 以外は .gitignore で git の管理から外している。 */
export const SITES_DIR = "config/sites";

export async function loadSiteById(dir: string, id: string): Promise<SiteConfig> {
  if (!/^[a-z0-9]+$/.test(id)) throw new Error(`サイト id が不正です: ${id}`);
  const path = join(dir, `${id}.yaml`);
  try {
    return await loadSite(path);
  } catch (e) {
    if (isMissingFile(e)) throw new Error(`${path} がありません。サイト設定は config/sites/<id>.yaml に置いてください`);
    throw e;
  }
}

export async function listSiteFiles(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((f) => f.endsWith(".yaml")).map((f) => join(dir, f));
}
