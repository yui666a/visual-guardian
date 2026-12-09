import { shortExecutionName, type WorkflowExecutionState } from "@vg/shared/store";
import type { Env } from "@vg/shared/config";

// vg-ops（capture/src/main.ts）と同じ値。環境変数にしないのは、Terraform が決める名前と別の値を指す設定の誤りを作らないため
export const REGION = "asia-northeast1";
export const WORKFLOW = "vg-run";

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
