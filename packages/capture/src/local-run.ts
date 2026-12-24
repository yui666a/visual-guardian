import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Firestore } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import type { RejectReason, RunState } from "@vg/shared/models";
import type { Log } from "@vg/shared/notifier";
import { LOCAL_EXEC_SUFFIX, LOCAL_EXECUTION, localExecId, localExecutionAlive, loadPlatformConfig, newLocalExecSuffix, openPlatform } from "@vg/shared/platform";
import { validateRunInput, type CaptureRunInput, type RunInput } from "@vg/shared/run-input";
import {
  captureJobName, INGEST_JOB_NAME, ownedShards, readPrepareOutcome, readRun, recordIngestExecution, recordJobExecution, setIngestShards, slotOf,
  type JobsApi, type RunDoc, type WorkflowExecutionState,
} from "@vg/shared/store";
import { jsonLog, openOps, runMode, type ModeArgs } from "./main.ts";

// infra/workflows/vg-run.yaml の代わりに、手元で 1 つの run を最後まで動かす。順と失敗の扱いは run_capture と main の capture に合わせる。
// 違う所は docs/development.md「手元のフォルダで v1 のジョブを動かす」にまとめてある

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export type LocalDeps = Readonly<{
  db: Firestore;
  /** vg-ops のモードを動かし、終了コードを返す */
  ops(args: ModeArgs): Promise<number>;
  /** 撮影か取り込みの子プロセスを動かし、終わるまで待つ。起動できなければ例外。終了コードを返さないのは、失敗した撮影は取り込みが、取り込まれなかったシャードは集計が、失敗に数えるため */
  launch(args: readonly string[], env: Readonly<Record<string, string>>): Promise<void>;
  log: Log;
}>;

export type LocalOutcome = Readonly<{ runId: string; outcome: "created" | "existing" | "rejected" | "error"; state?: RunState; rejectReason?: RejectReason; error?: string }>;

const stateOf = (run: RunDoc | undefined): Pick<LocalOutcome, "state" | "rejectReason"> => ({
  ...(run === undefined ? {} : { state: run.state }),
  ...(run?.rejectReason === undefined ? {} : { rejectReason: run.rejectReason }),
});

/** モードの失敗は終了コードで返るので、例外の経路に回すために投げる */
async function mustOps(deps: LocalDeps, args: ModeArgs): Promise<void> {
  const code = await deps.ops(args);
  if (code !== 0) throw new Error(`vg-ops の ${args.mode} が ${code} で終わりました`);
}

/** 集計や後始末の後に状態を読めないだけなら、run とロックは片付いているので失敗にしない */
const readState = async (deps: LocalDeps, runId: string): Promise<Pick<LocalOutcome, "state" | "rejectReason">> =>
  readRun(deps.db, runId).then(stateOf, (e: unknown) => {
    deps.log("state_read_failed", { severity: "WARNING", runId, error: messageOf(e) });
    return {};
  });

/** 検証を通った入力を動かし、実行役の終了コードを返す。拒否と既存の run を 0 にするのは、vg-ops の prepare と同じ */
export async function runInput(deps: LocalDeps, input: RunInput, execId: string): Promise<number> {
  if (input.kind === "check-daily") return deps.ops({ mode: "check-daily", execId });
  if (input.kind === "unlock") return deps.ops({ mode: "unlock", execId, target: input.target, assumeNotFoundEnded: input.assumeNotFoundEnded });
  const done = await runLocal(deps, input, execId);
  // 同じ runId で流し直しても撮れないので、片付け方を添える
  const next = done.outcome === "existing" && done.state === "active" ? { hint: `前の実行が落ちているなら ${JSON.stringify({ kind: "unlock", runId: done.runId })} で片付け、新しい ops- のキーで撮り直してください` } : {};
  deps.log("local_run_done", { ...done, ...next });
  return done.outcome === "error" ? 1 : 0;
}

async function runLocal(deps: LocalDeps, req: CaptureRunInput, execId: string): Promise<LocalOutcome> {
  const { runId } = req;
  try {
    return await prepareAndCapture(deps, req, execId);
  } catch (e) {
    const error = messageOf(e);
    deps.log("workflow_error", { severity: "ERROR", runId, error });
    await mustOps(deps, { mode: "unlock", execId, target: { kind: "run", runId }, assumeNotFoundEnded: false }).catch((ue: unknown) => deps.log("cleanup_failed", { severity: "ERROR", runId, error: messageOf(ue) }));
    return { runId, outcome: "error", ...(await readState(deps, runId)), error };
  }
}

async function prepareAndCapture(deps: LocalDeps, req: CaptureRunInput, execId: string): Promise<LocalOutcome> {
  const { db } = deps;
  const { runId } = req;
  await mustOps(deps, { mode: "prepare", req: { ...req, execId } });
  const prepared = await readPrepareOutcome(db, execId);
  if (prepared === undefined) throw new Error(`prepare が終わったのに prepareOutcomes/${execId} がありません`);
  if (prepared.outcome === "rejected") return { runId, outcome: "rejected", ...(prepared.rejectReason === undefined ? {} : { rejectReason: prepared.rejectReason }) };
  const run = await readRun(db, runId);
  if (run === undefined) throw new Error(`prepare が終わったのに runs/${runId} がありません`);
  // 既にあった run は、それを作った実行が撮る。ここで先に進むと、その run の取り込む一覧を空で上書きする
  if (run.workflowExecution !== execId) return { runId, outcome: "existing", ...stateOf(run) };
  if (run.state !== "active") return { runId, outcome: "created", ...stateOf(run) };

  const shards = await ownedShards(db, runId, execId, run.shards);
  // 並べて撮らないのは、1 台の PC で全サイトのブラウザを同時に動かすと、重さで撮影が崩れるため
  for (const shard of shards) await captureShard(deps, { runId, execId, run, shard });
  await setIngestShards(db, runId, shards);
  if (shards.length > 0) {
    await ingestShards(deps, { runId, execId, shards });
    await mustOps(deps, { mode: "cleanup", runId, execId, steps: "dedupe" }).catch((e: unknown) => deps.log("dedupe_failed", { severity: "WARNING", runId, error: messageOf(e) }));
  }
  await mustOps(deps, { mode: "finalize", runId, execId });
  return { runId, outcome: "created", ...(await readState(deps, runId)) };
}

/** 失敗しても残りのサイトへ進む。cancel を呼ばないのは、失敗した時点で子プロセスが起動していないか終わっているため */
async function captureShard(deps: LocalDeps, at: Readonly<{ runId: string; execId: string; run: RunDoc; shard: string }>): Promise<void> {
  const { runId, execId, run, shard } = at;
  const siteId = shard.slice(0, shard.indexOf("_"));
  try {
    const generation = run.configGenerations?.[siteId];
    if (generation === undefined) throw new Error(`runs/${runId} に ${siteId} の configGenerations がありません`);
    const slot = slotOf(run, siteId);
    const execution = `${captureJobName(slot)}-${newLocalExecSuffix()}`;
    // 起動の前に記録するのは、名前を自分で決められる手元では、ロックを失っていれば撮り始めずに済むため
    const recorded = await recordJobExecution(deps.db, { runId, execId, shard, siteId, execution });
    if (Result.isFailure(recorded)) throw new Error(`ロックか run が自分のものではなくなりました: ${shard}`);
    await deps.launch(["capture", runId, execId, generation], { VG_SLOT: slot, VG_JOB_EXECUTION: execution });
  } catch (e) {
    deps.log("capture_branch_failed", { severity: "WARNING", runId, siteId, error: messageOf(e) });
  }
}

async function ingestShards(deps: LocalDeps, at: Readonly<{ runId: string; execId: string; shards: readonly string[] }>): Promise<void> {
  const { runId, execId, shards } = at;
  const failed = (e: unknown) => deps.log("ingest_job_failed", { severity: "WARNING", runId, error: messageOf(e) });
  const execution = `${INGEST_JOB_NAME}-${newLocalExecSuffix()}`;
  try {
    await recordIngestExecution(deps.db, runId, execution);
  } catch (e) {
    // 記録の無いまま起動すると、どの子も実行名の記録を 2 分待ってから失敗する
    return failed(e);
  }
  for (const index of shards.keys()) await deps.launch(["ingest", runId, execId], { VG_TASK_INDEX: String(index), VG_JOB_EXECUTION: execution }).catch(failed);
}

// ---- 手元の Cloud Run と Workflows の代わり ----

const LONG_AGO = new Date(0).toISOString();
/** 子プロセスの終わりを待ってから次に進むので、vg-ops のモードが動く時点で、この実行役の子は動いていない。前の実行役の子が残っているかは分からない（docs/development.md） */
export const finishedJobs: JobsApi = {
  get: async (_job, execution) => ({ kind: "found", execution: { name: execution, createTime: LONG_AGO, completionTime: LONG_AGO } }),
  list: async () => ({ kind: "found", executions: [] }),
  cancel: async () => {},
};

/**
 * この実行の ID。画面が起動したとき（VG_LOCAL_EXEC_SUFFIX がある）は、画面が先に返した ID と同じになるよう、渡された後ろの部分を使う。
 * 読んだ後に env から消すのは、撮影と取り込みの子に引き継がないため
 */
export function newExecId(env: NodeJS.ProcessEnv): Result.Result<string, string> {
  const given = env["VG_LOCAL_EXEC_SUFFIX"];
  delete env["VG_LOCAL_EXEC_SUFFIX"];
  if (given !== undefined && !LOCAL_EXEC_SUFFIX.test(given)) return Result.fail(`VG_LOCAL_EXEC_SUFFIX は画面が実行役に渡す値で、手で設定しません: ${given}`);
  return Result.succeed(localExecId(process.pid, given ?? newLocalExecSuffix()));
}

export function localExecutionState(mine: string, execId: string): WorkflowExecutionState {
  if (execId === mine) return { kind: "state", state: "ACTIVE" };
  // 自分の pid で ID が違うのは、前の実行が落ちた後に同じ pid で起動したとき（コンテナでは毎回同じ pid になりうる）
  if (Number(LOCAL_EXECUTION.exec(execId)?.[1]) === process.pid) return { kind: "state", state: "FAILED" };
  return localExecutionAlive(execId);
}

// ---- 入口 ----

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const USAGE = `使い方: node packages/capture/src/local-run.ts '<vg-run と同じ JSON の入力>'
       例: '{"kind":"daily","env":"prod"}'
       VG_PLATFORM=local と VG_LOCAL_DIR、FIRESTORE_EMULATOR_HOST が要ります（docs/development.md）`;

export const launchMain = (imageDigest: string): LocalDeps["launch"] => (args, env) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN, ...args], { env: { ...process.env, VG_IMAGE_DIGEST: imageDigest, ...env }, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", () => resolve());
  });

async function main(argv: readonly string[]): Promise<number> {
  const usage = (reason: string): number => {
    console.error(`${reason}\n${USAGE}`);
    return 2;
  };
  const config = loadPlatformConfig(process.env);
  if (Result.isFailure(config)) return usage(config.error);
  if (config.value.kind !== "local") return usage("手元の実行役は VG_PLATFORM=local のときだけ動きます");
  const local = config.value;
  const [text] = argv;
  if (text === undefined || argv.length !== 1) return usage(`引数は入力の JSON の 1 つです（${argv.length} 個）`);
  const json = Result.try({ try: (): unknown => JSON.parse(text), catch: messageOf });
  if (Result.isFailure(json)) return usage(`入力が JSON ではありません: ${json.error}`);
  const input = validateRunInput(json.value, new Date());
  if (Result.isFailure(input)) return usage(input.error.message);

  const id = newExecId(process.env);
  if (Result.isFailure(id)) return usage(id.error);
  const execId = id.value;
  const opened = await Result.try({
    try: async () => {
      const platform = await openPlatform(local);
      return openOps({ ...platform, jobs: async () => finishedJobs, workflows: () => ({ ...platform.workflows(), executionState: async (id) => localExecutionState(execId, id) }) });
    },
    catch: messageOf,
  });
  if (Result.isFailure(opened)) return usage(opened.error);
  const { close, ...ops } = opened.value;
  // 撮影は prepare が run に記録した値と同じ値でなければ撮らないので、ここで決めた 1 つを両方に渡す
  const imageDigest = ops.imageDigest ?? "local";
  try {
    return await runInput({ db: ops.db, ops: (args) => runMode({ ...ops, imageDigest }, args), launch: launchMain(imageDigest), log: jsonLog }, input.value, execId);
  } finally {
    await close().catch((e: unknown) => jsonLog("close_failed", { severity: "WARNING", error: messageOf(e) }));
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
