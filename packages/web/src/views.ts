import { configHash, type Env, type SiteConfig, type Viewport } from "@vg/shared/config";
import {
  dateOf, RUN_KIND_NAMES, shardId, type ApprovalScope, type Decision, type FailedCondition, type FailReason, type RejectReason, type RunKind, type RunState, type ShardError, type Timestamp, type UnconfirmedReason,
} from "@vg/shared/models";
import { COMMENT_MAX_CODE_POINTS, decisionTargetKey, latestDecisions, touchesBaseline, WAIVABLE_RUN_KINDS, WAIVABLE_RUN_STATES, type BaselineKeptReason } from "@vg/shared/approvals";
import { isCandidateSelector } from "@vg/shared/manifest";
import { BEFORE_VALID_MS, FAILED_CONDITION_TEXT, resultState, type BeforeDocs, type SiteConfigNow } from "@vg/shared/release";
import { countable } from "@vg/shared/store";
import { tryGetContext } from "hono/context-storage";
import { html } from "hono/html";
import { expiresAtOf, type ApprovalRow, type BeforeDocsView, type BucketName, type ResultRow, type ResultView, type RunPage, type RunRow, type RunView, type ShardView, type SummaryView } from "./data.ts";
import type { WebEnv } from "./http.ts";
import { readableUrl } from "./readable-url.ts";

export type Html = ReturnType<typeof html>;

// ---- 文言 ----

export const STATE_TEXT = {
  active: "撮影中",
  finalized: "集計済み",
  notified: "集計済み",
  failed: "撮影できませんでした",
  rejected: "受け付けられませんでした",
} as const satisfies Record<RunState, string>;

const STATE_TONE = { active: "badge", finalized: "badge", notified: "badge", failed: "badge danger", rejected: "badge danger" } as const satisfies Record<RunState, string>;
export const stateBadge = (state: RunState): Html => html`<span class="${STATE_TONE[state]}">${STATE_TEXT[state]}</span>`;

/** 計画 3.1「拒否の理由と画面の文言」 */
export const REJECT_TEXT = {
  running: { text: "別のチェックが実行中です", next: "終わってから押し直してください" },
  lock_check_failed: { text: "実行中のチェックの状態を確かめられませんでした", next: "時間をおいて押し直してください。続くときは運用チームに連絡してください（ロックの解放）" },
  deploying: { text: "本システムのデプロイ中です", next: "しばらくおいて押し直してください。長く続くときはデプロイ担当に連絡してください" },
  version_mismatch: { text: "STG の版が入力した版になりませんでした（10 分待ちました）", next: "STG のデプロイと入力した SHA を確かめ、同じ「前」を選んで正しい SHA で「デプロイ後を撮って比べる」を押し直してください" },
  bad_version: { text: "STG の版を読めませんでした", next: "versionUrl が 40 桁の SHA を返すかを開発者が確かめてください" },
  no_version_url: { text: "この環境には版を確かめる URL がありません", next: "設定に versionUrl を足してください（運用チーム）" },
  no_valid_before: { text: "組にできる「前」がありません", next: "条件に応じて「前」を撮り直してください" },
  key_conflict: { text: "同じ操作が別の内容で既に受け付けられています", next: "画面を開き直してから押してください" },
  unknown_target: { text: "このサイト・環境ではこのチェックを使えません", next: "サイト・環境を選び直してください（WP は更新前後チェックを使います）" },
} as const satisfies Record<RejectReason, { text: string; next: string }>;

const FAILED_CONDITION_NEXT: Partial<Record<FailedCondition, string>> = {
  same_version: "入力の誤りなら、同じ「前」で正しい SHA を入れて押し直してください。入力が正しければ、STG を前の版に戻して「デプロイ前を撮る」から行ってください",
  deployed_since_before: "STG を、本番に出た版を含む版（多くは本番の版。他の人の未リリースの版が入っていればその版）に戻して「デプロイ前を撮る」から行ってください。戻せなければ迂回で出してください",
};

// 文書の failedCondition は列挙で絞らずに読むので、知らない値を文字列のキーで引ける形にする
const CONDITION_TEXTS: ReadonlyMap<string, string> = new Map(Object.entries(FAILED_CONDITION_TEXT));
const CONDITION_NEXTS: ReadonlyMap<string, string> = new Map(Object.entries(FAILED_CONDITION_NEXT));

const FAIL_REASON_TEXT = {
  cancelled: "止められました",
  timeout: "時間内に終わりませんでした",
  error: "途中で止まりました",
} as const satisfies Record<FailReason, string>;

export const UNCONFIRMED_TEXT = {
  timeout: "時間内に読み込めませんでした",
  denied: "アクセスを拒否されました（403）",
  http_4xx: "ページがエラーを返しました（4xx）",
  http_5xx: "サーバーがエラーを返しました（5xx）",
  page_error: "ページを開けませんでした",
  login_failed: "ログインできませんでした",
  pin_mismatch: "ログインに関わる設定の変更を、デプロイ担当がまだ確かめていません",
  logged_out: "ログイン状態を確かめられませんでした",
  unstable: "表示が安定しませんでした",
  no_before: "比べる「前」の画像がありません",
  off_origin: "別のドメインへ移動しました",
  version_changed: "撮影の途中で版が変わりました",
  too_tall: "ページが長すぎます",
  too_large: "画像が大きすぎます",
} as const satisfies Record<UnconfirmedReason, string>;

const SHARD_ERROR_TEXT = {
  fetch_failed: "サイトマップを取得できませんでした",
  moved_origin: "サイトマップが別の URL へ転送されました。サイトの設定の URL（http と https、www の有無など）を確かめてください",
  auth_required: "サイトがユーザー名とパスワードを求めました。サイトの設定の Basic 認証を確かめてください",
  sitemap_shrunk: "見つからなくなるページが基準の画像の半分を超えました",
  too_many_urls: "ページが 5,000 件を超えました",
  version_mismatch: REJECT_TEXT.version_mismatch.text,
  bad_version: REJECT_TEXT.bad_version.text,
  no_manifest: "撮影できませんでした",
  invalid_manifest: "撮影できませんでした",
  ingest_failed: "撮影の結果を取り込めませんでした",
} as const satisfies Record<ShardError, string>;

const INGEST_FAILED = "撮影の結果を取り込めませんでした";

/** 通知（capture/src/notify.ts の failureReason）と同じ順で見分ける。取り込みに回して ingest が無いか、取り込みが ingest_failed を書いたときだけが取り込みの失敗 */
export function shardReasonText(shard: ShardView | undefined, ingested: boolean): string {
  if (ingested && shard?.ingest === undefined) return INGEST_FAILED;
  if (shard === undefined) return "撮影できませんでした";
  if (shard.ingest === "failed") return shard.error === "ingest_failed" ? INGEST_FAILED : "撮影できませんでした";
  switch (shard.status) {
    case "busy": return "別のチェックが実行中でした";
    case "lock_check_failed": return "実行中のチェックの状態を確かめられませんでした";
    case "version_changed": return "撮影の途中で版が変わりました";
    case "sitemap_failed":
    case "prereject":
    case "failed":
      return shard.error === undefined ? "撮影できませんでした" : SHARD_ERROR_TEXT[shard.error];
    case "ok":
    case undefined:
      return "撮影できませんでした";
  }
}

const DECISION_TEXT = { approve: "承認", reject: "差し戻し", waive: "確認不要" } as const;
const SCOPE_HEADING = { visual: "見た目の判断", health: "注意ありの判断", unconfirmed: "確認できなかったページの判断" } as const;
export const ENV_TEXT = { prod: "本番", stg: "STG" } as const satisfies Record<Env, string>;
export const VIEWPORT_TEXT = { desktop: "PC", mobile: "スマホ", tablet: "タブレット" } as const satisfies Record<Viewport, string>;
const RESOURCE_TEXT: ReadonlyMap<string, string> = new Map([
  ["document", "ページ"], ["stylesheet", "CSS"], ["image", "画像"], ["media", "動画・音声"], ["font", "フォント"], ["script", "スクリプト"],
  ["xhr", "API"], ["fetch", "API"], ["websocket", "WebSocket"], ["other", "その他"],
]);
const resourceText = (t: string): string => RESOURCE_TEXT.get(t) ?? t;
const BLOCKED_TEXT: ReadonlyMap<string, string> = new Map([["write", "書き込み"], ["tracker", "解析・広告"], ["websocket", "WebSocket"]]);
/** 承認したのに基準を更新しなかった理由の文。exists・missing_after は基準が今のまま正しいので出さない */
export const KEPT_TEXT = {
  before_mismatch: "更新前の時点で基準の画像と違っていたため、基準は更新しません（次の毎日の見守りで確認してください）",
  advanced: "「前」を撮った後に基準の画像が更新されていたため、基準は更新しません（次の毎日の見守りで確認してください）",
  exists: undefined,
  missing_after: undefined,
} as const satisfies Record<BaselineKeptReason, string | undefined>;
// 文書の baselineKept は列挙で絞らずに読むので、Map で引く（constructor などの名前で Object.prototype の値を文にしないため）
const KEPT_TEXTS: ReadonlyMap<string, string | undefined> = new Map(Object.entries(KEPT_TEXT));
export const keptText = (reason: string | undefined): string | undefined => (reason === undefined ? undefined : KEPT_TEXTS.get(reason));

export const BASELINED_TEXT = "既に基準にしました。基準の画像は戻せません。サイトを直すと、次の毎日の見守り（または更新前後チェック）で違いとして出るので、それを承認すると基準が直った見た目に戻ります。それまでは同じ崩れを検知しません";
export const RETIRED_TEXT = "基準の画像は外しました。ページが戻ると『新しいページ』として出ます。集めた URL が maxPages を超えるサイトでは、include に足してください";
export const EXPIRED_TEXT = "画像の保存期間が過ぎています。撮り直してください";

/** 判断を送った後に画面に出す文（spec §5.5、計画 3.2） */
export const NOTICE_TEXT = {
  recorded: "記録しました",
  stale_latest: "この結果は古くなりました。先に別の判断が記録されています。最新の判断（した人と時刻）を確かめてから、もう一度操作してください",
  stale_baseline: "この結果は古くなりました。より新しい結果で基準が更新されています。開き直しても承認できません。次の毎日の見守りが今の基準と比べます。崩れと判断したら差し戻してください",
  expired: EXPIRED_TEXT,
  baselined: BASELINED_TEXT,
  retired: RETIRED_TEXT,
  not_found: "この結果は見つかりません",
  not_decidable: "この結果には、この判断を記録できません",
  malformed: "送った内容を読めませんでした。もう一度操作してください",
  comment_required: "確認不要には理由を書いてください",
  comment_too_long: `コメントは ${COMMENT_MAX_CODE_POINTS.toLocaleString("en-US")} 文字までです`,
  decision_scope: "この判断はできません",
  unknown: "記録できたか確かめられませんでした。判断の記録を確かめてください",
} as const;
export type NoticeCode = keyof typeof NOTICE_TEXT;

/** 判断を記録して別の画面へ移った先に出す文。「記録しました」だけにしないのは、移った先の結果を記録したと読ませないため */
const MOVED_TEXT = {
  next: "前の結果の判断を記録しました。これは、まだ判断していない次の結果です",
  all_done: "記録しました。まだ判断していない確認待ちの結果はありません",
} as const;
export type MovedCode = keyof typeof MOVED_TEXT;
/** 基準を更新しなかった理由を添えるのは、その理由の出る前の結果の画面を通らずに移るため */
export const movedNotice = (moved: MovedCode, kept: BaselineKeptReason | undefined): string => (keptText(kept) === undefined ? moved : `${moved}.${kept}`);

// クエリから来た値で引くので、Map で引く（Object.prototype の名前を文にしないため）
const NOTICES: ReadonlyMap<string, string> = new Map([
  ...Object.entries(NOTICE_TEXT),
  ...Object.entries(MOVED_TEXT).flatMap(([moved, text]): readonly (readonly [string, string])[] => [
    [moved, text],
    ...[...KEPT_TEXTS].flatMap(([reason, kept]) => (kept === undefined ? [] : [[`${moved}.${reason}`, `${text}。記録した承認では、${kept}`] as const])),
  ]),
]);
export const noticeText = (code: string | undefined): string | undefined => (code === undefined ? undefined : NOTICES.get(code));

const STATUS_TEXT = {
  changed: "変化あり",
  new: "新しいページ",
  missing: "見つからなくなったページ",
  unconfirmed: "確認できなかった",
  unchanged: "異常なし",
  captured: "撮影済み",
} as const satisfies Record<ResultView["status"], string>;

// ---- 表示の部品 ----

const jst = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
export const when = (t: Timestamp | undefined): string => (t === undefined ? "—" : jst.format(dateOf(t)));

/** 区切りが空・`.`・`..` のパスは出さない（ブラウザがパスを正規化して、別のバケットの URL にしないため） */
export const fileUrl = (bucket: BucketName, path: string): string | undefined => {
  const segments = path.split("/");
  return segments.some((s) => s === "" || s === "." || s === "..") ? undefined : `/files/${bucket}/${segments.map(encodeURIComponent).join("/")}`;
};

const isHttpUrl = (url: string): boolean => {
  const u = URL.parse(url);
  return u !== null && (u.protocol === "http:" || u.protocol === "https:");
};

/** リンクにするのは、取り込みで origin を確かめたページの URL（missing 以外の結果の url）だけ */
const pageUrl = (r: ResultView): Html =>
  r.status !== "missing" && isHttpUrl(r.url) ? html`<a class="url" href="${r.url}" target="_blank" rel="noopener noreferrer">${readableUrl(r.url)}</a>` : html`<span class="url">${readableUrl(r.url)}</span>`;

export const siteName = (sites: readonly SiteConfig[] | undefined, id: string): string => sites?.find((s) => s.id === id)?.name ?? id;
const roleLabel = (sites: readonly SiteConfig[] | undefined, r: Pick<ResultView, "siteId" | "role">): string =>
  r.role === "anon" ? "ログインなし" : (sites?.find((s) => s.id === r.siteId)?.roles.find((x) => x.id === r.role)?.label ?? r.role);

export const releasePath = (siteId: string): string => `/sites/${encodeURIComponent(siteId)}/release`;
export const runPath = (runId: string): string => `/runs/${encodeURIComponent(runId)}`;
const resultPath = (runId: string, resultId: string): string => `${runPath(runId)}/results/${encodeURIComponent(resultId)}`;

/** 引数で受けないのは、全ての画面の関数に利用者を渡して回らないため。ログインの前と、アプリがログアウトを受けない入口では何も出さない */
const account = (): Html | string => {
  const c = tryGetContext<WebEnv>();
  if (c?.get("logout") !== true) return "";
  return html`<div class="account"><span>${c.get("user").email}</span><form method="post" action="/auth/logout" data-logout><button>ログアウト</button></form></div>`;
};

export function layout(title: string, body: Html, opts: Readonly<{ script?: boolean }> = {}): Html {
  return html`<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | 見た目の守り神</title>
<link rel="stylesheet" href="/static/app.css">
${opts.script === true ? html`<script src="/static/app.js" defer></script>` : ""}
</head>
<body>
<header><a href="/">見た目の守り神</a>${account()}</header>
<main>
${body}
</main>
</body>
</html>`;
}

const more = (shown: number, total: number | undefined, truncated: boolean): Html | string =>
  total !== undefined && total > shown
    ? html`<p class="note">ほか ${total - shown} 件（全 ${total} 件）</p>`
    : truncated ? html`<p class="note">ほかにもあります（上限で省略）</p>` : "";

// ---- トップ ----

/** attention は確認待ちのうち注意ありの判断が残る数、notice は注意ありの判断が残るが確認待ちに数えない数（毎日の見守り）、waived は確認できなかったページのうち確認不要にした数 */
export type SiteCounts = Readonly<{ pending: number; attention: number; notice: number; unconfirmed: number; waived: number; failedShards: boolean }>;

export type SiteStatus = Readonly<
  | { kind: "none" }
  | { kind: "incomplete"; latest: RunRow }
  | {
      kind: "summary";
      run: RunRow;
      newer?: Readonly<{ kind: "active" | "incomplete"; run: RunRow }>;
    } & SiteCounts
>;

export type TopSite = Readonly<{ id: string; rows: readonly RunRow[]; summary?: SiteCounts }>;

/** 集計済み（結果を一覧に出せる）run か */
const isDoneState = (state: RunState): boolean => state === "finalized" || state === "notified";
export const isDone = (r: RunRow): boolean => isDoneState(r.run.state);

export type LatestDecisions = ReadonlyMap<string, ApprovalRow>;
const latestFor = (latest: LatestDecisions, scope: ApprovalScope, resultId: string): ApprovalRow | undefined => latest.get(decisionTargetKey({ scope, resultId }));

// 本番デプロイの判定と同じ関数で数えるのは、画面の確認待ちと判定の未完了が食い違わないようにするため
const settled = (latest: LatestDecisions, scope: "visual" | "health" | "unconfirmed", resultId: string): boolean => resultState(latest, scope, resultId) === "settled";

/** 確認待ちは、渡された visual と health（毎日の見守りの health は siteCounts が渡さない）のうち、そのサイトの結果で、入っている scope のどれかが片付いていないものの数（重複を除く） */
export const pendingFor = (siteId: string, needs: Readonly<{ visual: readonly string[]; health: readonly string[] }>, latest: LatestDecisions): number =>
  new Set([
    ...needs.visual.filter((id) => !settled(latest, "visual", id)),
    ...needs.health.filter((id) => !settled(latest, "health", id)),
  ].filter((id) => id.startsWith(`${siteId}_`))).size;

// 毎日の見守りで注意ありを確認待ちに数えないのは、判断が次の実行に引き継がれず、同じ原因（見守りが止めた通信など）の判断を毎日求めることになるため。
// ほかのチェックで数えるのは、本番デプロイの判定が注意ありの判断を求めるため
export const siteCounts = (siteId: string, kind: RunRow["run"]["kind"], s: SummaryView, latest: LatestDecisions): SiteCounts => {
  const settledCount = (scope: "health" | "unconfirmed", ids: readonly string[]) => ids.filter((id) => settled(latest, scope, id)).length;
  const own = (scope: "health" | "unconfirmed") => s.needsDecision[scope].filter((id) => id.startsWith(`${siteId}_`));
  const daily = kind === "daily";
  const attention = own("health").length - settledCount("health", own("health"));
  return {
    pending: pendingFor(siteId, daily ? { visual: s.needsDecision.visual, health: [] } : s.needsDecision, latest),
    attention: daily ? 0 : attention,
    notice: daily ? attention : 0,
    unconfirmed: s.perSite[siteId]?.unconfirmed ?? 0,
    waived: settledCount("unconfirmed", own("unconfirmed")),
    failedShards: s.failedShards.some((id) => id.startsWith(`${siteId}_`)),
  };
};

/** rows は新しい順。summaryOf は集計済みの run の集計から、そのサイトの数を返す */
export function siteStatus(rows: readonly RunRow[], summaryOf: (run: RunRow) => SiteCounts | undefined): SiteStatus {
  const latest = rows[0];
  if (latest === undefined) return { kind: "none" };
  const i = rows.findIndex(isDone);
  const done = rows[i];
  const counts = done === undefined ? undefined : summaryOf(done);
  if (done === undefined || counts === undefined) return { kind: "incomplete", latest };
  const newer = i > 0 ? { kind: latest.run.state === "active" ? ("active" as const) : ("incomplete" as const), run: latest } : undefined;
  return { kind: "summary", run: done, ...counts, ...(newer === undefined ? {} : { newer }) };
}

/** 読めなかった状態を含めるのは見落とさせないため。停止中と本番の無いサイトを外すのは、撮影の失敗や期限切れが、次の実行が無いと消えないため。準備中を外さないのは、最初の撮影の結果を確かめてもらうため */
function needsAction(s: SiteStatus | undefined, noDaily: boolean): boolean {
  if (s === undefined) return true;
  if (noDaily || s.kind === "none") return false;
  if (s.kind === "incomplete") return s.latest.run.state !== "active";
  return s.pending > 0 || s.unconfirmed > s.waived || s.failedShards || s.newer?.kind === "incomplete";
}

/** 件数の文。トップとチェック結果で同じ言い方にする */
function countItems(c: SiteCounts): readonly string[] {
  return [
    ...(c.pending > 0 ? [`確認待ち ${c.pending} 件${c.attention > 0 ? `（うち注意あり ${c.attention} 件）` : ""}`] : []),
    ...(c.unconfirmed > 0 ? [`確認できなかったページ ${c.unconfirmed} 件${c.waived > 0 ? `（うち確認不要 ${c.waived} 件）` : ""}`] : []),
    ...(c.failedShards ? ["撮影できなかった部分があります"] : []),
    ...(c.notice > 0 ? [`注意あり ${c.notice} 件`] : []),
  ];
}

function statusLine(s: SiteStatus): Html {
  switch (s.kind) {
    case "none":
      return html`<span>まだチェックがありません</span>`;
    case "incomplete":
      return s.latest.run.state === "active"
        ? html`<a href="${runPath(s.latest.id)}">撮影中</a>`
        : html`<a href="${runPath(s.latest.id)}">直近のチェックが完了していません</a>`;
    case "summary": {
      const items = countItems(s);
      const newer = s.newer === undefined
        ? ""
        : s.newer.kind === "active"
          ? html` <span class="badge">撮影中</span>`
          : html` <a href="${runPath(s.newer.run.id)}">直近のチェックが完了していません</a>`;
      return html`<a href="${runPath(s.run.id)}">${items.length === 0 ? "異常なし" : items.join("／")}</a> <span class="note">${when(s.run.run.startedAt)}</span>${newer}`;
    }
  }
}

type SiteStatusRow = Readonly<{ siteId: string; status: SiteStatus | undefined }>;

/** 設定を読めないときに「ありません」と言わないのは、最近の実行に出たサイトしか分からないため。緑の枠で出さないのは、見守りが止まって古い結果が残っていても、済んだように見えるため（日時は一覧に出る）。確認が要るサイトを先に出す。異常なしのサイトに混ぜると、開いて最初に見る場所が決まらないため */
function statusBlocks(sites: readonly SiteConfig[] | undefined, statuses: readonly SiteStatusRow[]): Html {
  const list = (rows: readonly SiteStatusRow[], cls: string) => html`<ul class="${cls}">
${rows.map((s) => html`<li><strong>${siteName(sites, s.siteId)}</strong>${stoppedBadge(sites, s.siteId)} ${s.status === undefined ? html`<span class="warn">状態を読めませんでした</span>` : statusLine(s.status)}</li>`)}
</ul>`;
  const noDaily = (siteId: string) => {
    const site = sites?.find((s) => s.id === siteId);
    return site !== undefined && (site.state === "paused" || site.environments.prod === undefined);
  };
  const todo = statuses.filter((s) => needsAction(s.status, noDaily(s.siteId)));
  const rest = statuses.filter((s) => !todo.includes(s));
  const summarized = statuses.some((s) => s.status?.kind === "summary");
  // 直近の実行に集計済みの結果が無いので、確認待ちが残っていないとは言えない
  const shooting = statuses.some((s) => s.status?.kind === "incomplete" && s.status.latest.run.state === "active");
  const quiet = summarized
    ? `最新の毎日の見守りで、確認が要るサイトはありません${shooting ? "（結果がまだ出ていない、撮影中のサイトを除く）" : ""}`
    : shooting ? "毎日の見守りの撮影中です。結果はまだ出ていません" : "毎日の見守りの結果は、まだありません";
  return html`${todo.length === 0
    ? sites === undefined ? "" : html`<p class="box">${statuses.length === 0 ? "サイトはまだありません" : quiet}</p>`
    : html`<h2>確認が要るサイト（${todo.length}）</h2>
${list(todo, "status todo")}`}
${statuses.length === 0 ? "" : html`<p class="note">毎日の見守りの結果です${sites === undefined ? "" : "（停止中のサイトと本番の無いサイトは、状態を読めないときを除いて「確認が要る」に数えません）"}。更新前後チェックとリリース前チェックの結果は「最近のチェック」から開いてください</p>`}
${rest.length === 0 ? "" : html`<h2>${todo.length === 0 ? "サイト" : "そのほかのサイト"}（${rest.length}）</h2>
${list(rest, "status")}`}`;
}

/** 本番デプロイの判定は業務システム（kind: app）だけ。設定を読めなければ、どのサイトが対象か分からないので出さない */
function releaseSitesBlock(sites: readonly SiteConfig[] | undefined): Html | string {
  const apps = (sites ?? []).filter((s) => s.kind === "app");
  return apps.length === 0 ? "" : html`<h2>本番デプロイの判定</h2>
<ul class="sites">${apps.map((s) => html`<li><a href="${releasePath(s.id)}">${s.name}</a>${s.environments.stg === undefined ? "" : html`（<a href="/sites/${encodeURIComponent(s.id)}/release-check">リリース前チェック</a>）`}</li>`)}</ul>`;
}

/** 直近の結果だけだと、毎朝撮っているように見えるため */
function stoppedBadge(sites: readonly SiteConfig[] | undefined, siteId: string): Html | "" {
  const site = sites?.find((s) => s.id === siteId);
  if (site === undefined) return "";
  if (site.state === "active") return site.environments.prod === undefined ? html` <span class="badge">本番なし</span>` : "";
  return html` <span class="badge warn">${site.state === "paused" ? "停止中" : "準備中（毎朝は撮りません）"}</span>`;
}

/** status が undefined のサイトは、毎日の見守りの run を読めなかった */
export function topPage(input: Readonly<{ sites: readonly SiteConfig[] | undefined; statuses: readonly SiteStatusRow[]; recent: readonly RunRow[] }>): Html {
  return layout("トップ", html`<h1>サイトごとの最新の状態</h1>
${input.sites === undefined ? html`<p class="box warn">サイト設定を読めませんでした。サイト名の代わりにサイト id を出しています。</p>` : ""}
${statusBlocks(input.sites, input.statuses)}
<p><a class="button" href="/sites">サイトを足す・直す</a></p>
${input.sites === undefined ? "" : html`<h2>更新前後チェック</h2>
<ul class="sites">
${input.sites.flatMap((s) => (["prod", "stg"] as const).flatMap((env) => (s.environments[env] === undefined ? [] : [html`<li><a href="/sites/${encodeURIComponent(s.id)}/update?env=${env}">${s.name}（${ENV_TEXT[env]}）</a></li>`])))}
</ul>`}
${releaseSitesBlock(input.sites)}
<h2>最近のチェック</h2>
${input.recent.length === 0 ? html`<p>まだありません。</p>` : html`<table>
<thead><tr><th>開始</th><th>種類</th><th>サイト</th><th>環境</th><th>状態</th><th>起動した人</th></tr></thead>
<tbody>
${input.recent.map((r) => html`<tr><td data-label="開始"><a href="${runPath(r.id)}">${when(r.run.startedAt)}</a></td><td data-label="種類">${RUN_KIND_NAMES[r.run.kind]}</td><td data-label="サイト">${r.run.siteIds.map((id) => siteName(input.sites, id)).join("、")}</td><td data-label="環境">${ENV_TEXT[r.run.env]}</td><td data-label="状態">${stateBadge(r.run.state)}</td><td data-label="起動した人">${r.run.triggeredBy}</td></tr>`)}
</tbody>
</table>`}`);
}

// ---- チェック結果 ----

export type Section = Readonly<{ key: string; title: string; rows: readonly ResultRow[]; folded?: true }>;

/** §5.8 の順に、「異常なし」に埋もれる注意ありの結果を 4 番目の節に出す */
export function sections(rows: readonly ResultRow[], attention: ReadonlySet<string>): readonly Section[] {
  const by = (pred: (r: ResultRow) => boolean) => rows.filter(pred);
  const quiet = (r: ResultRow) => r.result.status === "unchanged" || r.result.status === "captured";
  return [
    { key: "changed", title: STATUS_TEXT.changed, rows: by((r) => r.result.status === "changed") },
    { key: "new", title: STATUS_TEXT.new, rows: by((r) => r.result.status === "new") },
    { key: "missing", title: STATUS_TEXT.missing, rows: by((r) => r.result.status === "missing") },
    { key: "attention", title: "注意あり", rows: by((r) => quiet(r) && attention.has(r.id)) },
    { key: "unconfirmed", title: STATUS_TEXT.unconfirmed, rows: by((r) => r.result.status === "unconfirmed") },
    { key: "quiet", title: "異常なし・撮影済み", rows: by((r) => quiet(r) && !attention.has(r.id)), folded: true },
  ];
}

/** チェック結果の画面の一覧と同じ順（run の siteIds の順に、サイトごとの節の順）。比較の画面の前後の移動に使う */
export const resultOrder = (siteIds: readonly string[], rows: readonly ResultRow[], attention: ReadonlySet<string>): readonly ResultRow[] =>
  siteIds.flatMap((siteId) => sections(rows.filter((r) => r.result.siteId === siteId), attention).flatMap((s) => s.rows));

/** 判断を記録した後に見せる画面。left は、判断していないが画像の期限切れなどで判断を受け付けない結果だけが残っている */
export type AfterDecision = Readonly<{ kind: "stay" | "all_done" | "left" } | { kind: "next"; id: string }>;

/**
 * 記録した結果の次に、一覧の順で、まだ判断していない確認待ちの結果を探す（末尾まで無ければ先頭から）。確認待ちの範囲は siteCounts と同じ。
 * 差し戻した結果を含めないのは、サイトを直すまで承認できず、同じ結果に戻り続けるため
 */
export function afterDecision(input: Readonly<{ page: RunPage; results: readonly ResultRow[]; approvals: readonly ApprovalRow[]; id: string; now: number }>): AfterDecision {
  const { page, id } = input;
  const needs = page.summary?.needsDecision;
  if (needs === undefined) return { kind: "stay" };
  const latest: LatestDecisions = latestDecisions(input.approvals);
  const undecided = (scope: "visual" | "health", r: ResultRow) => needs[scope].includes(r.id) && resultState(latest, scope, r.id) === "undecided";
  const health = (r: ResultRow) => page.run.kind !== "daily" && undecided("health", r);
  const decidable = (r: ResultRow) => {
    if (health(r)) return true;
    const expiresAt = expiresAtOf(page.summary, r.result.siteId);
    return undecided("visual", r) && expiresAt !== undefined && input.now < expiresAt.toMillis()
      && !input.approvals.some((a) => a.scope === "visual" && a.resultId === r.id && a.baselineVersionTo !== undefined);
  };
  const order = resultOrder(page.run.siteIds, input.results, new Set(needs.health));
  const at = order.findIndex((r) => r.id === id);
  const current = order[at];
  if (current !== undefined && decidable(current)) return { kind: "stay" };
  const next = [...order.slice(at + 1), ...order.slice(0, Math.max(at, 0))].find(decidable);
  if (next !== undefined) return { kind: "next", id: next.id };
  return { kind: order.some((r) => health(r) || undecided("visual", r)) ? "left" : "all_done" };
}

/** 一括承認で選べる結果か（見た目の判断が要り、最新の見た目の判断が承認でなく、画像の期限の内） */
export type Pickable = (row: ResultRow) => boolean;

function visualBadge(a: ApprovalRow | undefined): Html | string {
  if (a?.decision !== "approve" && a?.decision !== "reject") return "";
  return html`<span class="badge">${a.decision === "approve" ? "承認済み" : "差し戻し"}（${a.userEmail === "" ? "—" : a.userEmail}・${when(a.at)}）</span>`;
}

function resultLine(runId: string, row: ResultRow, sites: readonly SiteConfig[] | undefined, attention: ReadonlySet<string>, latest: LatestDecisions, pick: Readonly<{ section: string; pickable: Pickable }> | undefined): Html {
  const r = row.result;
  const expected = latestFor(latest, "visual", row.id)?.auditId;
  const name = `${readableUrl(r.url)}（${roleLabel(sites, r)}・${VIEWPORT_TEXT[r.viewport]}）`;
  return html`<li>
${pick !== undefined && pick.pickable(row)
  ? html`<input type="checkbox" data-js hidden data-pick data-section="${pick.section}" value="${row.id}" data-name="${name}"${expected === undefined ? "" : html` data-expected="${expected}"`} aria-label="選ぶ：${name}">`
  : ""}
<a href="${resultPath(runId, row.id)}">${STATUS_TEXT[r.status]}</a>
${visualBadge(latestFor(latest, "visual", row.id))}
${attention.has(row.id) ? html`<span class="badge warn">注意あり</span>` : ""}
${r.carriedFrom !== undefined ? html`<span class="badge">前回から続いている違い</span>` : ""}
<span class="url">${readableUrl(r.url)}</span>
<span class="note">${roleLabel(sites, r)}・${VIEWPORT_TEXT[r.viewport]}${r.unconfirmedReason === undefined ? "" : `・${UNCONFIRMED_TEXT[r.unconfirmedReason]}`}</span>
</li>`;
}

/** 判断が基準の画像に起こしたこと（無ければ空）。baselineVersionTo は種類を読めなくても見るのは、decide がこの欄だけで「既に基準にした」を決めるため */
const effectText = (a: ApprovalRow, status: ResultView["status"] | undefined): string =>
  a.baselineVersionTo !== undefined
    ? status === "missing" ? "基準の画像から外しました" : `基準の画像を更新しました（版 ${a.baselineVersionTo}）`
    : a.decision === "approve" ? (keptText(a.baselineKept) ?? "") : "";

/** withComment が偽なら、コメントを出さない（比較の画面の判断の節の最新の行。コメントは下の「判断の記録」に出すので重ねない） */
function decisionLine(a: ApprovalRow, status: ResultView["status"] | undefined, withComment = true): Html {
  const effect = effectText(a, status);
  return html`<li><strong>${a.decision === undefined ? "判断（種類を読めません）" : DECISION_TEXT[a.decision]}</strong> <span class="note">${a.userEmail === "" ? "—" : a.userEmail}・${when(a.at)}</span>
${effect === "" ? "" : html`<p class="note">${effect}</p>`}
${a.comment === "" || !withComment ? "" : html`<p class="comment">${a.comment}</p>`}</li>`;
}

const BUTTON_TEXT = { approve: "承認する", reject: "差し戻す", waive: "確認不要にする" } as const satisfies Record<Decision, string>;

const VISUAL_FORM_ID = "f-visual";

/** 判断のボタン。form はフォームの外（比較の画面の帯）に置くときに結び付けるフォームの id、describedBy は「承認する」の説明にする文の id */
const decisionButtons = (decisions: readonly Decision[], opts: Readonly<{ form?: string; describedBy?: string; approveFirst?: boolean }> = {}): Html =>
  html`<p class="buttons">${decisions.map((d) => html`<button type="submit"${buttonClass(d === "approve" && opts.approveFirst !== false)}${opts.form === undefined ? "" : html` form="${opts.form}"`} name="decision" value="${d}"${d === "approve" && opts.describedBy !== undefined ? html` aria-describedby="${opts.describedBy}"` : ""}>${BUTTON_TEXT[d]}</button>`)}</p>`;

/**
 * 判断を送るフォーム。expectedLatest は画面に出したこの対象の最新の判断（無ければ空）。labelledBy はフォームの名前にする見出しの id
 * （見た目と注意ありのフォームが同じボタンを持つので、読み上げで区別するため）。
 * barEffect は比較の画面の見た目のフォームにだけ渡す、承認で基準の画像に起きることの文。帯のボタンから送れるよう id を付け、
 * コメント欄の下のボタンには同じ文を添える。帯にボタンがあってもコメント欄の下のボタンを省かないのは、省くと、見た目のコメント欄のすぐ下が
 * 注意ありのフォームのボタンになり、見た目のつもりで注意ありの判断を記録させるため
 */
function decisionForm(runId: string, target: Readonly<{ scope: ApprovalScope; resultId?: string }>, expected: string | undefined, decisions: readonly Decision[], labelledBy: string, barEffect?: string, approveFirst = true): Html {
  const reasonOnly = decisions.length === 1 && decisions[0] === "waive";
  const label = reasonOnly ? "理由（必須）" : decisions.includes("waive") ? "コメント（確認不要にするときは必須）" : "コメント";
  // autocomplete="off" にするのは、Firefox が再読み込みで hidden の scope・expectedLatest を前の画面の並びのまま戻し、別の対象や古い最新の判断で送らせないため。
  // 送る前の書きかけもブラウザが戻さなくなるが、送った後でない画面に古い理由を戻さない方針（app.js の書きかけの扱い）に沿うので許す
  return html`<form method="post" action="${runPath(runId)}/decisions" class="decide" data-decide aria-labelledby="${labelledBy}" autocomplete="off"${barEffect === undefined ? "" : html` id="${VISUAL_FORM_ID}"`}>
<input type="hidden" name="scope" value="${target.scope}">
${target.resultId === undefined ? "" : html`<input type="hidden" name="resultId" value="${target.resultId}">`}
<input type="hidden" name="expectedLatest" value="${expected ?? ""}">
<label>${label}<br><textarea name="comment" maxlength="${COMMENT_MAX_CODE_POINTS}" rows="2"${reasonOnly ? html` required` : ""}></textarea></label>
${barEffect === undefined ? decisionButtons(decisions) : html`<div class="side-decide"><p class="note" id="effect-side">${barEffect}</p>${decisionButtons(decisions, { describedBy: "effect-side", approveFirst })}</div>`}
</form>`;
}

const noticeBlock = (done: string | undefined): Html | string => {
  const text = noticeText(done);
  return text === undefined ? "" : html`<p class="box ${done === "recorded" || done === "next" || done === "all_done" ? "ok" : done?.startsWith("next.") === true || done?.startsWith("all_done.") === true ? "warn" : done === "unknown" ? "warn" : "danger"}" role="status" data-notice="${done}">${text}</p>`;
};

/** 承認で基準の画像に起きること（押す前に出す）。基準を変えるのは毎日の見守りと本番の更新前後チェックだけ（§5.5） */
function approveEffectText(run: RunRow["run"], status: ResultView["status"] | "batch"): string {
  if (!touchesBaseline(run.kind, run.env)) return "承認しても基準の画像は変えません";
  if (run.kind === "daily") {
    if (status === "batch") return "承認すると、選んだ画像を基準の画像にします（見つからなくなったページは基準の画像を外します）。戻せません";
    return status === "missing" ? "承認すると、基準の画像を外します（戻せません）" : "承認すると、この画像を基準の画像にします（戻せません）";
  }
  // 条件（「前」が基準と同じだったか）を画面で先に判定しないのは、判定に要る基準の版が画面を開いた後に変わるため
  if (status === "batch") return "承認すると、条件を満たせば選んだ画像を基準の画像にします（見つからなくなったページは外しません）。戻せません";
  return status === "missing" ? "承認しても基準の画像は外しません" : "承認すると、条件を満たせばこの画像を基準の画像にします（戻せません）";
}

/**
 * 満たさなかった組の条件ごとの次にすること（計画 3.1 の拒否の表）。「前」を撮り直す案内を「後」の種類で分けるのは、
 * 更新前後チェックは更新済みで「前」を撮り直せず、リリース前チェックは STG に今回の版が入っていてそのまま撮ると same_version になるため
 */
export function conditionNext(kind: RunKind, env: Env, cond: string): string | undefined {
  if (cond === "not_finished") return "「前」の撮影が終わるのを待ってから、同じ「前」を選んで押し直してください";
  if (cond === "not_found" || cond === "site_env_mismatch" || cond === "kind_mismatch") return "組にする「前」を選び直してください";
  if (kind === "update-after") {
    if (cond === "expired") return updateAfterExpiredNext(env);
    if (cond === "failed_shards" || cond === "before_failed" || cond === "config_mismatch") return updateRedoNext(env);
  }
  if (kind === "release-after" && (cond === "expired" || cond === "failed_shards" || cond === "before_failed" || cond === "config_mismatch" || cond === "digest_mismatch")) {
    return "STG を前の版に戻して「デプロイ前を撮る」から行ってください";
  }
  return CONDITION_NEXTS.get(cond) ?? (kind === "update-after" ? updateRedoNext(env) : undefined);
}

/** 条件が分からない update-after の拒否にも「前」を撮り直す一般の案内を出さないのは、更新済みなら「前」を撮り直せないため */
export const updateRedoNext = (env: Env): string => `更新の前なら「更新前を撮る」から撮り直してください。更新済みなら、${updatedNext(env)}`;

/** 更新済みのときの次にすること（「更新済みなら、」に続ける。updateAfterExpiredNext から「更新済みなので」を除いた形） */
const updatedNext = (env: Env): string => (env === "prod" ? "今から「前」を撮っても比べられません。次の毎日の見守りで確認されます" : "「前」を撮り直せません");

/** 更新前後チェックの「後」で「前」が期限切れのときは、WP は更新済みで「前」を撮り直せない（§5.1） */
export const updateAfterExpiredNext = (env: Env): string =>
  env === "prod" ? "WP は更新済みなので、今から「前」を撮っても比べられません。次の毎日の見守りで確認されます" : "更新済みなので「前」を撮り直せません";

/** 取り込みは 40 桁の SHA でない値を unreadable として記録する。記録が無い（取り込みの前に拒否された）ときも同じ言い方にする（通知と同じ） */
export const shaOrUnreadable = (v: string): string => (/^[0-9a-f]{40}$/.test(v) ? v : "読めない値");

/** deployedSinceBefore は、no_valid_before の「前」の撮影の開始の後に別の版が本番に出ているか（版の無い「前」は偽） */
export type RejectVersions = Readonly<{ observed?: string; before?: string; deployedSinceBefore?: boolean }>;

// ---- 更新前後チェックとリリース前チェックの画面で共通の部品 ----

/** 「前」の有効期限（集計済みになった時刻から 24 時間） */
export const expiryOf = (run: RunView): string => (run.completedAt === undefined ? "—" : jst.format(new Date(run.completedAt.toMillis() + BEFORE_VALID_MS)));
export const unconfirmedOf = (docs: BeforeDocsView, siteId: string): number | undefined => {
  const perSite = docs.summary === undefined || docs.summary === "malformed" ? undefined : docs.summary.perSite;
  return perSite === undefined || !Object.hasOwn(perSite, siteId) ? undefined : perSite[siteId]?.unconfirmed;
};
/**
 * 「前を撮る」を主なボタンにするか。期限（24 時間）を過ぎた後もさらに 24 時間は主にしないのは、更新・デプロイを済ませて「後」を撮りに来た人に
 * 今から「前」を撮らせると、変化を見逃すため。渡すのは一覧に出す「前」だけ
 */
export const startsNewCycle = (befores: readonly BeforeDocsView[], now: number): boolean =>
  befores.every(({ run }) => run !== undefined && run !== "malformed" && run.state !== "active" && !(isDoneState(run.state) && run.completedAt !== undefined && now - run.completedAt.toMillis() <= 2 * BEFORE_VALID_MS));
export const buttonClass = (primary: boolean): Html | "" => (primary ? html` class="primary"` : "");
export const REQUIRED = html` <span class="req">必須</span>`;
export const hidden = (name: string, value: string) => html`<input type="hidden" name="${name}" value="${value}">`;

export const configNow = (sites: readonly SiteConfig[] | undefined, siteId: string | undefined): SiteConfigNow => {
  if (sites === undefined) return { kind: "unreadable" };
  const site = sites.find((s) => s.id === siteId);
  return site === undefined ? { kind: "missing" } : { kind: "ok", configHash: configHash(site) };
};

/** retakeOffer に渡す「前」。読み取りの失敗は unreadable、文書はあるが読めない run は malformed */
export const retakeBefore = (before: BeforeDocsView | "unreadable" | undefined): BeforeDocs | "unreadable" | "malformed" =>
  before === undefined ? { run: undefined, summary: undefined }
  : before === "unreadable" ? "unreadable"
  : before.run === "malformed" ? "malformed"
  : { run: before.run, summary: before.summary === "malformed" ? undefined : before.summary };

/** 失敗した run の次にすること。リリース前チェックの「前」は種類ごとの表示（extra）が撮り直しを案内するので、指示を 2 つ並べない */
const failedNext = (kind: RunKind): Html | "" =>
  kind === "release-before" ? ""
  : html`<p>次にすること：${kind === "release-after" ? "同じ「前」で押し直してください。続くときは運用チームに連絡してください" : "運用チームに連絡してください"}</p>`;

function rejectBlock(run: RunRow["run"], versions: RejectVersions): Html {
  const reason = run.rejectReason;
  if (reason === undefined) return html`<p class="box danger">受け付けられませんでした。</p>`;
  const t = REJECT_TEXT[reason];
  const cond = run.failedCondition;
  const condText = cond === undefined ? undefined : (CONDITION_TEXTS.get(cond) ?? cond);
  // 指定の誤り・撮影中・入力の誤り（same_version）は、本番の版にかかわらずその条件の案内のほうが当たる
  const deployedFirst = versions.deployedSinceBefore === true && cond !== undefined && !["not_found", "site_env_mismatch", "kind_mismatch", "not_finished", "same_version"].includes(cond);
  const condNext = cond === undefined ? (reason === "no_valid_before" && run.kind === "update-after" ? updateRedoNext(run.env) : undefined) : conditionNext(run.kind, run.env, deployedFirst ? "deployed_since_before" : cond);
  // 「後」が拒否されたときだけ、撮ってある「前」をそのまま使える（「前」自身が拒否されたときは使える「前」が無い）
  const next = reason === "running" && run.kind.endsWith("-after") ? `${t.next}（「前」はそのまま使えます）` : t.next;
  return html`<section class="box danger"><p><strong>${t.text}</strong></p>
${reason === "version_mismatch" ? html`<p>STG が返した版：<code>${shaOrUnreadable(versions.observed ?? "")}</code></p>` : ""}
${condText === undefined ? "" : html`<p>満たさなかった条件：${condText}</p>`}
${reason === "no_valid_before" && (versions.before !== undefined || run.releaseId !== undefined)
  ? html`<p>「前」の版：<code>${versions.before ?? "—"}</code>／入力した SHA：<code>${run.releaseId ?? "—"}</code></p>`
  : ""}
<p>次にすること：${condNext ?? next}</p></section>`;
}

const shardLabel = (run: RunRow["run"], id: string, sites: readonly SiteConfig[] | undefined): string => {
  const siteId = run.siteIds.find((s) => shardId(s, run.env) === id);
  return siteId === undefined ? id : `${siteName(sites, siteId)}（${ENV_TEXT[run.env]}）`;
};

const logUrl = (shard: ShardView | undefined): string | undefined => (shard?.requestLogPath === undefined ? undefined : fileUrl("artifacts", shard.requestLogPath));

/** 実行全体の確認不要を付けられる run か（decide の scope: run の条件と同じ） */
const runWaivable = (run: RunRow["run"]): boolean => WAIVABLE_RUN_KINDS.has(run.kind) && WAIVABLE_RUN_STATES.has(run.state) && run.siteIds.length === 1;

const PICK_SECTIONS: ReadonlySet<string> = new Set(["changed", "new", "missing"]);

export function runPage(input: Readonly<{
  page: RunPage;
  results: readonly ResultRow[];
  approvals: readonly ApprovalRow[];
  sites: readonly SiteConfig[] | undefined;
  versions?: RejectVersions;
  now: number;
  done?: string;
  /** 種類ごとの表示（更新前後チェックの「前」の完了、「同じ『前』で撮り直す」） */
  extra?: Html | "";
  /** extra が次にすることを案内するので、失敗のときの案内を重ねない */
  extraGuides?: boolean;
}>): Html {
  const { page, sites } = input;
  const run = page.run;
  const summary = page.summary;
  const attention = new Set(summary?.needsDecision.health ?? []);
  const ingestShards = new Set(run.ingestShards ?? []);
  const latest: LatestDecisions = latestDecisions(input.approvals);
  const runDecisions = input.approvals.filter((a) => a.scope === "run");
  // 失敗した「後」も実行ごとの確認不要で片付けるので（§5.6）、失敗の run にも出す
  const runDecisionBlock = runDecisions.length === 0 && !runWaivable(run)
    ? ""
    : html`<section><h2 id="h-run">実行全体の確認不要</h2>${runDecisions.length === 0 ? "" : html`<ul class="decisions">${runDecisions.map((a) => decisionLine(a, undefined))}</ul>`}
${runWaivable(run) ? html`${run.kind === "release-after" ? html`<p class="note">例：C（直した版）のチェックで直ったことを確かめたので、C で修正済み</p>
` : ""}${decisionForm(page.id, { scope: "run" }, latest.get(decisionTargetKey({ scope: "run" }))?.auditId, ["waive"], "h-run")}` : ""}</section>`;
  const needsVisual = new Set(summary?.needsDecision.visual ?? []);
  const pickable: Pickable = (row) => {
    const expiresAt = expiresAtOf(summary, row.result.siteId);
    // 種類を読めない判断でも baselineVersionTo があれば基準にした結果なので選ばせない（decide はこの欄だけで「既に基準にした」を決める）
    const baselined = input.approvals.some((a) => a.scope === "visual" && a.resultId === row.id && a.baselineVersionTo !== undefined);
    return needsVisual.has(row.id) && !baselined && resultState(latest, "visual", row.id) !== "settled" && expiresAt !== undefined && input.now < expiresAt.toMillis();
  };
  const anyPickable = input.results.some((r) => PICK_SECTIONS.has(r.result.status) && pickable(r));
  const batchBlock = !anyPickable
    ? ""
    : html`<section class="box" data-js hidden data-batch="${runPath(page.id)}/decisions/batch">
<h2>選んだ結果をまとめて承認する</h2>
<p class="note">${approveEffectText(run, "batch")}</p>
<p class="buttons"><button type="button" class="primary" data-batch-start>選んだ結果を承認する</button></p>
<p role="status" data-batch-status></p>
<ul data-batch-items></ul>
</section>`;
  const head = html`<h1>${RUN_KIND_NAMES[run.kind]}</h1>
${noticeBlock(input.done)}
<dl class="meta">
<dt>サイト</dt><dd>${run.siteIds.map((id) => siteName(sites, id)).join("、")}</dd>
<dt>環境</dt><dd>${ENV_TEXT[run.env]}</dd>
<dt>開始・終了</dt><dd>${when(run.startedAt)} 〜 ${when(run.completedAt)}</dd>
<dt>起動した人</dt><dd>${run.triggeredBy}</dd>
<dt>状態</dt><dd>${stateBadge(run.state)}</dd>
</dl>
${run.siteIds.flatMap((id) => (run.afterDeployment !== undefined && Object.hasOwn(run.afterDeployment, id) ? [html`<p class="box">${siteName(sites, id)}：リリース（${run.afterDeployment[id]}）の後の最初のチェック</p>`] : []))}
${input.extra ?? ""}`;

  const body = (() => {
    switch (run.state) {
      case "active":
        // 「前」は種類ごとの表示（extra）が「終わるまで更新・デプロイしない」を添えて撮影中を出すので、重ねて出さない
        return (run.kind === "update-before" || run.kind === "release-before") && input.extra ? "" : html`<p class="box">撮影中です。</p>`;
      case "rejected":
        return rejectBlock(run, input.versions ?? {});
      case "failed":
        return html`<section class="box danger"><p><strong>${run.failReason === undefined ? "撮影できませんでした" : FAIL_REASON_TEXT[run.failReason]}</strong></p>${input.extraGuides === true ? "" : failedNext(run.kind)}</section>
${runDecisionBlock}`;
      case "finalized":
      case "notified":
        break;
    }
    const sectionsOf = (siteId: string, rows: readonly ResultRow[]) => sections(rows, attention).map((s) => {
      if (s.rows.length === 0) return "";
      const pick = PICK_SECTIONS.has(s.key) ? { section: `${siteId}:${s.key}`, pickable } : undefined;
      const list = html`<ul class="results">${s.rows.map((r) => resultLine(page.id, r, sites, attention, latest, pick))}</ul>`;
      const selectAll = pick !== undefined && s.rows.some(pickable)
        ? html`<p data-js hidden><label><input type="checkbox" data-select-all="${pick.section}" aria-label="${s.title}（${siteName(sites, siteId)}）を全て選ぶ"> 全て選ぶ</label></p>`
        : "";
      return s.folded === true
        ? html`<details><summary>${s.title}（${s.rows.length} 件）</summary>${list}</details>`
        : html`<h3>${s.title}（${s.rows.length} 件）</h3>${selectAll}${list}`;
    });
    const leadText = (siteId: string): string => {
      if (summary === undefined) return "確認待ち 0 件";
      const c = { ...siteCounts(siteId, run.kind, summary, latest), failedShards: false };
      return [...(c.pending === 0 && c.unconfirmed === 0 ? ["確認待ち 0 件"] : []), ...countItems(c)].join("／");
    };
    return html`${(summary?.failedShards ?? []).length === 0 ? "" : html`<section class="box danger"><h2>撮影できなかった部分</h2><ul>
${(summary?.failedShards ?? []).map((id) => html`<li>${shardLabel(run, id, sites)}：${shardReasonText(page.shards[id], ingestShards.has(id))}</li>`)}
</ul></section>`}
${runDecisionBlock}
${batchBlock}
${run.siteIds.map((siteId) => {
  const rows = input.results.filter((r) => r.result.siteId === siteId);
  const shard = page.shards[shardId(siteId, run.env)];
  // 集計に数えないシャードは結果を確かめていないので、「確認待ち 0 件」と出して判断の要るものが無いように見せない
  return html`<section class="site"><h2>${siteName(sites, siteId)}</h2>
${countable(shard) ? html`<p class="lead">${leadText(siteId)}</p>` : html`<p class="box danger">撮影できなかったため確認していません</p>`}
${logUrl(shard) === undefined ? "" : html`<p><a href="${logUrl(shard)}">通信の一覧をダウンロード</a></p>`}
${sectionsOf(siteId, rows)}
</section>`;
})}`;
  })();
  return layout(RUN_KIND_NAMES[run.kind], html`${head}${body}`, { script: true });
}

// ---- 比較 ----

export type ImageRef = Readonly<{ bucket: BucketName; path: string }>;

/**
 * 撮影ジョブが作る形（isCandidateSelector）でないもの（取り込みは候補の形を確かめないため）と、
 * その形でも class も id も無いもの（タグだけの部品には . も # も入らない）を広い候補とみなす
 */
export const isBroadSelector = (selector: string): boolean => !isCandidateSelector(selector) || !/[.#]/.test(selector);

function issueLine(i: ResultView["healthIssues"][number]): Html {
  switch (i.cause) {
    case "http_status": return html`<li>${i.status}（${resourceText(i.resourceType)}） ${i.method} <span class="url">${readableUrl(i.url)}</span></li>`;
    case "request_failed": return html`<li>読み込めなかった通信（${resourceText(i.resourceType)}・${i.errorText}） ${i.method} <span class="url">${readableUrl(i.url)}</span></li>`;
    case "blocked": return html`<li>止めた通信（${BLOCKED_TEXT.get(i.reason) ?? i.reason}） ${i.method} <span class="url">${readableUrl(i.url)}</span></li>`;
  }
}

const imageUrl = (img: ImageRef | undefined): string | undefined => (img === undefined ? undefined : fileUrl(img.bucket, img.path));

/** 「前」の画像の出どころ。前後チェックの「後」だけが、基準でなく「前」の実行の画像と比べる */
const beforeNote = (run: RunRow["run"]): string =>
  run.beforeRunId === undefined ? "基準の画像" : run.kind === "update-after" ? "更新前" : "デプロイ前";

/**
 * 「後」の画像の上に置く違いの切り替え。regions は全ての領域を保存した結果にだけ渡す。
 * 上限で切られた結果で「違いに注目」を出さないのは、保存していない違いまで暗くして隠すため
 */
const diffTools = (regions: boolean, truncated: boolean): Html => html`<span class="tools" role="group" aria-label="違いの見せ方">
${regions ? html`<label data-js hidden><input type="checkbox" name="spotlight">違いに注目</label>` : truncated ? html`<span class="note">違いが多いため「違いに注目」は使えません</span>` : ""}
<label><input type="checkbox" name="diff" checked>違い</label></span>`;

const hasErrors = (r: ResultView): boolean =>
  r.errors.httpStatus !== undefined || r.errors.pageError !== undefined || r.unconfirmedReason !== undefined
  || r.healthIssues.length > 0 || (r.healthIssuesTotal ?? 0) > 0 || r.errors.failedResources.length > 0 || (r.failedResourcesTotal ?? 0) > 0
  || r.blockedRequests.length > 0 || (r.blockedRequestsTotal ?? 0) > 0 || r.errors.console.length > 0 || (r.consoleTotal ?? 0) > 0;

/** 比較の画面の前後の結果への移動。順はチェック結果の画面の一覧と同じ */
function pager(page: RunPage, id: string, results: readonly ResultRow[] | "failed"): Html {
  const nav = (body: Html): Html => html`<nav class="pager" aria-label="結果の移動">${body}<p role="status" data-nav-status></p></nav>`;
  if (results === "failed") return nav(html`<span>前後の結果を読めませんでした</span>`);
  const order = resultOrder(page.run.siteIds, results, new Set(page.summary?.needsDecision.health ?? []));
  const i = order.findIndex((r) => r.id === id);
  if (i < 0) return nav(html`<span>この結果は一覧に見つかりませんでした</span>`);
  const step = (to: ResultRow | undefined, key: "prev" | "next", mark: string, name: string): Html => {
    const body = html`<span aria-hidden="true">${mark}</span><span class="vh">${name}${to === undefined ? "はありません" : ""}</span>`;
    return to === undefined
      ? html`<span class="pager-end">${body}</span>`
      : html`<a href="${resultPath(page.id, to.id)}" data-nav="${key}" aria-keyshortcuts="${key === "prev" ? "ArrowLeft" : "ArrowRight"}" title="${name}">${body}</a>`;
  };
  return nav(html`${step(order[i - 1], "prev", "‹", "前の結果")}
<span>全 ${order.length} 件中 ${i + 1} 件目</span>
${step(order[i + 1], "next", "›", "次の結果")}`);
}

export function resultPage(input: Readonly<{
  page: RunPage;
  id: string;
  result: ResultView;
  images: Readonly<{ before?: ImageRef; after?: ImageRef; diff?: ImageRef }>;
  /** 「前」の画像が別の run にあり、その run の画像の期限を過ぎている */
  beforeExpired?: boolean;
  approvals: readonly ApprovalRow[];
  sites: readonly SiteConfig[] | undefined;
  /** 前後の移動に使う、並べる前の run の一覧（`data.results`）。"failed" は読めなかった */
  results: readonly ResultRow[] | "failed";
  now: number;
  done?: string;
}>): Html {
  const { page, id, result: r } = input;
  const summary = page.summary;
  const expiresAt = expiresAtOf(summary, r.siteId);
  const expired = expiresAt !== undefined && input.now >= expiresAt.toMillis();
  const attention = summary?.needsDecision.health.includes(id) === true;
  const scopes = (["visual", "health", "unconfirmed"] as const).filter((s) => summary?.needsDecision[s].includes(id) === true);
  const stored = Object.values(input.images).some((i) => i !== undefined);
  const shotName = page.run.kind.endsWith("-before") ? "撮影した画像" : "後";
  const before = imageUrl(input.images.before);
  const after = imageUrl(input.images.after);
  const diff = imageUrl(input.images.diff);
  const truncated = r.truncated?.["regions"] === true || (r.regionsTotal ?? 0) > r.regions.length;
  const regionList = r.regions.length === 0 || truncated ? undefined : r.regions.map((g) => [g.x, g.y, g.w, g.h].join(",")).join(";");
  const shown = [
    ...(before === undefined ? [] : [{ key: "before", tab: "前", view: html`<figure class="f-before"><figcaption><span>前 <span class="note">${beforeNote(page.run)}</span></span></figcaption><img src="${before}" alt="前"></figure>` }]),
    // 「前」の run（撮影済み・確認できなかった）で撮った画像は「後」ではない
    ...(after === undefined ? [] : [{
      key: "after", tab: shotName,
      view: html`<figure class="f-after"><figcaption><span>${shotName} <span class="note">${when(page.run.startedAt)}</span></span>${diff === undefined ? "" : diffTools(regionList !== undefined, truncated)}</figcaption>
<div class="shot"${diff === undefined || regionList === undefined ? "" : html` data-regions="${regionList}"`}><img src="${after}" alt="${shotName}">${diff === undefined ? "" : html`<img class="frames" src="${diff}" alt="違い（赤枠）">`}</div></figure>`,
    }]),
    ...(diff === undefined || after !== undefined ? [] : [{ key: "diff", tab: "違い", view: html`<figure class="f-diff"><figcaption>違い（赤枠）</figcaption><img src="${diff}" alt="違い（赤枠）"></figure>` }]),
  ];
  // 期限の後に消えるのは artifacts の画像だけで、基準の画像（baselines）は run の期限では消えない
  const expiredImages = expired && Object.values(input.images).some((i) => i?.bucket === "artifacts");
  const noImages = expiredImages || (shown.length === 0 && input.beforeExpired === true)
    ? html`<p class="box warn">画像の保存期間が過ぎています</p>`
    : shown.length === 0 ? html`<p class="note">${stored ? "画像を表示できません" : "このページの画像は保存していません"}</p>` : undefined;
  const both = before !== undefined && after !== undefined;
  // スライダーはスクリプトが動くときだけ選べる（data-js）
  const options = noImages !== undefined || shown.length < 2 ? [] : [
    ...(both ? [{ value: "side", text: "2 枚", js: false }] : []),
    ...shown.map((v) => ({ value: v.key, text: v.tab, js: false })),
    ...(both ? [{ value: "slider", text: "スライダー", js: true }] : []),
  ];
  const first = shown.at(-1)?.key;
  // 最初に選んでおくのは、違いを重ねて出せる「後」。幅で変わる既定（2 枚）と前に選んだ表示は、スクリプトが選び直す
  const viewSwitch = options.length === 0 ? "" : html`<fieldset class="views-switch"><legend>画像の表示</legend>
${options.map((o) => html`<label${o.js ? html` data-js hidden` : ""}><input type="radio" name="view" value="${o.value}"${o.value === first ? html` checked` : ""}>${o.text}</label>`)}
</fieldset>`;
  // 「前」が無い理由は、無い画像のある場所（画像の領域）に出す。判断と詳細の欄の末尾では、理由を知らないまま帯のボタンで判断できてしまう
  const stage = noImages ?? html`${input.beforeExpired === true ? html`<p class="note">「前」の画像は保存期間が過ぎています</p>` : ""}${shown.map((v) => v.view)}
${both
  ? html`<div class="f-slider" data-slider><div class="slider-head"><p class="slider-ends">境目より左が「前」、右が「後」</p><input type="range" min="0" max="100" value="50" aria-label="「前」と「後」の境目"></div>
<div class="slider-frame"><img src="${after}" alt="後"><img class="slider-top" src="${before}" alt="前"></div></div>`
  : ""}`;
  const imageNotes = noImages !== undefined ? "" : html`<p class="note">画像の保存期限：${when(expiresAt)}</p>`;

  const lists = html`
${r.errors.httpStatus === undefined ? "" : html`<p>ページのステータス：${r.errors.httpStatus}</p>`}
${r.errors.pageError === undefined ? "" : html`<p>ページを開けなかった理由：<span class="url">${r.errors.pageError}</span></p>`}
${r.unconfirmedReason === undefined ? "" : html`<p>確認できなかった理由：${UNCONFIRMED_TEXT[r.unconfirmedReason]}</p>`}
${r.healthIssues.length === 0 && (r.healthIssuesTotal ?? 0) === 0 ? "" : html`<h3>注意あり（読み込みの問題）</h3><ul>${r.healthIssues.map(issueLine)}</ul>${more(r.healthIssues.length, r.healthIssuesTotal, r.truncated?.["healthIssues"] === true)}`}
${r.errors.failedResources.length === 0 && (r.failedResourcesTotal ?? 0) === 0 ? "" : html`<h3>読み込めなかった資源</h3><ul>${r.errors.failedResources.map(issueLine)}</ul>${more(r.errors.failedResources.length, r.failedResourcesTotal, r.truncated?.["failedResources"] === true)}`}
${r.blockedRequests.length === 0 && (r.blockedRequestsTotal ?? 0) === 0 ? "" : html`<h3>止めた通信</h3><ul>${r.blockedRequests.map((b) => html`<li>${BLOCKED_TEXT.get(b.reason) ?? b.reason} ${b.method} <span class="url">${readableUrl(b.url)}</span></li>`)}</ul>${more(r.blockedRequests.length, r.blockedRequestsTotal, r.truncated?.["blockedRequests"] === true)}`}
${r.errors.console.length === 0 && (r.consoleTotal ?? 0) === 0 ? "" : html`<h3>コンソールのエラー</h3><ul>${r.errors.console.map((c) => html`<li><code>${c}</code></li>`)}</ul>${more(r.errors.console.length, r.consoleTotal, r.truncated?.["console"] === true)}`}`;

  const regions = r.regions.length === 0 ? "" : html`<h3>違いの領域</h3>
${r.heightDelta === undefined && r.widthDelta === undefined ? "" : html`<p>高さの変化 ${r.heightDelta ?? 0}px・幅の変化 ${r.widthDelta ?? 0}px</p>`}
<ul>${r.regions.map((g) => html`<li>x ${g.x}・y ${g.y}・幅 ${g.w}・高さ ${g.h}</li>`)}</ul>${more(r.regions.length, r.regionsTotal, r.truncated?.["regions"] === true)}`;

  const candidates = r.ignoreCandidates.length === 0 ? "" : html`<h3>ignore の候補</h3>
<p class="note">撮影ジョブは候補の要素の大きさを記録しません。ignore に書く前に、開発者ツールで当たる範囲を確かめてください。</p>
<ul>${r.ignoreCandidates.map((c) => html`<li><code>${c.selector}</code> <span class="note">元にした違いの領域：x ${c.region.x}・y ${c.region.y}・幅 ${c.region.w}・高さ ${c.region.h}</span>
${isBroadSelector(c.selector) ? html`<p class="warn">class も id も無いか、撮影ジョブが作らない形のセレクタです。ページの広い範囲を隠すおそれがあるので、ignore に書く前に開発者ツールで当たる範囲を確かめてください</p>` : ""}</li>`)}</ul>${more(r.ignoreCandidates.length, r.ignoreCandidatesTotal, r.truncated?.["ignoreCandidates"] === true)}`;

  const latest: LatestDecisions = latestDecisions(input.approvals);
  const rowsOf = (scope: ApprovalScope): readonly ApprovalRow[] => input.approvals.filter((a) => a.scope === scope && a.resultId === id);
  const needsVisual = scopes.includes("visual");
  // decide は baselineVersionTo の有無だけで「既に基準にした」を決めるので、表示も同じ条件にする
  const baselined = rowsOf("visual").some((a) => a.baselineVersionTo !== undefined);
  // 期限の無いサイトも期限切れとして扱うのは、decide がそうするため（画像はそのまま出す）
  const visualExpired = expired || expiresAt === undefined;
  const visualForm = needsVisual && !baselined && !visualExpired;
  const approveEffect = approveEffectText(page.run, r.status);
  // 承認できないと伝えている画面で、承認を勧めない
  const approveFirst = input.done !== "stale_baseline";
  const newestVisual = needsVisual ? latestFor(latest, "visual", id) : undefined;
  const formOf = (scope: "visual" | "health" | "unconfirmed"): Html | string => {
    const expected = latestFor(latest, scope, id)?.auditId;
    switch (scope) {
      case "visual":
        if (baselined) return html`<p class="box">${r.status === "missing" ? RETIRED_TEXT : BASELINED_TEXT}</p>`;
        if (visualExpired) return html`<p class="box warn">${EXPIRED_TEXT}</p>`;
        return decisionForm(page.id, { scope, resultId: id }, expected, ["reject", "approve"], `h-${scope}`, approveEffect, approveFirst);
      case "health":
        return decisionForm(page.id, { scope, resultId: id }, expected, ["waive", "reject", "approve"], `h-${scope}`);
      case "unconfirmed":
        return decisionForm(page.id, { scope, resultId: id }, expected, ["waive"], `h-${scope}`);
    }
  };
  const decide = scopes.map((scope) => {
    const newest = latestFor(latest, scope, id);
    return html`<section><h2 id="h-${scope}">${SCOPE_HEADING[scope]}</h2>${newest === undefined ? html`<p>まだ判断されていません${scope === "health" && page.run.kind === "daily" ? "（毎日の見守りでは、判断しなくてもかまいません）" : ""}</p>` : html`<ul class="decisions">${decisionLine(newest, r.status, false)}</ul>`}
${formOf(scope)}</section>`;
  });
  const history = scopes.flatMap((scope) => {
    const rows = rowsOf(scope);
    return rows.length === 0 ? [] : [html`<h3>${SCOPE_HEADING[scope]}の履歴</h3><ul class="decisions">${rows.map((a) => decisionLine(a, r.status))}</ul>`];
  });
  const side = html`<section class="side" id="side" aria-label="判断のコメントと詳細">
${decide}
<section><h2>撮影時のエラー</h2>${hasErrors(r) ? lists : html`<p>ありません</p>`}</section>
${regions === "" && candidates === "" ? "" : html`<section><h2>違いの場所</h2>${regions}${candidates}</section>`}
${history.length === 0 ? "" : html`<section><h2>判断の記録</h2>${history}</section>`}
${imageNotes}
</section>`;
  // 帯にボタンの無い判断（注意あり・確認できなかったページ）が要る結果では、判断と詳細の欄を画像より前に置く。
  // 狭い画面の配置は DOM の順に縦に積むので、後ろに置くと、判断の欄が縦に長い画像の全長より下になる
  const otherScope = scopes.find((s) => s !== "visual");
  const sideFirst = otherScope !== undefined;
  // 名前を「画像」だけにしないのは、前後へ移った先でフォーカスを置く場所なので、何の結果に移ったかを読み上げで分かるようにするため
  const stageName = `画像：${STATUS_TEXT[r.status]}${attention ? "・注意あり" : ""}・${readableUrl(r.url)}`;

  return layout(`${STATUS_TEXT[r.status]} | ${readableUrl(r.url)}`, html`<div class="review">
<div class="bar">
<a class="bar-list" href="${runPath(page.id)}" data-nav="list"><span aria-hidden="true">← </span>一覧へ戻る</a>
<div class="bar-page"><div class="bar-status"><h1 tabindex="-1">${STATUS_TEXT[r.status]}${attention ? html` <span class="badge warn">注意あり</span>` : ""}</h1>
${visualBadge(newestVisual)}${needsVisual && !baselined && visualExpired ? html`<span class="badge warn">期限切れ</span>` : ""}
${otherScope === undefined ? html`<a class="bar-jump" href="#side">コメントと詳細へ</a>` : html`<a class="bar-jump" href="#h-${otherScope}">${SCOPE_HEADING[otherScope]}へ</a><a class="bar-jump to-stage" href="#stage">画像へ</a>`}</div>
<p class="bar-url" title="${readableUrl(r.url)}">${pageUrl(r)}</p>
<p class="note">${RUN_KIND_NAMES[page.run.kind]}・${siteName(input.sites, r.siteId)}・${ENV_TEXT[r.env]}・${roleLabel(input.sites, r)}・${VIEWPORT_TEXT[r.viewport]}</p></div>
${viewSwitch}
${pager(page, id, input.results)}
${visualForm
  ? html`<div class="bar-decide" role="group" aria-label="${SCOPE_HEADING.visual}">${decisionButtons(["reject", "approve"], { form: VISUAL_FORM_ID, describedBy: "effect-bar", approveFirst })}<p class="note" id="effect-bar">${approveEffect}</p><p class="note" data-draft-note hidden>下のコメント欄の内容も一緒に送ります</p></div>`
  : ""}
</div>
${noticeBlock(input.done)}
${sideFirst ? side : ""}
<div class="stage" id="stage" tabindex="0" role="group" aria-label="${stageName}">
${stage}
</div>
${sideFirst ? "" : side}
</div>`, { script: true });
}

export const notFoundPage = (): Html => layout("見つかりません", html`<h1>見つかりません</h1><p><a class="button" href="/">トップに戻る</a></p>`);
