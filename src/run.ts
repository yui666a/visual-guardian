import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserContext } from "playwright";
import { BaselineKey } from "./baseline-key.ts";
import { launch, newContext, type NetLog } from "./browser.ts";
import type { SiteConfig, Viewport } from "./config.ts";
import { judgeShot } from "./judge.ts";
import { renderReport } from "./report.ts";
import type { PageResult, RunResult } from "./result.ts";
import { RunId } from "./run-id.ts";
import { shootAll, type Shot } from "./shoot.ts";
import { baselineFile, createRunDir, readBaselines, type Baselines } from "./store.ts";
import { collectUrls, type Fetcher } from "./urls.ts";

const ignoreMissing = (e: NodeJS.ErrnoException): false => {
  if (e.code === "ENOENT") return false;
  throw e;
};

/** 撮って比べ、result.json と report.html を run のフォルダに書く（poc.md 3.2〜3.6）。 */
export async function runSite(site: SiteConfig, opts: { now?: Date; fetcher?: Fetcher } = {}): Promise<RunResult> {
  const started = opts.now ?? new Date();
  const runId = RunId.fromDate(started);
  const dir = await createRunDir(site.id, runId);
  const baselines = await readBaselines(site.id);
  const baselineUrls = new Set([...baselines.values()].map((b) => b.url));
  const head = { runId, siteId: site.id, siteName: site.name, startedAt: started.toISOString() };

  const collected = await collectUrls(site, baselineUrls, opts.fetcher);
  if (!collected.ok) return save(dir, { kind: "sitemap_failed", ...head, finishedAt: new Date().toISOString(), sitemapFailure: collected.failure });
  const pages = [...await shootPages(site, dir, baselines, collected.selected), ...await findMissing(site, dir, baselines, collected.all)];
  return save(dir, {
    kind: "completed", ...head, finishedAt: new Date().toISOString(),
    urlCount: collected.all.length,
    selectedCount: collected.selected.length,
    offOriginCount: collected.offOriginCount,
    skippedCount: collected.skippedCount,
    pages,
  });
}

async function save(dir: string, result: RunResult): Promise<RunResult> {
  await writeFile(join(dir, "result.json"), JSON.stringify(result, null, 2));
  await writeFile(join(dir, "report.html"), renderReport(result));
  return result;
}

async function shootPages(site: SiteConfig, dir: string, baselines: Baselines, urls: string[]): Promise<PageResult[]> {
  const pages: PageResult[] = [];
  const browser = await launch();
  try {
    const contexts = new Map<Viewport, { context: BrowserContext; log: NetLog }>();
    for (const v of site.viewports) contexts.set(v, await newContext(browser, site, v));
    await shootAll(contexts, site, urls, async (shot) => {
      pages.push(await judge(site, dir, shot, baselines.has(BaselineKey.of(shot.url, shot.viewport))));
    });
  } finally {
    await browser.close();
  }
  return pages;
}

/** 集めた URL（maxPages で切る前）に無いか、画面幅が今の設定に無い基準画像は missing。 */
async function findMissing(site: SiteConfig, dir: string, baselines: Baselines, urls: string[]): Promise<PageResult[]> {
  const all = new Set(urls);
  const pages: PageResult[] = [];
  for (const [key, b] of baselines) {
    if (all.has(b.url) && site.viewports.includes(b.viewport)) continue;
    const before = `${key}.before.png`;
    const copied = await copyFile(baselineFile(site.id, key), join(dir, before)).then(() => true, ignoreMissing);
    pages.push({ key, url: b.url, viewport: b.viewport, kind: "missing", files: copied ? { before } : {} });
  }
  return pages;
}

async function judge(site: SiteConfig, dir: string, shot: Shot, hasBaseline: boolean): Promise<PageResult> {
  // baselines.json にあって画像が無い（手で消した、戻しに失敗した）ときは、基準画像が無いものとして扱い、撮った結果を捨てない
  const baselinePng = hasBaseline && shot.kind === "ok"
    ? (await readFile(baselineFile(site.id, BaselineKey.of(shot.url, shot.viewport))).catch(ignoreMissing)) || undefined
    : undefined;
  const { page, images } = judgeShot(shot, baselinePng, site.threshold);
  for (const { name, data } of images) await writeFile(join(dir, name), data);
  return page;
}
