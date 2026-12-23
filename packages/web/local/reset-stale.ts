/**
 * docker compose の vg が、画面より先に流す片付け。エミュレーターは止めると中身が消えるが、手元のフォルダ（名前付きボリューム）は残る。
 * 前の回の基準画像と config.json が残ると、承認や準備が失敗するので、エミュレーターが空なら run のファイルを消す
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Firestore } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { loadPlatformConfig, localPlatform } from "@vg/shared/platform";

// config/ と secrets/ を入れないのは、run のものではなく、作り直すのに人の手が要るため
const RUN_FILES = ["capture", "artifacts", "baselines"];
const READ_LIMIT_MS = 10_000;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export type ResetError = Readonly<{ kind: "unreadable" | "undeletable"; message: string }>;

/** エミュレーターに run が 1 件も無ければ、dir の run のファイルを消す。消したかどうかを返す。run の有無を読めなければ、何も消さない */
export async function resetStale(db: Firestore, dir: string, readLimitMs = READ_LIMIT_MS): Result.ResultAsync<boolean, ResetError> {
  const limit = sleep(readLimitMs, undefined, { ref: false }).then(() => Promise.reject(new Error(`${readLimitMs / 1000} 秒待っても応答がありません`)));
  const empty = await Result.try({ try: () => Promise.race([db.collection("runs").limit(1).get().then((s) => s.empty), limit]), catch: messageOf });
  if (Result.isFailure(empty)) return Result.fail({ kind: "unreadable", message: empty.error });
  if (!empty.value) return Result.succeed(false);
  const removed = await Result.try({ try: () => Promise.all(RUN_FILES.map((name) => rm(join(dir, name), { recursive: true, force: true }))), catch: messageOf });
  return Result.isFailure(removed) ? Result.fail({ kind: "undeletable", message: removed.error }) : Result.succeed(true);
}

async function main(): Promise<number> {
  const config = loadPlatformConfig(process.env);
  if (Result.isFailure(config)) {
    console.error(config.error);
    return 1;
  }
  if (config.value.kind !== "local") {
    console.error("片付けは VG_PLATFORM=local のときだけ動きます（本物の Firestore を読んで、フォルダを消さないため）");
    return 1;
  }
  const { dir } = config.value;
  const db = Result.try({ try: () => localPlatform(dir).db(), catch: messageOf });
  const done = Result.isFailure(db) ? Result.fail({ kind: "unreadable", message: db.error } as const) : await resetStale(db.value, dir);
  if (Result.isFailure(done)) {
    console.error(done.error.kind === "unreadable" ? `エミュレーターの runs を読めないので、何も消さずに終わります: ${done.error.message}` : `前の回のファイルを消せません: ${done.error.message}`);
    return 1;
  }
  if (done.value) console.log(`エミュレーターに run が無いので、${dir} の ${RUN_FILES.join("・")} を消しました`);
  return 0;
}

// exit で終えるのは、応答の無いエミュレーターへの再試行が残っていると、プロセスが終わらないため
if (import.meta.main) process.exit(await main());
