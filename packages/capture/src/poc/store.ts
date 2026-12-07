import { copyFile, cp, mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Result } from "@praha/byethrow";
import { z } from "zod";
import { assertNever } from "@vg/shared/assert-never";
import { BaselineKey } from "./baseline-key.ts";
import { viewportSchema, type Viewport } from "@vg/shared/config";
import { imageNames, planAdopt } from "./judge.ts";
import { isMissingFile } from "@vg/shared/missing-file";
import { PAGE_OUTCOMES, type RunResult } from "./result.ts";
import { RunId } from "./run-id.ts";

const baselineEntrySchema = z.object({ url: z.string(), viewport: viewportSchema, runId: RunId.schema });
export type BaselineEntry = Readonly<z.infer<typeof baselineEntrySchema>>;
export type Baselines = ReadonlyMap<BaselineKey, BaselineEntry>;

// 鍵と中身が食い違うと、同じページが「異常なし」と「見つからなくなった」の両方に出て、次の adopt で基準画像が消える
const keyMatches = (key: BaselineKey, p: { url: string; viewport: Viewport }) => key === BaselineKey.of(p.url, p.viewport);
const KEY_MISMATCH = "鍵が URL と画面幅に合いません";

// z.record のまま使わないのは、鍵の型が Object.entries で string に戻るため
const baselinesSchema = z
  .record(z.string(), z.unknown())
  .transform((r) => new Map(Object.entries(r)))
  .pipe(z.map(BaselineKey.schema, baselineEntrySchema))
  .superRefine((baselines, ctx) => {
    for (const [key, entry] of baselines) {
      if (!keyMatches(key, entry)) ctx.addIssue({ code: "custom", path: [key], message: KEY_MISMATCH });
    }
  });

// result.json の全ての項目をスキーマにしないのは、読み戻さない項目の形を変えただけで、以前の run を採用できなくなるため
const adoptablePageSchema = z
  .object({ key: BaselineKey.schema, url: z.string(), viewport: viewportSchema, kind: z.enum(PAGE_OUTCOMES) })
  .refine((p) => keyMatches(p.key, p), { path: ["key"], message: KEY_MISMATCH });
const runHead = { runId: RunId.schema, siteId: z.string() };
const adoptableRunSchema = z.discriminatedUnion("kind", [
  z.object({ ...runHead, kind: z.literal("completed"), pages: z.array(adoptablePageSchema).readonly() }),
  z.object({ ...runHead, kind: z.literal("sitemap_failed") }),
]);
/** result.json のうち、採用に使う項目。 */
export type AdoptableRun = z.infer<typeof adoptableRunSchema>;
export type AdoptableCompletedRun = Extract<AdoptableRun, { kind: "completed" }>;

type Readable<T extends z.input<typeof adoptableRunSchema>> = T;
// run が書く結果を採用で読めない形に変えると、ここが型エラーになる
export type _WrittenRunIsReadable = Readable<RunResult>;

/** 画像と結果の置き場所。git の管理外。 */
export const DATA_DIR = "data";
export const siteDir = (siteId: string) => join(DATA_DIR, siteId);
export const runDir = (siteId: string, runId: RunId) => join(siteDir(siteId), "runs", runId);
export const baselineFile = (siteId: string, key: BaselineKey) => join(siteDir(siteId), "baselines", `${key}.png`);

const errorMessage = (e: unknown) => e instanceof Error ? e.message : String(e);

/** data/ のファイルの中身を検証する。壊れていれば、場所と理由と直し方（remedy）を書いた例外を投げる。 */
function parseFile<T>(path: string, json: string, schema: z.ZodType<T>, remedy: string): T {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (cause) {
    throw new Error(`${path} を JSON として読めません: ${errorMessage(cause)}\n${remedy}`, { cause });
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`${path} の形が正しくありません:\n${z.prettifyError(parsed.error)}\n${remedy}`, { cause: parsed.error });
  return parsed.data;
}

const BASELINES_REMEDY = "手で直した箇所があれば元に戻してください。できなければ、最後に採用した run の退避から README の「採用を取り消す」の手順で戻してください。その採用を取り消していなければ、続けてその run をもう一度 adopt してください（adopt できなければ、もう一度 run してください）";
const RESULT_REMEDY = "もう一度 run してください";

/** 基準画像の一覧。baselines.json が無ければ空。 */
export async function readBaselines(siteId: string): Promise<Baselines> {
  const path = join(siteDir(siteId), "baselines.json");
  let json: string;
  try {
    json = await readFile(path, "utf8");
  } catch (e) {
    if (isMissingFile(e)) return new Map();
    throw e;
  }
  return parseFile(path, json, baselinesSchema, BASELINES_REMEDY);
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
export type NoRuns = Readonly<{ kind: "no_runs" }>;

/** run のフォルダのうち、名前が最も新しいもの。runId は日本時間の時刻なので、名前の順が撮った順になる。 */
export async function latestRunId(siteId: string): Result.ResultAsync<RunId, NoRuns> {
  let entries;
  try {
    entries = await readdir(join(siteDir(siteId), "runs"), { withFileTypes: true });
  } catch (e) {
    if (isMissingFile(e)) return Result.fail({ kind: "no_runs" });
    throw e;
  }
  const ids = entries.filter((d) => d.isDirectory()).map((d) => RunId.schema.safeParse(d.name)).flatMap((r) => (r.success ? [r.data] : []));
  const latest = ids.toSorted().at(-1);
  return latest === undefined ? Result.fail({ kind: "no_runs" }) : Result.succeed(latest);
}

export function noRunsText(_: NoRuns): string {
  return "採用できる run がありません。先に run してください";
}

export async function readResult(siteId: string, runId: RunId): Result.ResultAsync<AdoptableRun, RunNotFound> {
  const path = join(runDir(siteId, runId), "result.json");
  let json: string;
  try {
    json = await readFile(path, "utf8");
  } catch (e) {
    if (isMissingFile(e)) return Result.fail({ kind: "run_not_found", runId });
    throw e;
  }
  const run = parseFile(path, json, adoptableRunSchema, RESULT_REMEDY);
  // フォルダの名前や置き場所を変えた run を採用すると、別の run や別のサイトの画像を基準にしてしまう
  if (run.runId !== runId) throw new Error(`${path} の runId が、フォルダの名前と違います: ${run.runId}\n${RESULT_REMEDY}`);
  if (run.siteId !== siteId) throw new Error(`${path} の siteId が、置き場所と違います: ${run.siteId}\n${RESULT_REMEDY}`);
  return Result.succeed(run);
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
        errorMessage(e.cause),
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

/**
 * 退避の仮のフォルダを作って、名前を確保する。
 * 名前がぶつかったら 1 ミリ秒後の名前にする。断らないのは、二度押しを拒まず、退避を別の名前にすると決めているため（poc.md 3.5）。
 */
async function reserveBackup(dir: string, now: Date): Promise<{ tmp: string; backup: string }> {
  const stamp = `${RunId.fromDate(now)}-${String(now.getMilliseconds()).padStart(3, "0")}`;
  // 初めから正式な名前で作らないのは、作りかけが「最も早い退避」に見えると、そこから戻して基準画像を失うため
  const tmp = join(dir, `backup-tmp-${stamp}`);
  const backup = join(dir, `baselines.bak-${stamp}`);
  const reserved = await mkdir(tmp).then(() => true, (e: unknown) => {
    if (e instanceof Error && "code" in e && e.code === "EEXIST") return false;
    throw e;
  });
  // 仮のフォルダを作る前に調べないのは、調べてから作るまでの間に、別の採用が正式な名前の退避を作り終えうるため
  if (reserved && !(await exists(backup))) return { tmp, backup };
  if (reserved) await rmdir(tmp);
  return reserveBackup(dir, new Date(now.getTime() + 1));
}

/** 今の基準画像と一覧を、run のフォルダの baselines.bak-<時刻>/ に写す。 */
async function createBackup(siteId: string, runId: RunId, now: Date): Promise<string> {
  const source = join(siteDir(siteId), "baselines");
  const list = join(siteDir(siteId), "baselines.json");
  const { tmp, backup } = await reserveBackup(runDir(siteId, runId), now);
  try {
    await mkdir(join(tmp, "baselines"));
    // cp の ENOENT を無視しないのは、写す途中で画像が消えたときにも起き、欠けた退避を完成したものとして残すため
    if (await exists(source)) await cp(source, join(tmp, "baselines"), { recursive: true });
    // 読み込んだ一覧を書き直さないのは、検証で捨てた項目（手で足したメモなど）が退避からも消えるため
    if (await exists(list)) await copyFile(list, join(tmp, "baselines.json"));
    else await writeFile(join(tmp, "baselines.json"), "{}");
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
    default:
      return assertNever(run);
  }
  const site = siteDir(siteId);
  const baselines = await readBaselines(siteId);
  const plan = planAdopt(run, baselines);
  const backup = await createBackup(siteId, runId, now);

  // ここから先の失敗を例外のままにしないのは、基準画像が書きかけになり、退避から戻すかを利用者が決めるため
  try {
    await mkdir(join(site, "baselines"), { recursive: true });
    // result.json の files.after を使わないのは、手で書き換えると run のフォルダの外を指せるため
    for (const key of plan.copies) await copyFile(join(runDir(siteId, runId), imageNames(key).after), baselineFile(siteId, key));
    for (const key of plan.removes) await rm(baselineFile(siteId, key), { force: true });
    // 書く途中で落ちても壊れた baselines.json を残さないよう、別の名前に書いてから置き換える
    await writeFile(join(site, "baselines.json.tmp"), baselinesToJson(plan.baselines));
    await rename(join(site, "baselines.json.tmp"), join(site, "baselines.json"));
  } catch (cause) {
    return Result.fail({ kind: "adopt_interrupted", backup, cause });
  }
  return Result.succeed({ adopted: plan.copies.length, removed: plan.removes.length, backup });
}
