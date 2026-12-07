import type { Timestamp } from "@google-cloud/firestore";
import type { Env, SiteConfig, Viewport } from "@vg/shared/config";
import {
  RUN_KIND_NAMES, shardId, type FailedCondition, type FailReason, type RejectReason, type RunState, type ShardError, type UnconfirmedReason,
} from "@vg/shared/models";
import type { BaselineKeptReason } from "@vg/shared/approvals";
import { isCandidateSelector } from "@vg/shared/manifest";
import { countable } from "@vg/shared/store";
import { html } from "hono/html";
import type { ApprovalRow, BucketName, ResultRow, ResultView, RunPage, RunRow, ShardView } from "./data.ts";

type Html = ReturnType<typeof html>;

// ---- 文言 ----

const STATE_TEXT = {
  active: "撮影中",
  finalized: "集計済み",
  notified: "集計済み",
  failed: "撮影できませんでした",
  rejected: "受け付けられませんでした",
} as const satisfies Record<RunState, string>;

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

export const FAILED_CONDITION_TEXT = {
  site_env_mismatch: "サイト・環境が違う",
  kind_mismatch: "種類が対にならない",
  not_found: "指定した「前」が無い",
  before_failed: "「前」が撮影できなかった・受け付けられなかった",
  not_finished: "「前」がまだ撮影中",
  failed_shards: "撮影できなかった部分がある",
  expired: "期限切れ",
  config_mismatch: "設定の違い",
  digest_mismatch: "イメージの違い",
  same_version: "「前」を撮ったときに STG に今回の版が既に入っていた",
  deployed_since_before: "撮った後に本番に別の版が出た「前」",
} as const satisfies Record<FailedCondition, string>;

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
const ENV_TEXT = { prod: "本番", stg: "STG" } as const satisfies Record<Env, string>;
const VIEWPORT_TEXT = { desktop: "PC", mobile: "スマホ", tablet: "タブレット" } as const satisfies Record<Viewport, string>;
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
  stale_latest: "この結果は古くなりました。先に別の判断が記録されています。開き直して最新の判断（した人と時刻）を確かめてから、もう一度操作してください",
  stale_baseline: "この結果は古くなりました。より新しい結果で基準が更新されています。開き直しても承認できません。次の毎日の見守りが今の基準と比べます。崩れと判断したら差し戻してください",
  expired: EXPIRED_TEXT,
  baselined: BASELINED_TEXT,
  retired: RETIRED_TEXT,
  not_found: "この結果は見つかりません。開き直してください",
  not_decidable: "この結果には、この判断を記録できません",
  malformed: "送った内容を読めませんでした。開き直してください",
  comment_required: "確認不要には理由を書いてください",
  comment_too_long: "コメントは 1,000 文字までです",
  decision_scope: "この判断はできません",
  unknown: "記録できたか確かめられませんでした。開き直して判断の記録を確かめてください",
} as const;
export type NoticeCode = keyof typeof NOTICE_TEXT;
// クエリから来た値で引くので、Map で引く（Object.prototype の名前を文にしないため）
const NOTICES: ReadonlyMap<string, string> = new Map(Object.entries(NOTICE_TEXT));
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
const when = (t: Timestamp | undefined): string => (t === undefined ? "—" : jst.format(t.toDate()));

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
  r.status !== "missing" && isHttpUrl(r.url) ? html`<a class="url" href="${r.url}" target="_blank" rel="noopener noreferrer">${r.url}</a>` : html`<span class="url">${r.url}</span>`;

const siteName = (sites: readonly SiteConfig[] | undefined, id: string): string => sites?.find((s) => s.id === id)?.name ?? id;
const roleLabel = (sites: readonly SiteConfig[] | undefined, r: Pick<ResultView, "siteId" | "role">): string =>
  r.role === "anon" ? "ログインなし" : (sites?.find((s) => s.id === r.siteId)?.roles.find((x) => x.id === r.role)?.label ?? r.role);

const runPath = (runId: string): string => `/runs/${encodeURIComponent(runId)}`;
const resultPath = (runId: string, resultId: string): string => `${runPath(runId)}/results/${encodeURIComponent(resultId)}`;

function layout(title: string, body: Html, opts: Readonly<{ script?: boolean }> = {}): Html {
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
<header><a href="/">見た目の守り神</a></header>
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

export type SiteStatus = Readonly<
  | { kind: "none" }
  | { kind: "incomplete"; latest: RunRow }
  | {
      kind: "summary";
      run: RunRow;
      pending: number;
      unconfirmed: number;
      failedShards: boolean;
      newer?: Readonly<{ kind: "active" | "incomplete"; run: RunRow }>;
    }
>;

export type TopSite = Readonly<{ id: string; rows: readonly RunRow[]; summary?: Readonly<{ pending: number; unconfirmed: number; failedShards: boolean }> }>;

/** 集計済み（結果を一覧に出せる）run か */
export const isDone = (r: RunRow): boolean => r.run.state === "finalized" || r.run.state === "notified";

/** 確認待ちは、needsDecision の visual と health のうち、そのサイトの結果の重複を除いた数 */
export const pendingFor = (siteId: string, needs: Readonly<{ visual: readonly string[]; health: readonly string[] }>): number =>
  new Set([...needs.visual, ...needs.health].filter((id) => id.startsWith(`${siteId}_`))).size;

/** rows は新しい順。summaryOf は集計済みの run の集計から、そのサイトの数を返す */
export function siteStatus(rows: readonly RunRow[], summaryOf: (run: RunRow) => Readonly<{ pending: number; unconfirmed: number; failedShards: boolean }> | undefined): SiteStatus {
  const latest = rows[0];
  if (latest === undefined) return { kind: "none" };
  const i = rows.findIndex(isDone);
  const done = rows[i];
  const counts = done === undefined ? undefined : summaryOf(done);
  if (done === undefined || counts === undefined) return { kind: "incomplete", latest };
  const newer = i > 0 ? { kind: latest.run.state === "active" ? ("active" as const) : ("incomplete" as const), run: latest } : undefined;
  return { kind: "summary", run: done, ...counts, ...(newer === undefined ? {} : { newer }) };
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
      const items = [
        ...(s.pending > 0 ? [`確認待ち ${s.pending} 件`] : []),
        ...(s.unconfirmed > 0 ? [`確認できなかったページ ${s.unconfirmed} 件`] : []),
        ...(s.failedShards ? ["撮影できなかった部分があります"] : []),
      ];
      const newer = s.newer === undefined
        ? ""
        : s.newer.kind === "active"
          ? html` <span class="badge">撮影中</span>`
          : html` <a href="${runPath(s.newer.run.id)}" class="badge warn">直近のチェックが完了していません</a>`;
      return html`<a href="${runPath(s.run.id)}">${items.length === 0 ? "異常なし" : items.join("／")}</a> <span class="note">${when(s.run.run.startedAt)}</span>${newer}`;
    }
  }
}

/** status が undefined のサイトは、毎日の見守りの run を読めなかった */
export function topPage(input: Readonly<{ sites: readonly SiteConfig[] | undefined; statuses: readonly Readonly<{ siteId: string; status: SiteStatus | undefined }>[]; recent: readonly RunRow[] }>): Html {
  return layout("トップ", html`<h1>サイトごとの最新の状態</h1>
${input.sites === undefined ? html`<p class="warn">サイト設定を読めませんでした。サイト名の代わりにサイト id を出しています。</p>` : ""}
<ul class="sites">
${input.statuses.map((s) => html`<li><strong>${siteName(input.sites, s.siteId)}</strong>：${s.status === undefined ? html`<span class="warn">状態を読めませんでした</span>` : statusLine(s.status)}</li>`)}
</ul>
<h2>最近のチェック</h2>
<table>
<thead><tr><th>開始</th><th>種類</th><th>サイト</th><th>環境</th><th>状態</th><th>起動した人</th></tr></thead>
<tbody>
${input.recent.map((r) => html`<tr><td><a href="${runPath(r.id)}">${when(r.run.startedAt)}</a></td><td>${RUN_KIND_NAMES[r.run.kind]}</td><td>${r.run.siteIds.map((id) => siteName(input.sites, id)).join("、")}</td><td>${ENV_TEXT[r.run.env]}</td><td>${STATE_TEXT[r.run.state]}</td><td>${r.run.triggeredBy}</td></tr>`)}
</tbody>
</table>`);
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

function resultLine(runId: string, row: ResultRow, sites: readonly SiteConfig[] | undefined, attention: ReadonlySet<string>): Html {
  const r = row.result;
  return html`<li>
<a href="${resultPath(runId, row.id)}">${STATUS_TEXT[r.status]}</a>
${attention.has(row.id) ? html`<span class="badge warn">注意あり</span>` : ""}
${r.carriedFrom !== undefined ? html`<span class="badge">前回から続いている違い</span>` : ""}
<span class="url">${r.url}</span>
<span class="note">${roleLabel(sites, r)}・${VIEWPORT_TEXT[r.viewport]}${r.unconfirmedReason === undefined ? "" : `・${UNCONFIRMED_TEXT[r.unconfirmedReason]}`}</span>
</li>`;
}

function decisionLine(a: ApprovalRow, status: ResultView["status"] | undefined): Html {
  // baselineVersionTo は種類を読めなくても見るのは、decide がこの欄だけで「既に基準にした」を決めるため
  const effect = a.baselineVersionTo !== undefined
    ? status === "missing" ? "基準の画像から外しました" : `基準の画像を更新しました（版 ${a.baselineVersionTo}）`
    : a.decision === "approve" ? (keptText(a.baselineKept) ?? "") : "";
  return html`<li><strong>${a.decision === undefined ? "判断（種類を読めません）" : DECISION_TEXT[a.decision]}</strong> <span class="note">${a.userEmail === "" ? "—" : a.userEmail}・${when(a.at)}</span>
${effect === "" ? "" : html`<p class="note">${effect}</p>`}
${a.comment === "" ? "" : html`<p class="comment">${a.comment}</p>`}</li>`;
}

/** 更新前後チェックの「後」で「前」が期限切れのときは、WP は更新済みで「前」を撮り直せない（§5.1） */
const updateAfterExpiredNext = (env: Env): string =>
  env === "prod" ? "WP は更新済みなので、今から「前」を撮っても比べられません。次の毎日の見守りで確認されます" : "更新済みなので「前」を撮り直せません";

/** 取り込みは 40 桁の SHA でない値を unreadable として記録する。記録が無い（取り込みの前に拒否された）ときも同じ言い方にする（通知と同じ） */
const shaOrUnreadable = (v: string): string => (/^[0-9a-f]{40}$/.test(v) ? v : "読めない値");

export type RejectVersions = Readonly<{ observed?: string; before?: string }>;

function rejectBlock(run: RunRow["run"], versions: RejectVersions): Html {
  const reason = run.rejectReason;
  if (reason === undefined) return html`<p>受け付けられませんでした。</p>`;
  const t = REJECT_TEXT[reason];
  const cond = run.failedCondition;
  const condText = cond === undefined ? undefined : (CONDITION_TEXTS.get(cond) ?? cond);
  const condNext = cond === "expired" && run.kind === "update-after" ? updateAfterExpiredNext(run.env) : cond === undefined ? undefined : CONDITION_NEXTS.get(cond);
  // 「後」が拒否されたときだけ、撮ってある「前」をそのまま使える（「前」自身が拒否されたときは使える「前」が無い）
  const next = reason === "running" && run.kind.endsWith("-after") ? `${t.next}（「前」はそのまま使えます）` : t.next;
  return html`<section class="box warn"><p><strong>${t.text}</strong></p>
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

export function runPage(input: Readonly<{ page: RunPage; results: readonly ResultRow[]; approvals: readonly ApprovalRow[]; sites: readonly SiteConfig[] | undefined; versions?: RejectVersions }>): Html {
  const { page, sites } = input;
  const run = page.run;
  const summary = page.summary;
  const attention = new Set(summary?.needsDecision.health ?? []);
  const ingestShards = new Set(run.ingestShards ?? []);
  const runDecisions = input.approvals.filter((a) => a.scope === "run");
  // 失敗した「後」も実行ごとの確認不要で片付けるので（§5.6）、失敗の run にも出す
  const runDecisionBlock = runDecisions.length === 0 ? "" : html`<section><h2>実行全体の確認不要</h2><ul class="decisions">${runDecisions.map((a) => decisionLine(a, undefined))}</ul></section>`;
  const head = html`<h1>${RUN_KIND_NAMES[run.kind]}</h1>
<dl class="meta">
<dt>サイト</dt><dd>${run.siteIds.map((id) => siteName(sites, id)).join("、")}</dd>
<dt>環境</dt><dd>${ENV_TEXT[run.env]}</dd>
<dt>開始・終了</dt><dd>${when(run.startedAt)} 〜 ${when(run.completedAt)}</dd>
<dt>起動した人</dt><dd>${run.triggeredBy}</dd>
<dt>状態</dt><dd>${STATE_TEXT[run.state]}</dd>
</dl>
${run.afterDeployment === undefined ? "" : html`<p class="box">リリース（${run.afterDeployment}）の後の最初のチェック</p>`}`;

  const body = (() => {
    switch (run.state) {
      case "active":
        return html`<p>撮影中です。</p>`;
      case "rejected":
        return rejectBlock(run, input.versions ?? {});
      case "failed":
        return html`<section class="box warn"><p><strong>${run.failReason === undefined ? "撮影できませんでした" : FAIL_REASON_TEXT[run.failReason]}</strong></p><p>次にすること：運用チームに連絡してください</p></section>
${runDecisionBlock}`;
      case "finalized":
      case "notified":
        break;
    }
    const needs = summary?.needsDecision ?? { visual: [], health: [] };
    return html`${(summary?.failedShards ?? []).length === 0 ? "" : html`<section class="box warn"><h2>撮影できなかった部分</h2><ul>
${(summary?.failedShards ?? []).map((id) => html`<li>${shardLabel(run, id, sites)}：${shardReasonText(page.shards[id], ingestShards.has(id))}</li>`)}
</ul></section>`}
${runDecisionBlock}
${run.siteIds.map((siteId) => {
  const rows = input.results.filter((r) => r.result.siteId === siteId);
  const shard = page.shards[shardId(siteId, run.env)];
  // 集計に数えないシャードは結果を確かめていないので、「確認待ち 0 件」と出して判断の要るものが無いように見せない
  return html`<section class="site"><h2>${siteName(sites, siteId)}</h2>
${countable(shard) ? html`<p>確認待ち ${pendingFor(siteId, needs)} 件</p>` : html`<p class="warn">撮影できなかったため確認していません</p>`}
${logUrl(shard) === undefined ? "" : html`<p><a href="${logUrl(shard)}">通信の一覧をダウンロード</a></p>`}
${sections(rows, attention).map((s) => {
  if (s.rows.length === 0) return "";
  const list = html`<ul class="results">${s.rows.map((r) => resultLine(page.id, r, sites, attention))}</ul>`;
  return s.folded === true
    ? html`<details><summary>${s.title}（${s.rows.length} 件）</summary>${list}</details>`
    : html`<h3>${s.title}（${s.rows.length} 件）</h3>${list}`;
})}
</section>`;
})}`;
  })();
  return layout(RUN_KIND_NAMES[run.kind], html`${head}${body}`);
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
    case "http_status": return html`<li>${i.status}（${resourceText(i.resourceType)}） ${i.method} <span class="url">${i.url}</span></li>`;
    case "request_failed": return html`<li>読み込めなかった通信（${resourceText(i.resourceType)}・${i.errorText}） ${i.method} <span class="url">${i.url}</span></li>`;
    case "blocked": return html`<li>止めた通信（${BLOCKED_TEXT.get(i.reason) ?? i.reason}） ${i.method} <span class="url">${i.url}</span></li>`;
  }
}

const imageUrl = (img: ImageRef | undefined): string | undefined => (img === undefined ? undefined : fileUrl(img.bucket, img.path));

function figure(cls: string, label: string, url: string | undefined): Html | string {
  return url === undefined ? "" : html`<figure class="${cls}"><figcaption>${label}</figcaption><img src="${url}" alt="${label}" loading="lazy"></figure>`;
}

const hasErrors = (r: ResultView): boolean =>
  r.errors.httpStatus !== undefined || r.errors.pageError !== undefined || r.unconfirmedReason !== undefined
  || r.healthIssues.length > 0 || (r.healthIssuesTotal ?? 0) > 0 || r.errors.failedResources.length > 0 || (r.failedResourcesTotal ?? 0) > 0
  || r.blockedRequests.length > 0 || (r.blockedRequestsTotal ?? 0) > 0 || r.errors.console.length > 0 || (r.consoleTotal ?? 0) > 0;

export function resultPage(input: Readonly<{
  page: RunPage;
  id: string;
  result: ResultView;
  images: Readonly<{ before?: ImageRef; after?: ImageRef; diff?: ImageRef }>;
  /** 「前」の画像が別の run にあり、その run の画像の期限を過ぎている */
  beforeExpired?: boolean;
  approvals: readonly ApprovalRow[];
  sites: readonly SiteConfig[] | undefined;
  now: number;
}>): Html {
  const { page, id, result: r } = input;
  const summary = page.summary;
  const expiresAt = summary?.imagesExpireAt[r.siteId];
  const expired = expiresAt !== undefined && input.now >= expiresAt.toMillis();
  const attention = summary?.needsDecision.health.includes(id) === true;
  const scopes = (["visual", "health", "unconfirmed"] as const).filter((s) => summary?.needsDecision[s].includes(id) === true);
  const stored = Object.values(input.images).some((i) => i !== undefined);
  const shotName = page.run.kind.endsWith("-before") ? "撮影した画像" : "後";
  const before = imageUrl(input.images.before);
  const after = imageUrl(input.images.after);
  const diff = imageUrl(input.images.diff);
  const shown = [
    { key: "before", tab: "前", label: "前", url: before },
    // 「前」の run（撮影済み・確認できなかった）で撮った画像は「後」ではない
    { key: "after", tab: shotName, label: shotName, url: after },
    { key: "diff", tab: "違い", label: "違い（赤枠）", url: diff },
  ].filter((v) => v.url !== undefined);
  // 期限の後に消えるのは artifacts の画像だけで、基準の画像（baselines）は run の期限では消えない
  const expiredImages = expired && Object.values(input.images).some((i) => i?.bucket === "artifacts");
  const imgs = expiredImages || (shown.length === 0 && input.beforeExpired === true)
    ? html`<p class="box warn">画像の保存期間が過ぎています</p>`
    : shown.length === 0
      ? html`<p class="note">${stored ? "画像を表示できません" : "このページの画像は保存していません"}</p>`
      : html`<div class="compare">
${shown.map((v, i) => html`<input type="radio" name="view" id="v-${v.key}"${i === 0 ? html` checked` : ""}>`)}
<div class="tabs">${shown.map((v) => html`<label for="v-${v.key}">${v.tab}</label>`)}</div>
<div class="views">${shown.map((v) => figure(`f-${v.key}`, v.label, v.url))}</div>
</div>
${before !== undefined && after !== undefined
  ? html`<div class="slider" data-slider hidden><div class="slider-frame"><img src="${after}" alt="後"><img class="slider-top" src="${before}" alt="前"></div>
<p class="slider-ends">境目より左が「前」、右が「後」</p><input type="range" min="0" max="100" value="50" aria-label="「前」と「後」の境目"></div>`
  : ""}
${input.beforeExpired === true ? html`<p class="note">「前」の画像は保存期間が過ぎています</p>` : ""}
<p class="note">画像の保存期限：${when(expiresAt)}</p>`;

  const lists = html`
${r.errors.httpStatus === undefined ? "" : html`<p>ページのステータス：${r.errors.httpStatus}</p>`}
${r.errors.pageError === undefined ? "" : html`<p>ページを開けなかった理由：<span class="url">${r.errors.pageError}</span></p>`}
${r.unconfirmedReason === undefined ? "" : html`<p>確認できなかった理由：${UNCONFIRMED_TEXT[r.unconfirmedReason]}</p>`}
${r.healthIssues.length === 0 && (r.healthIssuesTotal ?? 0) === 0 ? "" : html`<h3>注意あり（読み込みの問題）</h3><ul>${r.healthIssues.map(issueLine)}</ul>${more(r.healthIssues.length, r.healthIssuesTotal, r.truncated?.["healthIssues"] === true)}`}
${r.errors.failedResources.length === 0 && (r.failedResourcesTotal ?? 0) === 0 ? "" : html`<h3>読み込めなかった資源</h3><ul>${r.errors.failedResources.map(issueLine)}</ul>${more(r.errors.failedResources.length, r.failedResourcesTotal, r.truncated?.["failedResources"] === true)}`}
${r.blockedRequests.length === 0 && (r.blockedRequestsTotal ?? 0) === 0 ? "" : html`<h3>止めた通信</h3><ul>${r.blockedRequests.map((b) => html`<li>${BLOCKED_TEXT.get(b.reason) ?? b.reason} ${b.method} <span class="url">${b.url}</span></li>`)}</ul>${more(r.blockedRequests.length, r.blockedRequestsTotal, r.truncated?.["blockedRequests"] === true)}`}
${r.errors.console.length === 0 && (r.consoleTotal ?? 0) === 0 ? "" : html`<h3>コンソールのエラー</h3><ul>${r.errors.console.map((c) => html`<li><code>${c}</code></li>`)}</ul>${more(r.errors.console.length, r.consoleTotal, r.truncated?.["console"] === true)}`}`;

  const regions = r.regions.length === 0 ? "" : html`<h3>違いの領域</h3>
${r.heightDelta === undefined && r.widthDelta === undefined ? "" : html`<p>高さの変化 ${r.heightDelta ?? 0}px・幅の変化 ${r.widthDelta ?? 0}px</p>`}
<ul>${r.regions.map((g) => html`<li>x ${g.x}・y ${g.y}・幅 ${g.w}・高さ ${g.h}</li>`)}</ul>${more(r.regions.length, r.regionsTotal, r.truncated?.["regions"] === true)}`;

  const candidates = r.ignoreCandidates.length === 0 ? "" : html`<h3>ignore の候補</h3>
<p class="note">撮影ジョブは候補の要素の大きさを記録しません。ignore に書く前に、開発者ツールで当たる範囲を確かめてください。</p>
<ul>${r.ignoreCandidates.map((c) => html`<li><code>${c.selector}</code> <span class="note">元にした違いの領域：x ${c.region.x}・y ${c.region.y}・幅 ${c.region.w}・高さ ${c.region.h}</span>
${isBroadSelector(c.selector) ? html`<p class="warn">class も id も無いか、撮影ジョブが作らない形のセレクタです。ページの広い範囲を隠すおそれがあるので、ignore に書く前に開発者ツールで当たる範囲を確かめてください</p>` : ""}</li>`)}</ul>${more(r.ignoreCandidates.length, r.ignoreCandidatesTotal, r.truncated?.["ignoreCandidates"] === true)}`;

  const decisions = scopes.map((scope) => {
    const rows = input.approvals.filter((a) => a.scope === scope && a.resultId === id);
    return html`<h3>${SCOPE_HEADING[scope]}</h3>${rows.length === 0 ? html`<p>まだ判断されていません</p>` : html`<ul class="decisions">${rows.map((a) => decisionLine(a, r.status))}</ul>`}`;
  });

  return layout(`${STATUS_TEXT[r.status]} | ${r.url}`, html`<p><a href="${runPath(page.id)}">← ${RUN_KIND_NAMES[page.run.kind]}（${when(page.run.startedAt)}）</a></p>
<h1>${STATUS_TEXT[r.status]}${attention ? html` <span class="badge warn">注意あり</span>` : ""}</h1>
<p>${pageUrl(r)}</p>
<p class="note">${siteName(input.sites, r.siteId)}・${ENV_TEXT[r.env]}・${roleLabel(input.sites, r)}・${VIEWPORT_TEXT[r.viewport]}</p>
${imgs}
<section><h2>撮影時のエラー</h2>${hasErrors(r) ? lists : html`<p>ありません</p>`}</section>
${regions === "" && candidates === "" ? "" : html`<section><h2>違いの場所</h2>${regions}${candidates}</section>`}
${scopes.length === 0 ? "" : html`<section><h2>判断の記録</h2>${decisions}</section>`}`, { script: true });
}

export const notFoundPage = (): Html => layout("見つかりません", html`<h1>見つかりません</h1><p><a href="/">トップに戻る</a></p>`);
