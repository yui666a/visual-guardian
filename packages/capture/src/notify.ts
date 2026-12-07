import { Result } from "@praha/byethrow";
import { z } from "zod";
import type { Env } from "@vg/shared/config";
import { shardId, type RejectReason, type RunKind } from "@vg/shared/models";

export type Log = (event: string, fields: Readonly<Record<string, unknown>>) => void;

// ---- 投稿の文 ----

const KIND_NAMES = {
  daily: "毎日の見守り",
  "release-before": "リリース前チェック（デプロイ前）",
  "release-after": "リリース前チェック（デプロイ後）",
  "update-before": "更新前後チェック（更新前）",
  "update-after": "更新前後チェック（更新後）",
} as const satisfies Record<RunKind, string>;

/** 設定の値でも、誤記でメンションやコードの書式が効かないよう、全角に置き換える */
export const plainText = (s: string): string => s.replaceAll("@", "＠").replaceAll("`", "｀").replace(/[\r\n]+/g, " ");

// run の configSnapshot は siteSchema の出力だが、スキーマが変わった後の古い run も通知できるよう、使う欄だけを読む
const siteViewSchema = z.object({ name: z.string(), notify: z.boolean().default(true) });
type SiteView = Readonly<{ id: string; name: string; notify: boolean }>;

export type RunView = Readonly<{ kind: RunKind; env: Env; siteIds: readonly string[]; configSnapshot: Readonly<Record<string, unknown>>; ingestShards?: readonly string[] }>;

export function siteViews(run: Pick<RunView, "siteIds" | "configSnapshot">): readonly SiteView[] {
  return run.siteIds.map((id) => {
    const parsed = siteViewSchema.safeParse(run.configSnapshot[id]);
    // 読めないサイトを notify: true にしないのは、notify: false のサイトの件数をチャンネルに出しうるため（撮影ジョブの失敗の行は notify にかかわらず出る）。
    // サイト id は書式を検証済み（英小文字と数字）なので、名前の代わりにそのまま出せる
    return parsed.success ? { id, name: plainText(parsed.data.name), notify: parsed.data.notify } : { id, name: id, notify: false };
  });
}

const countsSchema = z.object({
  captured: z.number(),
  unchanged: z.number(),
  changed: z.number(),
  new: z.number(),
  missing: z.number(),
  unconfirmed: z.number(),
  carried: z.number(),
  attention: z.number(),
});
type Counts = z.output<typeof countsSchema>;
const COUNT_KEYS = ["captured", "unchanged", "changed", "new", "missing", "unconfirmed", "carried", "attention"] as const satisfies readonly (keyof Counts)[];

/** runSummaries/{runId} のうち、投稿に使う欄 */
export const summaryViewSchema = z.object({ perSite: z.record(z.string(), countsSchema), failedShards: z.array(z.string()) });
export type SummaryView = z.output<typeof summaryViewSchema>;

/** runs/{runId}/shards/{shardId} のうち、投稿に使う欄 */
export const shardViewSchema = z.object({
  status: z.string().optional(),
  ingest: z.string().optional(),
  error: z.string().optional(),
  offOriginUrlCount: z.number().optional(),
  skippedUrlCount: z.number().optional(),
  loginFailedRoles: z.array(z.string()).optional(),
  observedVersion: z.string().optional(),
});
export type ShardView = z.output<typeof shardViewSchema>;

export type Audience = "channel" | "person";

const BEFORE_KINDS: ReadonlySet<RunKind> = new Set(["release-before", "update-before"]);
/** 比べずに撮るだけの種類（「前」）の集計は起動した人あて、ほかは通知チャンネル */
export const audienceOf = (kind: RunKind): Audience => (BEFORE_KINDS.has(kind) ? "person" : "channel");

const JOB_FAILED = "撮影ジョブが失敗しました";
// 原因を添えないのは、ingest_failed が設定を読めない・results の後のシャードの書き込みの失敗も含み、取り込みが書かずに落ちたときは撮影が成功したかも分からないため
const INGEST_FAILED = "取り込みに失敗しました";
/** notify: false のサイトでもチャンネルに出す失敗。本システムの失敗で結果が 1 件も届かないため */
const ALWAYS_POSTED: ReadonlySet<string> = new Set([JOB_FAILED, INGEST_FAILED]);

/** ingested は取り込みに回したシャードか。回したのに ingest が無いのは、取り込みが書かずに落ちたとき（計画 7 章。finalize の集計と同じ条件） */
function failureReason(s: ShardView | undefined, ingested: boolean): string {
  if (ingested && s?.ingest === undefined) return INGEST_FAILED;
  if (s === undefined) return JOB_FAILED;
  if (s.ingest === "failed") return s.error === "ingest_failed" ? INGEST_FAILED : JOB_FAILED;
  switch (s.status) {
    case "busy":
      return "別のチェックが実行中のため確認できませんでした";
    case "lock_check_failed":
      return "ロックの状態を確かめられず確認できませんでした";
    case "sitemap_failed":
      if (s.error === "too_many_urls") return "URL が 5,000 件を超えたため撮りませんでした";
      if (s.error === "sitemap_shrunk") return "サイトマップのページが基準画像の半分未満に減ったため確認できませんでした（正当な減少なら縮小を受け入れて撮り直してください）";
      return "サイトマップを取得できず確認できませんでした";
    case "version_changed":
      return "撮影中に STG の版が変わりました";
    default:
      return JOB_FAILED;
  }
}

const headingOf = (runId: string, kind: RunKind): string =>
  kind !== "daily" ? KIND_NAMES[kind] : runId.startsWith("ops-") ? "毎日の見守りの撮り直し" : "昨夜のチェック";

/** runs/{runId}/results の status: changed のうち、投稿に使う欄 */
export type ChangeView = Readonly<{ id: string; siteId: string; env: Env; carriedFrom?: string; firstSeenAt: Date; notifyImage?: string }>;

type ChangeInput = Readonly<{ run: RunView; shards: Readonly<Record<string, ShardView | undefined>>; audience: Audience; changes: readonly ChangeView[] }>;

const countedSites = (run: RunView, audience: Audience): readonly SiteView[] => (audience === "channel" ? siteViews(run).filter((s) => s.notify) : siteViews(run));
// finalize の readCountableResults と同じ条件。落ちたシャードにも results は残るが、件数に入らないので画像にも日数にも使わない
const countable = (s: ShardView | undefined): boolean => s?.status === "ok" && s.ingest === "ok";

/** 件数に数えた results（件数に数えるサイト、集計に数えたシャード、run の環境）。持ち越しの日数と画像の候補の両方がここを通る */
export function countedChanges(input: ChangeInput): readonly ChangeView[] {
  const { run, shards, audience, changes } = input;
  const sites = new Set(countedSites(run, audience).map((s) => s.id));
  return changes.filter((c) => c.env === run.env && sites.has(c.siteId) && countable(shards[shardId(c.siteId, run.env)]));
}

/**
 * 添付する画像の候補のパス。サイトごとの id の昇順の列から 1 枚ずつ順に取る（各サイトの 1 枚目、各サイトの 2 枚目、…）。
 * id の昇順だけにしないのは、id がサイト id で始まるので、名前の順で先頭のサイトの画像だけが付き、後ろのサイトの崩れが画像に出ないため。
 * 決まった順なので、同じ run の送り直しでも同じ画像になる
 */
export function notifyImages(input: ChangeInput): readonly string[] {
  const sorted = countedChanges(input)
    .filter((c) => c.carriedFrom === undefined)
    .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .flatMap((c) => (c.notifyImage === undefined ? [] : [{ siteId: c.siteId, path: c.notifyImage }]));
  const perSite = [...Map.groupBy(sorted, (c) => c.siteId).values()];
  const rounds = perSite.reduce((n, paths) => Math.max(n, paths.length), 0);
  return Array.from({ length: rounds }, (_, i) => perSite.flatMap((paths) => paths.slice(i, i + 1).map((c) => c.path))).flat();
}

const DAY_MS = 24 * 60 * 60 * 1000;
const jstDay = (d: Date): number => Math.floor((d.getTime() + 9 * 60 * 60 * 1000) / DAY_MS);

function carriedSince(carried: readonly ChangeView[], startedAt: Date): string {
  if (carried.length === 0) return "（前回からの持ち越し）";
  const oldest = carried.reduce((t, c) => Math.min(t, c.firstSeenAt.getTime()), Infinity);
  const days = jstDay(startedAt) - jstDay(new Date(oldest));
  return days > 0 ? `（${days} 日前から）` : "（今日から）";
}

/** VG_WEB_URL を https の URL として読み、origin だけを返す（末尾の / やパスは捨てる）。無い・不正なら undefined */
export function webOrigin(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const url = z.url({ protocol: /^https$/ }).safeParse(env["VG_WEB_URL"]);
  return url.success ? new URL(url.data).origin : undefined;
}

const total = (c: Counts): number => c.captured + c.unchanged + c.changed + c.new + c.missing + c.unconfirmed;
const countLine = (label: string, n: number, suffix = ""): readonly string[] => (n > 0 ? [`${label} ${n} 件${suffix}`] : []);

/** 集計の投稿。送るものが無い（チャンネルあてで、全てのサイトが notify: false で、失敗も無い）ときは undefined */
export function summaryMessage(input: Readonly<{
  runId: string;
  run: RunView;
  summary: SummaryView;
  shards: Readonly<Record<string, ShardView | undefined>>;
  audience: Audience;
  changes: readonly ChangeView[];
  startedAt: Date;
  webOrigin: string | undefined;
}>): string | undefined {
  const { runId, run, summary, shards, audience } = input;
  const sites = siteViews(run);
  const counted = countedSites(run, audience);
  const sum: Counts = { captured: 0, unchanged: 0, changed: 0, new: 0, missing: 0, unconfirmed: 0, carried: 0, attention: 0 };
  for (const s of counted) {
    const c = summary.perSite[s.id];
    if (c !== undefined) for (const k of COUNT_KEYS) sum[k] += c[k];
  }
  const shardOf = (siteId: string) => shards[shardId(siteId, run.env)];
  const sumShards = (pick: (s: ShardView) => number | undefined) => counted.reduce((n, s) => n + (pick(shardOf(s.id) ?? {}) ?? 0), 0);

  const loginLines = sites.flatMap((s) => {
    const roles = shardOf(s.id)?.loginFailedRoles ?? [];
    return roles.length > 0 ? [`${s.name}：ログインできないロールがあります（${roles.length} 件）`] : [];
  });
  const failureLines = summary.failedShards.flatMap((id) => {
    const site = sites.find((s) => shardId(s.id, run.env) === id);
    const reason = failureReason(shards[id], run.ingestShards?.includes(id) === true);
    if (site === undefined || (audience === "channel" && !site.notify && !ALWAYS_POSTED.has(reason))) return [];
    return [`${site.name}：${reason}`];
  });
  const infoLines = [
    ...countLine("上限を超えて省いた URL", sumShards((s) => s.skippedUrlCount)),
    ...countLine("origin が違うため除外した URL", sumShards((s) => s.offOriginUrlCount)),
  ];
  const heading = headingOf(runId, run.kind);
  const footer = [...(input.webOrigin === undefined ? [] : [`結果: ${input.webOrigin}/runs/${runId}`]), `run: ${runId}`].join("\n");

  if (BEFORE_KINDS.has(run.kind)) {
    return [`${heading}：撮り終えました`, ...countLine("確認できなかったページ", sum.unconfirmed), ...loginLines, ...failureLines, ...infoLines, footer].join("\n");
  }
  const decisionLines = [
    ...countLine("新しいページ", sum.new),
    ...countLine("見つからなくなったページ", sum.missing),
    ...countLine("確認できなかったページ", sum.unconfirmed),
    ...countLine("注意あり", sum.attention),
    ...countLine("確認待ち", sum.carried, carriedSince(countedChanges(input).filter((c) => c.carriedFrom !== undefined), input.startedAt)),
  ];
  const quiet = decisionLines.length === 0 && loginLines.length === 0 && failureLines.length === 0;
  if (counted.length === 0 && quiet) return undefined;
  const newChanges = Math.max(0, sum.changed - sum.carried);
  const [first, ...others] = counted;
  const firstLine =
    newChanges > 0 ? `${heading}：${newChanges} 件で見た目が変わりました`
    : quiet && first !== undefined ? `${heading}：${first.name}${others.length > 0 ? ` ほか ${others.length} サイト` : ""}、全 ${total(sum)} 件異常なし ✅`
    : `${heading}：見た目の変化はありません`;
  return [firstLine, ...decisionLines, ...loginLines, ...failureLines, ...infoLines, footer].join("\n");
}

const siteList = (run: Pick<RunView, "siteIds" | "configSnapshot">): string => siteViews(run).map((s) => s.name).join("、");

export const stoppedMessage = (runId: string, run: RunView): string => `${KIND_NAMES[run.kind]}：撮影が途中で止まりました（${siteList(run)}）\nrun: ${runId}`;

export const versionChangedMessage = (runId: string, run: RunView, siteIds: readonly string[]): string =>
  `${KIND_NAMES[run.kind]}：撮影中に STG の版が変わりました（${siteList({ siteIds, configSnapshot: run.configSnapshot })}）\nrun: ${runId}`;

export const overdueMessage = (siteNames: readonly string[]): string => `今朝のチェックが完了していません（${siteNames.map(plainText).join("、")}）`;

export const checkUnconfirmedMessage = (): string => "今朝のチェックの完了を確かめられませんでした（設定を読めません）";

const VERSION_RE = /^[0-9a-f]{40}$/;
const jstMinute = (d: Date): string => new Date(d.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 16).replace("T", " ");

export type DeployLockView = Readonly<{ holder: string; acquiredAt: Date }>;

function rejectText(reason: RejectReason, observedVersion: string | undefined, deployLock: DeployLockView | undefined): string {
  switch (reason) {
    case "running":
      return "別のチェックが実行中です";
    case "lock_check_failed":
      return "実行中のチェックの状態を確かめられませんでした";
    case "deploying":
      return `本システムのデプロイ中です${deployLock === undefined ? "" : `（デプロイ担当: ${plainText(deployLock.holder)}、${jstMinute(deployLock.acquiredAt)} から）`}`;
    case "version_mismatch":
      // 取り込みが検証した値でも、40 桁の 16 進でなければ出さない（侵害されたサイトの文字列を投稿に入れないため）
      return `STG の版が入力した版になりませんでした（10 分待ちました。STG が返した版: ${observedVersion !== undefined && VERSION_RE.test(observedVersion) ? observedVersion : "読めない値"}）`;
    case "bad_version":
      return "STG の版を読めませんでした";
    case "no_version_url":
      return "この環境には版を確かめる URL がありません";
    case "no_valid_before":
      return "組にできる「前」がありません";
    case "key_conflict":
      return "同じ操作が別の内容で既に受け付けられています";
    case "unknown_target":
      return "このサイト・環境ではこのチェックを使えません";
  }
}

export const rejectedMessage = (input: Readonly<{ runId: string; kind: RunKind; reason: RejectReason; observedVersion?: string; deployLock?: DeployLockView }>): string =>
  `${KIND_NAMES[input.kind]}を始められませんでした：${rejectText(input.reason, input.observedVersion, input.deployLock)}\nrun: ${input.runId}`;

// ---- Mattermost への投稿 ----

const ENV_NAMES = ["VG_MATTERMOST_URL", "VG_MATTERMOST_CHANNEL_ID", "VG_MATTERMOST_TOKEN"] as const;
export type MattermostEnv = Readonly<{ url: string; channelId: string; token: string }>;
// 値を持たないのは、トークンをエラーの文とログに出さないため
export type MattermostEnvError = Readonly<{ kind: "missing_env" | "invalid_env"; names: readonly string[] }>;

export function parseMattermostEnv(env: Readonly<Record<string, string | undefined>>): Result.Result<MattermostEnv, MattermostEnvError> {
  const missing = ENV_NAMES.filter((n) => (env[n] ?? "") === "");
  if (missing.length > 0) return Result.fail({ kind: "missing_env", names: missing });
  const url = z.url({ protocol: /^https$/ }).safeParse(env["VG_MATTERMOST_URL"]);
  // トークンを英数字に限るのは、ヘッダーに入れられない文字があると fetch の例外の文にトークンが出るため
  const invalid = [...(url.success ? [] : ["VG_MATTERMOST_URL"]), ...(/^[A-Za-z0-9]+$/.test(env["VG_MATTERMOST_TOKEN"] ?? "") ? [] : ["VG_MATTERMOST_TOKEN"])];
  if (!url.success || invalid.length > 0) return Result.fail({ kind: "invalid_env", names: invalid });
  return Result.succeed({ url: url.data.replace(/\/+$/, ""), channelId: env["VG_MATTERMOST_CHANNEL_ID"] ?? "", token: env["VG_MATTERMOST_TOKEN"] ?? "" });
}

export type Notifier = Readonly<{
  /** images は添付する PNG。上げられなければテキストだけで投稿する（spec §5.7） */
  postChannel(message: string, images?: readonly Uint8Array[]): Promise<void>;
  /** 起動した人（runs.triggeredBy）あて。人でなければ通知チャンネルに送る */
  postTo(triggeredBy: string, message: string): Promise<void>;
}>;

export type MattermostDeps = Readonly<{
  log: Log;
  /** config の世代の mattermostUsers（キーは小文字のメール）。users/email が 403・404 のときだけ読む */
  loadUsers: () => Promise<Readonly<Record<string, string>>>;
  fetch?: typeof fetch;
  /** 1 つの要求の待ちの上限。既定 30 秒 */
  timeoutMs?: number;
}>;

const REQUEST_TIMEOUT_MS = 30_000;
// 本文に書けるメールの文字。運用チームが入れる ops: の値に括弧や角括弧があると、退避の投稿の宛先にリンクを書けるため
export const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/;
const idSchema = z.object({ id: z.string().min(1) });
const uploadSchema = z.object({ file_infos: z.array(idSchema) });

/**
 * ops: の接頭辞を外す。@ を含まなければ人ではない（system:scheduler など）。
 * @ を含めば DM を試す（アポストロフィなど、Workspace のメールに使えても本文に書けない文字があるため、本文に書けるかは shown で分ける）
 */
export function recipientOf(triggeredBy: string): Readonly<{ kind: "none" } | { kind: "person"; email: string; shown: boolean }> {
  const value = triggeredBy.startsWith("ops:") ? triggeredBy.slice("ops:".length) : triggeredBy;
  return value.includes("@") ? { kind: "person", email: value, shown: EMAIL_RE.test(value) } : { kind: "none" };
}

type DmTarget = Readonly<{ kind: "found"; userId: string } | { kind: "unresolved"; reason: "not_found" | "lookup_error" }>;

export function mattermost(env: MattermostEnv, deps: MattermostDeps): Notifier {
  const f = deps.fetch ?? fetch;
  let botId: string | undefined;

  const call = async (method: "GET" | "POST", path: string, body?: unknown): Promise<Readonly<{ status: number; json: unknown }>> => {
    const res = await f(`${env.url}/api/v4${path}`, {
      method,
      headers: { Authorization: `Bearer ${env.token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
    return { status: res.status, json: await res.json().catch(() => undefined) };
  };
  const idOf = (r: Readonly<{ status: number; json: unknown }>, ok: number, what: string): string => {
    if (r.status !== ok) throw new Error(`Mattermost の ${what} が ${r.status} を返しました`);
    const parsed = idSchema.safeParse(r.json);
    if (!parsed.success) throw new Error(`Mattermost の ${what} の応答に id がありません`);
    return parsed.data.id;
  };
  const post = async (channelId: string, message: string): Promise<void> => {
    idOf(await call("POST", "/posts", { channel_id: channelId, message }), 201, "posts");
  };
  // 理由と枚数だけを出すのは、例外の文に Mattermost の URL が入りうるため
  const imageFailed = (reason: string, count: number) => deps.log("image_upload_failed", { severity: "WARNING", reason, count });

  /** 上げた画像の id。上げられなければ空 */
  const upload = async (images: readonly Uint8Array[]): Promise<readonly string[]> => {
    const form = new FormData();
    // channel_id を files より前に置くのは、後に置くとサーバーが本文を先に全て読み溜める旧来の方式に落ちるため
    form.append("channel_id", env.channelId);
    // ファイル名を固定するのは、ページの URL やパスを投稿に出さないため（spec §5.7）
    // new Blob([bytes]) にしないのは、SharedArrayBuffer を背にしうる Uint8Array は BlobPart の型に合わないため（画像は小さいので写す）
    images.forEach((bytes, i) => form.append("files", new Blob([Uint8Array.from(bytes)], { type: "image/png" }), `change-${i + 1}.png`));
    const res = await f(`${env.url}/api/v4/files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.token}` },
      body: form,
      signal: AbortSignal.timeout(deps.timeoutMs ?? REQUEST_TIMEOUT_MS),
    }).catch(() => undefined);
    if (res === undefined) return (imageFailed("request_failed", images.length), []);
    const parsed = uploadSchema.safeParse(await res.json().catch(() => undefined));
    if (res.status !== 201) return (imageFailed(`files_${res.status}`, images.length), []);
    if (!parsed.success || parsed.data.file_infos.length !== images.length) return (imageFailed("files_invalid_response", images.length), []);
    return parsed.data.file_infos.map((i) => i.id);
  };
  const postChannel = async (message: string, images: readonly Uint8Array[] = []): Promise<void> => {
    const fileIds = images.length === 0 ? [] : await upload(images);
    if (fileIds.length > 0) {
      const r = await call("POST", "/posts", { channel_id: env.channelId, message, file_ids: fileIds });
      // 4xx は添付が原因の拒否で投稿は作られていないので、添付を外して 1 回だけ送り直す。5xx は作られた可能性があるので送り直さない
      if (r.status < 400 || r.status >= 500) return void idOf(r, 201, "posts");
      imageFailed(`posts_${r.status}`, images.length);
    }
    await post(env.channelId, message);
  };

  const findUser = async (email: string): Promise<DmTarget> => {
    try {
      botId ??= idOf(await call("GET", "/users/me"), 200, "users/me");
      const r = await call("GET", `/users/email/${encodeURIComponent(email)}`);
      if (r.status === 200) return { kind: "found", userId: idOf(r, 200, "users/email") };
      if (r.status !== 403 && r.status !== 404) return { kind: "unresolved", reason: "lookup_error" };
      const userId = (await deps.loadUsers())[email.toLowerCase()];
      return userId === undefined ? { kind: "unresolved", reason: "not_found" } : { kind: "found", userId };
    } catch {
      return { kind: "unresolved", reason: "lookup_error" };
    }
  };

  return {
    postChannel,
    postTo: async (triggeredBy, message) => {
      const recipient = recipientOf(triggeredBy);
      if (recipient.kind === "none") return postChannel(message);
      const { email, shown } = recipient;
      const target = await findUser(email);
      let reason: "not_found" | "lookup_error" | "dm_failed" = target.kind === "unresolved" ? target.reason : "dm_failed";
      if (target.kind === "found" && botId !== undefined) {
        const sent = await (async () => {
          const channel = idOf(await call("POST", "/channels/direct", [botId, target.userId]), 201, "channels/direct");
          await post(channel, message);
        })().then(() => true, () => false);
        if (sent) return;
        reason = "dm_failed";
      }
      deps.log("dm_unresolved", { severity: "WARNING", reason, ...(shown ? { to: email } : {}) });
      await postChannel(`宛先: ${shown ? plainText(email) : "表示できない宛先"}\n${message}`);
    },
  };
}

/** 環境変数に不備があれば、投稿のたびに例外を投げる notifier を返す（投稿しないモードと、投稿の失敗を記録して続けるモードを止めないため） */
export function notifierFromEnv(env: Readonly<Record<string, string | undefined>>, deps: MattermostDeps): Notifier {
  const parsed = parseMattermostEnv(env);
  if (Result.isSuccess(parsed)) return mattermost(parsed.value, deps);
  const { kind, names } = parsed.error;
  const fail = async (): Promise<never> => {
    throw new Error(`Mattermost の環境変数が${kind === "missing_env" ? "ありません" : "正しくありません"}: ${names.join("、")}`);
  };
  return { postChannel: fail, postTo: fail };
}
