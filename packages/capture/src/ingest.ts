import type { Firestore } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { siteSchema, viewportSchema, type Env, type Viewport } from "@vg/shared/config";
import type { Image, Region } from "@vg/shared/diff";
import {
  capList, MANIFEST_MAX_BYTES, pageHasImage, parseManifest, releaseVersion, SHARD_IMAGES_MAX_BYTES, type Manifest, type ManifestExpect, type ManifestPage,
} from "@vg/shared/manifest";
import {
  captureManifestPath, captureOutDir, pageKey, shardId, type ApprovalScope, type Decision, type ResultDoc, type RunKind, type Shard, type ShardError, type UnconfirmedReason,
} from "@vg/shared/models";
import {
  captureBucketApi, fencedWriteShard, manifestExpect, runDocSchema, shortExecutionName, waitIngestExecution,
  type CaptureBucket, type GcsBucketLike, type GcsFileLike, type IngestedShard, type IngestFence,
} from "@vg/shared/store";
import { z } from "zod";

// ---- 純粋な部品 ----

// store.ts の Covers と同じ形。store.ts から export しないのは、型の制約のためだけに store の公開の面を広げないため
type Covers<Super, Sub extends Super> = Sub;
type ManifestErrorsAreShardErrors = Covers<ShardError, Extract<Manifest, { status: "sitemap_failed" | "prereject" }>["error"]>;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IHDR = [0x49, 0x48, 0x44, 0x52];

/** PNG の署名と、先頭の IHDR チャンクの幅・高さ。PNG でなければ undefined */
export function pngSize(bytes: Uint8Array): Readonly<{ width: number; height: number }> | undefined {
  if (bytes.length < 24) return undefined;
  if (PNG_SIGNATURE.some((b, i) => bytes[i] !== b) || IHDR.some((b, i) => bytes[12 + i] !== b)) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width === 0 || height === 0 ? undefined : { width, height };
}

const ROLE_ID = /^[a-z0-9]+$/;
const PAGE_KEY = /^[0-9a-f]{16}$/;

export type PageAxis = Readonly<{ role: string; viewport: Viewport; pageKey: string }>;

/** 基準画像の文書 ID `{siteId}_{env}_{role}_{viewport}_{pageKey}` を分ける。形が違えば undefined */
export function parseBaselineId(id: string, siteId: string, env: Env): PageAxis | undefined {
  const parts = id.split("_");
  if (parts.length !== 5) return undefined;
  const [site, e, role, viewport, key] = parts;
  const vp = viewportSchema.safeParse(viewport);
  if (site !== siteId || e !== env || role === undefined || !ROLE_ID.test(role) || !vp.success || key === undefined || !PAGE_KEY.test(key)) return undefined;
  return { role, viewport: vp.data, pageKey: key };
}

export type BaselineEntry = PageAxis & Readonly<{ id: string; url: string; version: number; retired: boolean }>;
/** 設定のロールと画面幅。manifestExpect の値をそのまま使う（ログインの無いサイトのロールは anon） */
export type ConfiguredAxes = Pick<ManifestExpect, "roles" | "viewports">;

const configured = (axes: ConfiguredAxes, p: Pick<PageAxis, "role" | "viewport">): boolean => axes.roles.includes(p.role) && axes.viewports.includes(p.viewport);

export type MissingBaselines = Readonly<{
  /** 見つからなくなったページにする基準画像 */
  missing: readonly BaselineEntry[];
  /** 縮小の確認の分母（retired でなく、ロールと画面幅が設定にある基準画像の数） */
  configuredCount: number;
  /** 縮小の確認の分子（分母のうち、集めた URL に無いものの数） */
  goneCount: number;
}>;

/** urlKeys は manifest の urls（maxPages で切る前）の pageKey */
export function missingFromBaselines(baselines: readonly BaselineEntry[], urlKeys: ReadonlySet<string>, axes: ConfiguredAxes): MissingBaselines {
  const live = baselines.filter((b) => !b.retired);
  const inConfig = live.filter((b) => configured(axes, b));
  const gone = inConfig.filter((b) => !urlKeys.has(b.pageKey));
  return {
    missing: live.filter((b) => !configured(axes, b) || !urlKeys.has(b.pageKey)),
    configuredCount: inConfig.length,
    goneCount: gone.length,
  };
}

/** 50% を超えて減ったか。分母が 0 なら確かめない */
export const shrunk = (m: MissingBaselines): boolean => m.configuredCount > 0 && m.goneCount * 2 > m.configuredCount;

type BeforeCommon = Readonly<{ id: string; url: string; role: string; viewport: Viewport; baselineVersion?: number }>;
/** captured は取り込みが必ず shot を書くので、境界のスキーマで shot を必須にして読む */
export type BeforeResult = BeforeCommon & Readonly<{ status: "captured"; shot: string } | { status: Exclude<ResultDoc["status"], "captured">; shot?: string }>;

/** 「前」の結果のうち、今回の urls（maxPages で切る前）に無いか、ロールか画面幅が設定に無いもの */
export const missingFromBefore = (before: readonly BeforeResult[], urlKeys: ReadonlySet<string>, axes: ConfiguredAxes): readonly BeforeResult[] =>
  before.filter((b) => !configured(axes, b) || !urlKeys.has(pageKey(b.url)));

export type PagePlan = Readonly<
  | { kind: "unconfirmed"; reason: UnconfirmedReason }
  | { kind: "captured"; baselineVersion?: number }
  | { kind: "new" }
  | { kind: "compare_baseline"; baselineVersion: number }
  | { kind: "compare_before"; shot: string; baselineVersion?: number }
>;

export type PageSource = Readonly<
  | { kind: "baseline"; baseline: BaselineEntry | undefined }
  | { kind: "before"; before: BeforeResult | undefined }
>;

const liveVersion = (b: BaselineEntry | undefined): number | undefined => (b === undefined || b.retired ? undefined : b.version);

/** reason は、取り込みで決めた理由（画像の上限を超えた too_large）を当てた後の値 */
export function planPage(kind: RunKind, reason: UnconfirmedReason | undefined, source: PageSource): PagePlan {
  if (source.kind === "baseline") {
    const version = liveVersion(source.baseline);
    if (reason !== undefined) return { kind: "unconfirmed", reason };
    if (kind === "release-before" || kind === "update-before") return { kind: "captured", ...(version === undefined ? {} : { baselineVersion: version }) };
    return version === undefined ? { kind: "new" } : { kind: "compare_baseline", baselineVersion: version };
  }
  if (reason !== undefined) return { kind: "unconfirmed", reason };
  const b = source.before;
  if (b === undefined) return { kind: "new" };
  if (b.status !== "captured") return { kind: "unconfirmed", reason: "no_before" };
  return { kind: "compare_before", shot: b.shot, ...(b.baselineVersion === undefined ? {} : { baselineVersion: b.baselineVersion }) };
}

export type VisualDecision = Readonly<{ resultId: string; scope: ApprovalScope; decision: Decision; atMillis: number }>;

/** 前回の結果が changed で、その結果の見た目の最新の判断が承認でなければ、持ち越しを比べる */
export function shouldCompareCarry(prevStatus: ResultDoc["status"] | undefined, resultId: string, decisions: readonly VisualDecision[]): boolean {
  if (prevStatus !== "changed") return false;
  const latest = decisions
    .filter((d) => d.resultId === resultId && d.scope === "visual")
    .reduce<VisualDecision | undefined>((a, d) => (a === undefined || d.atMillis > a.atMillis ? d : a), undefined);
  return latest?.decision !== "approve";
}

type ListName = "healthIssues" | "blockedRequests" | "ignoreCandidates" | "console" | "failedResources";

export type ResultLists = Pick<
  ResultDoc,
  "healthIssues" | "blockedRequests" | "ignoreCandidates" | "healthIssuesTotal" | "blockedRequestsTotal" | "ignoreCandidatesTotal" | "consoleTotal" | "failedResourcesTotal"
> & Readonly<{ console: readonly string[]; failedResources: ResultDoc["errors"]["failedResources"]; truncated: Partial<Record<ListName, true>> }>;

/** manifest のページの一覧を results に写す。件数と大きさは manifest のスキーマが確かめ済み */
export function toResultLists(page: ManifestPage): ResultLists {
  const truncated: Partial<Record<ListName, true>> = {};
  const names = ["healthIssues", "blockedRequests", "ignoreCandidates", "console", "failedResources"] as const satisfies readonly ListName[];
  for (const name of names) if (page[name].total > page[name].items.length) truncated[name] = true;
  return {
    healthIssues: page.healthIssues.items,
    healthIssuesTotal: page.healthIssues.total,
    blockedRequests: page.blockedRequests.items,
    blockedRequestsTotal: page.blockedRequests.total,
    ignoreCandidates: page.ignoreCandidates.items,
    ignoreCandidatesTotal: page.ignoreCandidates.total,
    console: page.console.items,
    consoleTotal: page.console.total,
    failedResources: page.failedResources.items,
    failedResourcesTotal: page.failedResources.total,
    truncated,
  };
}

const rect = (r: Region) => ({ x: r.x, y: r.y, w: r.w, h: r.h });

/** 帯でない領域を面積の大きい順に 50 件・64KB で切り、帯は全て後ろに残す */
export function capRegions(regions: readonly Region[]): Readonly<{ regions: ResultDoc["regions"]; regionsTotal: number; truncated: boolean }> {
  const inner = regions.filter((r) => r.band !== true).map(rect).sort((p, q) => q.w * q.h - p.w * p.h);
  const bands = regions.filter((r) => r.band === true).map(rect);
  const { capped } = capList(inner);
  return { regions: [...capped.items, ...bands], regionsTotal: regions.length, truncated: capped.items.length < inner.length };
}

type ShotManifest = Extract<Manifest, { status: "ok" | "version_changed" }>;

export type ShardCounts = Readonly<{ blockedCount: number; loginFailedRoles: readonly string[]; pageSeconds?: number }>;

export function shardCounts(m: ShotManifest, roles: readonly string[]): ShardCounts {
  const blockedCount = m.pages.reduce((n, p) => n + p.blockedRequests.total, 0);
  const loginFailedRoles = roles.filter((role) => {
    const pages = m.pages.filter((p) => p.role === role);
    return pages.length > 0 && pages.every((p) => p.unconfirmedReason === "login_failed");
  });
  const withImage = m.pages.filter((p) => pageHasImage(p.unconfirmedReason)).length;
  return { blockedCount, loginFailedRoles, ...(withImage === 0 ? {} : { pageSeconds: m.shootSeconds / withImage }) };
}

export const UNREADABLE_VERSION = "unreadable";
/** 撮影から来た版は、40 桁の 16 進のときだけ残し、それ以外（無いときも）は unreadable にする */
export const verifiedVersion = (v: string | undefined): string => (v === undefined ? undefined : releaseVersion(v)) ?? UNREADABLE_VERSION;

const NOTIFY_MARGIN_PX = 100;
const NOTIFY_MAX_SIDE_PX = 2_000;

/**
 * 差分画像から、赤枠の領域の周りを切り出し、長辺が NOTIFY_MAX_SIDE_PX を超えれば最近傍で間引く。領域が無ければ undefined。
 * 帯を後回しにするのは、右の帯は画像の高さ全体を覆うので、幅が 1px 変わっただけでページ全体を切り出すことになるため
 */
export function notifyCrop(diff: Image, regions: readonly Region[]): Image | undefined {
  const inner = regions.filter((r) => r.band !== true);
  const use = inner.length > 0 ? inner : regions;
  if (use.length === 0) return undefined;
  // Math.min(...spread) にしないのは、領域が数万件になると引数の数の上限に当たるため
  const box = use.reduce((b, r) => ({ x0: Math.min(b.x0, r.x), y0: Math.min(b.y0, r.y), x1: Math.max(b.x1, r.x + r.w), y1: Math.max(b.y1, r.y + r.h) }), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
  const x0 = Math.max(0, box.x0 - NOTIFY_MARGIN_PX);
  const y0 = Math.max(0, box.y0 - NOTIFY_MARGIN_PX);
  const x1 = Math.min(diff.width, box.x1 + NOTIFY_MARGIN_PX);
  const y1 = Math.min(diff.height, box.y1 + NOTIFY_MARGIN_PX);
  const w = x1 - x0;
  const h = y1 - y0;
  const scale = Math.min(1, NOTIFY_MAX_SIDE_PX / Math.max(w, h));
  const ow = Math.max(1, Math.round(w * scale));
  const oh = Math.max(1, Math.round(h * scale));
  // 画素を扱うので、diff.ts と同じく命令的なループで書く（docs/development.md「規範から外すとき」）
  const data = new Uint8Array(ow * oh * 4);
  for (let oy = 0; oy < oh; oy++) {
    const sy = y0 + Math.floor((oy * h) / oh);
    for (let ox = 0; ox < ow; ox++) {
      const sx = x0 + Math.floor((ox * w) / ow);
      data.set(diff.data.subarray((sy * diff.width + sx) * 4, (sy * diff.width + sx) * 4 + 4), (oy * ow + ox) * 4);
    }
  }
  return { width: ow, height: oh, data };
}

// ---- 入口と、Firestore・GCS を読み書きする流れ ----

export type ArtifactsBucket = Pick<CaptureBucket, "read"> & Readonly<{ write(path: string, bytes: Uint8Array, contentType: string): Promise<void> }>;

export type IngestDeps = Readonly<{
  db: Firestore;
  sleep: (ms: number) => Promise<void>;
  capture: Pick<CaptureBucket, "read">;
  artifacts: ArtifactsBucket;
  baselines: Pick<CaptureBucket, "read">;
  log: (event: string, fields: Readonly<Record<string, unknown>>) => void;
}>;

export type IngestLimits = Readonly<{ shardImagesMaxBytes: number }>;
const DEFAULT_LIMITS: IngestLimits = { shardImagesMaxBytes: SHARD_IMAGES_MAX_BYTES };

type WritableFile = Readonly<{ save(data: Buffer, options: { resumable: boolean; contentType: string }): Promise<unknown> }>;
/** artifacts は上書きを許して書く。同じ task のやり直しで同じパスに同じ内容を書くため（パスは Workflows の実行 ID を含み、別の run とは重ならない） */
export type ArtifactsGcsBucket = Readonly<{ file(name: string, options?: { generation?: string | number }): Omit<GcsFileLike, "save"> & WritableFile }>;

export function artifactsBucketApi(bucket: ArtifactsGcsBucket): ArtifactsBucket {
  // 読み取りは capture と同じ実装を借りる。File を { ...f } で写さないのは、getMetadata・download はクラスのメソッドで写らず、this も外れるため
  const { read } = captureBucketApi({
    file: (name, options) => {
      const f = bucket.file(name, options);
      return {
        get metadata() { return f.metadata; },
        getMetadata: () => f.getMetadata(),
        download: (o) => f.download(o),
        save: () => Promise.reject(new Error("artifacts の読み取り口からは書かない")),
      };
    },
  });
  return {
    read,
    write: async (path, bytes, contentType) => {
      await bucket.file(path).save(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), { resumable: false, contentType });
    },
  };
}

export const readBucketApi = (bucket: GcsBucketLike): Pick<CaptureBucket, "read"> => ({ read: captureBucketApi(bucket).read });

export type ShardFailure = Readonly<{ kind: "shard_failed"; error: ShardError; detail: string }>;
const shardFailure = (error: ShardError, detail: string): Result.Result<never, ShardFailure> => Result.fail({ kind: "shard_failed", error, detail });

/** 取り込んだシャードに書くもの。discarded はフェンスで捨てられた（何も書かずに終える） */
type ShardOutcome = Readonly<{ kind: "write"; shard: IngestedShard } | { kind: "discarded" }>;

const TASK_INDEX = /^(0|[1-9]\d*)$/;
const inputSchema = z.object({
  runId: z.string().min(1),
  execId: z.string().min(1),
  taskIndex: z.string().regex(TASK_INDEX).transform(Number),
  execution: z.string().min(1),
});

const ingestRunSchema = runDocSchema.extend({ beforeRunId: z.string().optional() });
type IngestRun = z.output<typeof ingestRunSchema>;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const runIngest = (deps: IngestDeps, args: readonly string[], env: Readonly<Record<string, string | undefined>>): Promise<number> =>
  ingestWith(deps, args, env, DEFAULT_LIMITS);

/** limits はテストで上限を小さくするための口。ops は runIngest だけを使う */
export async function ingestWith(deps: IngestDeps, args: readonly string[], env: Readonly<Record<string, string | undefined>>, limits: IngestLimits): Promise<number> {
  try {
    return await ingestTask(deps, args, env, limits);
  } catch (e) {
    deps.log("ingest_crashed", { severity: "ERROR", args, error: messageOf(e) });
    return 1;
  }
}

async function ingestTask(deps: IngestDeps, args: readonly string[], env: Readonly<Record<string, string | undefined>>, limits: IngestLimits): Promise<number> {
  const input = inputSchema.safeParse({ runId: args[0], execId: args[1], taskIndex: env["CLOUD_RUN_TASK_INDEX"], execution: env["CLOUD_RUN_EXECUTION"] });
  if (!input.success || args.length !== 2) {
    deps.log("ingest_bad_input", { severity: "ERROR", args, error: input.success ? "引数の数が 2 でない" : z.prettifyError(input.error) });
    return 1;
  }
  const { runId, execId, taskIndex, execution } = input.data;
  const snap = await deps.db.collection("runs").doc(runId).get();
  const run = snap.exists ? ingestRunSchema.safeParse(snap.data()) : undefined;
  if (run === undefined || !run.success) {
    deps.log("ingest_bad_run", { severity: "ERROR", runId, error: run === undefined ? "run がありません" : z.prettifyError(run.error) });
    return 1;
  }
  if (run.data.state !== "active") return 0;
  const ingestShards = run.data.ingestShards;
  if (ingestShards === undefined) {
    deps.log("ingest_bad_run", { severity: "ERROR", runId, error: "ingestShards がありません" });
    return 1;
  }
  const shard = ingestShards[taskIndex];
  if (shard === undefined) return 0;
  const siteId = shard.endsWith(`_${run.data.env}`) ? shard.slice(0, -`_${run.data.env}`.length) : undefined;
  if (siteId === undefined || !run.data.shards.includes(shard) || !run.data.siteIds.includes(siteId) || shardId(siteId, run.data.env) !== shard) {
    deps.log("ingest_bad_run", { severity: "ERROR", runId, shard, error: "シャードが run の shards・siteIds と合いません" });
    return 1;
  }
  const waited = await waitIngestExecution(deps, runId, execution);
  if (Result.isFailure(waited)) {
    deps.log("ingest_not_mine", { severity: waited.error.kind === "timeout" ? "ERROR" : "INFO", runId, shard, ...waited.error });
    return waited.error.kind === "timeout" ? 1 : 0;
  }
  const fence: IngestFence = { runId, execId, ingestExecution: execution, shard };

  let outcome: Result.Result<ShardOutcome, ShardFailure>;
  try {
    outcome = await ingestShard(deps, { runId, run: run.data, siteId, fence, limits });
  } catch (e) {
    outcome = shardFailure("ingest_failed", messageOf(e));
  }
  let failure: ShardFailure;
  if (Result.isSuccess(outcome)) {
    if (outcome.value.kind === "discarded") return 0;
    try {
      return await writeShard(deps, fence, outcome.value.shard, undefined);
    } catch (e) {
      // 成功を書けなかったシャードを書かないまま終えると、finalize が理由の無い取り込みの失敗として数えるので、理由を付けて 1 回だけ書き直す。
      // コミットが済んだ後に例外が返った場合も書き直すので、ok を失敗で上書きしうるが、変化を見逃す側には倒れないので確かめ直さない
      failure = { kind: "shard_failed", error: "ingest_failed", detail: `取り込んだシャードを書けません: ${messageOf(e)}` };
    }
  } else {
    failure = outcome.error;
  }
  return writeShard(deps, fence, { status: "failed", ingest: "failed", error: failure.error, workflowExecution: execId }, failure);
}

/** shard_failed は書けたときだけ出す（フェンスで捨てられたときは、先に後始末が run を終えているので、アラートにしない） */
async function writeShard(deps: IngestDeps, fence: IngestFence, data: IngestedShard, failure: ShardFailure | undefined): Promise<number> {
  const written = await fencedWriteShard(deps, fence, data);
  const at = { runId: fence.runId, shard: fence.shard };
  if (Result.isFailure(written)) {
    deps.log("ingest_discarded", { severity: "INFO", ...at, ...(failure === undefined ? {} : { error: failure.error, detail: failure.detail }) });
    return 0;
  }
  if (failure !== undefined) deps.log("shard_failed", { severity: "ERROR", ...at, error: failure.error, detail: failure.detail });
  return 0;
}

type ShardContext = Readonly<{ runId: string; run: IngestRun; siteId: string; fence: IngestFence; limits: IngestLimits }>;

async function ingestShard(deps: IngestDeps, ctx: ShardContext): Promise<Result.Result<ShardOutcome, ShardFailure>> {
  const { runId, run, siteId } = ctx;
  const site = siteSchema.safeParse(run.configSnapshot[siteId]);
  if (!site.success) return shardFailure("ingest_failed", `configSnapshot.${siteId} を読めません`);
  const expect = manifestExpect(runId, run, siteId);
  if (expect === undefined) return shardFailure("ingest_failed", `${siteId} の設定に ${run.env} がありません`);
  const jobExecution = run.jobExecutions?.[siteId];
  if (jobExecution === undefined) return shardFailure("no_manifest", `jobExecutions.${siteId} がありません`);
  const outDir = captureOutDir(siteId, runId, shortExecutionName(jobExecution), run.env);
  const manifestPath = captureManifestPath(outDir);
  const read = await deps.capture.read(manifestPath, MANIFEST_MAX_BYTES);
  if (read.kind === "not_found") return shardFailure("no_manifest", `${manifestPath} がありません`);
  if (read.kind === "too_large") return shardFailure("invalid_manifest", `${manifestPath} が ${MANIFEST_MAX_BYTES} バイトを超えています`);
  const raw = Result.try({ try: (): unknown => JSON.parse(read.bytes.toString("utf8")), catch: (e) => messageOf(e) });
  if (Result.isFailure(raw)) return shardFailure("invalid_manifest", `JSON ではありません: ${raw.error}`);
  const parsed = parseManifest(raw.value, expect);
  if (Result.isFailure(parsed)) return shardFailure("invalid_manifest", parsed.error.issues.join("; "));
  const m = parsed.value;
  const common = { ingest: "ok", manifestPath, workflowExecution: ctx.fence.execId } as const;
  switch (m.status) {
    case "sitemap_failed":
      return Result.succeed({ kind: "write", shard: { ...common, status: "sitemap_failed", error: m.error, ...(m.error === "too_many_urls" ? { urlCount: m.urlCount } : {}) } });
    case "prereject":
      return Result.succeed({ kind: "write", shard: { ...common, status: "prereject", error: m.error, ...(m.error === "version_mismatch" ? { observedVersion: verifiedVersion(m.observedVersion) } : {}) } });
    case "version_changed":
      return Result.succeed({ kind: "write", shard: { ...common, ...shotShardFields(m, expect), status: "version_changed", versionAtClose: verifiedVersion(m.versionAtClose) } });
    case "ok":
      throw new Error("status: ok の取り込みはまだ作っていません");
  }
}

type ShotManifestFields = Pick<Shard, "urlCount" | "offOriginUrlCount" | "skippedUrlCount" | "blockedCount" | "loginFailedRoles" | "pageSeconds" | "stgVersionBefore">;

function shotShardFields(m: ShotManifest, expect: ManifestExpect): ShotManifestFields {
  const counts = shardCounts(m, expect.roles);
  return {
    urlCount: m.urlCount,
    offOriginUrlCount: m.offOriginUrlCount,
    skippedUrlCount: m.skippedUrlCount,
    blockedCount: counts.blockedCount,
    loginFailedRoles: counts.loginFailedRoles,
    ...(counts.pageSeconds === undefined ? {} : { pageSeconds: counts.pageSeconds }),
    ...(m.stgVersionBefore === undefined ? {} : { stgVersionBefore: m.stgVersionBefore }),
  };
}
