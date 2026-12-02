import { copyFile, cp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Result } from "@praha/byethrow";
import { assertNever } from "./assert-never.ts";
import { BaselineKey } from "./baseline-key.ts";
import type { Viewport } from "./config.ts";
import { planAdopt } from "./judge.ts";
import { isMissingFile } from "./missing-file.ts";
import type { RunResult } from "./result.ts";
import { RunId } from "./run-id.ts";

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
    if (isMissingFile(e)) return new Map();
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

export type RunNotFound = Readonly<{ kind: "run_not_found"; runId: RunId }>;

export async function readResult(siteId: string, runId: RunId): Result.ResultAsync<RunResult, RunNotFound> {
  let json: string;
  try {
    json = await readFile(join(runDir(siteId, runId), "result.json"), "utf8");
  } catch (e) {
    if (isMissingFile(e)) return Result.fail({ kind: "run_not_found", runId });
    throw e;
  }
  const result: RunResult = JSON.parse(json);
  return Result.succeed(result);
}

/** backup は、この adopt を始める直前の基準画像と一覧を写したフォルダ。 */
export type Adopted = Readonly<{ adopted: number; removed: number; backup: string }>;
export type AdoptError =
  | RunNotFound
  | Readonly<{ kind: "sitemap_failed_run" }>
  | Readonly<{ kind: "adopt_interrupted"; backup: string; cause: unknown }>;

export function adoptErrorText(e: AdoptError): string {
  switch (e.kind) {
    case "run_not_found":
      return `run が無いか、途中で止まっています（result.json がありません）: ${e.runId}`;
    case "sitemap_failed_run":
      return "ページの一覧を取得できなかった実行は採用できません";
    case "adopt_interrupted":
      return [
        e.cause instanceof Error ? e.cause.message : String(e.cause),
        "もう一度 adopt するか、README の「採用を取り消す」の手順で戻してください。",
        `この adopt を始める直前の状態は ${e.backup} にあります。同じ run を続けて採用した中で時刻が最も早い退避が、採用前の状態です。`,
      ].join("\n");
    default:
      return assertNever(e);
  }
}

const exists = (path: string) => stat(path).then(() => true, (e) => {
  if (isMissingFile(e)) return false;
  throw e;
});

/** 今の基準画像と一覧を、run のフォルダの baselines.bak-<時刻>/ に写す。 */
async function createBackup(siteId: string, runId: RunId, baselines: Baselines, now: Date): Promise<string> {
  // 同じ秒に続けて採用しても別の名前になるよう、ミリ秒まで付ける
  const stamp = `${RunId.fromDate(now)}-${String(now.getMilliseconds()).padStart(3, "0")}`;
  const backup = join(runDir(siteId, runId), `baselines.bak-${stamp}`);
  // 初めから正式な名前で作らないのは、作りかけが「最も早い退避」に見えると、そこから戻して基準画像を失うため
  const tmp = join(runDir(siteId, runId), `backup-tmp-${stamp}`);
  const source = join(siteDir(siteId), "baselines");
  try {
    await mkdir(join(tmp, "baselines"), { recursive: true });
    // cp の ENOENT を無視しないのは、写す途中で画像が消えたときにも起き、欠けた退避を完成したものとして残すため
    if (await exists(source)) await cp(source, join(tmp, "baselines"), { recursive: true });
    await writeFile(join(tmp, "baselines.json"), baselinesToJson(baselines));
    await rename(tmp, backup);
  } catch (e) {
    // 片付けの失敗は捨てる。元の原因を隠さないため
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
  return backup;
}

/** 実行の new・changed を基準画像にし、missing を外す（poc.md 3.5）。書き換える前に、その時点の基準画像を退避する。 */
export async function adopt(siteId: string, runId: RunId, now = new Date()): Result.ResultAsync<Adopted, AdoptError> {
  const read = await readResult(siteId, runId);
  if (Result.isFailure(read)) return read;
  const run = read.value;
  switch (run.kind) {
    case "completed":
      break;
    case "sitemap_failed":
      return Result.fail({ kind: "sitemap_failed_run" });
    // assertNever にしないのは、まだ検証していない result.json が古い形だと kind を持たず、利用者に直し方を伝える文が要るため
    default:
      throw new Error("result.json の形が古いか壊れています。もう一度 run してください");
  }
  const site = siteDir(siteId);
  const baselines = await readBaselines(siteId);
  const plan = planAdopt(run, baselines);
  const backup = await createBackup(siteId, runId, baselines, now);

  // ここから先の失敗を例外のままにしないのは、基準画像が書きかけになり、退避から戻すかを利用者が決めるため
  try {
    await mkdir(join(site, "baselines"), { recursive: true });
    for (const { key, file } of plan.copies) await copyFile(join(runDir(siteId, runId), file), baselineFile(siteId, key));
    for (const key of plan.removes) await rm(baselineFile(siteId, key), { force: true });
    // 書く途中で落ちても壊れた baselines.json を残さないよう、別の名前に書いてから置き換える
    await writeFile(join(site, "baselines.json.tmp"), baselinesToJson(plan.baselines));
    await rename(join(site, "baselines.json.tmp"), join(site, "baselines.json"));
  } catch (cause) {
    return Result.fail({ kind: "adopt_interrupted", backup, cause });
  }
  return Result.succeed({ adopted: plan.copies.length, removed: plan.removes.length, backup });
}
