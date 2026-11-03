import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserContext } from "playwright";
import { launch, newContext, type NetLog } from "./browser.ts";
import type { SiteConfig, Viewport } from "./config.ts";
import { compare, decodePng, drawRegions, encodePng } from "./diff.ts";
import { renderReport } from "./report.ts";
import { shootAll, type Shot } from "./shoot.ts";
import { baselineFile, createRunDir, makeRunId, readBaselines, type PageResult, type RunResult } from "./store.ts";
import { collectUrls, type Fetcher } from "./urls.ts";

const REGION_LIMIT = 50;

const tryDecode = (png: Buffer) => {
  try {
    return decodePng(png);
  } catch {
    return undefined;
  }
};

const ignoreMissing = (e: NodeJS.ErrnoException): false => {
  if (e.code === "ENOENT") return false;
  throw e;
};

/** 撮って比べ、result.json と report.html を run のフォルダに書く（poc.md 3.2〜3.6）。 */
export async function runSite(site: SiteConfig, opts: { now?: Date; fetcher?: Fetcher } = {}): Promise<RunResult> {
  const started = opts.now ?? new Date();
  const runId = makeRunId(started);
  const dir = await createRunDir(site.id, runId);
  const baselines = await readBaselines(site.id);
  const baselineUrls = new Set(Object.values(baselines).map((b) => b.url));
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
        result.pages.push(await judge(site, dir, shot, baselines[`${shot.pageKey}_${shot.viewport}`] !== undefined));
      });
    } finally {
      await browser.close();
    }

    // 集めた URL（maxPages で切る前）に無いか、画面幅が今の設定に無い基準画像は missing
    const all = new Set(collected.all);
    for (const [key, b] of Object.entries(baselines)) {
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
  const key = `${shot.pageKey}_${shot.viewport}`;
  const page: PageResult = {
    key, url: shot.url, viewport: shot.viewport, outcome: "unconfirmed", shots: shot.shots,
    ...(shot.httpStatus !== undefined ? { httpStatus: shot.httpStatus } : {}),
    ...(shot.finalUrl ? { finalUrl: shot.finalUrl } : {}),
    ...(shot.error ? { error: shot.error } : {}),
    blocked: shot.blocked, failedResources: shot.failedResources, consoleErrors: shot.consoleErrors, files: {},
  };
  if (shot.image) {
    page.files.after = `${key}.png`;
    await writeFile(join(dir, page.files.after), shot.image);
  }
  if (shot.status === "unconfirmed") {
    page.reason = shot.reason;
    if (shot.unstableDiff) {
      page.files.diff = `${key}.diff.png`;
      await writeFile(join(dir, page.files.diff), shot.unstableDiff);
    }
    return page;
  }
  if (!hasBaseline) return { ...page, outcome: "new" };

  // baselines.json にあって画像が無い（手で消した、戻しに失敗した）ときは、基準画像が無いものとして扱い、撮った結果を捨てない
  // 読めない基準画像（adopt を途中で止めて壊れた PNG）も同じく扱う
  const baselinePng = await readFile(baselineFile(site.id, key)).catch(ignoreMissing);
  const before = baselinePng ? tryDecode(baselinePng) : undefined;
  if (!baselinePng || !before) return { ...page, outcome: "new" };
  const after = decodePng(shot.image!);
  const d = compare(before, after, site.threshold);
  if (!d.changed) return { ...page, outcome: "unchanged" };
  page.files.before = `${key}.before.png`;
  page.files.diff = `${key}.diff.png`;
  await writeFile(join(dir, page.files.before), baselinePng);
  await writeFile(join(dir, page.files.diff), encodePng(drawRegions(after, d.regions)));
  return { ...page, outcome: "changed", regions: d.regions.slice(0, REGION_LIMIT), regionCount: d.regions.length };
}
