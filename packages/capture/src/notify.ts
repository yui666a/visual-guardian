import { z } from "zod";
import type { Env } from "@vg/shared/config";
import type { Escape } from "@vg/shared/notifier";
import { RUN_KIND_NAMES, shardId, type FailedCondition, type RejectReason, type RunKind } from "@vg/shared/models";
import {
  BEFORE_VALID_MS, FAILED_CONDITION_TEXT, RELEASE_BEFORE_DEPLOYED_TEXT, RELEASE_BEFORE_PAIRABLE_TEXT, RELEASE_BEFORE_STOPPED_TEXT, RELEASE_BEFORE_UNUSABLE_TEXT,
  UPDATE_BEFORE_PAIRABLE_TEXT, UPDATE_BEFORE_UNUSABLE_TEXT,
} from "@vg/shared/release";

// クライアントを capture に置かないのは、vg-web も迂回の投稿と記録の後の DM で使うため（計画 2.5）
export { mattermostTransport, parseMattermostEnv, plainText, type MattermostDeps, type MattermostEnv } from "@vg/shared/mattermost";
export { notifierFromEnv, notifierOf, recipientOf, type Escape, type Log, type Notifier, type PersonFailure, type PostMeta, type Transport } from "@vg/shared/notifier";

// ---- 投稿の文 ----

// run の configSnapshot は siteSchema の出力だが、スキーマが変わった後の古い run も通知できるよう、使う欄だけを読む
const siteViewSchema = z.object({ name: z.string(), notify: z.boolean().default(true) });
type SiteView = Readonly<{ id: string; name: string; notify: boolean }>;

export type RunView = Readonly<{ kind: RunKind; env: Env; siteIds: readonly string[]; configSnapshot: Readonly<Record<string, unknown>>; ingestShards?: readonly string[] }>;

type SiteSettings = Readonly<{ id: string; name?: string; notify: boolean }>;
const siteSettings = (run: Pick<RunView, "siteIds" | "configSnapshot">): readonly SiteSettings[] =>
  run.siteIds.map((id) => {
    const parsed = siteViewSchema.safeParse(run.configSnapshot[id]);
    // 読めないサイトを notify: true にしないのは、notify: false のサイトの件数をチャンネルに出しうるため（撮影ジョブの失敗の行は notify にかかわらず出る）
    return parsed.success ? { id, ...parsed.data } : { id, notify: false };
  });

// サイト id は書式を検証済み（英小文字と数字）なので、名前の代わりにそのまま出せる
export const siteViews = (run: Pick<RunView, "siteIds" | "configSnapshot">, escape: Escape): readonly SiteView[] =>
  siteSettings(run).map(({ id, name, notify }) => ({ id, name: name === undefined ? id : escape(name), notify }));

/** 対象のサイトに、通知を切っていないものがあるか。対象が無ければ、通知を切ったサイトも無いので真 */
export const anyNotify = (sites: readonly Readonly<{ notify: boolean }>[]): boolean => sites.length === 0 || sites.some((s) => s.notify);
export const runNotifies = (run: Pick<RunView, "siteIds" | "configSnapshot">): boolean => anyNotify(siteSettings(run));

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
  versionAtClose: z.string().optional(),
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
  kind !== "daily" ? RUN_KIND_NAMES[kind] : runId.startsWith("ops-") ? "毎日の見守りの撮り直し" : "昨夜のチェック";

/** runs/{runId}/results の status: changed のうち、投稿に使う欄 */
export type ChangeView = Readonly<{ id: string; siteId: string; env: Env; carriedFrom?: string; firstSeenAt: Date; notifyImage?: string }>;

type ChangeInput = Readonly<{ run: RunView; shards: Readonly<Record<string, ShardView | undefined>>; audience: Audience; changes: readonly ChangeView[] }>;

const countedSites = <S extends SiteSettings>(sites: readonly S[], audience: Audience): readonly S[] => (audience === "channel" ? sites.filter((s) => s.notify) : sites);
// finalize の readCountableResults と同じ条件。落ちたシャードにも results は残るが、件数に入らないので画像にも日数にも使わない
const countable = (s: ShardView | undefined): boolean => s?.status === "ok" && s.ingest === "ok";

/** 件数に数えた results（件数に数えるサイト、集計に数えたシャード、run の環境）。持ち越しの日数と画像の候補の両方がここを通る */
export function countedChanges(input: ChangeInput): readonly ChangeView[] {
  const { run, shards, audience, changes } = input;
  const sites = new Set(countedSites(siteSettings(run), audience).map((s) => s.id));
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

export const resultUrl = (origin: string, runId: string): string => `${origin}/runs/${runId}`;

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
  /** 集計済みになった時刻（「前」の有効期限を出すため。読めなければ期限を出さない） */
  completedAt?: Date;
  webOrigin: string | undefined;
  /** release-before だけ。集計済みの run の版と、最新の本番デプロイの記録と比べた結果（run か記録を読めなければ unreadable） */
  releaseBefore?: ReleaseBeforeView;
  escape: Escape;
}>): string | undefined {
  const { runId, run, summary, shards, audience, escape } = input;
  const sites = siteViews(run, escape);
  const counted = countedSites(sites, audience);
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
  const footer = [...(input.webOrigin === undefined ? [] : [`結果: ${resultUrl(input.webOrigin, runId)}`]), `run: ${runId}`].join("\n");

  if (BEFORE_KINDS.has(run.kind)) {
    // 期限を「まで」で添えるのは、送り直しの投稿が期限の後に届いても、今も組にできると読まれないため
    const expiry = input.completedAt === undefined ? "" : `（${jstMinute(new Date(input.completedAt.getTime() + BEFORE_VALID_MS))} まで）`;
    const pairLine = run.kind === "update-before"
      ? [summary.failedShards.length === 0 ? `${UPDATE_BEFORE_PAIRABLE_TEXT}${expiry}` : UPDATE_BEFORE_UNUSABLE_TEXT]
      : releaseBeforeLines(summary.failedShards.length > 0, input.releaseBefore, expiry);
    // サイト名を出すのは、続けて 2 つのサイトの「前」を撮った人が、撮影中のもう一方のサイトを先にデプロイしないため
    return [`${heading}：撮り終えました（${siteList(run, escape)}）`, ...pairLine, ...countLine("確認できなかったページ", sum.unconfirmed), ...loginLines, ...failureLines, ...infoLines, footer].join("\n");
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
  // 比べた結果の無い「後」に「変化はありません」と出さないのは、見出しだけを読んで確認が通ったと受け取らないため
  const unchecked = run.kind !== "daily" && summary.failedShards.length > 0;
  const firstLine =
    newChanges > 0 ? `${heading}：${newChanges} 件で見た目が変わりました`
    : unchecked ? `${heading}：撮影できなかった部分があります`
    : quiet && first !== undefined ? `${heading}：${first.name}${others.length > 0 ? ` ほか ${others.length} サイト` : ""}、全 ${total(sum)} 件異常なし ✅`
    : `${heading}：見た目の変化はありません`;
  return [firstLine, ...decisionLines, ...loginLines, ...failureLines, ...infoLines, footer].join("\n");
}

export type ReleaseBeforeView = Readonly<{ stgVersionBefore?: string; pairing: "ok" | "deployed_since_before" | "unreadable" }>;

/**
 * release-before の組にできるかと STG の版（§5.1）。本番に別の版が出たことを撮影の失敗より先に見るのは、「前の版」に戻して撮り直すと
 * 本番に出た版の変化を見逃すため（§7）。撮影の失敗を記録の読み取りより先に見るのは、記録を読めなくても使えないことは確かなため
 */
function releaseBeforeLines(failed: boolean, view: ReleaseBeforeView | undefined, expiry: string): readonly string[] {
  const pair = view?.pairing === "deployed_since_before" ? RELEASE_BEFORE_DEPLOYED_TEXT
    : failed ? RELEASE_BEFORE_UNUSABLE_TEXT
    : view === undefined || view.pairing === "unreadable" ? "組にできるかを確かめられませんでした。結果の画面で確かめてください"
    : `${RELEASE_BEFORE_PAIRABLE_TEXT}${expiry}`;
  return [pair, `STG の版: ${shaOrUnreadable(view?.stgVersionBefore)}`];
}

// 取り込みが検証した値でも、40 桁の 16 進でなければ出さない（侵害されたサイトの文字列を投稿に入れないため）
const shaOrUnreadable = (v: string | undefined): string => (v !== undefined && VERSION_RE.test(v) ? v : "読めない値");

const siteList = (run: Pick<RunView, "siteIds" | "configSnapshot">, escape: Escape): string => siteViews(run, escape).map((s) => s.name).join("、");

export const stoppedMessage = (escape: Escape, runId: string, run: RunView): string =>
  `${RUN_KIND_NAMES[run.kind]}：撮影が途中で止まりました（${siteList(run, escape)}）\n${run.kind === "release-before" ? `${RELEASE_BEFORE_STOPPED_TEXT}\n` : ""}run: ${runId}`;

/** at は release-after のときの、入力したリリース ID、閉じる直前に読んだ版（shards.versionAtClose）、結果の画面の origin */
export const versionChangedMessage = (
  escape: Escape, runId: string, run: RunView, siteIds: readonly string[], at?: Readonly<{ releaseId?: string; versionAtClose?: string; webOrigin?: string }>,
): string => [
  `${RUN_KIND_NAMES[run.kind]}：撮影中に STG の版が変わりました（${siteList({ siteIds, configSnapshot: run.configSnapshot }, escape)}）`,
  ...(at === undefined ? [] : [
    // 入力した SHA を並べるのは、DM だけを見て STG が返した他人の版を押し直しに入れないため
    `入力した SHA: ${shaOrUnreadable(at.releaseId)}`,
    `STG が今返している版: ${shaOrUnreadable(at.versionAtClose)}`,
    "まず結果の画面で「同じ『前』で撮り直す」が出ていることを確かめてください（出ていなければ、画面の理由に従ってください）。出ていれば、自分の版を STG に入れ直してから（デプロイした人と調整して）、そこから同じ SHA を入れて押してください",
    ...(at.webOrigin === undefined ? [] : [`結果: ${resultUrl(at.webOrigin, runId)}`]),
  ]),
  `run: ${runId}`,
].join("\n");

export const overdueMessage = (escape: Escape, siteNames: readonly string[]): string => `今朝のチェックが完了していません（${siteNames.map(escape).join("、")}）`;

export const checkUnconfirmedMessage = (): string => "今朝のチェックの完了を確かめられませんでした（設定を読めません）";

const VERSION_RE = /^[0-9a-f]{40}$/;
const jstMinute = (d: Date): string => new Date(d.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 16).replace("T", " ");

export type DeployLockView = Readonly<{ holder: string; acquiredAt: Date }>;

function rejectText(escape: Escape, reason: RejectReason, observedVersion: string | undefined, deployLock: DeployLockView | undefined, failedCondition: FailedCondition | undefined): string {
  switch (reason) {
    case "running":
      return "別のチェックが実行中です";
    case "lock_check_failed":
      return "実行中のチェックの状態を確かめられませんでした";
    case "deploying":
      return `本システムのデプロイ中です${deployLock === undefined ? "" : `（デプロイ担当: ${escape(deployLock.holder)}、${jstMinute(deployLock.acquiredAt)} から）`}`;
    case "version_mismatch":
      return `STG の版が入力した版になりませんでした（10 分待ちました。STG が返した版: ${shaOrUnreadable(observedVersion)}）`;
    case "bad_version":
      return "STG の版を読めませんでした";
    case "no_version_url":
      return "この環境には版を確かめる URL がありません";
    case "no_valid_before":
      return `組にできる「前」がありません${failedCondition === undefined ? "" : `（満たさなかった条件: ${FAILED_CONDITION_TEXT[failedCondition]}）`}`;
    case "key_conflict":
      return "同じ操作が別の内容で既に受け付けられています";
    case "unknown_target":
      return "このサイト・環境ではこのチェックを使えません";
  }
}

export const rejectedMessage = (escape: Escape, input: Readonly<{ runId: string; kind: RunKind; reason: RejectReason; observedVersion?: string; deployLock?: DeployLockView; failedCondition?: FailedCondition }>): string =>
  `${RUN_KIND_NAMES[input.kind]}を始められませんでした：${rejectText(escape, input.reason, input.observedVersion, input.deployLock, input.failedCondition)}\nrun: ${input.runId}`;
