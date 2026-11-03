import { copyFile, cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Viewport } from "./config.ts";
import type { Region } from "./diff.ts";
import type { Capped, UnconfirmedReason } from "./shoot.ts";
import type { Blocked } from "./browser.ts";
import type { SitemapFailure } from "./urls.ts";

export type PageOutcome = "unchanged" | "changed" | "new" | "missing" | "unconfirmed";

export type PageResult = {
  /** `<pageKey>_<viewport>`。画像のファイル名にも使う */
  key: string;
  url: string;
  viewport: Viewport;
  outcome: PageOutcome;
  reason?: UnconfirmedReason;
  httpStatus?: number;
  finalUrl?: string;
  error?: string;
  /** 変化の領域（最大 50 件）と、切る前の件数 */
  regions?: Region[];
  regionCount?: number;
  shots?: number;
  blocked?: Capped<Blocked>;
  failedResources?: Capped<string>;
  consoleErrors?: Capped<string>;
  /** run のフォルダの中の画像のファイル名 */
  files: { after?: string; before?: string; diff?: string };
};

export type RunResult = {
  runId: string;
  siteId: string;
  siteName: string;
  startedAt: string;
  finishedAt: string;
  sitemapFailure?: SitemapFailure;
  urlCount?: number;
  selectedCount?: number;
  offOriginCount?: number;
  skippedCount?: number;
  pages: PageResult[];
};

export type BaselineEntry = { url: string; viewport: Viewport; runId: string };
export type Baselines = Record<string, BaselineEntry>;

export const dataDir = () => process.env.VG_DATA_DIR ?? "data";
export const siteDir = (siteId: string) => join(dataDir(), siteId);
export const runDir = (siteId: string, runId: string) => join(siteDir(siteId), "runs", runId);
export const baselineFile = (siteId: string, key: string) => join(siteDir(siteId), "baselines", `${key}.png`);

/** JST の YYYYMMDD-HHmmss。 */
export function makeRunId(now: Date): string {
  const j = new Date(now.getTime() + 9 * 3600_000).toISOString();
  return `${j.slice(0, 4)}${j.slice(5, 7)}${j.slice(8, 10)}-${j.slice(11, 13)}${j.slice(14, 16)}${j.slice(17, 19)}`;
}

export async function readBaselines(siteId: string): Promise<Baselines> {
  try {
    return JSON.parse(await readFile(join(siteDir(siteId), "baselines.json"), "utf8")) as Baselines;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
}

/** run のフォルダを作る。同じ runId のフォルダが既にあれば失敗する（同じ秒の二重起動）。 */
export async function createRunDir(siteId: string, runId: string): Promise<string> {
  await mkdir(join(siteDir(siteId), "runs"), { recursive: true });
  const dir = runDir(siteId, runId);
  await mkdir(dir);
  return dir;
}

export async function readResult(siteId: string, runId: string): Promise<RunResult> {
  if (!/^\d{8}-\d{6}$/.test(runId)) throw new Error(`runId が不正です: ${runId}`);
  return JSON.parse(await readFile(join(runDir(siteId, runId), "result.json"), "utf8")) as RunResult;
}

/**
 * 実行の new・changed を基準画像にし、missing を外す（poc.md 3.5）。
 * 書き換える前に、その時点の基準画像を run のフォルダの baselines.bak-<時刻>/ に写す。
 */
export async function adopt(siteId: string, runId: string, now = new Date()): Promise<{ adopted: number; removed: number; backup: string }> {
  const result = await readResult(siteId, runId);
  if (result.sitemapFailure) throw new Error("ページの一覧を取得できなかった実行は採用できません");
  const site = siteDir(siteId);
  const baselines = await readBaselines(siteId);

  // 同じ秒に続けて採用しても別の名前になるよう、ミリ秒まで付ける
  const backup = join(runDir(siteId, runId), `baselines.bak-${makeRunId(now)}-${String(now.getMilliseconds()).padStart(3, "0")}`);
  await mkdir(join(backup, "baselines"), { recursive: true });
  await cp(join(site, "baselines"), join(backup, "baselines"), { recursive: true }).catch((e) => {
    if (e.code !== "ENOENT") throw e;
  });
  await writeFile(join(backup, "baselines.json"), JSON.stringify(baselines, null, 2));

  await mkdir(join(site, "baselines"), { recursive: true });
  let adopted = 0;
  let removed = 0;
  for (const p of result.pages) {
    if ((p.outcome === "new" || p.outcome === "changed") && p.files.after) {
      await copyFile(join(runDir(siteId, runId), p.files.after), baselineFile(siteId, p.key));
      baselines[p.key] = { url: p.url, viewport: p.viewport, runId };
      adopted++;
    } else if (p.outcome === "missing") {
      await rm(baselineFile(siteId, p.key), { force: true });
      delete baselines[p.key];
      removed++;
    }
  }
  // 書く途中で落ちても壊れた baselines.json を残さないよう、別の名前に書いてから置き換える
  await writeFile(join(site, "baselines.json.tmp"), JSON.stringify(baselines, null, 2));
  await rename(join(site, "baselines.json.tmp"), join(site, "baselines.json"));
  return { adopted, removed, backup };
}
