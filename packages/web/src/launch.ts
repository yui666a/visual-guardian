import { Result } from "@praha/byethrow";
import type { WorkflowExecutionState } from "@vg/shared/store";
import type { Env } from "@vg/shared/config";
import { RUN_INPUT_PATTERNS, uiRunId } from "@vg/shared/run-input";

export type LaunchKind = "release-before" | "release-after" | "update-before" | "update-after";

/** vg-run の入力（計画 2.1 の表のキーだけ。使わないキーは付けない） */
export type LaunchInput = Readonly<
  { siteId: string; env: Env; idempotencyKey: string; triggeredBy: string } & (
    // 1 つのサイトの最初の撮影。vg-run は、キーを付けた daily を ops- のキーでだけ受ける
    | { kind: "daily" }
    | { kind: "release-before" | "update-before" }
    | { kind: "update-after"; beforeRunId: string }
    | { kind: "release-after"; beforeRunId: string; releaseId: string }
  )
>;

/** 更新前後チェックとリリース前チェックの入力（ui- のキー） */
export type CheckInput = Extract<LaunchInput, { kind: LaunchKind }>;

/** 作った実行の ID（prepareOutcomes の文書 ID）を返す。not_prepared は、枠の準備が済んでいない準備中のサイト */
export type Launcher = (input: LaunchInput) => Result.ResultAsync<string, "not_prepared">;
export type ExecutionState = (execId: string) => Promise<WorkflowExecutionState>;

/** 画面が作る冪等キーの形（チェックの起動と「本番に出した」の記録で使う） */
export const KEY_PATTERN = RUN_INPUT_PATTERNS.uiKeyPattern;

/** vg-run.yaml の runIdUi と同じ組み立て（画面は prepare の前に run の URL を知る必要がある） */
export const runIdOf: (siteId: string, kind: LaunchKind, idempotencyKey: string) => string = uiRunId;

/** start は、JSON の文字列で受けた入力で vg-run の実行を作り、その ID を返す */
export const workflowsLauncher = (start: (argument: string) => Promise<string>, isReady: (siteId: string) => Promise<boolean>): Launcher => async (input) =>
  (await isReady(input.siteId)) ? Result.succeed(await start(JSON.stringify(input))) : Result.fail("not_prepared");
