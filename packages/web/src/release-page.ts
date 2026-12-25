import { COMMENT_MAX_CODE_POINTS } from "@vg/shared/approvals";
import type { RunState, Timestamp } from "@vg/shared/models";
import type { Blocker } from "@vg/shared/release";
import { html } from "hono/html";
import type { FormError, ProgressRow, RecordOutcome, ReleaseView } from "./deploy.ts";
import { buttonClass, layout, releasePath, REQUIRED, runPath, when, type Html } from "./views.ts";

/** 計画 3.1「判定の未完了の理由と画面の文言」 */
export const BLOCKER_TEXT = {
  no_deployment: { text: "本番デプロイの記録がありません", next: "導入時の記録を作る" },
  no_check: { text: "この版のリリース前チェックがありません", next: "「デプロイ前を撮る」から行う" },
  no_verified_check: { text: "この版の見た目を確かめたチェックがありません", next: "撮り直すか、迂回で出す" },
  pending_approval: { text: "承認されていない違いがあります", next: "比較の画面で承認か差し戻しを選ぶ" },
  rejected_remaining: { text: "差し戻した違いが残っています", next: "直した版のチェックで確かめてから、古い「後」に実行ごとの確認不要（例「C で修正済み」）を付ける" },
  unconfirmed: { text: "確認できなかったページがあります", next: "1 件ずつ確認不要の理由を書くか、撮り直す" },
  attention: { text: "読み込みに問題のあったページがあります", next: "承認するか、確認不要の理由を書く" },
  capturing: { text: "撮影中のチェックがあります", next: "終わるのを待つ" },
  failed: { text: "撮影できなかったチェックがあります", next: "撮り直すか、実行ごとの確認不要を付ける" },
  images_expired: { text: "画像の保存期間が過ぎています。撮り直してください", next: "撮り直すか、実行ごとの確認不要を付ける" },
} as const satisfies Record<Blocker["reason"], Readonly<{ text: string; next: string }>>;

/** 「本番に出した」を送った後に出す文（レーン仕様 2.3）。判断の通知（NOTICE_TEXT）とはキーが重なるので別の表にする */
export const DEPLOY_NOTICE_TEXT = {
  recorded: "本番デプロイを記録しました。次のリリース前チェックは『デプロイ前を撮る』から",
  recorded_reason_dropped: "本番デプロイを記録しました。押した時点で判定が完了していたので、迂回の理由は記録も投稿もしていません。次のリリース前チェックは『デプロイ前を撮る』から",
  recorded_initial: "導入時の記録を作りました。次のリリース前チェックは『デプロイ前を撮る』から",
  reason_required: "判定が未完了です。迂回の理由を書いてください",
  reason_too_long: `迂回の理由は ${COMMENT_MAX_CODE_POINTS.toLocaleString("en-US")} 文字までにしてください`,
  stale: "別の人が先に記録しました。判定を見直してください",
  initial_exists: "このサイトには既にデプロイ記録があります。判定を見直してください",
  key_conflict: "同じ操作が別の内容で既に受け付けられています。画面を開き直してから押してください",
  invalid_sha: "commit SHA は 40 桁の 16 進で入力してください",
  malformed: "送った内容を読めませんでした。画面を開き直してください",
  unknown: "記録できたか確かめられませんでした。下の最新のデプロイ記録を確かめ、自分の記録が無ければこの画面のまま押し直してください",
  unknown_recorded: "記録できたか確かめられなかった操作は、記録できていました。押し直さないでください",
} as const satisfies Record<RecordOutcome | FormError | "unknown" | "unknown_recorded", string>;
// クエリから来た値で引くので、Map で引く（Object.prototype の名前を文にしないため）
const DEPLOY_NOTICES: ReadonlyMap<string, string> = new Map(Object.entries(DEPLOY_NOTICE_TEXT));
const SUCCESS: ReadonlySet<string> = new Set(["recorded", "recorded_reason_dropped", "recorded_initial", "unknown_recorded"] satisfies (RecordOutcome | "unknown_recorded")[]);

const RUN_STATE_TEXT = {
  active: "撮影中",
  finalized: "集計済み",
  notified: "集計済み",
  failed: "撮影できませんでした",
  rejected: "受け付けられませんでした",
} as const satisfies Record<RunState, string>;

const deploymentsPath = (siteId: string): string => `/sites/${encodeURIComponent(siteId)}/deployments`;

function noticeBlock(done: string | undefined): Html | string {
  const text = done === undefined ? undefined : DEPLOY_NOTICES.get(done);
  return text === undefined ? "" : html`<p class="box ${done !== undefined && SUCCESS.has(done) ? "ok" : done === "unknown" ? "warn" : "danger"}" role="status" data-notice="${done}">${text}</p>`;
}

const TITLE = "リリース前チェック：本番デプロイの判定";

/** run はどのチェックかを開始の時刻で示す（ほかの画面と同じ。runId は出さない） */
function blockerLine(b: Blocker, startedAt: ReadonlyMap<string, Timestamp>): Html {
  const t = BLOCKER_TEXT[b.reason];
  const count = "resultIds" in b ? `（${b.resultIds.length} 件）` : "";
  return html`<li><strong>${t.text}</strong>${count}${"runId" in b ? html` <a href="${runPath(b.runId)}">${when(startedAt.get(b.runId))} に始めたチェックの結果を開く</a>` : ""}<br><span class="note">次にすること：${t.next}</span></li>`;
}

// 判断の数を集計の済んだ run だけに出すのは、撮影中や失敗の run は判断する結果を持たず、「0 / 0 件」が判断を終えたように読めるため
const progressLine = (p: ProgressRow): Html =>
  html`<li><a href="${runPath(p.runId)}">${when(p.startedAt)} に始めたチェック</a>：${RUN_STATE_TEXT[p.state]}${p.state === "finalized" || p.state === "notified" ? html`／見た目の判断 ${p.decided} / ${p.total} 件` : ""}${p.waived ? html`／<span class="badge">実行全体の確認不要あり</span>` : ""}</li>`;

const RETRY_NOTE = "記録できたか分からなかった操作の続きです。押し直しても、記録済みなら 1 件にまとまります";

/** 導入時の記録（記録が 0 件のサイト）。SHA は判定の対象ではなく今の本番の版なので入力欄にする */
const initialForm = (siteId: string, key: string, retry: boolean): Html => html`<section class="box warn">
<h2>本番に出した（導入時の記録）</h2>
<p><strong>${BLOCKER_TEXT.no_deployment.text}</strong></p>
<p>次にすること：${BLOCKER_TEXT.no_deployment.next}（今の本番の commit SHA を入れて記録します。記録の時刻から後のチェックが判定の対象になります）</p>
${retry ? html`<p class="note">${RETRY_NOTE}</p>` : ""}
<form method="post" action="${deploymentsPath(siteId)}" class="decide" data-decide autocomplete="off">
<input type="hidden" name="key" value="${key}">
<input type="hidden" name="expectedDeploymentId" value="">
<label>今の本番の commit SHA${REQUIRED}<br><input type="text" name="sha" required size="44"></label>
<p class="buttons"><button type="submit" class="primary">本番に出した（導入時の記録）</button></p>
</form>
</section>`;

/** 通常の記録。判定が未完了なら迂回の理由を必須にする（サーバーも判定し直して確かめる） */
function deployForm(siteId: string, key: string, sha: string, latest: Readonly<{ id: string; sha: string }>, done: boolean, retry: boolean): Html {
  return html`<section>
<h2>本番に出した</h2>
<p>本番にこの版（<code>${sha}</code>）を出したら、すぐに押してください。押した時刻が次の判定の区切りになります。</p>
${retry
  ? html`<p class="note">${RETRY_NOTE}</p>`
  : sha === latest.sha ? html`<p class="note">この版は最新のデプロイ記録と同じです。同じ版を本番に出し直したときだけ押してください（押すと記録がもう 1 件できます）</p>` : ""}
<form method="post" action="${deploymentsPath(siteId)}" class="decide" data-decide autocomplete="off">
<input type="hidden" name="key" value="${key}">
<input type="hidden" name="sha" value="${sha}">
<input type="hidden" name="expectedDeploymentId" value="${latest.id}">
${done
  ? ""
  : html`<p class="warn">判定が未完了です。迂回する理由を書いてください（通知チャンネルに投稿されます）</p>
<label>迂回の理由${REQUIRED}<br><textarea name="bypassReason" maxlength="${COMMENT_MAX_CODE_POINTS}" rows="3" required></textarea></label>`}
<p class="buttons"><button type="submit"${!done ? html` class="danger"` : buttonClass(sha !== latest.sha || retry)}>本番に出した</button></p>
</form>
</section>`;
}

/** rawSha は画面の ?sha= の値（読めない値のとき、入れた値を欄に戻すため） */
/** retry は、記録できたか分からなかった直後で、送ったキーを引き継いでいるとき */
/** releaseCheck は、リリース前チェックの画面を開けるサイト（stg がある）か */
export function releasePage(input: Readonly<{ siteId: string; siteName: string; releaseCheck?: boolean; view: ReleaseView; key: string; rawSha?: string; done?: string; retry?: boolean }>): Html {
  const { siteId, view, key } = input;
  const head = html`<h1>${TITLE}</h1>
<p>サイト：${input.siteName}${input.releaseCheck === true ? html`（<a href="/sites/${encodeURIComponent(siteId)}/release-check">リリース前チェック</a>）` : ""}</p>
${noticeBlock(input.done)}`;
  if (view.latest === undefined) return layout(TITLE, html`${head}${initialForm(siteId, key, input.retry === true)}`, { script: true });
  const latest = view.latest.doc;
  const latestBlock = html`<section><h2>最新のデプロイ記録</h2>
<dl class="meta">
<dt>commit SHA</dt><dd><code>${latest.sha}</code>${latest.initial === true ? "（導入時の記録）" : ""}</dd>
<dt>記録した時刻</dt><dd>${when(latest.recordedAt)}</dd>
<dt>記録した人</dt><dd>${latest.recordedBy.email}</dd>
${latest.bypassReason === undefined ? "" : html`<dt>迂回の理由</dt><dd class="comment">${latest.bypassReason}</dd>`}
</dl></section>`;
  const shaForm = html`<form method="get" action="${releasePath(siteId)}" class="decide" data-decide>
<label>判定する commit SHA<br><input type="text" name="sha" value="${view.invalidSha ? (input.rawSha ?? "") : (view.sha ?? "")}" size="44"></label>
<p class="buttons"><button type="submit">判定する</button></p>
</form>`;
  const body = (() => {
    if (view.invalidSha) return html`<p class="box danger">${DEPLOY_NOTICE_TEXT.invalid_sha}</p>`;
    if (view.sha === undefined || view.status === undefined) return html`<p>判定する commit SHA を入れてください</p>`;
    const blockers = view.status.blockers;
    const judgment = blockers.length === 0
      ? html`<p class="box ok" data-judgment="ok"><strong>リリースして大丈夫です</strong></p>`
      : html`<section class="box warn" data-judgment="incomplete"><h2>未完了のもの</h2><ul>${blockers.map((b) => blockerLine(b, view.startedAt))}</ul></section>`;
    const progress = html`<section><h2>この版のチェックの進み具合</h2>${view.progress.length === 0 ? html`<p>この版のリリース前チェックはまだありません</p>` : html`<ul>${view.progress.map(progressLine)}</ul>`}</section>`;
    return html`${judgment}${progress}${deployForm(siteId, key, view.sha, { id: view.latest?.id ?? "", sha: view.latest?.doc.sha ?? "" }, blockers.length === 0, input.retry === true)}`;
  })();
  return layout(TITLE, html`${head}${latestBlock}${shaForm}${body}`, { script: true });
}
