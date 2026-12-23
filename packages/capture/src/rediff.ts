import { parseArgs } from "node:util";
import { Firestore } from "@google-cloud/firestore";
import { Storage } from "@google-cloud/storage";
import { Result } from "@praha/byethrow";
import { z } from "zod";
import type { BlobPurpose, BlobStore } from "@vg/shared/blob";
import { gcsBlobStores } from "@vg/shared/blob-gcs";
import { thresholdSchema, type SiteConfig, type Viewport } from "@vg/shared/config";
import { compare, decodePng, type Image, type Region } from "@vg/shared/diff";
import { fitsImageLimits, IMAGE_MAX_BYTES } from "@vg/shared/manifest";
import { baselineObjectPath, shardId, type RunKind } from "@vg/shared/models";
import { countable, runDocSchema, shardDocSchema } from "@vg/shared/store";
import { decodable, parseBaselineId } from "./ingest.ts";

// ---- 引数 ----

type Threshold = SiteConfig["threshold"];
const OVERRIDES = { "min-region-px": "minRegionPx", "shift-tolerance": "shiftTolerancePx", dilate: "dilatePx", "pixel-threshold": "pixelThreshold" } as const;
type OverrideKey = (typeof OVERRIDES)[keyof typeof OVERRIDES];
const SHOWN_KEYS = ["pixelThreshold", "shiftTolerancePx", "dilatePx", "minRegionPx"] as const satisfies readonly OverrideKey[];

export const REDIFF_USAGE = `使い方: pnpm vg rediff --project <projectId> --run <runId> [--site <siteId>]
                       [--min-region-px N] [--shift-tolerance N] [--dilate N] [--pixel-threshold X]
  保存済みの画像を別の閾値で比べ直し、判定が変わるページを出す。何も書き込まない。
  付けなかった閾値は、その run を取り込んだときの設定の値を使う。`;

export type RediffArgs = Readonly<{ project: string; runId: string; siteId?: string; overrides: Readonly<Partial<Record<OverrideKey, number>>> }>;

// Number("") が 0 になるので、数の形を先に確かめる
const NUMBER = /^-?(\d+(\.\d*)?|\.\d+)$/;
// バケット名と Firestore の文書のパスに使うので、形を確かめる（プロジェクト ID は infra/variables.tf と同じ規則）
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const DOC_ID = /^(?!__.*__$)[A-Za-z0-9_-]{1,200}$/;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function parseRediffArgs(argv: readonly string[]): Result.Result<RediffArgs, string> {
  let values: Readonly<Record<string, string | undefined>>;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        project: { type: "string" }, run: { type: "string" }, site: { type: "string" },
        ...Object.fromEntries(Object.keys(OVERRIDES).map((flag) => [flag, { type: "string" } as const])),
      },
    }));
  } catch (e) {
    return Result.fail(messageOf(e));
  }
  const { project, run, site } = values;
  if (project === undefined || run === undefined) return Result.fail("--project と --run は必須です");
  if (!PROJECT_ID.test(project)) return Result.fail(`--project の形が違います: ${project}`);
  if (!DOC_ID.test(run)) return Result.fail(`--run の形が違います: ${run}`);
  if (site !== undefined && !DOC_ID.test(site)) return Result.fail(`--site の形が違います: ${site}`);
  const overrides: Partial<Record<OverrideKey, number>> = {};
  for (const [flag, key] of Object.entries(OVERRIDES)) {
    const v = values[flag];
    if (v === undefined) continue;
    if (!NUMBER.test(v)) return Result.fail(`--${flag} の値が数ではありません: ${v}`);
    overrides[key] = Number(v);
  }
  return Result.succeed({ project, runId: run, ...(site === undefined ? {} : { siteId: site }), overrides });
}

// ---- 比べ直し ----

export type RediffDeps = Readonly<{ db: Firestore; artifacts: Pick<BlobStore, "read">; baselines: Pick<BlobStore, "read">; progress: (line: string) => void }>;
export type RediffError = Readonly<{ kind: "usage" | "failed"; text: string }>;

type Verdict = "changed" | "unchanged";
/** 画像の置き場所。バケットはプロジェクト ID を付けずに用途で持つ（`<project>-<用途>`） */
export type ImageAt = Readonly<{ bucket: "artifacts" | "baselines"; path: string }>;
export type Flip = Readonly<{
  resultId: string; url: string; role: string; viewport: Viewport; was: Verdict; now: Verdict; regionCount: number; topRegions: readonly Region[]; base: ImageAt; shot: ImageAt;
}>;

/** 出力に並べる順 */
const SKIP_REASONS = [
  ["no_shot", "撮影画像を残していない unchanged"],
  ["after_unchanged", "「前」と比べた unchanged"],
  ["artifact_missing", "artifacts の画像が無い"],
  ["baseline_missing", "基準画像の古い版が無い"],
  ["unreadable_image", "上限を超えるかデコードできない画像"],
  ["malformed", "結果の文書の形が崩れている"],
] as const;
type SkipReason = (typeof SKIP_REASONS)[number][0];

/** uncounted は、画面と集計が数えないシャード（countable でない）の状態。このサイトは比べ直さない */
export type SiteReport = Readonly<{
  siteId: string; configured: Threshold; used: Threshold; uncounted?: string; flips: readonly Flip[]; same: number; skipped: Readonly<Partial<Record<SkipReason, number>>>;
}>;
/** imageDigest は run を取り込んだイメージ。比較は手元の checkout の diff.ts で行うので、同じ判定になるのは同じ commit のとき */
export type RediffReport = Readonly<{ project: string; runId: string; kind: RunKind; env: string; state: string; imageDigest: string; sites: readonly SiteReport[] }>;

const runSchema = runDocSchema.pick({ kind: true, env: true, state: true, siteIds: true, configSnapshot: true, imageDigest: true });
type RunView = z.output<typeof runSchema>;
// 取り込みが artifactImagePath で組み立てる形。端末に gs:// の場所として出し、人がシェルに貼るので、形の違う値を通さない
const artifactPathSchema = z.string().regex(/^(public|confidential)\/[A-Za-z0-9_.\/-]+\.png$/);
const resultSchema = z.object({
  url: z.string(),
  images: z.object({ shot: artifactPathSchema.optional(), base: artifactPathSchema.optional() }).optional(),
  baselineVersion: z.number().int().optional(),
});
const TOP_REGIONS = 3;
const PROGRESS_EVERY = 100;

const fail = (kind: RediffError["kind"], text: string) => Result.fail<RediffError>({ kind, text });

export async function rediff(deps: RediffDeps, args: RediffArgs): Promise<Result.Result<RediffReport, RediffError>> {
  const snap = await deps.db.collection("runs").doc(args.runId).get();
  if (!snap.exists) return fail("failed", `run ${args.runId} がありません`);
  const parsed = runSchema.safeParse(snap.data());
  if (!parsed.success) return fail("failed", `runs/${args.runId} を読めません: ${z.prettifyError(parsed.error)}`);
  const run = parsed.data;
  if (args.siteId !== undefined && !run.siteIds.includes(args.siteId)) return fail("failed", `--site ${args.siteId} はこの run にありません（${run.siteIds.join("、")}）`);

  // 画像を読む前に、全サイトの閾値を確かめる
  const plans: { siteId: string; configured: Threshold; used: Threshold }[] = [];
  for (const siteId of args.siteId === undefined ? run.siteIds : [args.siteId]) {
    const holder = z.object({ threshold: z.unknown() }).safeParse(run.configSnapshot[siteId]);
    const raw = holder.success ? holder.data.threshold : undefined;
    // 本システムが書く configSnapshot には必ずある欄なので、欠けは崩れとして止める（thresholdSchema の prefault に既定値で埋めさせない）
    if (raw === undefined) return fail("failed", `runs/${args.runId} の configSnapshot.${siteId}.threshold がありません`);
    const configured = thresholdSchema.safeParse(raw);
    if (!configured.success) return fail("failed", `runs/${args.runId} の configSnapshot.${siteId}.threshold を読めません: ${z.prettifyError(configured.error)}`);
    const used = thresholdSchema.safeParse({ ...configured.data, ...args.overrides });
    if (!used.success) return fail("usage", `閾値が設定の範囲を外れています: ${z.prettifyError(used.error)}`);
    plans.push({ siteId, configured: configured.data, used: used.data });
  }

  let compared = 0;
  const tick = () => {
    compared++;
    if (compared % PROGRESS_EVERY === 0) deps.progress(`${compared} 件を比べ直しました`);
  };
  const sites: SiteReport[] = [];
  for (const p of plans) {
    const head = { siteId: p.siteId, configured: p.configured, used: p.used };
    // 取り込みを終えていないシャードの results は、途中までのものが残りうる。画面と集計が数えないので、比べ直しも数えない
    const shard = shardDocSchema.safeParse((await deps.db.collection("runs").doc(args.runId).collection("shards").doc(shardId(p.siteId, run.env)).get()).data());
    if (!shard.success || !countable(shard.data)) {
      const state = shard.success ? `status=${shard.data.status ?? "なし"} ingest=${shard.data.ingest ?? "なし"}` : "記録が無いか読めない";
      sites.push({ ...head, uncounted: state, flips: [], same: 0, skipped: {} });
      continue;
    }
    sites.push({ ...head, ...(await rediffSite(deps, args.runId, run, p.siteId, p.used, tick)) });
  }
  return Result.succeed({ project: args.project, runId: args.runId, kind: run.kind, env: run.env, state: run.state, imageDigest: run.imageDigest, sites });
}

type Source = ImageAt & Readonly<{ missing: SkipReason }>;
type Pair = Readonly<{ was: Verdict; shot: Source; base: Source }>;

async function rediffSite(
  deps: RediffDeps, runId: string, run: RunView, siteId: string, threshold: Threshold, tick: () => void,
): Promise<Pick<SiteReport, "flips" | "same" | "skipped">> {
  // 件数と判定の変わったページを可変の入れ物に足していくのは、1 ページずつ画像を読んで手放す順を 1 つのループで読めるようにするため
  // （docs/development.md「規範から外すとき」）
  const flips: Flip[] = [];
  let same = 0;
  const skipped: Partial<Record<SkipReason, number>> = {};
  const skip = (r: SkipReason) => void (skipped[r] = (skipped[r] ?? 0) + 1);
  const isAfter = run.kind === "release-after" || run.kind === "update-after";
  const snap = await deps.db.collection("runs").doc(runId).collection("results").where("siteId", "==", siteId).select("url", "status", "images", "baselineVersion").get();
  deps.progress(`サイト ${siteId}: results ${snap.size} 件を読みました`);
  for (const d of snap.docs) {
    const status: unknown = d.get("status");
    if (status !== "changed" && status !== "unchanged") continue;
    const parsed = resultSchema.safeParse(d.data());
    const axis = parseBaselineId(d.id, siteId, run.env);
    if (!parsed.success || axis === undefined) {
      skip("malformed");
      continue;
    }
    const r = parsed.data;
    const images = r.images ?? {};
    let pair: Pair | SkipReason;
    if (status === "changed") {
      pair = images.shot === undefined || images.base === undefined ? "malformed"
        : { was: "changed", shot: { bucket: "artifacts", path: images.shot, missing: "artifact_missing" }, base: { bucket: "artifacts", path: images.base, missing: "artifact_missing" } };
    } else if (isAfter) {
      pair = "after_unchanged";
    } else if (images.shot === undefined) {
      pair = "no_shot";
    } else if (r.baselineVersion === undefined) {
      pair = "malformed";
    } else {
      const base = baselineObjectPath({ siteId, env: run.env, ...axis }, r.baselineVersion);
      pair = { was: "unchanged", shot: { bucket: "artifacts", path: images.shot, missing: "artifact_missing" }, base: { bucket: "baselines", path: base, missing: "baseline_missing" } };
    }
    if (typeof pair === "string") {
      skip(pair);
      continue;
    }
    // 1 ページずつ読んで手放す。並べて読まないのは、40MP の画像を何枚も同時にデコードしてメモリを尽きさせないため
    const base = await load(deps, pair.base, axis.viewport);
    if (typeof base === "string") {
      skip(base);
      continue;
    }
    const shot = await load(deps, pair.shot, axis.viewport);
    if (typeof shot === "string") {
      skip(shot);
      continue;
    }
    // 数えるのはデコードの失敗だけにする。compare の例外（コードの不具合）まで「読めない画像」に数えると、全体を止めるべき失敗が件数に埋もれる
    let decoded: readonly [Image, Image];
    try {
      decoded = [decodePng(base), decodePng(shot)];
    } catch (e) {
      // メモリの確保の失敗（code の無い RangeError）も同じ理由で止める。Buffer の範囲外の読み取り（code を持つ RangeError）は壊れた PNG として数える
      if (e instanceof RangeError && !("code" in e)) throw e;
      skip("unreadable_image");
      continue;
    }
    const now = compare(decoded[0], decoded[1], threshold);
    tick();
    const verdict: Verdict = now.changed ? "changed" : "unchanged";
    if (verdict === pair.was) {
      same++;
      continue;
    }
    flips.push({ resultId: d.id, url: r.url, role: axis.role, viewport: axis.viewport, was: pair.was, now: verdict, regionCount: now.regions.length, topRegions: now.regions.slice(0, TOP_REGIONS),
      base: { bucket: pair.base.bucket, path: pair.base.path }, shot: { bucket: pair.shot.bucket, path: pair.shot.path },
    });
  }
  return { flips, same, skipped };
}

/** 取り込みの比較元と同じく、高さは設定で絞らずに、幅と画素数の上限だけで確かめる */
async function load(deps: RediffDeps, src: Source, viewport: Viewport): Promise<Buffer | SkipReason> {
  const got = await deps[src.bucket].read(src.path, IMAGE_MAX_BYTES);
  if (got.kind === "not_found") return src.missing;
  if (got.kind === "too_large") return "unreadable_image";
  return decodable(got.bytes, (size) => fitsImageLimits(size, viewport, Number.POSITIVE_INFINITY)) ? got.bytes : "unreadable_image";
}

// ---- 出力 ----

const box = (r: Region): string => `${r.w}x${r.h}+${r.x}+${r.y}`;
/** バケット名は main.ts の gcpClients と同じ `<プロジェクト ID>-<用途>` */
export const bucketName = (project: string, purpose: BlobPurpose): string => `${project}-${purpose}`;
const gsUri = (project: string, at: ImageAt): string => `gs://${bucketName(project, at.bucket)}/${at.path}`;

export function formatReport(r: RediffReport): string {
  const lines = [`run ${r.runId}（${r.kind}・${r.env}・${r.state}）  取り込んだイメージ ${r.imageDigest}`];
  for (const s of r.sites) {
    const t = SHOWN_KEYS.map((k) => `${k}=${s.used[k]}${s.used[k] === s.configured[k] ? "" : `（設定 ${s.configured[k]}）`}`).join(" ");
    lines.push(`サイト ${s.siteId}: ${t}`);
    if (s.uncounted !== undefined) {
      lines.push(`  画面と集計が数えないシャード（${s.uncounted}）なので、比べ直していません`);
      continue;
    }
    for (const f of s.flips) {
      lines.push(`  ${f.was} → ${f.now}  ${f.url}  ${f.role} ${f.viewport}  /runs/${r.runId}/results/${encodeURIComponent(f.resultId)}`);
      // 結果画面は「異常なし」だったページに比較元を出さないので、見比べるための画像の場所を添える
      if (f.now === "changed") lines.push(`      領域 ${f.regionCount} 件: ${f.topRegions.map(box).join(", ")}`, `      比較元 ${gsUri(r.project, f.base)}`, `      今回   ${gsUri(r.project, f.shot)}`);
    }
    const toUnchanged = s.flips.filter((f) => f.now === "unchanged").length;
    const toChanged = s.flips.length - toUnchanged;
    lines.push(`  比べ直した ${s.flips.length + s.same} 件: changed → unchanged ${toUnchanged} 件、unchanged → changed ${toChanged} 件、変わらない ${s.same} 件`);
    const skips = SKIP_REASONS.flatMap(([k, label]) => {
      const c = s.skipped[k];
      return c === undefined ? [] : [{ label, c }];
    });
    if (skips.length > 0) {
      lines.push(`  比べ直せなかった ${skips.reduce((n, x) => n + x.c, 0)} 件: ${skips.map((x) => `${x.label} ${x.c} 件`).join("、")}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

// ---- 入口（pnpm vg rediff） ----

export type MadeDeps = RediffDeps & Readonly<{ close: () => Promise<void> }>;
type Io = Readonly<{ out: (text: string) => void; err: (text: string) => void }>;

/** 認証は手元の ADC */
function realDeps(project: string): MadeDeps {
  // ADC や手元のシェルのクォータプロジェクト（無関係なプロジェクトが入りうる）ではなく、常に本システムのプロジェクトに付ける。
  // set-quota-project で ADC を書き換えないのは、ADC を共有するほかの道具の要求まで付け替わるため
  process.env["GOOGLE_CLOUD_QUOTA_PROJECT"] = project;
  const db = new Firestore({ projectId: project });
  const storage = new Storage({ projectId: project });
  const { artifacts, baselines } = gcsBlobStores((purpose) => storage.bucket(bucketName(project, purpose)));
  return {
    db,
    artifacts,
    baselines,
    progress: (line) => process.stderr.write(`${line}\n`),
    close: () => db.terminate(),
  };
}

const stdio: Io = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) };

/** 終了コード: 0 は比べ直し終えた（判定が変わったかによらない）、1 は止まった、2 は使い方の誤り */
export async function rediffCommand(argv: readonly string[], makeDeps: (project: string) => MadeDeps = realDeps, io: Io = stdio): Promise<number> {
  const args = parseRediffArgs(argv);
  if (Result.isFailure(args)) {
    io.err(`${args.error}\n${REDIFF_USAGE}\n`);
    return 2;
  }
  const deps = makeDeps(args.value.project);
  try {
    const report = await rediff(deps, args.value);
    if (Result.isFailure(report)) {
      io.err(report.error.kind === "usage" ? `${report.error.text}\n${REDIFF_USAGE}\n` : `止まりました: ${report.error.text}\n`);
      return report.error.kind === "usage" ? 2 : 1;
    }
    io.out(formatReport(report.value));
    return 0;
  } catch (e) {
    io.err(`止まりました: ${messageOf(e)}\n`);
    return 1;
  } finally {
    await deps.close().catch((e: unknown) => io.err(`Firestore の接続を閉じられません: ${messageOf(e)}\n`));
  }
}
