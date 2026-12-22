import { PassThrough, pipeline, type Readable } from "node:stream";
import { Timestamp, type DocumentSnapshot, type Firestore, type Query } from "@google-cloud/firestore";
import { envSchema, siteSchema, viewportSchema, type Env, type SiteConfig } from "@vg/shared/config";
import {
  CONFIG_ACTIVE_PATH, configGenerationPath, shardId, UNCONFIRMED_REASONS, type ApprovalScope, type Decision, type ResultStatus,
} from "@vg/shared/models";
import type { LatestDeployment } from "@vg/shared/release";
import { countable, failedShardsOnlySchema, prepareOutcomeDocSchema, readLatestDeployment, runDocSchema, shardDocSchema, type PrepareOutcomeDoc } from "@vg/shared/store";
import { z } from "zod";

// ---- 画面が読む欄のスキーマ ----

// satisfies は各要素が型に含まれるかしか見ないので、models.ts の列挙に値が足されたときの漏れはこの向きの制約で捕まえる（store.ts と同じ）
type Covers<Schema, Model extends Schema> = Model;
const resultStatusSchema = z.enum(["captured", "unchanged", "changed", "new", "missing", "unconfirmed"] as const satisfies readonly ResultStatus[]);
const scopeSchema = z.enum(["visual", "health", "unconfirmed", "run"] as const satisfies readonly ApprovalScope[]);
const decisionSchema = z.enum(["approve", "reject", "waive"] as const satisfies readonly Decision[]);
type EnumsCovered = [
  Covers<z.output<typeof resultStatusSchema>, ResultStatus>,
  Covers<z.output<typeof scopeSchema>, ApprovalScope>,
  Covers<z.output<typeof decisionSchema>, Decision>,
];

const timestamp = z.instanceof(Timestamp);
const count = z.number().int().nonnegative();

export const runViewSchema = runDocSchema.extend({
  // 画面は知らない値も文言の無い値として出すので、列挙で絞らない
  failedCondition: z.string().optional(),
});
export type RunView = z.output<typeof runViewSchema>;

export const shardViewSchema = shardDocSchema.extend({
  requestLogPath: z.string().optional(),
  observedVersion: z.string().optional(),
  versionAtClose: z.string().optional(),
  urlCount: count.optional(),
});
export type ShardView = z.output<typeof shardViewSchema>;

const countsSchema = z.object({
  captured: count, unchanged: count, changed: count, new: count, missing: count, unconfirmed: count, carried: count, attention: count,
});
export const summaryViewSchema = z.object({
  perSite: z.record(z.string(), countsSchema),
  needsDecision: z.object({ visual: z.array(z.string()), health: z.array(z.string()), unconfirmed: z.array(z.string()) }),
  imagesExpireAt: z.record(z.string(), timestamp),
  failedShards: z.array(z.string()),
});
export type SummaryView = z.output<typeof summaryViewSchema>;

/** サイトの画像の期限。hasOwn で引くのは、サイト id が constructor などのときに Object.prototype の値を期限として読まないため */
export const expiresAtOf = (summary: SummaryView | undefined, siteId: string): Timestamp | undefined =>
  summary !== undefined && Object.hasOwn(summary.imagesExpireAt, siteId) ? summary.imagesExpireAt[siteId] : undefined;

const text = z.string();
const listUrl = z.object({ method: text, url: text });
const healthIssueView = z.discriminatedUnion("cause", [
  listUrl.extend({ cause: z.literal("http_status"), resourceType: text, status: z.number().int() }),
  listUrl.extend({ cause: z.literal("request_failed"), resourceType: text, errorText: text }),
  listUrl.extend({ cause: z.literal("blocked"), reason: text }),
]);
const failedResourceView = z.discriminatedUnion("cause", [
  listUrl.extend({ cause: z.literal("http_status"), resourceType: text, status: z.number().int() }),
  listUrl.extend({ cause: z.literal("request_failed"), resourceType: text, errorText: text }),
]);
const regionView = z.object({ x: count, y: count, w: count, h: count });

export const resultViewSchema = z.object({
  url: text,
  siteId: text,
  env: envSchema,
  role: text,
  viewport: viewportSchema,
  status: resultStatusSchema,
  unconfirmedReason: z.enum(UNCONFIRMED_REASONS).optional(),
  healthIssues: z.array(healthIssueView),
  healthIssuesTotal: count.optional(),
  regions: z.array(regionView),
  regionsTotal: count.optional(),
  heightDelta: z.number().int().optional(),
  widthDelta: z.number().int().optional(),
  baselineKey: text,
  baselineVersion: z.number().int().optional(),
  beforeMatchesBaseline: z.boolean().optional(),
  images: z.object({ shot: text.optional(), base: text.optional(), diff: text.optional(), notify: text.optional() }),
  errors: z.object({ httpStatus: z.number().int().optional(), pageError: text.optional(), console: z.array(text), failedResources: z.array(failedResourceView) }),
  consoleTotal: count.optional(),
  failedResourcesTotal: count.optional(),
  blockedRequests: z.array(listUrl.extend({ reason: text })),
  blockedRequestsTotal: count.optional(),
  ignoreCandidates: z.array(z.object({ selector: text, region: regionView })),
  ignoreCandidatesTotal: count.optional(),
  carriedFrom: text.optional(),
  truncated: z.record(z.string(), z.literal(true)).optional(),
});
export type ResultView = z.output<typeof resultViewSchema>;

/** 一覧に出す欄だけ。一覧ごとに 64KB までの欄を全件読まないため */
export const resultListSchema = resultViewSchema.pick({ url: true, siteId: true, env: true, role: true, viewport: true, status: true, unconfirmedReason: true, carriedFrom: true });
const LIST_FIELDS = Object.keys(resultListSchema.shape);
export type ResultListView = z.output<typeof resultListSchema>;
export type ResultRow = Readonly<{ id: string; result: ResultListView }>;

/**
 * 必須にするのは decide が判断の一覧に数える欄（approvals.ts の decisionReadSchema と同じ）だけで、表示の欄は読めなくても行を残す。
 * 表示の欄で行を外すと、画面が送る expectedLatest（最新の判断）が decide の数える最新と違い、その対象に二度と判断を記録できなくなるため
 */
export const approvalViewSchema = z.object({
  resultId: text.optional(),
  scope: scopeSchema,
  at: timestamp,
  baselineVersionTo: z.number().int().optional(),
  decision: decisionSchema.optional().catch(undefined),
  comment: text.catch(""),
  userEmail: text.catch(""),
  baselineVersionFrom: z.number().int().optional().catch(undefined),
  // approve 側で理由が増えても履歴を出せるよう、列挙で絞らない（画面は知らない理由の文を出さない）
  baselineKept: text.optional().catch(undefined),
});
/** auditId は文書 ID */
export type ApprovalRow = z.output<typeof approvalViewSchema> & Readonly<{ auditId: string }>;

// ---- 読み取りの差し替え口 ----

export type RunRow = Readonly<{ id: string; run: RunView }>;
export type RunPage = RunRow & Readonly<{ summary?: SummaryView; shards: Readonly<Record<string, ShardView | undefined>> }>;

export type WebData = Readonly<{
  /** 形の崩れた run は外して警告を出す */
  recentRuns(limit: number): Promise<readonly RunRow[]>;
  /** 形の崩れた run があれば例外（外すと、1 つ前の run の集計を最新として出してしまうため） */
  latestDailyRuns(siteId: string, limit: number): Promise<readonly RunRow[]>;
  run(runId: string): Promise<RunPage | undefined>;
  summary(runId: string): Promise<SummaryView | undefined>;
  /** 集計に数えるシャード（#96）の、run と同じ環境の results */
  results(page: RunPage): Promise<readonly ResultRow[]>;
  /** 無いか形が崩れていれば undefined（崩れていれば警告を出す。一覧の欄だけが正しい文書で比較の画面を 500 にしないため） */
  result(runId: string, resultId: string): Promise<ResultView | undefined>;
  /** `at` の新しい順。auditId は文書 ID */
  approvals(runId: string): Promise<readonly ApprovalRow[]>;
  /** 読めなければ undefined（画面はサイト id で続ける） */
  sites(): Promise<readonly SiteConfig[] | undefined>;
  /** prepare の結果（`prepareOutcomes/{execId}`）。無ければ undefined */
  prepareOutcome(execId: string): Promise<PrepareOutcomeDoc | undefined>;
  /** そのサイト・環境の「前」の run の新しい順。形の崩れた run は外して警告を出す */
  befores(kind: "update-before" | "release-before", siteId: string, env: Env, limit: number): Promise<readonly RunRow[]>;
  /** 組の条件を確かめるための「前」の run と集計。形が崩れていれば malformed（組の条件で before_failed・failed_shards にする） */
  beforeDocs(runId: string): Promise<BeforeDocsView>;
  /** その「前」を比較元にした run の種類と状態 */
  afterRunsOf(beforeRunId: string): Promise<readonly Readonly<{ kind: string; state: string }>[]>;
  /** そのサイトの最新の本番デプロイの記録（記録が無ければ undefined）。guard や記録の形が崩れていれば例外 */
  latestDeployment(siteId: string): Promise<LatestDeployment>;
  /** そのサイトの release-after の新しい順。形の崩れた run は外して警告を出す */
  releaseAfters(siteId: string, limit: number): Promise<readonly RunRow[]>;
}>;

/** 集計は組の条件に使う failedShards だけを厳しく読み、件数の表示（perSite）は読めなければ省く（prepare と同じ欄で組にできるかを決めるため） */
export type BeforeSummaryView = Readonly<{ failedShards: readonly string[]; perSite?: SummaryView["perSite"] }>;
export type BeforeDocsView = Readonly<{ run: RunView | "malformed" | undefined; summary: BeforeSummaryView | "malformed" | undefined }>;

export type Warn = (event: string, fields: Readonly<Record<string, unknown>>) => void;

/** 集計に数えるシャードのものか。集計（finalize）と同じ条件で、run と環境が違う result も外す */
export const isCountableResult = (page: RunPage, r: Pick<ResultView, "siteId" | "env">): boolean =>
  r.env === page.run.env && countable(page.shards[shardId(r.siteId, r.env)]);

const parseOrWarn = <T>(schema: z.ZodType<T>, snap: DocumentSnapshot, warn: Warn): T | undefined => {
  const parsed = schema.safeParse(snap.data());
  if (parsed.success) return parsed.data;
  warn("web_malformed_doc", { severity: "WARNING", path: snap.ref.path, issues: parsed.error.issues.map((i) => i.path.join(".")) });
  return undefined;
};

const runRows = async (q: Query, warn: Warn): Promise<readonly RunRow[]> =>
  (await q.get()).docs.flatMap((d) => {
    const run = parseOrWarn(runViewSchema, d, warn);
    return run === undefined ? [] : [{ id: d.id, run }];
  });

export type ConfigBucket = Readonly<{ file(path: string): { download(): Promise<readonly [Buffer, ...unknown[]]> } }>;

/** sites はサイト設定の読み取り（`cachedSites`）。読めなければ undefined */
export function firestoreData(db: Firestore, sites: () => Promise<readonly SiteConfig[] | undefined>, warn: Warn): WebData {
  const runs = db.collection("runs");
  return {
    recentRuns: (limit) => runRows(runs.orderBy("startedAt", "desc").limit(limit), warn),
    latestDailyRuns: async (siteId, limit) =>
      (await runs.where("kind", "==", "daily").where("siteIds", "array-contains", siteId).orderBy("startedAt", "desc").limit(limit).get()).docs.map((d) => ({
        id: d.id,
        run: runViewSchema.parse(d.data()),
      })),
    async run(runId) {
      const snap = await runs.doc(runId).get();
      if (!snap.exists) return undefined;
      const run = runViewSchema.parse(snap.data());
      const summarySnap = await db.collection("runSummaries").doc(runId).get();
      const summary = summarySnap.exists ? summaryViewSchema.parse(summarySnap.data()) : undefined;
      const shardSnaps = await Promise.all(run.shards.map((id) => runs.doc(runId).collection("shards").doc(id).get()));
      const shards = Object.fromEntries(shardSnaps.map((s) => [s.id, s.exists ? shardViewSchema.parse(s.data()) : undefined]));
      return { id: runId, run, ...(summary === undefined ? {} : { summary }), shards };
    },
    async summary(runId) {
      const snap = await db.collection("runSummaries").doc(runId).get();
      return snap.exists ? summaryViewSchema.parse(snap.data()) : undefined;
    },
    async results(page) {
      const siteIds = page.run.siteIds.filter((siteId) => countable(page.shards[shardId(siteId, page.run.env)]));
      const snaps = await Promise.all(siteIds.map((siteId) => runs.doc(page.id).collection("results").where("siteId", "==", siteId).select(...LIST_FIELDS).get()));
      return snaps.flatMap((snap) =>
        snap.docs.flatMap((d) => {
          const result = parseOrWarn(resultListSchema, d, warn);
          return result !== undefined && isCountableResult(page, result) ? [{ id: d.id, result }] : [];
        }),
      );
    },
    async result(runId, resultId) {
      const snap = await runs.doc(runId).collection("results").doc(resultId).get();
      return snap.exists ? parseOrWarn(resultViewSchema, snap, warn) : undefined;
    },
    async approvals(runId) {
      const snap = await db.collection("approvals").where("runId", "==", runId).orderBy("at", "desc").get();
      // 欄の auditId を読まないのは、偽の文書が欄で別の判断の ID を名乗り、画面が送る expectedLatest（最新の判断）を取り違えないため
      return snap.docs.flatMap((d) => {
        const a = parseOrWarn(approvalViewSchema, d, warn);
        return a === undefined ? [] : [{ ...a, auditId: d.id }];
      });
    },
    sites,
    befores: (kind, siteId, env, limit) =>
      runRows(runs.where("kind", "==", kind).where("siteIds", "array-contains", siteId).where("env", "==", env).orderBy("startedAt", "desc").limit(limit), warn),
    async beforeDocs(runId) {
      const [runSnap, summarySnap] = await Promise.all([runs.doc(runId).get(), db.collection("runSummaries").doc(runId).get()]);
      const lenient = <T>(schema: z.ZodType<T>, snap: DocumentSnapshot): T | "malformed" | undefined => (snap.exists ? (parseOrWarn(schema, snap, warn) ?? "malformed") : undefined);
      const summary = lenient(failedShardsOnlySchema, summarySnap);
      const perSite = summarySnap.exists ? z.object({ perSite: z.record(z.string(), countsSchema) }).safeParse(summarySnap.data()).data?.perSite : undefined;
      return { run: lenient(runViewSchema, runSnap), summary: summary === undefined || summary === "malformed" ? summary : { ...summary, ...(perSite === undefined ? {} : { perSite }) } };
    },
    async afterRunsOf(beforeRunId) {
      const snap = await runs.where("beforeRunId", "==", beforeRunId).select("kind", "state").get();
      return snap.docs.map((d) => ({ kind: String(d.get("kind")), state: String(d.get("state")) }));
    },
    latestDeployment: (siteId) => readLatestDeployment(db, undefined, siteId),
    // 判定の画面の既定の SHA（deploy.ts の defaultSha）と同じ問い合わせなので、同じ複合インデックスで足りる
    releaseAfters: (siteId, limit) => runRows(runs.where("kind", "==", "release-after").where("siteIds", "array-contains", siteId).orderBy("startedAt", "desc").limit(limit), warn),
    async prepareOutcome(execId) {
      const snap = await db.collection("prepareOutcomes").doc(execId).get();
      return snap.exists ? prepareOutcomeDocSchema.parse(snap.data()) : undefined;
    },
  };
}

// ---- サイト設定 ----

// 世代の名前を検証するのは、sites/active の中身でパスを組み立てるため（deploy.sh が作る名前は UUID）
const generationNameSchema = z.string().regex(/^[A-Za-z0-9_-]+$/);
// capture の vg-ops と同じ形で検証する（片方だけが受け付ける世代を作らないため）
const bundleSchema = z.object({ sites: z.array(siteSchema), mattermostUsers: z.record(z.string(), z.string()) });

/** 今の世代の設定（サイトと、Mattermost の対応表） */
export async function loadActiveBundle(bucket: ConfigBucket): Promise<z.output<typeof bundleSchema>> {
  const [active] = await bucket.file(CONFIG_ACTIVE_PATH).download();
  const name = generationNameSchema.parse(active.toString("utf8").trim());
  const [bytes] = await bucket.file(configGenerationPath(name)).download();
  return bundleSchema.parse(JSON.parse(bytes.toString("utf8")));
}

export const loadActiveSites = async (bucket: ConfigBucket): Promise<readonly SiteConfig[]> => (await loadActiveBundle(bucket)).sites;

const SITES_TTL_MS = 60_000;

/** 成功した結果だけを 60 秒覚える。失敗を覚えないのは、一時的な失敗で 60 秒のあいだサイト名を出せなくしないため */
export function cachedSites(load: () => Promise<readonly SiteConfig[]>, warn: Warn, now: () => number = Date.now): () => Promise<readonly SiteConfig[] | undefined> {
  let cached: Readonly<{ at: number; sites: readonly SiteConfig[] }> | undefined;
  return async () => {
    if (cached !== undefined && now() - cached.at < SITES_TTL_MS) return cached.sites;
    try {
      cached = { at: now(), sites: await load() };
      return cached.sites;
    } catch (e) {
      warn("web_config_unreadable", { severity: "WARNING", message: e instanceof Error ? e.message : String(e) });
      return undefined;
    }
  };
}

// ---- 画像の中継の元 ----

export type BucketName = "artifacts" | "baselines";
export type Blobs = Readonly<{ open(bucket: BucketName, name: string): Promise<Readable | undefined> }>;

export type StorageLike = Readonly<{ bucket(name: string): { file(name: string): { createReadStream(): Readable } } }>;

/** バケットは `<プロジェクト ID>-artifacts` と `-baselines` だけ（infra/main.tf） */
export const gcsBlobs = (storage: StorageLike, project: string): Blobs => streamBlobs((bucket, name) => storage.bucket(`${project}-${bucket}`).file(name).createReadStream());

const isNotFound = (e: unknown): boolean => typeof e === "object" && e !== null && "code" in e && e.code === 404;

/**
 * 元のストリームは読み始めるまで要求を送らず、無いことは後から error（code 404）で届くので、
 * pipeline で読み始めてから response か error を待つ。pipe でなく pipeline にするのは、
 * 本文の途中の失敗で返したストリームも壊し、返したストリームが壊されたら元の要求も止めるため
 */
export function streamBlobs(createReadStream: (bucket: BucketName, name: string) => Readable): Blobs {
  return {
    open: (bucket, name) =>
      new Promise((resolve, reject) => {
        const src = createReadStream(bucket, name);
        const out = new PassThrough();
        let settled = false;
        src.once("response", () => {
          settled = true;
          resolve(out);
        });
        pipeline(src, out, (err) => {
          if (settled) return;
          settled = true;
          if (err == null) resolve(out);
          else if (isNotFound(err)) resolve(undefined);
          else reject(err);
        });
      }),
  };
}
