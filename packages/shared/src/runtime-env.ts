type Env = Readonly<Record<string, string | undefined>>;

/** ジョブの実行が自分を見分ける値。環境変数の文字列のままで、検証は使う側の境界で行う */
export type TaskIdentity = Readonly<{ siteId: string | undefined; execution: string | undefined; taskIndex: string | undefined }>;

const CAPTURE_JOB_PREFIX = "vg-cap-";
const siteIdOfJob = (job: string | undefined): string | undefined => (job?.startsWith(CAPTURE_JOB_PREFIX) ? job.slice(CAPTURE_JOB_PREFIX.length) : undefined);

/** 基盤に依らない VG_* を先に読み、無ければ Cloud Run が自動で入れる CLOUD_RUN_* を読む。VG_* の空文字で CLOUD_RUN_* に戻らないのは、設定の誤りを隠さないため */
export const taskIdentity = (env: Env): TaskIdentity => ({
  siteId: env["VG_SITE_ID"] ?? siteIdOfJob(env["CLOUD_RUN_JOB"]),
  execution: env["VG_JOB_EXECUTION"] ?? env["CLOUD_RUN_EXECUTION"],
  taskIndex: env["VG_TASK_INDEX"] ?? env["CLOUD_RUN_TASK_INDEX"],
});
