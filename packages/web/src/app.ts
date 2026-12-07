import type { Readable } from "node:stream";
import { Firestore } from "@google-cloud/firestore";
import { Storage } from "@google-cloud/storage";
import { serve } from "@hono/node-server";
import { Result } from "@praha/byethrow";
import { VIEWPORTS } from "@vg/shared/config";
import { baselineObjectPath } from "@vg/shared/models";
import { GoogleAuth } from "google-auth-library";
import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  cachedSites, firestoreData, gcsBlobs, isCountableResult, loadActiveSites,
  type Blobs, type BucketName, type ResultView, type RunPage, type SummaryView, type WebData, type Warn,
} from "./data.ts";
import { AUDIENCE_PATTERN, IAP_JWT_HEADER, keyStoreFromEnv, verifyIap, type IapError, type IapUser } from "./iap.ts";
import { APP_CSS, APP_JS } from "./static.ts";
import { isDone, notFoundPage, pendingFor, resultPage, runPage, siteStatus, topPage, type ImageRef, type RejectVersions, type SiteStatus } from "./views.ts";

export type Verify = (token: string | undefined) => Result.ResultAsync<IapUser, IapError>;
export type AppDeps = Readonly<{ data: WebData; blobs: Blobs; verify: Verify; now: () => number; warn: Warn }>;

/** 画面の応答のヘッダー（spec §5.8）。スクリプトは同じ origin の /static/app.js だけ */
export const PAGE_HEADERS = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
} as const;

/** 中継で返す型は拡張子だけで決める（GCS のメタデータは使わない。spec §6） */
const RELAY_TYPES: ReadonlyMap<string, Readonly<{ type: string; download: boolean }>> = new Map([
  ["png", { type: "image/png", download: false }],
  ["ndjson", { type: "application/x-ndjson", download: true }],
]);
const relayType = (name: string) => {
  const ext = /\.([a-z]+)$/.exec(name)?.[1];
  return ext === undefined ? undefined : RELAY_TYPES.get(ext);
};
const RELAY_BUCKETS: ReadonlySet<string> = new Set<BucketName>(["artifacts", "baselines"]);
const RELAY_COMMON = { "x-content-type-options": "nosniff", "content-security-policy": "sandbox" } as const;

/**
 * hono は %2F を / に戻すので、Firestore の別の文書のパスにさせないよう ID の形を絞る。
 * __.*__ は Firestore が文書 ID に使わせないので、読みに行かずに 404 にする（approve の ID の規則と同じ）
 */
const ID_PATTERN = /^(?!__.*__$)[A-Za-z0-9_-]{1,200}$/;

type Env = { Variables: { user: IapUser } };

/** 文字だけの応答。中継の経路にも返すので、中継と同じく sandbox を付ける */
const plain = (c: Context, status: 401 | 404 | 502 | 503 | 500, text: string) =>
  c.body(text, status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "sandbox" });

const page = async (c: Context, view: unknown, status: 200 | 404 = 200) => c.body(String(await view), status, { "content-type": "text/html; charset=utf-8", ...PAGE_HEADERS });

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

const siteCounts = (siteId: string, s: SummaryView) => ({
  pending: pendingFor(siteId, s.needsDecision),
  unconfirmed: s.perSite[siteId]?.unconfirmed ?? 0,
  failedShards: s.failedShards.some((id) => id.startsWith(`${siteId}_`)),
});

/** summaryOf は 1 回の要求の中で覚える（毎日の見守りの run は複数のサイトで同じなので、サイトごとに読み直さない） */
async function topStatus(data: WebData, siteId: string, summaryOf: (runId: string) => Promise<SummaryView | undefined>): Promise<SiteStatus | undefined> {
  const rows = await data.latestDailyRuns(siteId, 5);
  const done = rows.find(isDone);
  const summary = done === undefined ? undefined : await summaryOf(done.id);
  return siteStatus(rows, (r) => (r.id === done?.id && summary !== undefined ? siteCounts(siteId, summary) : undefined));
}

/** 「前」の画像。missing は「前」の run の撮影画像か、撮った時点の基準の画像（今の baselines 文書は読まない） */
/** 「前」の run の画像の期限を過ぎていれば "expired"（画面は「保存期間が過ぎています」と出す） */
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
    const expiresAt = beforePage?.summary?.imagesExpireAt[r.siteId];
    const expired = expiresAt !== undefined && now >= expiresAt.toMillis();
    if (beforePage === undefined || before?.images.shot === undefined || !isCountableResult(beforePage, before)) return undefined;
    return expired ? "expired" : { bucket: "artifacts", path: before.images.shot };
  }
  if (r.baselineVersion === undefined) return undefined;
  const pageKey = id.slice(id.lastIndexOf("_") + 1);
  return { bucket: "baselines", path: baselineObjectPath({ siteId: r.siteId, env: r.env, role: r.role, viewport: r.viewport, pageKey }, r.baselineVersion) };
}

/** 拒否の案内に並べる版（計画 3.1）。version_mismatch は STG が返した版、no_valid_before は「前」の版 */
async function rejectVersions(data: WebData, p: RunPage): Promise<RejectVersions> {
  if (p.run.state !== "rejected") return {};
  const observed = p.run.shards.map((id) => p.shards[id]?.observedVersion).find((v) => v !== undefined);
  const before = p.run.rejectReason === "no_valid_before" && p.run.beforeRunId !== undefined && ID_PATTERN.test(p.run.beforeRunId)
    ? (await data.run(p.run.beforeRunId).catch(() => undefined))?.run.stgVersionBefore
    : undefined;
  return { ...(observed === undefined ? {} : { observed }), ...(before === undefined ? {} : { before }) };
}

/**
 * Readable.toWeb を使わないのは、node:stream/web の型が Response の受ける global の ReadableStream と合わないため。
 * 利用者が離れて取り消されたら元のストリームを壊し、GCS の要求も止める
 */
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


export function createApp(deps: AppDeps): Hono<Env> {
  const { data, blobs } = deps;
  const app = new Hono<Env>();

  app.use("*", async (c, next) => {
    const verified = await deps.verify(c.req.header(IAP_JWT_HEADER));
    if (Result.isFailure(verified)) {
      if (verified.error.kind === "keys_unavailable") return plain(c, 503, "IAP の公開鍵を取得できません。しばらくしてから開き直してください");
      deps.warn("iap_rejected", { severity: "WARNING", cause: verified.error.cause, path: c.req.path });
      return plain(c, 401, "ログインを確かめられませんでした");
    }
    c.set("user", verified.value);
    await next();
  });

  app.get("/static/app.css", (c) => c.body(APP_CSS, 200, { "content-type": "text/css; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "private, max-age=300" }));
  app.get("/static/app.js", (c) => c.body(APP_JS, 200, { "content-type": "text/javascript; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "private, max-age=300" }));

  app.get("/files/:bucket/*", async (c) => {
    const bucket = c.req.param("bucket");
    const name = RELAY_BUCKETS.has(bucket) ? objectName(c.req.url, `/files/${bucket}/`) : undefined;
    const kind = name === undefined ? undefined : relayType(name);
    const notFound = () => c.body("見つかりません", 404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...RELAY_COMMON });
    if (name === undefined || kind === undefined || (bucket !== "artifacts" && bucket !== "baselines")) return notFound();
    let stream: Readable | undefined;
    try {
      stream = await blobs.open(bucket, name);
    } catch (e) {
      deps.warn("relay_failed", { severity: "WARNING", bucket, message: e instanceof Error ? e.message : String(e) });
      return c.body("読み込めませんでした", 502, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...RELAY_COMMON });
    }
    if (stream === undefined) return notFound();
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
    const summaries = new Map<string, Promise<SummaryView | undefined>>();
    const summaryOf = (runId: string): Promise<SummaryView | undefined> => {
      const hit = summaries.get(runId);
      if (hit !== undefined) return hit;
      const read = data.summary(runId);
      summaries.set(runId, read);
      return read;
    };
    const statuses = await Promise.all(
      siteIds.map(async (siteId) => {
        try {
          return { siteId, status: await topStatus(data, siteId, summaryOf) };
        } catch (e) {
          deps.warn("web_site_status_failed", { severity: "WARNING", siteId, message: e instanceof Error ? e.message : String(e) });
          return { siteId, status: undefined };
        }
      }),
    );
    return page(c, topPage({ sites, statuses, recent }));
  });

  app.get("/runs/:runId", async (c) => {
    const runId = c.req.param("runId");
    if (!ID_PATTERN.test(runId)) return page(c, notFoundPage(), 404);
    const p = await data.run(runId);
    if (p === undefined) return page(c, notFoundPage(), 404);
    const [results, approvals, sites, versions] = await Promise.all([isDone(p) ? data.results(p) : [], data.approvals(runId), data.sites(), rejectVersions(data, p)]);
    return page(c, runPage({ page: p, results, approvals, sites, versions }));
  });

  app.get("/runs/:runId/results/:resultId", async (c) => {
    const runId = c.req.param("runId");
    const id = c.req.param("resultId");
    if (!ID_PATTERN.test(runId) || !ID_PATTERN.test(id)) return page(c, notFoundPage(), 404);
    const [p, r] = await Promise.all([data.run(runId), data.result(runId, id)]);
    if (p === undefined || r === undefined || !isDone(p) || !isCountableResult(p, r)) return page(c, notFoundPage(), 404);
    const [before, approvals, sites] = await Promise.all([beforeImage(data, deps.warn, deps.now(), p, id, r), data.approvals(runId), data.sites()]);
    const images = {
      ...(before === undefined || before === "expired" ? {} : { before }),
      ...(r.images.shot === undefined ? {} : { after: { bucket: "artifacts" as const, path: r.images.shot } }),
      ...(r.images.diff === undefined ? {} : { diff: { bucket: "artifacts" as const, path: r.images.diff } }),
    };
    return page(c, resultPage({ page: p, id, result: r, images, beforeExpired: before === "expired", approvals, sites, now: deps.now() }));
  });

  app.notFound((c) => page(c, notFoundPage(), 404));
  app.onError((e, c) => {
    deps.warn("web_error", { severity: "ERROR", path: c.req.path, message: e.message });
    return plain(c, 500, "画面を表示できませんでした");
  });
  return app;
}

// ---- 入口 ----

/** Cloud Run は JSON 1 行の severity を重大度として読む */
const jsonLog: Warn = (event, fields) => {
  const { severity = "INFO", ...rest } = fields;
  process.stdout.write(`${JSON.stringify({ severity, event, ...rest })}\n`);
};

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

async function main(): Promise<void> {
  if (process.argv.includes("--self-check")) {
    console.log(`ok ${Object.keys(VIEWPORTS).join(",")}`);
    return;
  }
  // z.coerce を使わないのは、空の PORT が 0（空いているポート）になり、黙って別のポートで待ち受けるため
  const port = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().max(65535)).default(8080).safeParse(process.env["PORT"]);
  if (!port.success) return fail(`PORT は 0〜65535 の整数で指定してください: ${process.env["PORT"]}`);
  const audience = process.env["VG_IAP_AUDIENCE"] ?? "";
  if (!AUDIENCE_PATTERN.test(audience)) return fail(`VG_IAP_AUDIENCE は /projects/<番号>/locations/<region>/services/<名前> の形で指定してください: ${audience}`);
  const keys = keyStoreFromEnv(process.env, jsonLog);
  if (Result.isFailure(keys)) return fail(keys.error);
  // 待ち受けの前にプロジェクトを決めるのは、決まらないまま要求を受けて全てを 500 にしないため
  const project = await new GoogleAuth().getProjectId().catch((e: unknown) => fail(`GCP のプロジェクトを決められません: ${e instanceof Error ? e.message : String(e)}`));
  const db = new Firestore({ projectId: project });
  const storage = new Storage({ projectId: project });
  const sites = cachedSites(() => loadActiveSites(storage.bucket(`${project}-config`)), jsonLog);
  const app = createApp({
    data: firestoreData(db, sites, jsonLog),
    blobs: gcsBlobs(storage, project),
    verify: (token) => verifyIap(token, { audience, keys: keys.value }),
    now: Date.now,
    warn: jsonLog,
  });
  const server = serve({ fetch: app.fetch, port: port.data }, (info) => console.log(`listening on ${info.port}`));
  // Firestore を閉じるのは、処理中の要求が終わって待ち受けが閉じた後（途中の読み取りを 500 にしないため）
  process.once("SIGTERM", () => server.close(() => void db.terminate()));
}

if (import.meta.main) await main();
