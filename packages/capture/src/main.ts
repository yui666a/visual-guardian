import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { Firestore, Timestamp } from "@google-cloud/firestore";
import { Storage } from "@google-cloud/storage";
import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { ExecutionsClient } from "@google-cloud/workflows";
import { Result } from "@praha/byethrow";
import { GoogleAuth } from "google-auth-library";
import type { Browser } from "playwright";
import { z } from "zod";
import { readRequired, type BlobPurpose, type BlobStore, type BlobStores } from "@vg/shared/blob";
import { GCS_PUT_LIMIT_MS, GCS_REQUEST_TIMEOUT_MS, gcsBlobStores } from "@vg/shared/blob-gcs";
import { envSchema, idSchema, siteSchema, type SitesBundle } from "@vg/shared/config";
import { resendAuditLogs } from "@vg/shared/approvals";
import { bypassMessage, resendBypassPosts } from "@vg/shared/deployments";
import { decodePng } from "@vg/shared/diff";
import { IMAGE_MAX_BYTES } from "@vg/shared/manifest";
import { runKindSchema } from "@vg/shared/capture-input";
import { taskIdentity } from "@vg/shared/runtime-env";
import { notifierFromEnv, type Log, type Notifier, type PostMeta } from "@vg/shared/notifier";
import { deployedSinceBefore } from "@vg/shared/release";
import { captureConfigPath, CONFIG_ACTIVE_PATH, CONFIG_MAX_BYTES, configGenerationPath, DEPLOY_LOCK_PATH, shardId, type RejectReason, type RunKind, type RunState } from "@vg/shared/models";
import {
  GCP_REGION, RUN_WORKFLOW, cleanupActiveRuns, cleanupRun, cloudRunJobsApi, finalizeRun, googleAuthRequest, markNotified, missingDailySites, prepareRun, repeatedFailures,
  readLatestDeployment, resendNotifications, runDocSchema, unlockSites, workflowsApi, type CleanupOutcome, type Deps, type PrepareRequest, type RunDoc,
} from "@vg/shared/store";
import { launch } from "./browser.ts";
import { waitForEgress } from "./egress.ts";
import { runIngest, type IngestDeps } from "./ingest.ts";
import {
  anyNotify, audienceOf, checkUnconfirmedMessage, notifyImages, overdueMessage, rejectedMessage, resultUrl, runNotifies, shardViewSchema, stoppedMessage, summaryMessage, summaryViewSchema,
  versionChangedMessage, webOrigin, type ChangeView, type ReleaseBeforeView, type RunView, type ShardView,
} from "./notify.ts";
import { ID, runCaptureJob, taskDeadline, type JobLog } from "./shoot.ts";
import { blobSink, localSink, type Sink } from "./sink.ts";
import { fileSource, secretManagerSource, type SecretSource } from "./secrets.ts";

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** 2 行目からを捨てるのは、Playwright の例外の文の Call log に、入力した値と送ったヘッダーが載るため（spec §6） */
export const firstLine = (e: unknown): string => messageOf(e).split("\n")[0] ?? "";

// ---- 引数（infra/workflows/vg-run.yaml が渡す形。書式は Workflows の入力検証が見るので、ここでは繰り返さない） ----

export type ModeArgs = Readonly<
  | { mode: "prepare"; req: PrepareRequest }
  | { mode: "finalize"; runId: string; execId: string }
  | { mode: "check-daily"; execId: string }
  | { mode: "unlock"; execId: string; target: Readonly<{ kind: "run"; runId: string } | { kind: "sites"; siteIds: readonly string[]; env: z.output<typeof envSchema> }>; assumeNotFoundEnded: boolean }
  | { mode: "cleanup"; runId: string; execId: string; steps: "cancel" | "dedupe"; sites?: readonly string[] }
>;

const FLAG = "assume-not-found-ended";
const OPTIONS = {
  "check-daily": { required: ["exec"], optional: [] },
  unlock: { required: ["exec"], optional: ["run", "sites", "env", FLAG] },
  cleanup: { required: ["run", "exec", "steps"], optional: ["sites"] },
} as const;

function parseOptions(mode: keyof typeof OPTIONS, args: readonly string[]): Result.Result<ReadonlyMap<string, string | true>, string> {
  const spec = OPTIONS[mode];
  const known: readonly string[] = [...spec.required, ...spec.optional];
  const values = new Map<string, string | true>();
  for (const arg of args) {
    const m = /^--([a-z-]+)(?:=(.*))?$/s.exec(arg);
    const [, name, value] = m ?? [];
    if (name === undefined || !known.includes(name)) return Result.fail(`知らない引数です: ${arg}`);
    if (values.has(name)) return Result.fail(`--${name} が 2 回あります`);
    if ((name === FLAG) !== (value === undefined)) return Result.fail(name === FLAG ? `--${FLAG} は値を取りません` : `--${name}=<値> の形で書いてください`);
    if (value === "") return Result.fail(`--${name} の値が空です`);
    values.set(name, value ?? true);
  }
  const missing = spec.required.filter((n) => !values.has(n));
  return missing.length > 0 ? Result.fail(`必須の引数がありません: ${missing.map((n) => `--${n}`).join(" ")}`) : Result.succeed(values);
}

const str = (o: ReadonlyMap<string, string | true>, name: string): string | undefined => {
  const v = o.get(name);
  return typeof v === "string" ? v : undefined;
};
const sitesOf = (v: string): readonly string[] | undefined => {
  const sites = v.split(",");
  return sites.some((s) => s === "") ? undefined : sites;
};
const blankToUndefined = (v: string): string | undefined => (v === "_" ? undefined : v);

export function parseModeArgs(mode: string, args: readonly string[]): Result.Result<ModeArgs, string> {
  switch (mode) {
    case "prepare": {
      if (args.length !== 9) return Result.fail(`prepare の引数は 9 個です（${args.length} 個）`);
      const [kind = "", runId = "", siteId = "", env = "", execId = "", triggeredBy = "", releaseId = "", beforeRunId = "", acceptShrink = ""] = args;
      const k = runKindSchema.safeParse(kind);
      const e = envSchema.safeParse(env);
      if (!k.success) return Result.fail(`知らない種類です: ${kind}`);
      if (!e.success) return Result.fail(`知らない環境です: ${env}`);
      if (acceptShrink !== "true" && acceptShrink !== "false") return Result.fail(`acceptShrink は true か false です: ${acceptShrink}`);
      const site = blankToUndefined(siteId);
      const release = blankToUndefined(releaseId);
      const before = blankToUndefined(beforeRunId);
      return Result.succeed({
        mode,
        req: {
          kind: k.data, runId, env: e.data, execId, triggeredBy,
          ...(site === undefined ? {} : { siteId: site }),
          ...(acceptShrink === "true" ? { acceptShrink: true } : {}),
          ...(release === undefined ? {} : { releaseId: release }),
          ...(before === undefined ? {} : { beforeRunId: before }),
        },
      });
    }
    case "finalize": {
      if (args.length !== 2) return Result.fail(`finalize の引数は 2 個です（${args.length} 個）`);
      const [runId = "", execId = ""] = args;
      return Result.succeed({ mode, runId, execId });
    }
    case "check-daily":
      return Result.pipe(parseOptions(mode, args), Result.map((o): ModeArgs => ({ mode, execId: str(o, "exec") ?? "" })));
    case "unlock":
      return Result.pipe(parseOptions(mode, args), Result.andThen((o): Result.Result<ModeArgs, string> => {
        const runId = str(o, "run");
        const sites = str(o, "sites");
        const env = str(o, "env");
        const base = { mode, execId: str(o, "exec") ?? "", assumeNotFoundEnded: o.has(FLAG) } as const;
        if ((runId === undefined) === (sites === undefined)) return Result.fail("--run か --sites のどちらか一方を指定してください");
        if (runId !== undefined) return env === undefined ? Result.succeed({ ...base, target: { kind: "run", runId } }) : Result.fail("--run と --env は一緒に使えません");
        const siteIds = sitesOf(sites ?? "");
        const e = envSchema.safeParse(env);
        if (siteIds === undefined) return Result.fail("--sites に空の要素があります");
        return e.success ? Result.succeed({ ...base, target: { kind: "sites", siteIds, env: e.data } }) : Result.fail("--sites には --env=<stg か prod> が要ります");
      }));
    case "cleanup":
      return Result.pipe(parseOptions(mode, args), Result.andThen((o): Result.Result<ModeArgs, string> => {
        const steps = str(o, "steps");
        const sites = str(o, "sites");
        const siteIds = sites === undefined ? undefined : sitesOf(sites);
        if (steps !== "cancel" && steps !== "dedupe") return Result.fail(`--steps は cancel か dedupe です: ${steps}`);
        if (sites !== undefined && siteIds === undefined) return Result.fail("--sites に空の要素があります");
        return Result.succeed({ mode, runId: str(o, "run") ?? "", execId: str(o, "exec") ?? "", steps, ...(siteIds === undefined ? {} : { sites: siteIds }) });
      }));
    default:
      return Result.fail(`知らないモードです: ${mode}`);
  }
}

// ---- モード ----

export type ModeContext = Omit<Deps, "warn"> &
  Readonly<{
    log: Log;
    /** 設定の世代の中身（JSON を読んだだけのもの）。runMode が bundleSchema で検証する */
    loadBundle: () => Promise<unknown>;
    notifier: Notifier;
    /** 通知に添付する画像（results の images.notify）を読む artifacts バケット */
    artifacts: Pick<BlobStore, "read">;
    /** 結果画面の origin（VG_WEB_URL）。無ければ集計の投稿にリンクを付けない */
    webOrigin: string | undefined;
    /** VG_IMAGE_DIGEST。prepare が run に記録する */
    imageDigest: string | undefined;
  }>;

// ロックを外した後も撮影ジョブが本番を撮り続けうる警告。計画 4 章のログ一致のアラートに無いので、check-daily と unlock は 1 で終えて Workflows の失敗として届ける
const ORPHAN_EVENTS: ReadonlySet<string> = new Set(["orphan_capture_cancel_failed", "orphan_capture_check_failed"]);

// 送り直しの失敗は投稿の外で記録するので、ログの post と投稿の meta.event を食い違わせないよう定数にする
const SUMMARY = "summary" satisfies PostMeta["event"];
const BYPASS = "bypass" satisfies PostMeta["event"];

const deployLockViewSchema = z.object({ holder: z.string(), acquiredAt: z.instanceof(Timestamp) });
// results の可変の欄は contract が決めるので、通知に使う欄だけを読む
const resultChangeSchema = z.object({
  siteId: z.string(),
  env: envSchema,
  carriedFrom: z.string().optional(),
  firstSeenAt: z.instanceof(Timestamp),
  images: z.object({ notify: z.string().optional() }).optional(),
});
const NOTIFY_IMAGES_MAX = 3;
// 候補を全て試さないのは、画像が消えていると変化の数だけ GCS を順に呼び、集計の投稿を遅らせるため
const NOTIFY_IMAGE_TRIES_MAX = 10;

const bundleSchema = z.object({ sites: z.array(siteSchema), mattermostUsers: z.record(z.string(), z.string()) });
export const parseBundle = (raw: unknown): SitesBundle => bundleSchema.parse(raw);

export async function runMode(ctx: ModeContext, args: ModeArgs): Promise<number> {
  let orphan = false;
  const warn: Deps["warn"] = (event, fields) => {
    if (ORPHAN_EVENTS.has(event)) orphan = true;
    ctx.log(event, { severity: ORPHAN_EVENTS.has(event) ? "ERROR" : "WARNING", ...fields });
  };
  const deps: Deps = { ...ctx, warn };
  const { db, log, notifier } = ctx;
  const loadBundle = async () => parseBundle(await ctx.loadBundle());

  // 失敗で終了コードを変えないのは、送り直さない投稿（§5.7。拒否は画面にも出る）で、ロックを外し終えたモードを処理の誤りに見せないため
  const send = async (meta: PostMeta, f: (meta: PostMeta) => Promise<void>): Promise<void> => {
    // Promise.resolve().then で包むのは、文の組み立ての例外も投稿の失敗として記録するため
    await Promise.resolve(meta).then(f).catch((e: unknown) => log("notify_post_failed", { severity: "ERROR", post: meta.event, runId: meta.runId, error: messageOf(e) }));
  };
  const linkOf = (runId: string): Pick<PostMeta, "url"> => (ctx.webOrigin === undefined ? {} : { url: resultUrl(ctx.webOrigin, runId) });
  const readRun = async (runId: string): Promise<RunDoc | undefined> => {
    const snap = await db.collection("runs").doc(runId).get();
    return snap.exists ? runDocSchema.parse(snap.data()) : undefined;
  };
  const viewOf = (run: RunDoc): RunView => ({ kind: run.kind, env: run.env, siteIds: run.siteIds, configSnapshot: run.configSnapshot, ...(run.ingestShards === undefined ? {} : { ingestShards: run.ingestShards }) });
  const readShards = async (runId: string, ids: readonly string[]): Promise<Readonly<Record<string, ShardView | undefined>>> => {
    const snaps = await Promise.all(ids.map((id) => db.collection("runs").doc(runId).collection("shards").doc(id).get()));
    return Object.fromEntries(snaps.map((s, i) => [ids[i], s.exists ? shardViewSchema.parse(s.data()) : undefined]));
  };

  // 付記を読めないことで拒否の投稿そのものを落とさないよう、読み取りの失敗は付記なし（版は「読めない値」）にする
  const postRejection = async (runId: string, kind: RunKind, reason: RejectReason, triggeredBy: string, siteNotify: boolean, run?: RunDoc): Promise<void> => {
    const [only] = run?.shards ?? [];
    const observedVersion =
      reason === "version_mismatch" && only !== undefined
        ? await db.collection("runs").doc(runId).collection("shards").doc(only).get().then((d) => shardViewSchema.safeParse(d.data()).data?.observedVersion, () => undefined)
        : undefined;
    const lock = reason === "deploying" ? await db.doc(DEPLOY_LOCK_PATH).get().then((d) => deployLockViewSchema.safeParse(d.data()), () => undefined) : undefined;
    const failedCondition = reason === "no_valid_before" ? (run ?? (await readRun(runId).catch(() => undefined)))?.failedCondition : undefined;
    const message = () => rejectedMessage(notifier.escape, {
      runId, kind, reason,
      ...(failedCondition === undefined ? {} : { failedCondition }),
      ...(observedVersion === undefined ? {} : { observedVersion }),
      ...(lock?.success === true ? { deployLock: { holder: lock.data.holder, acquiredAt: lock.data.acquiredAt.toDate() } } : {}),
    });
    await send({ event: "rejected", runId }, (meta) => notifier.postTo(triggeredBy, message(), meta, siteNotify));
  };

  /**
   * 後始末で run を終わりの状態にした（transitioned）側だけが、後始末が書いた state で呼ぶ。transitioned は 1 回しか真にならず後から出し直せないので、
   * run を読めないときも run_failed（理由は読めないので runId だけ）を出し、例外にせず finished_post_failed を出して false を返し、残りの run の投稿を止めない
   */
  const postFinished = async (runId: string, state: RunState): Promise<boolean> => {
    const run = await readRun(runId).catch((e: unknown) => {
      if (state === "failed") log("run_failed", { severity: "ERROR", runId });
      log("finished_post_failed", { severity: "ERROR", runId, error: messageOf(e) });
      return null;
    });
    if (run === null) return false;
    if (state === "failed") log("run_failed", { severity: "ERROR", runId, failReason: run?.failReason });
    if (run?.state === "failed") {
      const message = () => stoppedMessage(notifier.escape, runId, viewOf(run));
      await send({ event: "stopped", runId }, (meta) => (run.kind === "daily" ? notifier.postChannel(message(), meta) : notifier.postTo(run.triggeredBy, message(), meta, runNotifies(run))));
    } else if (run?.state === "rejected" && run.rejectReason !== undefined) {
      await postRejection(runId, run.kind, run.rejectReason, run.triggeredBy, runNotifies(run), run);
    }
    return true;
  };
  /** 後始末がこの呼び出しで run を終わりの状態にしたなら、その state */
  const finishedBy = (o: CleanupOutcome | { kind: string }): RunState | undefined =>
    o.kind === "done" && "transitioned" in o && "state" in o && o.transitioned ? o.state : undefined;

  /** status: changed の results の、通知に使う欄。形の崩れた文書は飛ばす（1 件で集計の投稿を落とさないため） */
  const readChanges = async (runId: string): Promise<readonly ChangeView[]> => {
    const snap = await db.collection("runs").doc(runId).collection("results").where("status", "==", "changed").select("siteId", "env", "carriedFrom", "firstSeenAt", "images.notify").get();
    return snap.docs.flatMap((d) => {
      const r = resultChangeSchema.safeParse(d.data());
      if (!r.success) return [];
      const { siteId, env, carriedFrom, firstSeenAt, images } = r.data;
      return [{ id: d.id, siteId, env, firstSeenAt: firstSeenAt.toDate(), ...(carriedFrom === undefined ? {} : { carriedFrom }), ...(images?.notify === undefined ? {} : { notifyImage: images.notify }) }];
    });
  };
  /** 候補を順に読み、見つかったものを NOTIFY_IMAGES_MAX 枚まで返す。GCS の例外なら画像を全てやめる（テキストだけで投稿する） */
  const readNotifyImages = async (candidates: readonly string[]): Promise<readonly Uint8Array[]> => {
    const paths = candidates.slice(0, NOTIFY_IMAGE_TRIES_MAX);
    const images: Uint8Array[] = [];
    // map で全てを読まないのは、無い画像を飛ばして次で埋めつつ、3 枚見つかった所で読むのをやめるため
    try {
      for (const path of paths) {
        if (images.length >= NOTIFY_IMAGES_MAX) break;
        const got = await ctx.artifacts.read(path, IMAGE_MAX_BYTES);
        if (got.kind === "found") images.push(got.bytes);
      }
    } catch {
      log("image_upload_failed", { severity: "WARNING", reason: "artifacts_read_failed", count: Math.min(paths.length, NOTIFY_IMAGES_MAX) });
      return [];
    }
    if (paths.length > 0 && images.length === 0) log("image_upload_failed", { severity: "WARNING", reason: "no_image_found", count: Math.min(paths.length, NOTIFY_IMAGES_MAX) });
    return images;
  };

  /**
   * 「前」の版と、最新の本番デプロイの記録と比べた結果（§5.1）。版は finalize が run に写すので、集計の前に読んだ run には無い。
   * 版か記録を読めなければ unreadable（版の無い「前」で deployedSinceBefore を呼ぶと、記録の版が同じでも真になるため）
   */
  const releaseBeforeView = async (runId: string, run: RunDoc): Promise<ReleaseBeforeView> => {
    const [siteId] = run.siteIds;
    const version = run.stgVersionBefore;
    if (siteId === undefined || version === undefined) return { pairing: "unreadable" };
    const latest = await readLatestDeployment(db, undefined, siteId).then(
      (l) => ({ l }),
      (e: unknown) => {
        log("latest_deployment_unreadable", { severity: "WARNING", runId, siteId, error: messageOf(e) });
        return undefined;
      },
    );
    if (latest === undefined) return { stgVersionBefore: version, pairing: "unreadable" };
    return { stgVersionBefore: version, pairing: deployedSinceBefore({ startedAt: run.startedAt, stgVersionBefore: version }, latest.l) ? "deployed_since_before" : "ok" };
  };

  /** 集計の投稿。届かなければ例外（呼び出し側が送り直しを決める） */
  const sendSummary = async (runId: string, run: RunDoc): Promise<void> => {
    const audience = audienceOf(run.kind);
    // 読み取りの誤りに印を付けるのは、送り直しの記録では投稿の失敗と同じ notify_post_failed になり、通知先を疑わせないため
    const read = await (async () => {
      const summary = summaryViewSchema.parse((await db.collection("runSummaries").doc(runId).get()).data());
      // 持ち越しと通知の画像は ingest が毎日の見守りにしか作らないので、ほかの種類では読み取りの失敗で完了の投稿を遅らせないよう読まない
      // 読み直しの失敗で例外にしないのは、有効期限と組にできるかが出ないだけで、完了の投稿そのものを遅らせないため
      const reread = run.completedAt === undefined && audienceOf(run.kind) === "person"
        ? await readRun(runId).catch((e: unknown) => {
            log("run_reread_failed", { severity: "WARNING", runId, error: messageOf(e) });
            return undefined;
          })
        : undefined;
      const completedAt = run.completedAt ?? reread?.completedAt;
      const releaseBefore = run.kind === "release-before" ? await releaseBeforeView(runId, reread ?? run) : undefined;
      return { summary, completedAt, releaseBefore, shards: await readShards(runId, run.shards), changes: run.kind === "daily" ? await readChanges(runId) : [] };
    })().catch((e: unknown) => {
      throw new Error(`集計の文書を読めません: ${messageOf(e)}`);
    });
    const counted = { run: viewOf(run), shards: read.shards, audience, changes: read.changes };
    const message = summaryMessage({
      escape: notifier.escape, runId, ...counted, summary: read.summary, startedAt: run.startedAt.toDate(), ...(read.completedAt === undefined ? {} : { completedAt: read.completedAt.toDate() }), webOrigin: ctx.webOrigin,
      ...(read.releaseBefore === undefined ? {} : { releaseBefore: read.releaseBefore }),
    });
    if (message === undefined) return;
    if (ctx.webOrigin === undefined) log("web_url_unset", { severity: "WARNING", runId });
    const meta: PostMeta = { event: SUMMARY, runId, ...linkOf(runId) };
    await (audience === "channel" ? notifier.postChannel(message, meta, await readNotifyImages(notifyImages(counted))) : notifier.postTo(run.triggeredBy, message, meta, runNotifies(run)));
  };

  try {
    switch (args.mode) {
      case "prepare": {
        const { req } = args;
        if (ctx.imageDigest === undefined) throw new Error("VG_IMAGE_DIGEST がありません");
        const bundle = await loadBundle();
        const result = await prepareRun(deps, req, bundle, ctx.imageDigest);
        log("prepare", { runId: result.runId, outcome: result.outcome, state: result.state, rejectReason: result.rejectReason });
        const rejected = result.outcome === "rejected" || (result.outcome === "created" && result.state === "rejected");
        if (rejected && result.rejectReason === "lock_check_failed") log("lock_check_failed", { severity: "ERROR", runId: req.runId });
        if (rejected && result.rejectReason !== undefined) {
          // 拒否の理由で決めないのは、通知を切ったサイトでも、環境や種類が合わないときは設定に無いサイトと同じ理由になるため
          const targets = bundle.sites.filter((s) => (req.siteId === undefined ? s.environments[req.env] !== undefined : s.id === req.siteId));
          await postRejection(req.runId, req.kind, result.rejectReason, req.triggeredBy, anyNotify(targets));
        }
        // 古い run の投稿に失敗しても 1 にしないのは、Workflows が新しい run を例外の経路で failed にしてしまうため（finished_post_failed は出る）
        for (const owner of result.releasedOwners) {
          const state = finishedBy(owner.outcome);
          if (state !== undefined) await postFinished(owner.runId, state);
        }
        return 0;
      }
      case "finalize": {
        const { runId } = args;
        // 集計の前に読むのは、集計で run を片付けた後の読み取りの失敗で例外の経路に回り、拒否の投稿を落とさないため（使う欄は run の作成の後に変わらない）
        const run = await readRun(runId);
        const out = await finalizeRun(deps, runId, args.execId);
        if (out.kind === "discarded") {
          log("finalize_discarded", { runId, state: out.state });
          return 0;
        }
        if (run === undefined) throw new Error(`runs/${runId} がありません`);
        if (out.kind === "rejected") {
          await postRejection(runId, run.kind, out.rejectReason, run.triggeredBy, runNotifies(run), run);
          return 0;
        }
        for (const shard of out.shardFailed) log("shard_failed", { severity: "ERROR", runId, shard });
        for (const shard of out.lockCheckFailed) log("lock_check_failed", { severity: "ERROR", runId, shard });
        if (out.versionChanged.length > 0 && audienceOf(run.kind) === "channel") {
          const sites = run.siteIds.filter((s) => out.versionChanged.includes(shardId(s, run.env)));
          // 版を読めないことで案内を落とさない（版は「読めない値」と出す）
          const [first] = out.versionChanged;
          const versionAtClose = first === undefined ? undefined : await readShards(runId, [first]).then(
            (s) => s[first]?.versionAtClose,
            (e: unknown) => {
              log("shard_unreadable", { severity: "WARNING", runId, shard: first, error: messageOf(e) });
              return undefined;
            },
          );
          const at = {
            ...(run.releaseId === undefined ? {} : { releaseId: run.releaseId }),
            ...(versionAtClose === undefined ? {} : { versionAtClose }),
            ...(ctx.webOrigin === undefined ? {} : { webOrigin: ctx.webOrigin }),
          };
          await send({ event: "version_changed", runId, ...linkOf(runId) }, (meta) => notifier.postTo(run.triggeredBy, versionChangedMessage(notifier.escape, runId, viewOf(run), sites, at), meta, runNotifies(run)));
        }
        const sent = await sendSummary(runId, run).then(
          () => true,
          (e: unknown) => {
            log("notify_post_failed", { severity: "ERROR", post: SUMMARY, runId, error: messageOf(e) });
            return false;
          },
        );
        if (sent) await markNotified(deps, runId);
        return 0;
      }
      case "check-daily":
        return await checkDaily(args.execId);
      case "unlock":
        return await unlock(args);
      case "cleanup": {
        const out = await cleanupRun(deps, { runId: args.runId, execId: args.execId, steps: args.steps, ...(args.sites === undefined ? {} : { sites: args.sites }) });
        log("cleanup", { runId: args.runId, steps: args.steps, outcome: out.kind });
        return 0;
      }
    }
  } catch (e) {
    log("mode_failed", { severity: "ERROR", mode: args.mode, error: messageOf(e) });
    return 1;
  }

  async function checkDaily(execId: string): Promise<number> {
    let failed = false;
    const step = async (n: number, f: () => Promise<boolean>): Promise<void> => {
      const ok = await f().catch((e: unknown) => {
        log("check_daily_step_failed", { severity: "ERROR", step: n, error: messageOf(e) });
        return undefined;
      });
      if (ok === false) log("check_daily_step_failed", { severity: "ERROR", step: n });
      if (ok !== true) failed = true;
    };

    await step(1, async () => {
      let ok = true;
      for (const r of await cleanupActiveRuns(deps, execId)) {
        if ("error" in r) {
          log("cleanup_failed", { severity: "ERROR", runId: r.runId, error: r.error });
          ok = false;
          continue;
        }
        if (r.outcome.kind === "unknown") log("lock_check_failed", { severity: "ERROR", runId: r.runId, reason: r.outcome.reason });
        const finished = finishedBy(r.outcome);
        if (finished !== undefined && !(await postFinished(r.runId, finished))) ok = false;
      }
      return ok;
    });
    await step(2, async () => {
      let ok = true;
      for (const r of await resendNotifications(deps, sendSummary)) {
        if (r.result === "failed" || r.result === "gave_up") log("notify_post_failed", { severity: "ERROR", post: SUMMARY, runId: r.runId, result: r.result, error: r.error });
        if (r.result === "error") {
          log("notify_resend_error", { severity: "ERROR", runId: r.runId, error: r.error });
          ok = false;
        }
      }
      return ok;
    });
    // 集計の通知と別の step にするのは、片方の問い合わせの例外でもう片方の送り直しを止めないため
    await step(2, async () => {
      const names = await loadBundle().then(
        (b) => new Map(b.sites.map((s) => [s.id, s.name])),
        () => new Map<string, string>(),
      );
      let ok = true;
      for (const r of await resendBypassPosts(deps, async (deploymentId, d) => notifier.postChannel(bypassMessage(notifier.escape, names.get(d.siteId) ?? d.siteId, d.sha, d.bypassReason), { event: BYPASS, deploymentId }))) {
        if (r.result === "failed" || r.result === "gave_up") log("notify_post_failed", { severity: "ERROR", post: BYPASS, deploymentId: r.deploymentId, result: r.result, error: r.error });
        if (r.result === "error") {
          log("notify_resend_error", { severity: "ERROR", deploymentId: r.deploymentId, error: r.error });
          ok = false;
        }
      }
      return ok;
    });
    await step(3, async () => {
      const sites = await loadBundle().catch(async (e: unknown) => {
        await send({ event: "check_unconfirmed" }, (meta) => notifier.postChannel(checkUnconfirmedMessage(), meta));
        throw e;
      });
      const missing = await missingDailySites(deps, sites.sites);
      if (missing.length > 0) {
        log("daily_overdue", { severity: "ERROR", siteIds: missing });
        const names = missing.map((id) => sites.sites.find((s) => s.id === id)?.name ?? id);
        await send({ event: "overdue" }, (meta) => notifier.postChannel(overdueMessage(notifier.escape, names), meta));
      }
      return true;
    });
    await step(4, async () => {
      const repeated = await repeatedFailures(deps, (await loadBundle()).sites);
      for (const siteId of repeated.sitemapFailed) log("sitemap_failed_repeated", { severity: "ERROR", siteId });
      for (const { siteId, roleId } of repeated.loginFailed) log("login_failed_repeated", { severity: "ERROR", siteId, roleId });
      return true;
    });
    await step(5, async () => {
      let ok = true;
      for (const r of await resendAuditLogs({ db, log })) {
        if (r.result !== "failed") continue;
        // error は理由のコードだけにする（文書の欄の値を vg-ops のログに流さない）
        log("audit_resend_failed", { severity: "ERROR", collection: r.collection, docId: r.docId, error: r.reason, ...(r.reason === "query_failed" ? { detail: r.detail } : {}) });
        ok = false;
      }
      return ok;
    });
    log("check_daily_alive", {});
    return failed || orphan ? 1 : 0;
  }

  async function unlock(a: Extract<ModeArgs, { mode: "unlock" }>): Promise<number> {
    const skipped = (runId: string | undefined, o: CleanupOutcome) => {
      if (o.kind === "live" || o.kind === "unknown") log("unlock_skipped", { severity: "WARNING", runId, liveness: o.kind, ...(o.kind === "unknown" ? { reason: o.reason } : {}) });
    };
    if (a.target.kind === "run") {
      const { runId } = a.target;
      const out = await cleanupRun(deps, { runId, execId: a.execId, steps: "all", assumeNotFoundEnded: a.assumeNotFoundEnded });
      if (out.kind === "missing") log("unlock_nothing", { runId });
      const finished = finishedBy(out);
      const posted = finished === undefined ? true : await postFinished(runId, finished);
      skipped(runId, out);
      return orphan || !posted ? 1 : 0;
    }
    let failed = false;
    for (const r of await unlockSites(deps, { siteIds: a.target.siteIds, env: a.target.env, execId: a.execId, assumeNotFoundEnded: a.assumeNotFoundEnded })) {
      log("unlock_site", { siteId: r.siteId, runId: r.runId, outcome: r.outcome.kind });
      if (r.outcome.kind === "error") {
        log("cleanup_failed", { severity: "ERROR", siteId: r.siteId, runId: r.runId, error: r.outcome.message });
        failed = true;
      } else {
        if (r.outcome.kind === "live" || r.outcome.kind === "unknown") skipped(r.runId, r.outcome);
        const finished = finishedBy(r.outcome);
        if (finished !== undefined && r.runId !== undefined && !(await postFinished(r.runId, finished))) failed = true;
      }
    }
    return failed || orphan ? 1 : 0;
  }
}

// ---- 本物の依存 ----


// 入力値・Cookie・Authorization（spec §6）。値を持つ文字列（例外の文）はキーでは見分けられないので、出所で捨てる
const SECRET_KEYS: ReadonlySet<string> = new Set(["password", "passwd", "username", "cookie", "set-cookie", "authorization", "proxy-authorization", "credentials", "httpcredentials"]);

/** 素のオブジェクトと配列をたどって、SECRET_KEYS のキー（大文字小文字を区別しない）の値を伏せる。Date などは JSON にする形を変えないよう、たどらない */
function redact(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redact);
  if (v === null || typeof v !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(v))) return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_KEYS.has(k.toLowerCase()) ? "[redacted]" : redact(x)]));
}

/** Cloud Run は JSON 1 行の severity を重大度として読む。event を後に置くのは、fields の欄で監査ログの sink が絞る event を偽らせないため */
export const jsonLog: Log = (event, fields) => {
  const { severity = "INFO", ...rest } = fields;
  process.stdout.write(`${JSON.stringify({ severity, ...(redact(rest) as object), event })}\n`);
};

// 世代の名前を検証するのは、sites/active の中身でパスを組み立てるため（deploy.sh が作る名前は UUID）
const generationNameSchema = z.string().regex(/^[A-Za-z0-9_-]+$/);

/** 成功した結果だけを覚える。失敗を覚えないのは、一時的な失敗で、同じ実行の後の手順まで「設定を読めません」にしないため */
export function onceOnSuccess<T>(load: () => Promise<T>): () => Promise<T> {
  let cached: Promise<T> | undefined;
  return () =>
    (cached ??= load().catch((e: unknown) => {
      cached = undefined;
      throw e;
    }));
}
export async function loadActiveBundle(config: Pick<BlobStore, "read">): Promise<unknown> {
  const active = await readRequired(config, CONFIG_ACTIVE_PATH, CONFIG_MAX_BYTES);
  const name = generationNameSchema.parse(active.toString("utf8").trim());
  const bytes = await readRequired(config, configGenerationPath(name), CONFIG_MAX_BYTES);
  return JSON.parse(bytes.toString("utf8"));
}

/** バケット名は `<プロジェクト ID>-<用途>`（infra/main.tf） */
const storesOf = (storage: Storage, project: string): BlobStores => gcsBlobStores((purpose: BlobPurpose) => storage.bucket(`${project}-${purpose}`));

/** vg-ops と vg-ingest が共通に使う GCP のクライアント */
async function gcpClients() {
  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
  const project = await auth.getProjectId();
  return { auth, project, db: new Firestore({ projectId: project }), stores: storesOf(new Storage({ projectId: project }), project) };
}

async function realContext(): Promise<ModeContext & Readonly<{ close: () => Promise<void> }>> {
  const { auth, project, db, stores } = await gcpClients();
  const where = { project, location: GCP_REGION };
  const loadBundle = onceOnSuccess(() => loadActiveBundle(stores.config));
  return {
    db,
    workflows: workflowsApi({ ...where, workflow: RUN_WORKFLOW }, new ExecutionsClient()),
    jobs: cloudRunJobsApi(where, googleAuthRequest(await auth.getClient())),
    capture: stores.capture,
    now: () => new Date(),
    sleep: (ms) => sleep(ms),
    log: jsonLog,
    loadBundle,
    notifier: notifierFromEnv(process.env, { log: jsonLog, loadUsers: async () => parseBundle(await loadBundle()).mattermostUsers }),
    // 要求ごとの待ちの上限（撮影ジョブと同じ値）を付けた別の Storage で読むのは、応答の無い読み取りで集計の投稿と check-daily の残りの手順を止めないため
    artifacts: storesOf(new Storage({ projectId: project, timeout: GCS_REQUEST_TIMEOUT_MS, retryOptions: { maxRetries: 3, totalTimeout: GCS_PUT_LIMIT_MS / 1000 } }), project).artifacts,
    webOrigin: webOrigin(process.env),
    imageDigest: process.env["VG_IMAGE_DIGEST"] || undefined,
    close: () => db.terminate(),
  };
}

// ---- 入口 ----

const MODES = new Set(["prepare", "capture", "ingest", "finalize", "check-daily", "unlock", "cleanup"]);
const USAGE = `使い方: node packages/capture/src/main.ts <${[...MODES].join("|")}> [引数...]
       node packages/capture/src/main.ts capture <runId> <execId> <configGeneration>
       node packages/capture/src/main.ts ingest <runId> <execId>   （VG_TASK_INDEX・VG_JOB_EXECUTION か、Cloud Run が入れる CLOUD_RUN_TASK_INDEX・CLOUD_RUN_EXECUTION を読む）
       node packages/capture/src/main.ts --self-check   Chromium を sandbox 付きで起動して 1 枚撮る`;

// Cloud Logging が JSON の 1 行を構造化ログとして読む（severity と message）
export const captureLog: JobLog = (event, fields = {}) => {
  const { severity = "INFO", ...rest } = fields;
  process.stdout.write(`${JSON.stringify({ severity, ...(redact(rest) as object), message: event, event })}\n`);
};

/** 取り込みの依存。欄と用途の対応をテストで確かめられるよう、ストレージを引数で受ける */
export const ingestDeps = (db: Firestore, stores: BlobStores): IngestDeps => ({
  db,
  sleep: (ms) => sleep(ms),
  capture: stores.capture,
  artifacts: stores.artifacts,
  baselines: stores.baselines,
  log: jsonLog,
});

/** vg-ingest の 1 つの task。引数の数をクライアントを作る前に確かめ（runIngest と同じく 1 で終える。q の取り決め）、中身の検証は runIngest に任せる */
async function ingest(args: readonly string[]): Promise<number> {
  if (args.length !== 2) {
    jsonLog("ingest_bad_input", { severity: "ERROR", args, error: "位置引数は runId と execId の 2 つ" });
    console.error(USAGE);
    return 1;
  }
  const clients = await gcpClients().catch((e: unknown) => {
    jsonLog("mode_failed", { severity: "ERROR", mode: "ingest", error: messageOf(e) });
    return undefined;
  });
  if (clients === undefined) return 1;
  const { db, stores } = clients;
  try {
    return await runIngest(ingestDeps(db, stores), args, process.env);
  } finally {
    // 閉じる失敗で終了コードを変えないのは、取り込みの結果（Firestore に書き終えたこと）を Workflows に誤って失敗と見せないため
    await db.terminate().catch((e: unknown) => jsonLog("close_failed", { severity: "WARNING", error: messageOf(e) }));
  }
}

// ネットワークに出ないページを撮るのは、vg-ops の疎通確認（デプロイの手順）が外のサイトの状態に左右されないため
async function selfCheck(): Promise<void> {
  try {
    const browser = await launch();
    const shot = await shootBlankPage(browser).finally(() => browser.close());
    console.log(`ok chromium ${browser.version()} ${shot}`);
  } catch (e) {
    console.error(`self-check に失敗しました: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}

async function shootBlankPage(browser: Browser): Promise<string> {
  const page = await browser.newPage();
  await page.setContent("<h1>visual-guardian</h1>");
  return `${decodePng(await page.screenshot()).width}px`;
}

/**
 * 撮影ジョブ（計画 2.1-4）。サイト id と、出力フォルダの実行名は環境変数から取る（taskIdentity）。
 * VG_CAPTURE_DIR があれば、GCS の代わりにそのフォルダを capture バケットと同じ配置で読み書きする（手元の確認用）。
 */
async function capture([runId, execId, generation]: string[]): Promise<void> {
  const { siteId: rawSiteId, execution } = taskIdentity(process.env);
  const siteId = idSchema.safeParse(rawSiteId).data;
  if (runId === undefined || execId === undefined || generation === undefined || siteId === undefined || execution === undefined) {
    console.error(`${USAGE}\ncapture は環境変数 VG_SITE_ID と VG_JOB_EXECUTION か、Cloud Run が入れる CLOUD_RUN_JOB（vg-cap-<siteId>）と CLOUD_RUN_EXECUTION も要ります`);
    process.exitCode = 2;
    return;
  }
  // パスの組み立てに使うので、/ や .. を含む値で入力フォルダの外を読まない
  if (!ID.test(runId)) {
    console.error(`runId が不正です: ${runId}`);
    process.exitCode = 2;
    return;
  }
  const deadline = taskDeadline(Date.now(), performance.now());
  try {
    const dir = process.env.VG_CAPTURE_DIR;
    let config: Buffer;
    let openSink: (outDir: string) => Sink;
    let secrets: SecretSource;
    const egressWait = process.env.VG_STATIC_EGRESS === "1" ? waitForEgress : undefined;
    if (dir) {
      config = await readFile(join(dir, captureConfigPath(siteId, runId)));
      openSink = (outDir) => localSink(join(dir, outDir));
      secrets = fileSource(join(dir, "secrets"));
    } else {
      if (egressWait && !(await egressWait("https://storage.googleapis.com"))) captureLog("egress_wait_timeout", { severity: "WARNING", target: "gcs" });
      // 1 回の要求と再試行の合計に上限を付ける。put の全体の上限は blobSink が壁時計で当てる
      const storage = new Storage({ timeout: GCS_REQUEST_TIMEOUT_MS, retryOptions: { maxRetries: 3, totalTimeout: GCS_PUT_LIMIT_MS / 1000 } });
      const project = await storage.storageTransport.authClient.getProjectId();
      const store = storesOf(storage, project).capture;
      config = await readRequired(store, captureConfigPath(siteId, runId), CONFIG_MAX_BYTES, generation);
      openSink = (outDir) => blobSink(store, outDir, GCS_PUT_LIMIT_MS);
      secrets = secretManagerSource(new SecretManagerServiceClient(), project);
    }
    captureLog("capture_started", { runId, execId, siteId, execution });
    const done = await runCaptureJob({ runId, siteId, execution, imageDigest: process.env.VG_IMAGE_DIGEST, config, openSink, secrets, deadline, log: captureLog, writeLimitMs: dir ? 0 : GCS_PUT_LIMIT_MS, egressWait });
    if (Result.isFailure(done)) {
      console.log(JSON.stringify({ severity: "ERROR", message: done.error.message, event: "capture_refused", reason: done.error.kind }));
      process.exitCode = 1;
      return;
    }
    captureLog("capture_done", { status: done.value });
  } catch (e) {
    console.log(JSON.stringify({ severity: "ERROR", message: firstLine(e), event: "capture_failed" }));
    process.exitCode = 1;
  }
}

// 末尾に置くのは、途中に置くと、この中で後ろの const を参照して初期化前の ReferenceError になるため
if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === "--self-check") await selfCheck();
  else if (mode === "capture") await capture(rest);
  else if (mode === "ingest") process.exitCode = await ingest(rest);
  else {
    const parsed = parseModeArgs(mode ?? "", rest);
    if (Result.isFailure(parsed)) {
      console.error(mode !== undefined && MODES.has(mode) ? `${parsed.error}\n${USAGE}` : USAGE);
      process.exitCode = 2;
    } else {
      // 組み立ての失敗も mode_failed で出すのは、Workflows の失敗を受けた運用チームが同じ event で理由を探せるようにするため
      const ctx = await realContext().catch((e: unknown) => {
        jsonLog("mode_failed", { severity: "ERROR", mode, error: messageOf(e) });
        return undefined;
      });
      if (ctx === undefined) process.exitCode = 1;
      else {
        process.exitCode = await runMode(ctx, parsed.value);
        // 閉じる失敗で終了コードを変えないのは、モードの結果（Firestore に書き終えたこと）を Workflows に誤って失敗と見せないため
        await ctx.close().catch((e: unknown) => jsonLog("close_failed", { severity: "WARNING", error: messageOf(e) }));
      }
    }
  }
}
