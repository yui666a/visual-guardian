import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Result } from "@praha/byethrow";
import { Storage } from "@google-cloud/storage";
import { decodePng } from "@vg/shared/diff";
import { captureConfigPath } from "@vg/shared/models";
import type { Browser } from "playwright";
import { launch } from "./browser.ts";
import { ID, runCaptureJob, taskDeadline, type JobLog } from "./shoot.ts";
import { GCS_REQUEST_TIMEOUT_MS, GCS_TOTAL_TIMEOUT_MS, gcsSink, localSink, readGcsConfig, type Sink } from "./sink.ts";

const MODES = new Set(["prepare", "capture", "ingest", "finalize", "check-daily", "unlock", "cleanup"]);
const USAGE = `使い方: node packages/capture/src/main.ts <${[...MODES].join("|")}> [引数...]
       node packages/capture/src/main.ts capture <runId> <execId> <configGeneration>
       node packages/capture/src/main.ts --self-check   Chromium を sandbox 付きで起動して 1 枚撮る`;

// Cloud Logging が JSON の 1 行を構造化ログとして読む（severity と message）
const log: JobLog = (event, fields = {}) => console.log(JSON.stringify({ severity: "INFO", message: event, event, ...fields }));

const [mode, ...args] = process.argv.slice(2);
if (mode === "--self-check") await selfCheck();
else if (mode === "capture") await capture(args);
else if (mode !== undefined && MODES.has(mode)) {
  console.error(`${mode} はまだ実装していません`);
  process.exitCode = 1;
} else {
  console.error(USAGE);
  process.exitCode = 2;
}

// ネットワークに出ないページを撮るのは、vg-ops の疎通確認（デプロイの手順）が外のサイトの状態に左右されないため
async function selfCheck(): Promise<void> {
  try {
    const browser = await launch();
    const shot = await shootBlankPage(browser).finally(() => browser.close());
    console.log(`ok chromium ${browser.version()} ${shot}`);
  } catch (e) {
    console.error(`self-check に失敗しました: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}

async function shootBlankPage(browser: Browser): Promise<string> {
  const page = await browser.newPage();
  await page.setContent("<h1>visual-guardian</h1>");
  return `${decodePng(await page.screenshot()).width}px`;
}

/**
 * 撮影ジョブ（計画 2.1-4）。サイト id はジョブ名（vg-cap-<siteId>）から、出力フォルダの実行名は CLOUD_RUN_EXECUTION から取る。
 * VG_CAPTURE_DIR があれば、GCS の代わりにそのフォルダを capture バケットと同じ配置で読み書きする（手元の確認用）。
 */
async function capture([runId, execId, generation]: string[]): Promise<void> {
  const siteId = /^vg-cap-([a-z0-9]+)$/.exec(process.env.CLOUD_RUN_JOB ?? "")?.[1];
  const execution = process.env.CLOUD_RUN_EXECUTION;
  if (runId === undefined || execId === undefined || generation === undefined || siteId === undefined || execution === undefined) {
    console.error(`${USAGE}\ncapture は環境変数 CLOUD_RUN_JOB（vg-cap-<siteId>）と CLOUD_RUN_EXECUTION も要ります`);
    process.exitCode = 2;
    return;
  }
  // パスの組み立てに使うので、/ や .. を含む値で入力フォルダの外を読まない
  if (!ID.test(runId)) {
    console.error(`runId が不正です: ${runId}`);
    process.exitCode = 2;
    return;
  }
  const deadline = taskDeadline(Date.now(), performance.now());
  try {
    const dir = process.env.VG_CAPTURE_DIR;
    let config: Buffer;
    let openSink: (outDir: string) => Sink;
    if (dir) {
      config = await readFile(join(dir, captureConfigPath(siteId, runId)));
      openSink = (outDir) => localSink(join(dir, outDir));
    } else {
      // 1 回の要求と再試行の合計に上限を付け、詰まった書き込みで task の締め切りの余裕（10 分）を使い切らないようにする
      const storage = new Storage({ timeout: GCS_REQUEST_TIMEOUT_MS, retryOptions: { maxRetries: 3, totalTimeout: GCS_TOTAL_TIMEOUT_MS / 1000 } });
      const bucket = storage.bucket(`${await storage.storageTransport.authClient.getProjectId()}-capture`);
      config = await readGcsConfig(bucket, captureConfigPath(siteId, runId), generation);
      openSink = (outDir) => gcsSink(bucket, outDir);
    }
    log("capture_started", { runId, execId, siteId, execution });
    const done = await runCaptureJob({ runId, siteId, execution, imageDigest: process.env.VG_IMAGE_DIGEST, config, openSink, deadline, log, writeLimitMs: dir ? 0 : GCS_TOTAL_TIMEOUT_MS });
    if (Result.isFailure(done)) {
      console.log(JSON.stringify({ severity: "ERROR", message: done.error.message, event: "capture_refused", reason: done.error.kind }));
      process.exitCode = 1;
      return;
    }
    log("capture_done", { status: done.value });
  } catch (e) {
    console.log(JSON.stringify({ severity: "ERROR", message: e instanceof Error ? e.message : String(e), event: "capture_failed" }));
    process.exitCode = 1;
  }
}
