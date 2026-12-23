import { Firestore } from "@google-cloud/firestore";
import { Storage, type StorageOptions } from "@google-cloud/storage";
import { ExecutionsClient } from "@google-cloud/workflows";
import { Result } from "@praha/byethrow";
import { GoogleAuth } from "google-auth-library";
import type { BlobPurpose, BlobStores } from "./blob.ts";
import { GCS_PUT_LIMIT_MS, GCS_REQUEST_TIMEOUT_MS, gcsBlobStores } from "./blob-gcs.ts";
import { cloudRunJobsApi, googleAuthRequest, shortExecutionName, workflowsApi, type GcpLocation, type JobsApi, type WorkflowsApi } from "./store.ts";

/** Terraform が決める場所と名前（infra/main.tf の local.region と vg-run）。環境変数にしないのは、Terraform と別の値を指す設定の誤りを作らないため */
export const GCP_REGION = "asia-northeast1";
export const RUN_WORKFLOW = "vg-run";
/** infra/main.tf のバケットの名前と同じ */
export const bucketName = (project: string, purpose: BlobPurpose): string => `${project}-${purpose}`;

export type PlatformConfig = Readonly<{ kind: "gcp" }>;

/** どの基盤で動かすか。無ければ GCP（Terraform は VG_PLATFORM を設定しない） */
export function loadPlatformConfig(env: Readonly<Record<string, string | undefined>>): Result.Result<PlatformConfig, string> {
  const platform = env["VG_PLATFORM"] ?? "gcp";
  // 知らない値を gcp とみなさないのは、手元のつもりの打ち間違いで本番につながないため
  if (platform !== "gcp") return Result.fail(`VG_PLATFORM に使えるのは gcp です: ${platform}`);
  return Result.succeed({ kind: "gcp" });
}

/** vg-run の口。start は入力の JSON の文字列を受けて、作った実行の ID を返す */
export type RunWorkflow = WorkflowsApi & Readonly<{ start(argument: string): Promise<string> }>;

/** 外のサービスの口。値でなく関数で持つのは、使わないものの認証や接続を始めないため（撮影ジョブは Firestore を使わない） */
export type Platform = Readonly<{
  project: string;
  /** bounded は、応答の無い要求で待ち続けないよう、要求ごとの待ちに上限を付ける */
  blobs(options?: Readonly<{ bounded: boolean }>): BlobStores;
  /** 何度呼んでも同じインスタンス。閉じるのは呼んだ入口 */
  db(): Firestore;
  jobs(): Promise<JobsApi>;
  workflows(): RunWorkflow;
}>;

export const storageOptions = (project: string, bounded: boolean): StorageOptions => ({
  projectId: project,
  ...(bounded ? { timeout: GCS_REQUEST_TIMEOUT_MS, retryOptions: { maxRetries: 3, totalTimeout: GCS_PUT_LIMIT_MS / 1000 } } : {}),
});

export type CreateExecutionClient = Readonly<{
  createExecution(request: { parent: string; execution: { argument: string } }): Promise<readonly [{ name?: string | null }, ...unknown[]]>;
}>;
export const workflowStarter = (where: GcpLocation & Readonly<{ workflow: string }>, client: CreateExecutionClient): RunWorkflow["start"] => async (argument) => {
  const [execution] = await client.createExecution({ parent: `projects/${where.project}/locations/${where.location}/workflows/${where.workflow}`, execution: { argument } });
  if (typeof execution.name !== "string" || execution.name === "") throw new Error("Workflows が実行の名前を返しませんでした");
  return shortExecutionName(execution.name);
};

/** project を渡すと、動いている環境から決めずにそのプロジェクトを使う */
export async function gcpPlatform(options: Readonly<{ project?: string }> = {}): Promise<Platform> {
  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
  const project = options.project ?? (await auth.getProjectId());
  const where = { project, location: GCP_REGION };
  let db: Firestore | undefined;
  return {
    project,
    blobs: ({ bounded } = { bounded: false }) => {
      const storage = new Storage(storageOptions(project, bounded));
      return gcsBlobStores((purpose) => storage.bucket(bucketName(project, purpose)));
    },
    db: () => (db ??= new Firestore({ projectId: project })),
    jobs: async () => cloudRunJobsApi(where, googleAuthRequest(await auth.getClient())),
    workflows: () => {
      const client = new ExecutionsClient();
      const workflow = { ...where, workflow: RUN_WORKFLOW };
      return { ...workflowsApi(workflow, client), start: workflowStarter(workflow, client) };
    },
  };
}

export const openPlatform = (config: PlatformConfig): Promise<Platform> => {
  switch (config.kind) {
    case "gcp":
      return gcpPlatform();
  }
};
