import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Readable } from "node:stream";
import type { Firestore } from "@google-cloud/firestore";
import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { serve } from "@hono/node-server";
import { Result } from "@praha/byethrow";
import {
  BATCH_MAX, decide, decideBatch, latestDecisions,
  type ApprovalDeps, type BatchItem, type BatchReport, type Decider, type DecisionError, type DecisionOutcome,
} from "@vg/shared/approvals";
import { readActiveGeneration } from "@vg/shared/config-store";
import { idSchema, slotSchema, VIEWPORTS } from "@vg/shared/config";
import { normalizeSha } from "@vg/shared/deployments";
import { deployedSinceBefore } from "@vg/shared/release";
import { recordedUserId, recordLogin } from "@vg/shared/login-records";
import { notifierFromEnv } from "@vg/shared/notifier";
import { baselineObjectPath, dateOf, deploymentId, type ApprovalScope } from "@vg/shared/models";
import { loadPlatformConfig, openPlatform, type PlatformConfig } from "@vg/shared/platform";
import { BEFORE_RUN_ID_PATTERN, isEndedState, notifiesChannel, readDeployLock } from "@vg/shared/store";
import { firestoreSiteChanges } from "@vg/shared/site-changes";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { EMAIL_PATTERN } from "./auth.ts";
import {
  expiresAtOf, firestoreData, isCountableResult, sitesOrWarn,
  type BeforeDocsView, type Blobs, type ResultRow, type ResultView, type RunPage, type RunView, type SummaryView, type WebData, type Warn,
} from "./data.ts";
import { releasePort, returnSha, type ReleasePort } from "./deploy.ts";
import { page, plain, type WebEnv } from "./http.ts";
import { iapVerify, keyStoreFromEnv, type Verify } from "./iap.ts";
import { KEY_PATTERN, runIdOf, workflowsLauncher, type CheckInput, type ExecutionState, type Launcher } from "./launch.ts";
import { entryFromEnv, type MattermostLoginConfig } from "./login-env.ts";
import { installLogin, type MattermostLogin } from "./login.ts";
import { mattermostIdentity } from "./mattermost-login.ts";
import { RELEASE_AFTERS_READ, releaseCheckable, releaseCheckPage, releaseLaunchInput, type Latest } from "./release-check.ts";
import { releasePage } from "./release-page.ts";
import { page500, showFailedPage, siteRoutes, type SitesPort } from "./sites.ts";
import { fileWriter, firestorePreparations, launchable, secretManagerWriter } from "./site-secrets.ts";
import { CHECK_STARTED_TEXT, CONFIG_UNREADABLE_TEXT, notPreparedPage, onboardingGuide, refusedPage, sitePath, START_FAILED_TITLE, TO_TOP, type FirstShot, type NextLink } from "./site-views.ts";
import { APP_CSS, APP_JS } from "./static.ts";
import { pendingPage, runExtras, updatePage, updatePairing, type BeforeEntry, type Pending } from "./update-views.ts";
import {
  afterDecision, isDone, keptText, movedNotice, NOTICE_TEXT, notFoundPage, siteCounts, resultPage, runPage, siteStatus, topPage,
  type AfterDecision, type ImageRef, type LatestDecisions, type NoticeCode, type RejectVersions, type SiteStatus,
} from "./views.ts";

export type Decide = (by: Decider, input: unknown) => Result.ResultAsync<DecisionOutcome, DecisionError>;
export type DecideBatch = (by: Decider, inputs: readonly unknown[]) => Promise<BatchReport>;
/** 利用者の確かめ方。1 つの画面で 1 つだけを使う */
export type Entrance = Readonly<
  | {
      verify: Verify;
      /** 状態を変える要求の Origin と比べる自分の origin の scheme。本番は https だけ（環境変数にしないのは、設定の誤りで http を許す道を作らないため） */
      scheme: "https" | "http";
    }
  | { login: MattermostLogin }
>;
export type AppDeps = Entrance & Readonly<{
  data: WebData;
  blobs: Blobs;
  now: () => number;
  warn: Warn;
  decide: Decide;
  decideBatch: DecideBatch;
  /** 本番デプロイの判定と「本番に出した」の記録 */
  release: ReleasePort;
  /** vg-run の実行を作る（更新前後チェック・リリース前チェックの起動） */
  launch: Launcher;
  /** サイトの設定を足す・直す・外す画面 */
  sites: SitesPort;
  /** vg-run の実行の状態（起動した直後の画面が、prepare が例外で終わったかを見る） */
  executionState: ExecutionState;
  /** 撮影ジョブのイメージダイジェスト（VG_CAPTURE_IMAGE_DIGEST）。リリース前チェックの「前」が組にできるかに使う。無ければ確かめない（最後に確かめるのは prepare） */
  captureDigest?: string;
}>;

/** 中継で返す型は拡張子だけで決める（GCS のメタデータは使わない。spec §6） */
const RELAY_TYPES: ReadonlyMap<string, Readonly<{ type: string; download: boolean }>> = new Map([
  ["png", { type: "image/png", download: false }],
  ["ndjson", { type: "application/x-ndjson", download: true }],
]);
const relayType = (name: string) => {
  const ext = /\.([a-z]+)$/.exec(name)?.[1];
  return ext === undefined ? undefined : RELAY_TYPES.get(ext);
};
const RELAY_COMMON = { "x-content-type-options": "nosniff", "content-security-policy": "sandbox" } as const;

/**
 * hono は %2F を / に戻すので、Firestore の別の文書のパスにさせないよう ID の形を絞る。
 * __.*__ は Firestore が文書 ID に使わせないので、読みに行かずに 404 にする（approve の ID の規則と同じ）
 */
const ID_PATTERN = /^(?!__.*__$)[A-Za-z0-9_-]{1,200}$/;

/** オブジェクト名は生の URL のパスから区切りごとにデコードする（hono のデコード済みのパスに重ねてデコードしないため） */
function objectName(url: string, prefix: string): string | undefined {
  const path = new URL(url).pathname;
  if (!path.startsWith(prefix)) return undefined;
  try {
    // デコードの後で分け直すのは、%2F を含む区切りが . や .. の区切りを作らないため
    const name = path.slice(prefix.length).split("/").map(decodeURIComponent).join("/");
    return name.split("/").some((s) => s === "" || s === "." || s === "..") ? undefined : name;
  } catch {
    return undefined;
  }
}

type PerRun = Readonly<{ summaryOf: (runId: string) => Promise<SummaryView | undefined>; latestOf: (runId: string) => Promise<LatestDecisions> }>;

/** PerRun は 1 回の要求の中で覚える（毎日の見守りの run は複数のサイトで同じなので、サイトごとに読み直さない） */
async function topStatus(data: WebData, siteId: string, perRun: PerRun): Promise<SiteStatus | undefined> {
  const rows = await data.latestDailyRuns(siteId, 5);
  const done = rows.find(isDone);
  const [summary, latest] = done === undefined ? [undefined, undefined] : await Promise.all([perRun.summaryOf(done.id), perRun.latestOf(done.id)]);
  return siteStatus(rows, (r) => (r.id === done?.id && summary !== undefined && latest !== undefined ? siteCounts(siteId, r.run.kind, summary, latest) : undefined));
}

function oncePerRun<T>(read: (runId: string) => Promise<T>): (runId: string) => Promise<T> {
  const seen = new Map<string, Promise<T>>();
  return (runId) => {
    const hit = seen.get(runId);
    if (hit !== undefined) return hit;
    const p = read(runId);
    seen.set(runId, p);
    return p;
  };
}

/** 「前」の画像。missing は「前」の run の撮影画像か、撮った時点の基準の画像（今の baselines 文書は読まない） */
async function beforeImage(data: WebData, warn: Warn, now: number, page: RunPage, id: string, r: ResultView): Promise<ImageRef | "expired" | undefined> {
  if (r.images.base !== undefined) return { bucket: "artifacts", path: r.images.base };
  if (r.status !== "missing") return undefined;
  const beforeRunId = page.run.beforeRunId;
  if (beforeRunId !== undefined) {
    if (!ID_PATTERN.test(beforeRunId)) return undefined;
    // 「前」の文書が崩れていても、比較の画面は「前」の画像なしで出す
    const [beforePage, before] = await Promise.all([data.run(beforeRunId), data.result(beforeRunId, id)]).catch((e: unknown) => {
      warn("web_before_unreadable", { severity: "WARNING", beforeRunId, message: e instanceof Error ? e.message : String(e) });
      return [undefined, undefined] as const;
    });
    // 「前」の run の画像は「後」より先に消えるので、「前」の run の期限も見る
    const expiresAt = expiresAtOf(beforePage?.summary, r.siteId);
    const expired = expiresAt !== undefined && now >= expiresAt.toMillis();
    if (beforePage === undefined || before?.images.shot === undefined || !isCountableResult(beforePage, before)) return undefined;
    return expired ? "expired" : { bucket: "artifacts", path: before.images.shot };
  }
  if (r.baselineVersion === undefined) return undefined;
  const pageKey = id.slice(id.lastIndexOf("_") + 1);
  return { bucket: "baselines", path: baselineObjectPath({ siteId: r.siteId, env: r.env, role: r.role, viewport: r.viewport, pageKey }, r.baselineVersion) };
}

/**
 * 拒否の案内に並べる版（計画 3.1）。version_mismatch は STG が返した版、no_valid_before は「前」の版。
 * beforeRun は no_valid_before の「前」（本番に別の版が出たかを最新の記録と比べるため）
 */
async function rejectVersions(data: WebData, warn: Warn, p: RunPage): Promise<RejectVersions & Readonly<{ beforeRun?: Pick<RunView, "startedAt" | "stgVersionBefore"> }>> {
  if (p.run.state !== "rejected") return {};
  const observed = p.run.shards.map((id) => p.shards[id]?.observedVersion).find((v) => v !== undefined);
  const beforeRun = p.run.rejectReason === "no_valid_before" && p.run.beforeRunId !== undefined && ID_PATTERN.test(p.run.beforeRunId)
    ? (await data.run(p.run.beforeRunId).catch((e: unknown) => {
        warn("web_before_unreadable", { severity: "WARNING", beforeRunId: p.run.beforeRunId, message: e instanceof Error ? e.message : String(e) });
        return undefined;
      }))?.run
    : undefined;
  const before = beforeRun?.stgVersionBefore;
  return { ...(observed === undefined ? {} : { observed }), ...(before === undefined ? {} : { before }), ...(beforeRun === undefined ? {} : { beforeRun }) };
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** 「同じ『前』で撮り直す」を決めるための、集計済みの「後」の「前」。読み取りの失敗は unreadable（ボタンを出さずに開き直しを案内する） */
async function updateAfterBefore(data: WebData, warn: Warn, p: RunPage): Promise<BeforeDocsView | "unreadable" | undefined> {
  if ((p.run.kind !== "update-after" && p.run.kind !== "release-after") || !isDone(p)) return undefined;
  const id = p.run.beforeRunId;
  if (id === undefined || !BEFORE_RUN_ID_PATTERN.test(id)) return undefined;
  return data.beforeDocs(id).catch((e: unknown) => {
    warn("web_before_unreadable", { severity: "WARNING", beforeRunId: id, message: messageOf(e) });
    return "unreadable" as const;
  });
}

/** 画面から始めた最初の撮影（ops-<サイト id>-<uuid>）なら、サイトの画面の URL */
const opsSiteHref = (runId: string): string | undefined => {
  const siteId = /^ops-([a-z0-9]{1,20})-[0-9a-f-]{36}$/.exec(runId)?.[1];
  return siteId === undefined ? undefined : sitePath(siteId);
};

function firstShotOf(p: RunPage, results: readonly ResultRow[]): FirstShot {
  if (results.some((r) => r.result.status !== "unconfirmed")) return "shot";
  const waiting = p.run.state === "active" || p.run.state === "rejected"
    || Object.values(p.shards).some((s) => s?.status === "busy" || s?.status === "lock_check_failed")
    || results.some((r) => r.result.unconfirmedReason === "pin_mismatch");
  if (waiting) return "other";
  // ingest の無いシャードは、取り込みが何も書かずに落ちたもの
  const again = p.run.failReason === "cancelled" || p.run.failReason === "timeout"
    || Object.values(p.shards).some((s) => s?.error === "ingest_failed") || (p.run.ingestShards ?? []).some((id) => p.shards[id]?.ingest === undefined);
  return again ? "retry" : "not_shot";
}

const BEFORES_LISTED = 10;
const envOf = (v: unknown): "prod" | "stg" | undefined => (v === "prod" || v === "stg" ? v : undefined);

type FormBody = Readonly<Record<string, unknown>> | undefined;
const START_FAILED_TEXT = `チェックを始められませんでした。しばらくしてから押し直してください。${CHECK_STARTED_TEXT}`;

const notStarted = (c: Context, status: 400 | 502 | 503, text: string, next: NextLink, sent?: Readonly<Record<string, string>>) =>
  // 起動の失敗にだけトップへのリンクを足すのは、始まっていないかを確かめてから押し直させるため
  page(c, refusedPage({ title: START_FAILED_TITLE, text, next, ...(status === 502 && next !== TO_TOP ? { also: TO_TOP } : {}), ...(sent === undefined ? {} : { sent }) }), status);

/** 送った内容のうち、人が書いた欄だけを、画面での名前で出す。名前を渡した欄に限るのは、キーなどの隠した欄を出さないため */
function sentTexts(body: FormBody, labels: Readonly<Record<string, string>>): Readonly<Record<string, string>> | undefined {
  const texts = Object.entries(labels).flatMap(([name, label]) => {
    const value = body?.[name];
    return typeof value === "string" ? [[label, value] as const] : [];
  });
  return texts.length === 0 ? undefined : Object.fromEntries(texts);
}

/** 開き直す画面に引き継ぐのは、その画面が受け取る形に合う値だけ */
const linkTo = (path: string, text: string, params: Readonly<Record<string, string | undefined>>): NextLink => {
  const query = new URLSearchParams(Object.entries(params).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]]))).toString();
  return { href: query === "" ? path : `${path}?${query}`, text };
};
const beforeOf = (body: FormBody): string | undefined => {
  const v = body?.["beforeRunId"];
  return typeof v === "string" && BEFORE_RUN_ID_PATTERN.test(v) ? v : undefined;
};
/** 環境が分からなければトップへ（環境の無い URL は「見つかりません」になる） */
const updateLink = (siteId: string, body: FormBody, retake: boolean): NextLink => {
  const env = envOf(body?.["env"]);
  return env === undefined ? TO_TOP : linkTo(sitePath(siteId, "update"), "チェックの画面を開く", { env, before: beforeOf(body), retake: retake ? "1" : undefined });
};
const releaseCheckLink = (siteId: string, body: FormBody): NextLink => {
  const releaseId = body?.["releaseId"];
  return linkTo(sitePath(siteId, "release-check"), "チェックの画面を開く", { before: beforeOf(body), sha: typeof releaseId === "string" ? normalizeSha(releaseId) : undefined });
};
/** キーを引き継ぐのは、記録できたか分からなかった操作の続きだったとき、新しいキーで押し直すと記録が 2 件になるため */
const judgmentLink = (siteId: string, body: FormBody): NextLink => {
  const key = body?.["key"];
  const kept = typeof key === "string" && KEY_PATTERN.test(key) ? key : undefined;
  return linkTo(sitePath(siteId, "release"), "判定の画面を開く", { sha: body === undefined ? undefined : returnSha(body), ...(kept === undefined ? {} : { key: kept, done: "unknown" }) });
};

/** 更新前後チェックの起動の本文。形が違えば undefined（vg-run の入力検証で実行を FAILED にせず、画面で 400 にする） */
function updateLaunchInput(siteId: string, body: Readonly<Record<string, unknown>>, email: string): CheckInput | undefined {
  const { kind, env, key, beforeRunId } = body;
  const e = envOf(env);
  if (e === undefined || typeof key !== "string" || !KEY_PATTERN.test(key) || !EMAIL_PATTERN.test(email)) return undefined;
  const base = { siteId, env: e, idempotencyKey: key, triggeredBy: email };
  if (kind === "update-before") return beforeRunId === undefined ? { ...base, kind } : undefined;
  if (kind === "update-after") return typeof beforeRunId === "string" && BEFORE_RUN_ID_PATTERN.test(beforeRunId) ? { ...base, kind, beforeRunId } : undefined;
  return undefined;
}

function noticeOf(e: DecisionError): NoticeCode {
  switch (e.kind) {
    case "stale": return e.reason === "latest_changed" ? "stale_latest" : "stale_baseline";
    case "images_expired": return "expired";
    case "already_baselined": return e.retired ? "retired" : "baselined";
    case "not_found": return "not_found";
    case "not_decidable": return "not_decidable";
    case "invalid_input": return e.reason;
  }
}

/** 一括承認の結果ごとの文。記録できたものは、基準を更新しなかった理由の文だけを出す */
function batchText(item: BatchItem): string {
  switch (item.kind) {
    case "recorded": return item.outcome.baseline.kind === "kept" ? (keptText(item.outcome.baseline.reason) ?? "") : "";
    case "failed": return NOTICE_TEXT[noticeOf(item.error)];
    case "unknown": return NOTICE_TEXT.unknown;
  }
}

const batchBodySchema = z.object({ items: z.array(z.unknown()).min(1).max(BATCH_MAX) });

/** decision_failed に出す対象。本文から来た値なので、ID の形のときだけ出す */
const SCOPES: ReadonlySet<string> = new Set(["visual", "health", "unconfirmed", "run"] as const satisfies readonly ApprovalScope[]);
const targetOf = (scope: unknown, resultId: unknown) => ({
  scope: typeof scope === "string" && SCOPES.has(scope) ? scope : null,
  resultId: typeof resultId === "string" && ID_PATTERN.test(resultId) ? resultId : null,
});

/** Readable.toWeb を使わないのは、node:stream/web の型が Response の受ける global の ReadableStream と合わないため */
function webStream(stream: Readable): ReadableStream<Uint8Array> {
  const chunks = stream[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await chunks.next();
      if (next.done === true) controller.close();
      else controller.enqueue(next.value);
    },
    cancel() {
      stream.destroy();
    },
  });
}

/** ヘッダーで利用者を確かめる入口（IAP と手元用）の middleware */
function installHeaderCheck(app: Hono<WebEnv>, entrance: Readonly<{ verify: Verify; scheme: "https" | "http" }>, warn: Warn): void {
  app.use("*", async (c, next) => {
    const verified = await entrance.verify(c.req.raw.headers);
    if (Result.isFailure(verified)) {
      if (verified.error.kind === "keys_unavailable") return plain(c, 503, "IAP の公開鍵を取得できません。しばらくしてから開き直してください");
      warn("iap_rejected", { severity: "WARNING", cause: verified.error.cause, path: c.req.path });
      return plain(c, 401, "ログインを確かめられませんでした");
    }
    c.set("user", verified.value);
    await next();
  });

  // 状態を変える要求は、画面自身の origin からのものだけを受け付ける（spec §5.8）。run.app の URL が 2 系統あるので、固定値でなく Host から組む
  app.use("*", async (c, next) => {
    if (c.req.method === "GET" || c.req.method === "HEAD") return next();
    const origin = c.req.header("origin");
    const host = c.req.header("host");
    if (origin === undefined || host === undefined || origin !== `${entrance.scheme}://${host}`) {
      warn("origin_rejected", { severity: "WARNING", origin: origin ?? null, host: host ?? null, path: c.req.path });
      return plain(c, 403, "この操作は受け付けられません。画面を開き直してください");
    }
    await next();
  });
}

export function createApp(deps: AppDeps): Hono<WebEnv> {
  const { data, blobs } = deps;
  const app = new Hono<WebEnv>();

  /**
   * exec を付けて開いたときの、この実行の prepare の結果による表示。run と prepareOutcomes は同じトランザクションで作られるので、created・existing なら run を読み直す。
   * prepareOutcomes が無いまま実行が終わっていれば、prepare が例外で終わった（押した人には拒否の投稿も届かない）
   */
  const pendingOf = async (runId: string, execId: string): Promise<Pending | "run" | undefined> => {
    const fromOutcome = async (): Promise<Pending | "run" | undefined | "none"> => {
      const outcome = await data.prepareOutcome(execId);
      if (outcome === undefined) return "none";
      if (outcome.runId !== runId) return undefined;
      if (outcome.outcome === "rejected") return { kind: "rejected", reason: outcome.rejectReason };
      return (await data.run(runId)) === undefined ? { kind: "preparing" } : "run";
    };
    const first = await fromOutcome();
    if (first !== "none") return first;
    const state = await deps.executionState(execId).catch((e: unknown) => {
      deps.warn("execution_state_failed", { severity: "WARNING", execId, message: messageOf(e) });
      return undefined;
    });
    // 無い実行 ID は、手で付けた exec なので 404 にする（prepare の例外でも実行は残り、後始末の経路で成功で終わる）
    if (state?.kind === "not_found") return undefined;
    if (state?.kind !== "state" || !isEndedState(state.state)) return { kind: "preparing" };
    // 終わった実行は、状態を読むまでのあいだに prepare の結果を書いていることがあるので読み直す
    const second = await fromOutcome();
    return second === "none" ? { kind: "not_started" } : second;
  };

  if ("login" in deps) installLogin(app, deps.login, deps);
  else installHeaderCheck(app, deps, deps.warn);

  app.get("/static/app.css", (c) => c.body(APP_CSS, 200, { "content-type": "text/css; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "private, max-age=300" }));
  app.get("/static/app.js", (c) => c.body(APP_JS, 200, { "content-type": "text/javascript; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "private, max-age=300" }));

  app.get("/files/:bucket/*", async (c) => {
    const bucket = c.req.param("bucket");
    if (bucket !== "artifacts" && bucket !== "baselines") return plain(c, 404, "見つかりません");
    const name = objectName(c.req.url, `/files/${bucket}/`);
    const kind = name === undefined ? undefined : relayType(name);
    if (name === undefined || kind === undefined) return plain(c, 404, "見つかりません");
    let stream: Readable | undefined;
    try {
      stream = await blobs[bucket].open(name);
    } catch (e) {
      deps.warn("relay_failed", { severity: "WARNING", bucket, message: e instanceof Error ? e.message : String(e) });
      return plain(c, 502, "読み込めませんでした");
    }
    if (stream === undefined) return plain(c, 404, "見つかりません");
    const file = name.slice(name.lastIndexOf("/") + 1);
    // hono は HEAD を GET の処理に回して本文を捨てるので、読まない本文の GCS の要求をここで止める
    if (c.req.method === "HEAD") stream.destroy();
    return new Response(c.req.method === "HEAD" ? null : webStream(stream), {
      status: 200,
      headers: {
        "content-type": kind.type,
        "cache-control": "private, max-age=3600",
        ...RELAY_COMMON,
        ...(kind.download ? { "content-disposition": `attachment; filename="${file.replace(/[^A-Za-z0-9._-]/g, "_")}"` } : {}),
      },
    });
  });

  app.get("/", async (c) => {
    const [sites, recent] = await Promise.all([data.sites(), data.recentRuns(30)]);
    const siteIds = sites?.map((s) => s.id) ?? [...new Set(recent.flatMap((r) => r.run.siteIds))];
    const perRun: PerRun = { summaryOf: oncePerRun(data.summary), latestOf: oncePerRun(async (runId) => latestDecisions(await data.approvals(runId))) };
    const statuses = await Promise.all(
      siteIds.map(async (siteId) => {
        try {
          return { siteId, status: await topStatus(data, siteId, perRun) };
        } catch (e) {
          deps.warn("web_site_status_failed", { severity: "WARNING", siteId, message: e instanceof Error ? e.message : String(e) });
          return { siteId, status: undefined };
        }
      }),
    );
    return page(c, topPage({ sites, statuses, recent }));
  });

  /** リリース前チェックの run だけ、組にできるか・撮り直せるかに使う最新の本番デプロイの記録を読む */
  const latestOf = async (p: RunPage): Promise<Latest | undefined> => {
    const [siteId, ...others] = p.run.siteIds;
    if (!p.run.kind.startsWith("release-") || siteId === undefined || others.length > 0) return undefined;
    return data.latestDeployment(siteId).catch((e: unknown) => {
      deps.warn("web_latest_deployment_unreadable", { severity: "WARNING", siteId, message: messageOf(e) });
      return "unreadable" as const;
    });
  };

  app.get("/runs/:runId", async (c) => {
    const runId = c.req.param("runId");
    if (!ID_PATTERN.test(runId)) return page(c, notFoundPage(), 404);
    const exec = c.req.query("exec");
    const execId = exec !== undefined && ID_PATTERN.test(exec) ? exec : undefined;
    const p = await data.run(runId);
    // run があっても exec の結果を先に見るのは、同じキーで環境だけを変えて送った要求（key_conflict）で、既にある別の run の画面を出さないため
    if (execId !== undefined) {
      const pending = await pendingOf(runId, execId);
      if (pending === undefined) return page(c, notFoundPage(), 404);
      if (pending !== "run") return page(c, pendingPage(pending, opsSiteHref(runId)));
      if (p === undefined) return c.redirect(`/runs/${runId}`, 303);
    }
    if (p === undefined) return page(c, notFoundPage(), 404);
    const [results, approvals, sites, versions, before, latest] = await Promise.all([
      isDone(p) ? data.results(p) : [], data.approvals(runId), data.sites(), rejectVersions(data, deps.warn, p), updateAfterBefore(data, deps.warn, p), latestOf(p),
    ]);
    // 拒否された「後」の「前」の後に本番に別の版が出ていれば、期限切れなどが先に当たっても本番に出た版を含む版に戻す案内にする（§7）
    const deployed = latest !== undefined && latest !== "unreadable" && versions.beforeRun?.stgVersionBefore !== undefined && deployedSinceBefore(versions.beforeRun, latest);
    const extra = runExtras({
      page: p, results, sites, before, now: deps.now(), ...(latest === undefined ? {} : { latest }), ...(deps.captureDigest === undefined ? {} : { digest: deps.captureDigest }),
    });
    const [onlySite, ...others] = p.run.siteIds;
    const site = p.run.kind === "daily" && others.length === 0 ? sites?.find((s) => s.id === onlySite) : undefined;
    return page(c, runPage({ page: p, results, approvals, sites, versions: { ...versions, ...(deployed ? { deployedSinceBefore: true } : {}) }, now: deps.now(), done: c.req.query("done"), ...(site?.state === "onboarding" ? { extra: onboardingGuide(site, firstShotOf(p, results), deps.sites.staticEgressSlots.includes(site.slot)), extraGuides: true } : { extra }) }));
  });

  app.get("/runs/:runId/results/:resultId", async (c) => {
    const runId = c.req.param("runId");
    const id = c.req.param("resultId");
    if (!ID_PATTERN.test(runId) || !ID_PATTERN.test(id)) return page(c, notFoundPage(), 404);
    const [p, r] = await Promise.all([data.run(runId), data.result(runId, id)]);
    if (p === undefined || r === undefined || !isDone(p) || !isCountableResult(p, r)) return page(c, notFoundPage(), 404);
    const [before, approvals, sites, results] = await Promise.all([
      beforeImage(data, deps.warn, deps.now(), p, id, r), data.approvals(runId), data.sites(),
      // 前後の移動だけに使う一覧なので、読めなくても比較の画面と判断のフォームは出す
      data.results(p).catch((e: unknown) => {
        deps.warn("web_result_list_failed", { severity: "WARNING", runId, message: e instanceof Error ? e.message : String(e) });
        return "failed" as const;
      }),
    ]);
    const images = {
      ...(before === undefined || before === "expired" ? {} : { before }),
      ...(r.images.shot === undefined ? {} : { after: { bucket: "artifacts" as const, path: r.images.shot } }),
      ...(r.images.diff === undefined ? {} : { diff: { bucket: "artifacts" as const, path: r.images.diff } }),
    };
    return page(c, resultPage({ page: p, id, result: r, images, beforeExpired: before === "expired", approvals, sites, results, now: deps.now(), done: c.req.query("done") }));
  });

  app.get("/sites/:siteId/update", async (c) => {
    const siteId = c.req.param("siteId");
    const env = envOf(c.req.query("env"));
    const sites = await data.sites();
    if (sites === undefined) return page(c, showFailedPage(c, CONFIG_UNREADABLE_TEXT), 503);
    const site = sites.find((s) => s.id === siteId);
    if (site === undefined || env === undefined || site.environments[env] === undefined) return page(c, notFoundPage(), 404);
    const param = c.req.query("before");
    const requested = param !== undefined && BEFORE_RUN_ID_PATTERN.test(param) ? param : undefined;
    const now = deps.now();
    const listed = (await data.befores("update-before", siteId, env, BEFORES_LISTED)).map((r) => r.id);
    // 一覧の外の「前」を先頭に足すのは、「同じ『前』で撮り直す」から古い「前」を指定したときに、別の「前」を既定にしないため
    const ids = requested !== undefined && !listed.includes(requested) ? [requested, ...listed] : listed;
    const befores = await Promise.all(ids.map(async (id): Promise<BeforeEntry> => {
      const docs = await data.beforeDocs(id);
      const pairable = updatePairing(site, env, docs, now) === undefined;
      const others = pairable ? (await data.afterRunsOf(id)).filter((r) => r.kind === "update-after" && r.state !== "rejected") : [];
      return { id, listed: listed.includes(id), docs, usedByOtherAfter: others.length > 0 };
    }));
    return page(c, updatePage({
      site, env, befores, requested, requestedInvalid: param !== undefined && requested === undefined, retake: c.req.query("retake") === "1",
      keys: { before: `ui-${randomUUID()}`, after: `ui-${randomUUID()}` }, now,
    }));
  });

  // 応答を 303 にするのは、再読み込みで送り直さないため。送り直しても同じキーなので run は 1 つ（計画 2.3）
  app.post("/sites/:siteId/update", async (c) => {
    const siteId = c.req.param("siteId");
    const body = await c.req.parseBody().catch(() => undefined);
    const input = body === undefined ? undefined : updateLaunchInput(siteId, body, c.get("user").email);
    const next = updateLink(siteId, body, c.req.query("retake") === "1");
    if (input === undefined) return notStarted(c, 400, "送った内容を読めませんでした。画面を開き直してください", next);
    const sites = await data.sites();
    if (sites === undefined) return notStarted(c, 503, "サイト設定を読めませんでした。しばらくしてから押し直してください", next);
    if (sites.find((s) => s.id === siteId)?.environments[input.env] === undefined) return notStarted(c, 400, "このサイト・環境ではこのチェックを使えません", TO_TOP);
    try {
      const started = await deps.launch(input);
      if (Result.isFailure(started)) return page(c, notPreparedPage(siteId), 409);
      return c.redirect(`/runs/${runIdOf(siteId, input.kind, input.idempotencyKey)}?exec=${encodeURIComponent(started.value)}`, 303);
    } catch (e) {
      deps.warn("launch_failed", { severity: "ERROR", siteId, kind: input.kind, message: messageOf(e) });
      return notStarted(c, 502, START_FAILED_TEXT, next);
    }
  });

  const afterRecorded = async (runId: string, id: string): Promise<AfterDecision> => {
    const p = await data.run(runId);
    if (p === undefined) return { kind: "stay" };
    const [results, approvals] = await Promise.all([data.results(p), data.approvals(runId)]);
    const after = afterDecision({ page: p, results, approvals, id, now: deps.now() });
    // 一覧の欄だけが正しい文書は、比較の画面では「見つかりません」になり、記録できたことも伝わらない
    return after.kind === "next" && (await data.result(runId, after.id)) === undefined ? { kind: "stay" } : after;
  };

  // 欄をここで検証しないのは、decide の strict スキーマと同じ検証を 2 か所に持たないため。応答を 303 にするのは、再読み込みで送り直さないため
  app.post("/runs/:runId/decisions", async (c) => {
    const runId = c.req.param("runId");
    if (!ID_PATTERN.test(runId)) return page(c, notFoundPage(), 404);
    const body = await c.req.parseBody().catch(() => undefined);
    const scope = body?.["scope"];
    const resultId = body?.["resultId"];
    const back = (code: NoticeCode) =>
      c.redirect(`/runs/${runId}${scope !== "run" && typeof resultId === "string" && ID_PATTERN.test(resultId) ? `/results/${resultId}` : ""}?done=${code}`, 303);
    if (body === undefined) return back("malformed");
    const comment = body["comment"] ?? "";
    const expected = body["expectedLatest"];
    // 本文の by などを入力に入れないのは、判断した人を本文から決める道を作らないため（判断した人は、入口が確かめた利用者）
    const input = {
      runId,
      target: scope === "run" ? { scope } : { scope, resultId },
      decision: body["decision"],
      // フォームの送信は改行を CRLF にするので、maxlength で止めた長さを decide の数え方で超えさせない
      comment: typeof comment === "string" ? comment.replaceAll("\r\n", "\n") : comment,
      expectedLatest: expected === undefined || expected === "" ? null : expected,
    };
    try {
      const out = await deps.decide(c.get("user"), input);
      if (Result.isFailure(out)) return back(noticeOf(out.error));
      if (scope === "run" || typeof resultId !== "string" || body["stay"] !== undefined) return back("recorded");
      const kept = out.value.baseline.kind === "kept" ? out.value.baseline.reason : undefined;
      // 例外を外の catch に渡さないのは、記録できた判断を「確かめられませんでした」と伝えないため
      const after = await afterRecorded(runId, resultId).catch((e: unknown) => {
        deps.warn("web_next_result_failed", { severity: "WARNING", runId, message: messageOf(e) });
        return { kind: "stay" } as const;
      });
      switch (after.kind) {
        case "stay": return back("recorded");
        case "next": return c.redirect(`/runs/${runId}/results/${after.id}?done=${movedNotice("next", kept)}`, 303);
        case "all_done": return c.redirect(`/runs/${runId}?done=${movedNotice("all_done", kept)}`, 303);
        case "left": return keptText(kept) === undefined ? c.redirect(`/runs/${runId}?done=recorded`, 303) : back("recorded");
      }
    } catch (e) {
      deps.warn("decision_failed", { severity: "ERROR", runId, ...targetOf(scope, resultId), message: messageOf(e) });
      return back("unknown");
    }
  });

  // 画面は 100 件ごとに分けて順に送る（1 回の要求を Cloud Run の要求の時間の上限に収めるため）
  app.post("/runs/:runId/decisions/batch", async (c) => {
    const runId = c.req.param("runId");
    if (!ID_PATTERN.test(runId)) return plain(c, 404, "見つかりません");
    // Origin の検査に加えて JSON に限るのは、別の origin から preflight 無しで送れる形（text/plain のフォーム）を受けないため
    if (c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return plain(c, 400, "送った内容を読めませんでした");
    const body = batchBodySchema.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return plain(c, 400, "送った内容を読めませんでした");
    const inputs = body.data.items.map((item) => {
      const o: object = typeof item === "object" && item !== null ? item : {};
      return { runId, target: { scope: "visual", resultId: Reflect.get(o, "resultId") }, decision: "approve", comment: "", expectedLatest: Reflect.get(o, "expectedLatest") };
    });
    const report = await deps.decideBatch(c.get("user"), inputs);
    for (const i of report.items) {
      if (i.kind === "unknown") deps.warn("decision_failed", { severity: "ERROR", runId, ...targetOf("visual", inputs[i.index]?.target.resultId), index: i.index, message: i.message });
    }
    return c.json(
      { recorded: report.recorded, stale: report.stale, items: report.items.map((i) => ({ index: i.index, kind: i.kind, text: batchText(i) })) },
      200,
      { "cache-control": "no-store", "x-content-type-options": "nosniff" },
    );
  });

  app.get("/sites/:siteId/release-check", async (c) => {
    const siteId = c.req.param("siteId");
    const sites = await data.sites();
    if (sites === undefined) return page(c, showFailedPage(c, CONFIG_UNREADABLE_TEXT), 503);
    const site = sites.find((s) => s.id === siteId);
    if (!releaseCheckable(site)) return page(c, notFoundPage(), 404);
    const param = c.req.query("before");
    const requested = param !== undefined && BEFORE_RUN_ID_PATTERN.test(param) ? param : undefined;
    const rawSha = c.req.query("sha");
    const unreadable = (event: string) => (e: unknown) => {
      deps.warn(event, { severity: "WARNING", siteId, message: messageOf(e) });
      return "unreadable" as const;
    };
    const [befores, latest, afters] = await Promise.all([
      (async () => {
        const listed = (await data.befores("release-before", siteId, "stg", BEFORES_LISTED)).map((r) => r.id);
        // 一覧の外の「前」を先頭に足すのは、「同じ『前』で撮り直す」から古い「前」を指定したときに、別の「前」を既定にしないため
        const ids = requested !== undefined && !listed.includes(requested) ? [requested, ...listed] : listed;
        return Promise.all(ids.map(async (id) => ({ id, listed: listed.includes(id), docs: await data.beforeDocs(id) })));
      })().catch(unreadable("web_befores_unreadable")),
      data.latestDeployment(siteId).catch(unreadable("web_latest_deployment_unreadable")),
      data.releaseAfters(siteId, RELEASE_AFTERS_READ).catch(unreadable("web_release_afters_unreadable")),
    ]);
    const sha = rawSha === undefined ? undefined : normalizeSha(rawSha);
    return page(c, releaseCheckPage({
      site, befores, latest, afters, requested, requestedInvalid: param !== undefined && requested === undefined, sha,
      keys: { before: `ui-${randomUUID()}`, after: `ui-${randomUUID()}` }, viewer: c.get("user").email, digest: deps.captureDigest, now: deps.now(),
    }));
  });

  // 応答を 303 にするのは、再読み込みで送り直さないため。送り直しても同じキーなので run は 1 つ（計画 2.3）
  app.post("/sites/:siteId/release-check", async (c) => {
    const siteId = c.req.param("siteId");
    const body = await c.req.parseBody().catch(() => undefined);
    const input = body === undefined ? undefined : releaseLaunchInput(siteId, body, c.get("user").email);
    const next = releaseCheckLink(siteId, body);
    const sent = sentTexts(body, { releaseId: "リリース ID" });
    if (input === "invalid_sha") return notStarted(c, 400, "commit SHA は 40 桁の 16 進で入力してください", next, sent);
    if (input === undefined) return notStarted(c, 400, "送った内容を読めませんでした。画面を開き直してください", next, sent);
    const sites = await data.sites();
    if (sites === undefined) return notStarted(c, 503, "サイト設定を読めませんでした。しばらくしてから押し直してください", next, sent);
    if (!releaseCheckable(sites.find((s) => s.id === siteId))) return notStarted(c, 400, "このサイトではリリース前チェックを使えません", TO_TOP, sent);
    try {
      const started = await deps.launch(input);
      if (Result.isFailure(started)) return page(c, notPreparedPage(siteId, sent), 409);
      return c.redirect(`/runs/${runIdOf(siteId, input.kind, input.idempotencyKey)}?exec=${encodeURIComponent(started.value)}`, 303);
    } catch (e) {
      deps.warn("launch_failed", { severity: "ERROR", siteId, kind: input.kind, message: messageOf(e) });
      return notStarted(c, 502, START_FAILED_TEXT, next, sent);
    }
  });

  /** 本番デプロイの判定は業務システム（kind: app）だけ。sites が undefined なら設定を読めていない */
  const releaseSite = async (siteId: string) => {
    if (!idSchema.safeParse(siteId).success) return { kind: "not_found" } as const;
    const sites = await data.sites();
    if (sites === undefined) return { kind: "unknown", name: siteId } as const;
    const site = sites.find((s) => s.id === siteId);
    return site?.kind === "app" ? ({ kind: "app", name: site.name, notify: notifiesChannel(site), releaseCheck: releaseCheckable(site) } as const) : ({ kind: "not_found" } as const);
  };

  app.get("/sites/:siteId/release", async (c) => {
    const siteId = c.req.param("siteId");
    const site = await releaseSite(siteId);
    if (site.kind === "not_found") return page(c, notFoundPage(), 404);
    const rawSha = c.req.query("sha");
    // 記録できたか分からない（unknown）ときは同じキーを引き継ぎ、押し直しを二度押しとして 1 件にまとめる。
    // 新しいキーで押し直すと、1 本目がコミット済みなら記録が重なり、区切りが後ろへずれて間の「後」が判定から外れるため
    const unknownKey = c.req.query("done") === "unknown" ? c.req.query("key") : undefined;
    const candidate = unknownKey !== undefined && KEY_PATTERN.test(unknownKey) ? unknownKey : undefined;
    const view = await deps.release.view(siteId, rawSha, candidate);
    // 記録済みのキーは、その記録が最新で版が画面と同じとき（押し直しが二度押しになるだけ）に限って引き継ぐ。
    // それ以外で押すと、判定も区切りの更新もせずに成功か key_conflict が返り、記録したつもりで記録されないため
    const keepable = (k: string): boolean => view.keyRecorded !== true || (view.latest?.id === deploymentId(siteId, k) && view.latest.doc.sha === view.sha);
    const kept = candidate !== undefined && keepable(candidate) ? candidate : undefined;
    const key = kept ?? `ui-${randomUUID()}`;
    // 引き継がない記録済みのキーは、unknown の「自分の記録が無ければ押し直す」の代わりに記録済みと伝える。最新の記録が他人のものだと、自分の記録が画面に出ないため
    const done = candidate !== undefined && kept === undefined && view.keyRecorded === true ? "unknown_recorded" : c.req.query("done");
    return page(c, releasePage({ siteId, siteName: site.name, releaseCheck: site.kind === "app" && site.releaseCheck, view, key, retry: key === kept, ...(rawSha === undefined ? {} : { rawSha }), ...(done === undefined ? {} : { done }) }));
  });

  // 応答を 303 にするのは、再読み込みで送り直さないため（判断の POST と同じ）
  app.post("/sites/:siteId/deployments", async (c) => {
    const siteId = c.req.param("siteId");
    const site = await releaseSite(siteId);
    if (site.kind === "not_found") return page(c, notFoundPage(), 404);
    const body = await c.req.parseBody().catch(() => undefined);
    // 存在しないサイトに deploymentGuards を作らないよう、設定を読めないときは記録しない
    if (site.kind === "unknown") {
      const sent = sentTexts(body, { sha: "commit SHA", bypassReason: "迂回の理由" });
      return page(c, refusedPage({ title: "記録できませんでした", text: "サイト設定を読めないため記録できません。しばらくしてから開き直してください", next: judgmentLink(siteId, body), ...(sent === undefined ? {} : { sent }) }), 503);
    }
    const done = body === undefined
      ? "malformed"
      : await deps.release.record(c.get("user"), siteId, { name: site.name, notify: site.notify }, body).catch((e: unknown) => {
          deps.warn("deployment_failed", { severity: "ERROR", siteId, message: messageOf(e) });
          return "unknown" as const;
        });
    const sha = body === undefined || done === "invalid_sha" || done === "malformed" ? undefined : returnSha(body);
    const key = done === "unknown" && body !== undefined && typeof body["key"] === "string" && KEY_PATTERN.test(body["key"]) ? body["key"] : undefined;
    return c.redirect(`/sites/${encodeURIComponent(siteId)}/release?${sha === undefined ? "" : `sha=${sha}&`}${key === undefined ? "" : `key=${key}&`}done=${done}`, 303);
  });

  app.route("/", siteRoutes({ ...deps.sites, data: deps.data, launch: deps.launch, now: deps.now, warn: deps.warn }));

  app.notFound((c) => page(c, notFoundPage(), 404));
  app.onError((e, c) => {
    deps.warn("web_error", { severity: "ERROR", path: c.req.path, message: e.message });
    if (/^\/(?:files|static)\/|\/decisions\/batch$/.test(c.req.path)) return plain(c, 500, "画面を表示できませんでした");
    if (c.req.method === "GET" || c.req.method === "HEAD") return page500(c, showFailedPage(c, "画面を表示できませんでした。しばらくしてから、もう一度開いてください"));
    // 送った内容を出さないのは、どの操作の本文か分からないまま出すと、パスワードが混ざるため
    return page500(c, refusedPage({
      title: "操作できたか分かりません", uncertain: true, next: TO_TOP,
      text: "送った操作ができたか確かめられませんでした。押し直す前に、画面を開いて確かめてください。書いた内容は残っていないことがあります",
    }));
  });
  return app;
}

// ---- 入口 ----

const USERS_TTL_MS = 60_000;
/** 成功した対応表だけを 60 秒覚える。1 回の記録の DM が何通も対応表に落ちても、同じ設定を重ねて読まないため（失敗は覚えずに投げる） */
export function cachedUsers(load: () => Promise<Readonly<Record<string, string>>>, now: () => number = Date.now): () => Promise<Readonly<Record<string, string>>> {
  let cached: Readonly<{ at: number; users: Promise<Readonly<Record<string, string>>> }> | undefined;
  return () => {
    if (cached !== undefined && now() - cached.at < USERS_TTL_MS) return cached.users;
    const users = load();
    const entry = { at: now(), users };
    cached = entry;
    users.catch(() => {
      if (cached === entry) cached = undefined;
    });
    return users;
  };
}

/** 記録の後の投稿と DM を打ち切るまでの時間。Cloud Run の要求の時間の上限（既定 300 秒）に、記録までの読み書きと合わせて収める */
const POST_COMMIT_TIMEOUT_MS = 120_000;

/** Cloud Run は JSON 1 行の severity を重大度として読む。event を後に置くのは、fields の欄で監査ログの sink が絞る event を偽らせないため */
export const jsonLog: Warn = (event, fields) => {
  const { severity = "INFO", ...rest } = fields;
  process.stdout.write(`${JSON.stringify({ severity, ...rest, event })}\n`);
};

export const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

/** Terraform が渡す枠の一覧。無ければ空（空き枠が 0 になり、足せない） */
export const slotsFromEnv = (value: string | undefined): readonly string[] => (value ? value.split(",").map((s) => slotSchema.parse(s)) : []);

export function portFromEnv(env: Readonly<Record<string, string | undefined>>): number {
  // z.coerce を使わないのは、空の PORT が 0（空いているポート）になり、黙って別のポートで待ち受けるため
  const port = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().max(65535)).default(8080).safeParse(env["PORT"]);
  return port.success ? port.data : fail(`PORT は 0〜65535 の整数で指定してください: ${env["PORT"]}`);
}

/** 入れた人のメールと利用者 ID を、DM の宛先のために残す */
export const mattermostLogin = (config: MattermostLoginConfig, db: Firestore, warn: Warn): MattermostLogin =>
  ({ config, identify: mattermostIdentity(config, { warn, onAllowed: (user, userId) => recordLogin(db, user.email, userId, new Date()) }) });

/** 画面を、利用者の確かめ方だけを入口に選ばせて組み立てる */
export async function openApp(config: PlatformConfig, entrance: Entrance | ((db: Firestore) => Entrance)): Promise<Readonly<{ app: Hono<WebEnv>; db: Firestore }>> {
  // 待ち受けの前にプロジェクトを決めるのは、決まらないまま要求を受けて全てを 500 にしないため
  const { platform, db } = await openPlatform(config)
    .then((p) => ({ platform: p, db: p.db() }))
    .catch((e: unknown) => fail(`GCP のプロジェクトか、手元のエミュレーターを決められません: ${e instanceof Error ? e.message : String(e)}`));
  const stores = platform.blobs();
  const generation = async () => (await readActiveGeneration(stores.config)).generation;
  const approvals: ApprovalDeps = {
    db,
    now: () => new Date(),
    newAuditId: randomUUID,
    artifacts: stores.artifacts,
    copyToBaselines: stores.copyToBaselines,
    log: jsonLog,
  };
  const workflow = platform.workflows();
  const preparations = firestorePreparations(db);
  const app = createApp({
    data: firestoreData(db, sitesOrWarn(async () => (await generation()).sites, jsonLog), jsonLog),
    blobs: stores,
    now: Date.now,
    warn: jsonLog,
    decide: (by, input) => decide(approvals, by, input),
    decideBatch: (by, inputs) => decideBatch(approvals, by, inputs),
    release: releasePort({
      db,
      now: () => new Date(),
      newAuditId: randomUUID,
      notifier: notifierFromEnv(process.env, { log: jsonLog, loadUsers: cachedUsers(async () => (await generation()).mattermostUsers), recordedUser: (email) => recordedUserId(db, email, new Date()) }),
      log: jsonLog,
      postCommitTimeoutMs: POST_COMMIT_TIMEOUT_MS,
    }),
    launch: workflowsLauncher(workflow.start, launchable(stores.config, preparations)),
    sites: {
      config: stores.config,
      preparations,
      secrets: config.kind === "local" ? fileWriter(join(config.dir, "secrets")) : secretManagerWriter(new SecretManagerServiceClient(), platform.project),
      changes: firestoreSiteChanges({ db, log: jsonLog, newAuditId: randomUUID }),
      deployLock: async () => {
        const lock = await readDeployLock(db);
        return lock === undefined ? undefined : { holder: lock.holder, acquiredAt: dateOf(lock.acquiredAt) };
      },
      slots: slotsFromEnv(process.env["VG_CAPTURE_SLOTS"]),
      staticEgressSlots: slotsFromEnv(process.env["VG_STATIC_EGRESS_SLOTS"]),
      allowPrivateHosts: config.kind === "local",
    },
    executionState: workflow.executionState,
    ...(process.env["VG_CAPTURE_IMAGE_DIGEST"] ? { captureDigest: process.env["VG_CAPTURE_IMAGE_DIGEST"] } : {}),
    ...(typeof entrance === "function" ? entrance(db) : entrance),
  });
  return { app, db };
}

/** hostname を省くと全てのアドレスで待ち受ける（Cloud Run は外から届くことを求める） */
export function listen(fetch: (req: Request) => Response | Promise<Response>, where: Readonly<{ port: number; hostname?: string }>, db: Firestore): void {
  const server = serve({ fetch, ...where }, (info) => console.log(`listening on ${info.port}`));
  // Firestore を閉じるのは、処理中の要求が終わって待ち受けが閉じた後（途中の読み取りを 500 にしないため）
  process.once("SIGTERM", () => server.close(() => void db.terminate()));
}

async function main(): Promise<void> {
  if (process.argv.includes("--self-check")) {
    console.log(`ok ${Object.keys(VIEWPORTS).join(",")}`);
    return;
  }
  const port = portFromEnv(process.env);
  const entry = entryFromEnv(process.env);
  if (Result.isFailure(entry)) return fail(entry.error);
  const keys = keyStoreFromEnv(process.env, jsonLog);
  if (Result.isFailure(keys)) return fail(keys.error);
  const config = loadPlatformConfig(process.env);
  if (Result.isFailure(config)) return fail(config.error);
  const { value } = entry;
  const entrance = (db: Firestore): Entrance => value.kind === "iap"
    ? { verify: iapVerify({ audience: value.audience, keys: keys.value }), scheme: "https" }
    : { login: mattermostLogin(value.config, db, jsonLog) };
  const { app, db } = await openApp(config.value, entrance);
  listen(app.fetch, { port }, db);
}

if (import.meta.main) await main();
