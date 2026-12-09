import { setTimeout } from "node:timers/promises";
import { FieldPath, Timestamp, type Firestore } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { siteSchema, viewportSchema, type Env, type SiteConfig, type Viewport } from "@vg/shared/config";
import { compare, decodePng, drawRegions, encodePng, type DiffResult, type Image, type Region } from "@vg/shared/diff";
import {
  capList, fitsImageLimits, IMAGE_MAX_BYTES, MANIFEST_MAX_BYTES, pageHasImage, parseManifest, releaseVersion, SHARD_IMAGES_MAX_BYTES, type Manifest, type ManifestExpect, type ManifestPage,
} from "@vg/shared/manifest";
import {
  artifactImagePath, artifactRequestsPath, baselineObjectPath, captureImagePath, captureManifestPath, captureOutDir, captureRequestsPath, pageKey, resultId, shardId,
  type ApprovalScope, type ArtifactImage, type PageRef, type Decision, type ResultDoc, type RunKind, type Shard, type ShardError, type UnconfirmedReason,
} from "@vg/shared/models";
import {
  captureBucketApi, fencedCreateResult, fencedWriteShard, manifestExpect, runDocSchema, shortExecutionName, waitIngestExecution,
  type CaptureBucket, type GcsBucketLike, type GcsFileLike, type IngestedShard, type IngestFence,
} from "@vg/shared/store";
import { z } from "zod";

// ---- 純粋な部品 ----

// store.ts の Covers と同じ形。store.ts から export しないのは、型の制約のためだけに store の公開の面を広げないため
type Covers<Super, Sub extends Super> = Sub;
type ManifestErrorsAreShardErrors = Covers<ShardError, Extract<Manifest, { status: "sitemap_failed" | "prereject" }>["error"]>;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IHDR_LENGTH = 13;

/**
 * PNG の署名とチャンクの見出しをたどり、デコードしてよい形なら IHDR の幅・高さを返す。そうでなければ undefined。
 * デコードしてよい形は、IHDR が先頭に 1 つだけあり、8bit で、インターレースが無く、IEND で終わるもの。
 * IHDR が 2 つあると pngjs は後の寸法で展開し、インターレースの PNG は出力の上限なしで展開するので、
 * 寸法の確かめを迂回してメモリを尽きさせられるため（撮影ジョブの出す PNG は 8bit でインターレースが無い）
 */
export function pngSize(bytes: Uint8Array): Readonly<{ width: number; height: number }> | undefined {
  if (bytes.length < 8 + 12 + IHDR_LENGTH || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const typeAt = (off: number) => String.fromCharCode(bytes[off + 4] ?? 0, bytes[off + 5] ?? 0, bytes[off + 6] ?? 0, bytes[off + 7] ?? 0);
  if (view.getUint32(8) !== IHDR_LENGTH || typeAt(8) !== "IHDR") return undefined;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  const bitDepth = bytes[24];
  const interlace = bytes[28];
  if (width === 0 || height === 0 || bitDepth !== 8 || interlace !== 0) return undefined;
  // 見出しだけをたどる命令的なループにするのは、50MB の画像でもチャンクの数だけで済ませるため
  let off = 8 + 12 + IHDR_LENGTH;
  for (;;) {
    if (off + 12 > bytes.length) return undefined;
    const length = view.getUint32(off);
    const type = typeAt(off);
    if (type === "IHDR") return undefined;
    // IEND の後ろにバイトがあると pngjs は例外にするので、ちょうどファイルの終わりで閉じるものだけを通す
    if (type === "IEND") return length === 0 && off + 12 === bytes.length ? { width, height } : undefined;
    off += 12 + length;
  }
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
  | { kind: "new"; baselineVersion?: number }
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
    if (version !== undefined) return { kind: "compare_baseline", baselineVersion: version };
    // retired の基準画像の上に出た new は、その版を持たせる。results は書き換えられないので、承認の CAS が
    // 「この結果を作った後に基準画像が作り直された」古い承認を見分ける期待値は、ここで書くしかないため
    return source.baseline === undefined ? { kind: "new" } : { kind: "new", baselineVersion: source.baseline.version };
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
const WRITE_ATTEMPTS = 3;
const WRITE_BACKOFF_MS = 1_000;
const RETRYABLE_STATUS: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504]);
const statusOf = (e: unknown): number | undefined => z.object({ code: z.number() }).safeParse(e).data?.code;
/** 一時的な失敗（408・429・5xx と、状態コードの無い通信の例外）だけをやり直す */
const retryable = (e: unknown): boolean => {
  const code = statusOf(e);
  return code === undefined || RETRYABLE_STATUS.has(code);
};
/** artifacts は上書きを許して書く。書き込みのやり直しで、同じパスに同じ内容を書くため（パスは Workflows の実行 ID を含み、別の run とは重ならない） */
export type ArtifactsGcsBucket = Readonly<{ file(name: string, options?: { generation?: string | number }): Omit<GcsFileLike, "save"> & WritableFile }>;

/** sleep はテストで待ちを省くための口 */
export function artifactsBucketApi(bucket: ArtifactsGcsBucket, sleep: (ms: number) => Promise<void> = (ms) => setTimeout(ms)): ArtifactsBucket {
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
      const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      // 前提条件の無い save はクライアントが再試行しないので、ここで数回やり直す（パスは run と実行で一意で、中身は決まっているので上書きしてよい）
      for (let attempt = 1; ; attempt++) {
        try {
          await bucket.file(path).save(data, { resumable: false, contentType });
          return;
        } catch (e) {
          if (attempt >= WRITE_ATTEMPTS || !retryable(e)) throw e;
          await sleep(WRITE_BACKOFF_MS * 2 ** (attempt - 1));
        }
      }
    },
  };
}

export const readBucketApi = (bucket: GcsBucketLike): Pick<CaptureBucket, "read"> => ({ read: captureBucketApi(bucket).read });

/** stack は予想していない例外のときだけ付け、ログにだけ出す */
export type ShardFailure = Readonly<{ kind: "shard_failed"; error: ShardError; detail: string; stack?: string }>;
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
  if (run.data.state !== "active") {
    deps.log("ingest_run_not_active", { severity: "INFO", runId, state: run.data.state });
    return 0;
  }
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
    deps.log(waited.error.kind === "timeout" ? "ingest_wait_timeout" : "ingest_not_mine", { severity: waited.error.kind === "timeout" ? "ERROR" : "INFO", runId, shard, ...waited.error });
    return waited.error.kind === "timeout" ? 1 : 0;
  }
  const fence: IngestFence = { runId, execId, ingestExecution: execution, shard };

  let outcome: Result.Result<ShardOutcome, ShardFailure>;
  try {
    outcome = await ingestShard(deps, { runId, run: run.data, siteId, fence, limits });
  } catch (e) {
    outcome = Result.fail({ kind: "shard_failed", error: "ingest_failed", detail: messageOf(e), ...(e instanceof Error && e.stack !== undefined ? { stack: e.stack } : {}) });
  }
  let failure: ShardFailure;
  if (Result.isSuccess(outcome)) {
    if (outcome.value.kind === "discarded") {
      deps.log("ingest_discarded", { severity: "INFO", runId, shard, stage: "results" });
      return 0;
    }
    try {
      await writeShard(deps, fence, outcome.value.shard, undefined);
      return 0;
    } catch (e) {
      // 成功を書けなかったシャードを書かないまま終えると、finalize が理由の無い取り込みの失敗として数えるので、理由を付けて 1 回だけ書き直す。
      // コミットが済んだ後に例外が返った場合も書き直すので、ok を失敗で上書きしうるが、変化を見逃す側には倒れないので確かめ直さない
      failure = { kind: "shard_failed", error: "ingest_failed", detail: `取り込んだシャードを書けません: ${messageOf(e)}` };
    }
  } else {
    failure = outcome.error;
  }
  await writeShard(deps, fence, { status: "failed", ingest: "failed", error: failure.error, workflowExecution: execId }, failure);
  return 0;
}

/** shard_failed は書けたときだけ出す（フェンスで捨てられたときは、先に後始末が run を終えているので、アラートにしない） */
async function writeShard(deps: IngestDeps, fence: IngestFence, data: IngestedShard, failure: ShardFailure | undefined): Promise<void> {
  const written = await fencedWriteShard(deps, fence, data);
  const at = { runId: fence.runId, shard: fence.shard };
  if (Result.isFailure(written)) {
    deps.log("ingest_discarded", { severity: "INFO", ...at, ...(failure === undefined ? {} : { error: failure.error, detail: failure.detail }) });
    return;
  }
  if (failure !== undefined) {
    deps.log("shard_failed", { severity: "ERROR", ...at, error: failure.error, detail: failure.detail, ...(failure.stack === undefined ? {} : { stack: failure.stack }) });
  }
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
      return ingestShot(deps, { ...ctx, site: site.data, expect, m, outDir, common });
  }
}

// ---- status: ok の取り込み ----

type ShotContext = ShardContext & Readonly<{
  site: SiteConfig;
  expect: ManifestExpect;
  m: Extract<Manifest, { status: "ok" }>;
  outDir: string;
  common: Readonly<{ ingest: "ok"; manifestPath: string; workflowExecution: string }>;
}>;

// 版の番号の始まりは基準画像を書く承認（P3）が決めるので、0 も受け付ける
const baselineDocSchema = z.object({ url: z.string(), version: z.number().int().nonnegative(), retired: z.boolean().optional() });

/** 本システムが書いた文書の崩れは、撮影の出力の不備（Result）と分けて例外にする（ingest_failed になる） */
async function readBaselines(db: Firestore, siteId: string, env: Env): Promise<readonly BaselineEntry[]> {
  const prefix = `${shardId(siteId, env)}_`;
  // 文書 ID の範囲で引くのは store の readBaselineUrls と同じ（retired を != で絞ると、欄の無い文書を返さなくなる）
  const snap = await db.collection("baselines").where(FieldPath.documentId(), ">=", prefix).where(FieldPath.documentId(), "<", `${shardId(siteId, env)}\``).get();
  const entries: BaselineEntry[] = [];
  for (const d of snap.docs) {
    const axis = parseBaselineId(d.id, siteId, env);
    const doc = baselineDocSchema.safeParse(d.data());
    if (axis === undefined || !doc.success) throw new Error(`baselines/${d.id} の形が崩れています`);
    entries.push({ id: d.id, ...axis, url: doc.data.url, version: doc.data.version, retired: doc.data.retired === true });
  }
  return entries;
}

const axisKey = (p: PageAxis): string => `${p.role} ${p.viewport} ${p.pageKey}`;

const resultStatusSchema = z.enum(["captured", "unchanged", "changed", "new", "missing", "unconfirmed"] as const satisfies readonly ResultDoc["status"][]);
const approvalScopeSchema = z.enum(["visual", "health", "unconfirmed", "run"] as const satisfies readonly ApprovalScope[]);
const decisionSchema = z.enum(["approve", "reject", "waive"] as const satisfies readonly Decision[]);
// satisfies は要素が型に含まれるかしか見ないので、models.ts の列挙に値が足されたときの漏れはこの向きの制約で捕まえる
type EnumsCovered = [
  Covers<z.output<typeof resultStatusSchema>, ResultDoc["status"]>,
  Covers<z.output<typeof approvalScopeSchema>, ApprovalScope>,
  Covers<z.output<typeof decisionSchema>, Decision>,
];

const prevResultSchema = z.object({
  status: resultStatusSchema,
  baselineVersion: z.number().int().optional(),
  images: z.object({ shot: z.string().optional() }),
  firstSeenAt: z.instanceof(Timestamp),
});
const approvalDocSchema = z.object({
  resultId: z.string().optional(),
  scope: approvalScopeSchema,
  decision: decisionSchema,
  at: z.instanceof(Timestamp),
});
const prevShardSchema = z.object({ status: z.string().optional(), ingest: z.string().optional() });
const PREV_RUNS_SCAN = 10;

type CarrySource = Readonly<{ runId: string; decisions: readonly VisualDecision[] }>;

/** 持ち越しの比べる相手の run。今回より前に始まった、集計を終えた最新の毎日の見守り。そのシャードを取り込めていなければ、さかのぼらずに持ち越さない */
async function findCarrySource(db: Firestore, run: IngestRun, siteId: string): Promise<CarrySource | undefined> {
  const snap = await db.collection("runs")
    .where("kind", "==", "daily").where("siteIds", "array-contains", siteId).where("startedAt", "<", run.startedAt)
    .orderBy("startedAt", "desc").limit(PREV_RUNS_SCAN).get();
  const prev = snap.docs.find((d) => d.get("state") === "finalized" || d.get("state") === "notified");
  if (prev === undefined) return undefined;
  const shard = await prev.ref.collection("shards").doc(shardId(siteId, run.env)).get();
  const s = prevShardSchema.parse(shard.data() ?? {});
  if (s.status !== "ok" || s.ingest !== "ok") return undefined;
  // siteId でも絞るのは、別のサイトの承認の文書の崩れで、このシャードを取り込めなくしないため（等価の条件だけなので複合インデックスは要らない）
  const approvals = await db.collection("approvals").where("runId", "==", prev.id).where("siteId", "==", siteId).get();
  const decisions = approvals.docs.flatMap((d) => {
    const a = approvalDocSchema.parse(d.data());
    return a.resultId === undefined ? [] : [{ resultId: a.resultId, scope: a.scope, decision: a.decision, atMillis: a.at.toMillis() }];
  });
  return { runId: prev.id, decisions };
}

/** デコードできることを確かめる。デコードした画像はこの関数の中だけで持つ */
function assertDecodes(png: Buffer, id: string): void {
  try {
    decodePng(png);
  } catch (e) {
    throw new Error(`${id} の画像をデコードできません: ${messageOf(e)}`);
  }
}

/** 2 枚の PNG を比べる。デコードした画像はこの関数の中だけで持つ */
export function comparePng(before: Buffer, after: Buffer, threshold: SiteConfig["threshold"]): DiffResult {
  return compare(decodePng(before), decodePng(after), threshold);
}

/** 差分画像と、通知用の切り出し画像を作る。デコードした画像はこの関数の中だけで持つ */
function renderDiff(after: Buffer, regions: readonly Region[], withNotify: boolean): Readonly<{ diff: Buffer; notify?: Buffer }> {
  const drawn = drawRegions(decodePng(after), [...regions]);
  const crop = withNotify ? notifyCrop(drawn, regions) : undefined;
  return { diff: encodePng(drawn), ...(crop === undefined ? {} : { notify: encodePng(crop) }) };
}

const PNG = "image/png";
const NDJSON = "application/x-ndjson";
/** 撮影ジョブの requestLog と同じ上限（行を足す前に確かめるので、ファイルはこれを超えない） */
const REQUEST_LOG_MAX_BYTES = 5 * 1024 * 1024;

type PngSize = Readonly<{ width: number; height: number }>;
type FitsLimits = (size: PngSize) => boolean;

const requirePng = (bytes: Buffer, path: string): PngSize => {
  const size = pngSize(bytes);
  if (size === undefined) throw new Error(`${path} はデコードしてよい形の PNG ではありません`);
  return size;
};

/** デコードしてよい形で、画像の上限（§5.2-4）に収まる PNG か。比較元も撮影ジョブのバイト列を写したものなので、デコードの前に確かめる */
export const decodable = (bytes: Buffer, fits: FitsLimits): boolean => {
  const size = pngSize(bytes);
  return size !== undefined && fits(size);
};

async function readRequired(bucket: Pick<CaptureBucket, "read">, path: string, fits: FitsLimits): Promise<Buffer> {
  const got = await bucket.read(path, IMAGE_MAX_BYTES);
  if (got.kind !== "found") throw new Error(`${path} を読めません（${got.kind}）`);
  if (!decodable(got.bytes, fits)) throw new Error(`${path} はデコードしてよい形か大きさではありません`);
  return got.bytes;
}

const emptyResultLists = {
  healthIssues: [], blockedRequests: [], ignoreCandidates: [],
} as const;

async function ingestShot(deps: IngestDeps, ctx: ShotContext): Promise<Result.Result<ShardOutcome, ShardFailure>> {
  const { run, runId, siteId, site, expect, m, outDir, fence } = ctx;
  const isAfter = run.kind === "release-after" || run.kind === "update-after";
  const baselines = isAfter ? [] : await readBaselines(deps.db, siteId, run.env);
  const before = isAfter ? await readBefore(deps.db, run, siteId) : [];
  const urlKeys = new Set(m.urls.map(pageKey));
  const gone = missingFromBaselines(baselines, urlKeys, expect);
  const shotFields = shotShardFields(m, expect);
  if (run.kind === "daily" && shrunk(gone) && run.acceptShrink !== true) {
    return Result.succeed({ kind: "write", shard: { ...ctx.common, ...shotFields, status: "sitemap_failed", error: "sitemap_shrunk" } });
  }
  const byAxis = new Map(baselines.map((b) => [axisKey(b), b]));
  const beforeById = new Map(before.map((b) => [b.id, b]));
  // ページの処理を let と後から足す images の命令的な形で書くのは、写す順（shot → base → diff → notify → result の作成）と、
  // 画像のバイト列を手放す位置を 1 か所で読めるようにするため（docs/development.md「規範から外すとき」）
  let carry: CarrySource | undefined | "unread" = "unread";
  let readBytes = 0;
  const fitsFor = (viewport: Viewport): FitsLimits => (size) => fitsImageLimits(size, viewport, site.threshold.maxHeightPx[viewport]);
  // 比較元は設定の高さ（maxHeightPx）では確かめない。設定を下げた後も、下げる前に承認した背の高い基準画像と比べて変化として出し、
  // 承認で差し替えられるようにするため。メモリを守る幅と画素数の上限（設定によらない）だけで確かめる
  const sourceFits = (viewport: Viewport): FitsLimits => (size) => fitsImageLimits(size, viewport, Number.POSITIVE_INFINITY);
  const artifactPath = (ref: PageRef, image: ArtifactImage) => artifactImagePath(site.dataClass, runId, fence.execId, ref, image);

  for (const page of m.pages) {
    const ref: PageRef = { siteId, env: run.env, role: page.role, viewport: page.viewport, pageKey: pageKey(page.url) };
    const id = resultId(ref);
    let reason = page.unconfirmedReason;
    let shot: Buffer | undefined;
    if (pageHasImage(reason)) {
      const path = captureImagePath(outDir, ref);
      const got = await deps.capture.read(path, IMAGE_MAX_BYTES);
      if (got.kind === "not_found") throw new Error(`${path} がありません`);
      if (got.kind === "too_large") reason = "too_large";
      else {
        readBytes += got.bytes.length;
        if (readBytes > ctx.limits.shardImagesMaxBytes) throw new Error(`シャードの画像が ${ctx.limits.shardImagesMaxBytes} バイトを超えました`);
        if (fitsFor(page.viewport)(requirePng(got.bytes, path))) shot = got.bytes;
        else reason = "too_large";
      }
    }
    const source: PageSource = isAfter ? { kind: "before", before: beforeById.get(id) } : { kind: "baseline", baseline: byAxis.get(axisKey(ref)) };
    const plan = planPage(run.kind, reason, source);
    const images: { shot?: string; base?: string; diff?: string; notify?: string } = {};
    const putShot = async () => {
      if (shot === undefined) return;
      images.shot = artifactPath(ref, "shot");
      await deps.artifacts.write(images.shot, shot, PNG);
    };
    let status: ResultDoc["status"];
    let compared: Readonly<{ regions: ReturnType<typeof capRegions>; heightDelta: number; widthDelta: number }> | undefined;
    let carried: Readonly<{ runId: string; firstSeenAt: Timestamp }> | undefined;
    let beforeMatchesBaseline: boolean | undefined;
    switch (plan.kind) {
      case "unconfirmed":
      case "captured":
      case "new":
        status = plan.kind;
        // new は承認で基準画像に、captured は「後」の比較元になるので、デコードできない画像を写さない（後の取り込みが毎回落ちるため）
        if (shot !== undefined && plan.kind !== "unconfirmed") assertDecodes(shot, id);
        await putShot();
        break;
      case "compare_before":
      case "compare_baseline": {
        if (shot === undefined) throw new Error(`${id} の画像がありません`);
        const basePath = plan.kind === "compare_baseline" ? baselineObjectPath(ref, plan.baselineVersion) : plan.shot;
        const fits = sourceFits(page.viewport);
        const base = await readRequired(plan.kind === "compare_baseline" ? deps.baselines : deps.artifacts, basePath, fits);
        const result = comparePng(base, shot, site.threshold);
        if (!result.changed) {
          status = "unchanged";
          if (site.keepAllImages) await putShot();
          break;
        }
        status = "changed";
        const bs = requirePng(base, basePath);
        const shotSize = requirePng(shot, id);
        compared = { regions: capRegions(result.regions), heightDelta: shotSize.height - bs.height, widthDelta: shotSize.width - bs.width };
        if (run.kind === "daily") {
          if (carry === "unread") carry = await findCarrySource(deps.db, run, siteId);
          carried = await carriedChange(deps, carry, id, plan.kind === "compare_baseline" ? plan.baselineVersion : undefined, shot, site.threshold, fits);
        }
        // 画像を添付するのは毎日の見守りの通知だけ（spec §5.7）
        const rendered = renderDiff(shot, result.regions, run.kind === "daily" && site.notify && carried === undefined);
        await putShot();
        images.base = artifactPath(ref, "base");
        await deps.artifacts.write(images.base, base, PNG);
        images.diff = artifactPath(ref, "diff");
        await deps.artifacts.write(images.diff, rendered.diff, PNG);
        if (rendered.notify !== undefined) {
          images.notify = artifactPath(ref, "notify");
          await deps.artifacts.write(images.notify, rendered.notify, PNG);
        }
        if (run.kind === "update-after") {
          beforeMatchesBaseline = plan.kind === "compare_before" && plan.baselineVersion !== undefined
            ? await matchesBaseline(deps, base, baselineObjectPath(ref, plan.baselineVersion), site.threshold, fits)
            : false;
        }
        break;
      }
    }
    const lists = toResultLists(page);
    const truncated = { ...lists.truncated, ...(compared?.regions.truncated === true ? { regions: true as const } : {}) };
    const doc: ResultDoc = {
      url: page.url, siteId, env: run.env, role: page.role, viewport: page.viewport, status,
      ...(plan.kind === "unconfirmed" ? { unconfirmedReason: plan.reason } : {}),
      healthIssues: lists.healthIssues, healthIssuesTotal: lists.healthIssuesTotal,
      blockedRequests: lists.blockedRequests, blockedRequestsTotal: lists.blockedRequestsTotal,
      ignoreCandidates: lists.ignoreCandidates, ignoreCandidatesTotal: lists.ignoreCandidatesTotal,
      consoleTotal: lists.consoleTotal, failedResourcesTotal: lists.failedResourcesTotal,
      regions: compared?.regions.regions ?? [],
      ...(compared === undefined ? {} : { regionsTotal: compared.regions.regionsTotal, heightDelta: compared.heightDelta, widthDelta: compared.widthDelta }),
      baselineKey: id,
      ...("baselineVersion" in plan && plan.baselineVersion !== undefined ? { baselineVersion: plan.baselineVersion } : {}),
      ...(beforeMatchesBaseline === undefined ? {} : { beforeMatchesBaseline }),
      images,
      errors: {
        ...(page.httpStatus === undefined ? {} : { httpStatus: page.httpStatus }),
        ...(page.error === undefined ? {} : { pageError: page.error }),
        console: lists.console, failedResources: lists.failedResources,
      },
      firstSeenAt: carried?.firstSeenAt ?? run.startedAt,
      ...(carried === undefined ? {} : { carriedFrom: carried.runId }),
      ...(Object.keys(truncated).length === 0 ? {} : { truncated }),
    };
    const created = await createResult(deps, fence, id, doc);
    if (created === "discarded") return Result.succeed({ kind: "discarded" });
  }

  type Missing = Readonly<{ id: string; url: string; role: string; viewport: Viewport; baselineVersion?: number }>;
  const missing: readonly Missing[] = run.kind === "daily"
    ? gone.missing.map((b) => ({ id: b.id, url: b.url, role: b.role, viewport: b.viewport, baselineVersion: b.version }))
    : missingFromBefore(before, urlKeys, expect).map((b) => ({ id: b.id, url: b.url, role: b.role, viewport: b.viewport }));
  for (const b of missing) {
    const doc: ResultDoc = {
      url: b.url, siteId, env: run.env, role: b.role, viewport: b.viewport, status: "missing",
      ...emptyResultLists, regions: [], baselineKey: b.id, ...(b.baselineVersion === undefined ? {} : { baselineVersion: b.baselineVersion }), images: {},
      errors: { console: [], failedResources: [] }, firstSeenAt: run.startedAt,
    };
    const created = await createResult(deps, fence, b.id, doc);
    if (created === "discarded") return Result.succeed({ kind: "discarded" });
  }

  const requestLogPath = await copyRequestLog(deps, ctx);
  return Result.succeed({ kind: "write", shard: { ...ctx.common, ...shotFields, status: "ok", ...(requestLogPath === undefined ? {} : { requestLogPath }) } });
}

/** 「前」の画像が、「前」を撮った時点の基準画像と同じか。基準画像が無い・読めないときは false（承認で基準を更新しない側に倒す） */
async function matchesBaseline(deps: IngestDeps, before: Buffer, baselinePath: string, threshold: SiteConfig["threshold"], fits: FitsLimits): Promise<boolean> {
  // GCS の例外は「読めない」に含めず、シャードの取り込みの失敗にする（失敗の側に倒れる）
  const got = await deps.baselines.read(baselinePath, IMAGE_MAX_BYTES);
  if (got.kind !== "found" || !decodable(got.bytes, fits)) return false;
  return !comparePng(got.bytes, before, threshold).changed;
}

const beforeRunSchema = z.object({ state: z.string(), env: z.string() });
const beforeResultSchema = z.object({
  url: z.string(),
  env: z.string(),
  role: z.string(),
  viewport: viewportSchema,
  status: resultStatusSchema,
  // select("images.shot") は、shot の無い文書では images ごと返さない
  images: z.object({ shot: z.string().optional() }).optional(),
  baselineVersion: z.number().int().optional(),
});

/** 「後」の比較元。prepare の組の条件を通った「前」では外れないので、外れれば例外（黙って全ページを new にしない） */
async function readBefore(db: Firestore, run: IngestRun, siteId: string): Promise<readonly BeforeResult[]> {
  const beforeRunId = run.beforeRunId;
  if (beforeRunId === undefined) throw new Error("「後」の run に beforeRunId がありません");
  const ref = db.collection("runs").doc(beforeRunId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error(`「前」の runs/${beforeRunId} がありません`);
  const b = beforeRunSchema.parse(snap.data());
  if (b.state !== "finalized" && b.state !== "notified") throw new Error(`「前」の runs/${beforeRunId} は ${b.state} です`);
  if (b.env !== run.env) throw new Error(`「前」の runs/${beforeRunId} の環境が ${b.env} です`);
  const shard = prevShardSchema.parse((await ref.collection("shards").doc(shardId(siteId, run.env)).get()).data() ?? {});
  if (shard.status !== "ok" || shard.ingest !== "ok") throw new Error(`「前」の runs/${beforeRunId} のシャードを取り込めていません`);
  const results = await ref.collection("results").where("siteId", "==", siteId)
    .select("url", "env", "role", "viewport", "status", "images.shot", "baselineVersion").get();
  return results.docs.flatMap((d): BeforeResult[] => {
    const r = beforeResultSchema.parse(d.data());
    if (r.env !== run.env) return [];
    const common = { id: d.id, url: r.url, role: r.role, viewport: r.viewport, ...(r.baselineVersion === undefined ? {} : { baselineVersion: r.baselineVersion }) };
    const shot = r.images?.shot;
    if (r.status !== "captured") return [{ ...common, status: r.status, ...(shot === undefined ? {} : { shot }) }];
    if (shot === undefined) throw new Error(`「前」の結果 ${d.id} に画像がありません`);
    return [{ ...common, status: "captured", shot }];
  });
}

async function createResult(deps: IngestDeps, fence: IngestFence, id: string, doc: ResultDoc): Promise<"created" | "discarded"> {
  const created = await fencedCreateResult(deps, fence, id, doc);
  if (Result.isSuccess(created)) return "created";
  if (created.error.kind === "discarded") return "discarded";
  throw new Error(`runs/${fence.runId}/results/${id} を作れません（${created.error.kind}）`);
}

/**
 * 前回の同じ結果が、同じ版の基準画像に対する未承認の changed で、今回の画像が前回の画像と同じなら、前回の変化を持ち越す。
 * 版も同じことを求めるのは、あいだの承認で基準画像が変わった後に同じ崩れが戻ったときを、新しい変化として知らせるため
 */
async function carriedChange(
  deps: IngestDeps, source: CarrySource | undefined, id: string, baselineVersion: number | undefined, shot: Buffer, threshold: SiteConfig["threshold"], fits: FitsLimits,
): Promise<Readonly<{ runId: string; firstSeenAt: Timestamp }> | undefined> {
  if (source === undefined) return undefined;
  const snap = await deps.db.collection("runs").doc(source.runId).collection("results").doc(id).get();
  const prev = snap.exists ? prevResultSchema.parse(snap.data()) : undefined;
  if (prev === undefined || prev.baselineVersion !== baselineVersion || !shouldCompareCarry(prev.status, id, source.decisions) || prev.images.shot === undefined) return undefined;
  // GCS の例外は「読めない」に含めず、シャードの取り込みの失敗にする（失敗の側に倒れ、変化は見逃さない）
  const got = await deps.artifacts.read(prev.images.shot, IMAGE_MAX_BYTES);
  // 前回の画像が期限で消えたなどで読めなければ、新しい変化として知らせる（見逃す側に倒さない）
  if (got.kind !== "found" || !decodable(got.bytes, fits)) return undefined;
  return comparePng(got.bytes, shot, threshold).changed ? undefined : { runId: source.runId, firstSeenAt: prev.firstSeenAt };
}

async function copyRequestLog(deps: IngestDeps, ctx: ShotContext): Promise<string | undefined> {
  const from = captureRequestsPath(ctx.outDir);
  // GCS の例外は「無い」に含めず、シャードの取り込みの失敗にする（通信の一覧を黙って欠かさない）
  const got = await deps.capture.read(from, REQUEST_LOG_MAX_BYTES);
  if (got.kind !== "found") {
    deps.log("requests_log_skipped", { severity: "WARNING", runId: ctx.runId, shard: ctx.fence.shard, reason: got.kind });
    return undefined;
  }
  const to = artifactRequestsPath(ctx.site.dataClass, ctx.runId, ctx.fence.execId, ctx.siteId, ctx.run.env);
  await deps.artifacts.write(to, got.bytes, NDJSON);
  return to;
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
