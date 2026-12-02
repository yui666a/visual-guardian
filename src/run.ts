import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserContext } from "playwright";
import { BaselineKey } from "./baseline-key.ts";
import { launch, newContext, type NetLog } from "./browser.ts";
import type { SiteConfig, Viewport } from "./config.ts";
import { judgeShot } from "./judge.ts";
import { renderReport } from "./report.ts";
import { RunId } from "./run-id.ts";
import { shootAll, type Shot } from "./shoot.ts";
import { baselineFile, createRunDir, readBaselines, type PageResult, type RunResult } from "./store.ts";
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
  const result: RunResult = { runId, siteId: site.id, siteName: site.name, startedAt: started.toISOString(), finishedAt: "", pages: [] };

  const collected = await collectUrls(site, baselineUrls, opts.fetcher);
  if (!collected.ok) {
    result.sitemapFailure = collected.failure;
  } else {
    Object.assign(result, {
      urlCount: collected.all.length,
      selectedCount: collected.selected.length,
      offOriginCount: collected.offOriginCount,
      skippedCount: collected.skippedCount,
    });
    const browser = await launch();
    try {
      const contexts = new Map<Viewport, { context: BrowserContext; log: NetLog }>();
      for (const v of site.viewports) contexts.set(v, await newContext(browser, site, v));
      await shootAll(contexts, site, collected.selected, async (shot) => {
        result.pages.push(await judge(site, dir, shot, baselines.has(BaselineKey.of(shot.url, shot.viewport))));
      });
    } finally {
      await browser.close();
    }

    // 集めた URL（maxPages で切る前）に無いか、画面幅が今の設定に無い基準画像は missing
    const all = new Set(collected.all);
    for (const [key, b] of baselines) {
      if (all.has(b.url) && site.viewports.includes(b.viewport)) continue;
      const before = `${key}.before.png`;
      const copied = await copyFile(baselineFile(site.id, key), join(dir, before)).then(() => true, ignoreMissing);
      result.pages.push({ key, url: b.url, viewport: b.viewport, outcome: "missing", files: copied ? { before } : {} });
    }
  }

  result.finishedAt = new Date().toISOString();
  await writeFile(join(dir, "result.json"), JSON.stringify(result, null, 2));
  await writeFile(join(dir, "report.html"), renderReport(result));
  return result;
}

async function judge(site: SiteConfig, dir: string, shot: Shot, hasBaseline: boolean): Promise<PageResult> {
  // baselines.json にあって画像が無い（手で消した、戻しに失敗した）ときは、基準画像が無いものとして扱い、撮った結果を捨てない
  const baselinePng = hasBaseline && shot.status === "ok"
    ? (await readFile(baselineFile(site.id, BaselineKey.of(shot.url, shot.viewport))).catch(ignoreMissing)) || undefined
    : undefined;
  const { page, images } = judgeShot(shot, baselinePng, site.threshold);
  for (const { name, data } of images) await writeFile(join(dir, name), data);
  return page;
}
