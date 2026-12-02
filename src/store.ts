import { copyFile, cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BaselineKey } from "./baseline-key.ts";
import type { Viewport } from "./config.ts";
import type { Region } from "./diff.ts";
import { RunId } from "./run-id.ts";
import type { Capped, UnconfirmedReason } from "./shoot.ts";
import type { Blocked } from "./browser.ts";
import type { SitemapFailure } from "./urls.ts";

export type PageOutcome = "unchanged" | "changed" | "new" | "missing" | "unconfirmed";

export type PageResult = {
  key: BaselineKey;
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
  runId: RunId;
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

export type BaselineEntry = Readonly<{ url: string; viewport: Viewport; runId: RunId }>;
export type Baselines = ReadonlyMap<BaselineKey, BaselineEntry>;

/** 画像と結果の置き場所。git の管理外。 */
export const DATA_DIR = "data";
export const siteDir = (siteId: string) => join(DATA_DIR, siteId);
export const runDir = (siteId: string, runId: RunId) => join(siteDir(siteId), "runs", runId);
export const baselineFile = (siteId: string, key: BaselineKey) => join(siteDir(siteId), "baselines", `${key}.png`);

export async function readBaselines(siteId: string): Promise<Baselines> {
  try {
    const raw: Record<string, { url: string; viewport: Viewport; runId: string }> = JSON.parse(await readFile(join(siteDir(siteId), "baselines.json"), "utf8"));
    return new Map(Object.entries(raw).map(([key, b]): [BaselineKey, BaselineEntry] => [
      BaselineKey.schema.parse(key), { url: b.url, viewport: b.viewport, runId: RunId.schema.parse(b.runId) },
    ]));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw e;
  }
}

// Map をそのまま JSON.stringify に渡すと、型検査を通ったまま {} になる
const baselinesToJson = (baselines: Baselines) => JSON.stringify(Object.fromEntries(baselines), null, 2);

/** run のフォルダを作る。同じ runId のフォルダが既にあれば失敗する（同じ秒の二重起動）。 */
export async function createRunDir(siteId: string, runId: RunId): Promise<string> {
  await mkdir(join(siteDir(siteId), "runs"), { recursive: true });
  const dir = runDir(siteId, runId);
  await mkdir(dir);
  return dir;
}

export async function readResult(siteId: string, runId: RunId): Promise<RunResult> {
  return JSON.parse(await readFile(join(runDir(siteId, runId), "result.json"), "utf8")) as RunResult;
}

/**
 * 実行の new・changed を基準画像にし、missing を外す（poc.md 3.5）。
 * 書き換える前に、その時点の基準画像を run のフォルダの baselines.bak-<時刻>/ に写す。
 */
export async function adopt(siteId: string, rawRunId: string, now = new Date()): Promise<{ adopted: number; removed: number; backup: string }> {
  const parsed = RunId.schema.safeParse(rawRunId);
  if (!parsed.success) throw new Error(`runId が不正です: ${rawRunId}`);
  const runId = parsed.data;
  const result = await readResult(siteId, runId);
  if (result.sitemapFailure) throw new Error("ページの一覧を取得できなかった実行は採用できません");
  const site = siteDir(siteId);
  const baselines = await readBaselines(siteId);
  const next = new Map(baselines);

  // 同じ秒に続けて採用しても別の名前になるよう、ミリ秒まで付ける
  const backup = join(runDir(siteId, runId), `baselines.bak-${RunId.fromDate(now)}-${String(now.getMilliseconds()).padStart(3, "0")}`);
  await mkdir(join(backup, "baselines"), { recursive: true });
  await cp(join(site, "baselines"), join(backup, "baselines"), { recursive: true }).catch((e) => {
    if (e.code !== "ENOENT") throw e;
  });
  await writeFile(join(backup, "baselines.json"), baselinesToJson(baselines));

  await mkdir(join(site, "baselines"), { recursive: true });
  let adopted = 0;
  let removed = 0;
  for (const p of result.pages) {
    if ((p.outcome === "new" || p.outcome === "changed") && p.files.after) {
      await copyFile(join(runDir(siteId, runId), p.files.after), baselineFile(siteId, p.key));
      next.set(p.key, { url: p.url, viewport: p.viewport, runId });
      adopted++;
    } else if (p.outcome === "missing") {
      await rm(baselineFile(siteId, p.key), { force: true });
      next.delete(p.key);
      removed++;
    }
  }
  // 書く途中で落ちても壊れた baselines.json を残さないよう、別の名前に書いてから置き換える
  await writeFile(join(site, "baselines.json.tmp"), baselinesToJson(next));
  await rename(join(site, "baselines.json.tmp"), join(site, "baselines.json"));
  return { adopted, removed, backup };
}
