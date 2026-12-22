import { shortExecutionName, type WorkflowExecutionState } from "@vg/shared/store";
import type { Env } from "@vg/shared/config";

export type LaunchKind = "release-before" | "release-after" | "update-before" | "update-after";

/** vg-run の入力（計画 2.1 の表のキーだけ。使わないキーは付けない） */
export type LaunchInput = Readonly<
  { siteId: string; env: Env; idempotencyKey: string; triggeredBy: string } & (
    | { kind: "release-before" | "update-before" }
    | { kind: "update-after"; beforeRunId: string }
    | { kind: "release-after"; beforeRunId: string; releaseId: string }
  )
>;

/** 作った実行の ID（prepareOutcomes の文書 ID）を返す */
export type Launcher = (input: LaunchInput) => Promise<string>;
export type ExecutionState = (execId: string) => Promise<WorkflowExecutionState>;

/** 画面が作る冪等キーの形（チェックの起動と「本番に出した」の記録で使う。vg-run.yaml の uiKeyPattern と同じ） */
export const KEY_PATTERN = /^ui-[0-9a-f-]{36}$/;

/** vg-run.yaml の runIdUi と同じ組み立て（画面は prepare の前に run の URL を知る必要がある） */
export const runIdOf = (siteId: string, kind: LaunchKind, idempotencyKey: string): string => `ui-${siteId}-${kind}-${idempotencyKey.slice("ui-".length)}`;

export type CreateExecutionClient = Readonly<{
  createExecution(request: { parent: string; execution: { argument: string } }): Promise<readonly [{ name?: string | null }, ...unknown[]]>;
}>;

export function workflowsLauncher(where: Readonly<{ project: string; location: string; workflow: string }>, client: CreateExecutionClient): Launcher {
  return async (input) => {
    const [execution] = await client.createExecution({
      parent: `projects/${where.project}/locations/${where.location}/workflows/${where.workflow}`,
      execution: { argument: JSON.stringify(input) },
    });
    if (typeof execution.name !== "string" || execution.name === "") throw new Error("Workflows が実行の名前を返しませんでした");
    return shortExecutionName(execution.name);
  };
}
