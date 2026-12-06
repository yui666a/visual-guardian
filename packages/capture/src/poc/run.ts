import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Result } from "@praha/byethrow";
import type { BrowserContext } from "playwright";
import { BaselineKey } from "./baseline-key.ts";
import { launch, newContext, type NetLog, type ShootSite } from "../browser.ts";
import type { Viewport } from "@vg/shared/config";
import { imageNames, judgeShot, missingEntries, missingPage } from "./judge.ts";
import { isMissingFile } from "@vg/shared/missing-file";
import { renderReport } from "./report.ts";
import type { PageResult, RunResult } from "./result.ts";
import { RunId } from "./run-id.ts";
import { shootAll, type Shot } from "../shoot.ts";
import { baselineFile, createRunDir, readBaselines, type Baselines } from "./store.ts";
import { collectUrls, type Fetcher } from "../urls.ts";

const ignoreMissing = (e: unknown): false => {
  if (isMissingFile(e)) return false;
  throw e;
};

/** 撮って比べ、result.json と report.html を run のフォルダに書く（poc.md 3.2〜3.6）。 */
export async function runSite(site: ShootSite, opts: { now?: Date; fetcher?: Fetcher; onRunDirCreated?: () => void } = {}): Promise<RunResult> {
  const started = opts.now ?? new Date();
  const runId = RunId.fromDate(started);
  // 先に run のフォルダを作らないのは、基準画像の一覧が壊れているときに空のフォルダを残さないため
  const baselines = await readBaselines(site.id);
  const dir = await createRunDir(site.id, runId);
  opts.onRunDirCreated?.();
  const baselineUrls = new Set([...baselines.values()].map((b) => b.url));
  const head = { runId, siteId: site.id, siteName: site.name, startedAt: started.toISOString() };

  const collected = await collectUrls(site, baselineUrls, opts.fetcher);
  if (Result.isFailure(collected)) return save(dir, { kind: "sitemap_failed", ...head, finishedAt: new Date().toISOString(), sitemapFailure: collected.error });
  const urls = collected.value;
  const pages = [...await shootPages(site, dir, baselines, urls.selected), ...await findMissing(site, dir, baselines, urls.all)];
  return save(dir, {
    kind: "completed", ...head, finishedAt: new Date().toISOString(),
    urlCount: urls.all.length,
    selectedCount: urls.selected.length,
    offOriginCount: urls.offOriginCount,
    skippedCount: urls.skippedCount,
    pages,
  });
}

async function save(dir: string, result: RunResult): Promise<RunResult> {
  await writeFile(join(dir, "result.json"), JSON.stringify(result, null, 2));
  await writeFile(join(dir, "report.html"), renderReport(result));
  return result;
}

async function shootPages(site: ShootSite, dir: string, baselines: Baselines, urls: string[]): Promise<PageResult[]> {
  const pages: PageResult[] = [];
  const browser = await launch();
  try {
    const contexts = new Map<Viewport, { context: BrowserContext; log: NetLog }>();
    for (const v of site.viewports) contexts.set(v, await newContext(browser, site, v));
    // baselines.json にあって画像が無い（手で消した、戻しに失敗した）ときは、基準画像が無いものとして扱い、撮った結果を捨てない
    const baselineOf = async (url: string, viewport: Viewport) => baselines.has(BaselineKey.of(url, viewport))
      ? (await readFile(baselineFile(site.id, BaselineKey.of(url, viewport))).catch(ignoreMissing)) || undefined
      : undefined;
    await shootAll(contexts, site, urls, baselineOf, async (shot, baselinePng) => {
      pages.push(await judge(dir, shot, baselinePng, site));
    });
  } finally {
    await browser.close();
  }
  return pages;
}

async function findMissing(site: ShootSite, dir: string, baselines: Baselines, urls: string[]): Promise<PageResult[]> {
  const pages: PageResult[] = [];
  for (const entry of missingEntries(baselines, new Set(urls), site.viewports)) {
    const copied = await copyFile(baselineFile(site.id, entry.key), join(dir, imageNames(entry.key).before)).then(() => true, ignoreMissing);
    pages.push(missingPage(entry, copied));
  }
  return pages;
}

async function judge(dir: string, shot: Shot, baselinePng: Buffer | undefined, site: ShootSite): Promise<PageResult> {
  const { page, images } = judgeShot(shot, baselinePng, site.threshold);
  for (const { name, data } of images) await writeFile(join(dir, name), data);
  return page;
}
