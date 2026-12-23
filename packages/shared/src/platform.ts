import { Firestore } from "@google-cloud/firestore";
import { Storage, type StorageOptions } from "@google-cloud/storage";
import { ExecutionsClient } from "@google-cloud/workflows";
import { Result } from "@praha/byethrow";
import { GoogleAuth } from "google-auth-library";
import type { BlobPurpose, BlobStores } from "./blob.ts";
import { GCS_PUT_LIMIT_MS, GCS_REQUEST_TIMEOUT_MS, gcsBlobStores } from "./blob-gcs.ts";
import { localBlobStores } from "./blob-local.ts";
import { cloudRunJobsApi, googleAuthRequest, shortExecutionName, workflowsApi, type GcpLocation, type JobsApi, type WorkflowsApi } from "./store.ts";

/** Terraform が決める場所と名前（infra/main.tf の local.region と vg-run）。環境変数にしないのは、Terraform と別の値を指す設定の誤りを作らないため */
export const GCP_REGION = "asia-northeast1";
export const RUN_WORKFLOW = "vg-run";
/** infra/main.tf のバケットの名前と同じ */
export const bucketName = (project: string, purpose: BlobPurpose): string => `${project}-${purpose}`;

export type PlatformConfig = Readonly<{ kind: "gcp" } | { kind: "local"; dir: string }>;

/** 手元で動かすときだけの変数。VG_CAPTURE_DIR は使わないが、手元のつもりの設定が残っていることに気づくために見る */
const LOCAL_ONLY = ["VG_LOCAL_DIR", "VG_CAPTURE_DIR", "FIRESTORE_EMULATOR_HOST"] as const;

/** どの基盤で動かすか。無ければ GCP（Terraform は VG_PLATFORM を設定しない） */
export function loadPlatformConfig(env: Readonly<Record<string, string | undefined>>): Result.Result<PlatformConfig, string> {
  const platform = env["VG_PLATFORM"] ?? "gcp";
  switch (platform) {
    case "gcp": {
      // 黙って GCP で動かないのは、手元のつもりの設定の漏れで本番につながないため（エミュレーターだけがあると、Firestore のほかは本物になる）
      const local = LOCAL_ONLY.find((name) => env[name]);
      return local === undefined ? Result.succeed({ kind: "gcp" }) : Result.fail(`${local} は手元で動かすときの設定です。手元で動かすなら VG_PLATFORM=local と VG_LOCAL_DIR を設定してください`);
    }
    case "local": {
      const dir = env["VG_LOCAL_DIR"];
      return dir ? Result.succeed({ kind: "local", dir }) : Result.fail("VG_PLATFORM=local には VG_LOCAL_DIR（手元のフォルダ）が要ります");
    }
    default:
      return Result.fail(`VG_PLATFORM に使えるのは gcp と local です: ${platform}`);
  }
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

/** demo- で始まるプロジェクトは、エミュレーターが本物の GCP につながない */
const LOCAL_PROJECT = "demo-vg-local";

/** 手元のフォルダと Firestore のエミュレーター。Cloud Run と Workflows の操作は、口だけを返して呼んだときに失敗する（組み立ての時点で失敗すると、使わないモードも動かないため） */
export function localPlatform(dir: string): Platform {
  const unavailable = async (): Promise<never> => {
    throw new Error("手元では Cloud Run のジョブと Workflows を操作できません");
  };
  let db: Firestore | undefined;
  return {
    project: LOCAL_PROJECT,
    blobs: () => localBlobStores(dir),
    db: () => {
      // エミュレーターの指定が無いと、手元の認証で本物の Firestore につながる
      if (!process.env["FIRESTORE_EMULATOR_HOST"]) throw new Error("VG_PLATFORM=local には FIRESTORE_EMULATOR_HOST（Firestore のエミュレーター）が要ります");
      return (db ??= new Firestore({ projectId: LOCAL_PROJECT }));
    },
    jobs: async () => ({ get: unavailable, list: unavailable, cancel: unavailable }),
    workflows: () => ({ executionState: unavailable, start: unavailable }),
  };
}

export const openPlatform = async (config: PlatformConfig): Promise<Platform> => {
  switch (config.kind) {
    case "gcp":
      return gcpPlatform();
    case "local":
      return localPlatform(config.dir);
  }
};
