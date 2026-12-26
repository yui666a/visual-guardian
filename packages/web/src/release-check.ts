import { Result } from "@praha/byethrow";
import { configHash, type SiteConfig } from "@vg/shared/config";
import { normalizeSha } from "@vg/shared/deployments";
import type { FailedCondition } from "@vg/shared/models";
import {
  BEFORE_VALID_MS, beforeCondition, deployedSinceBefore, FAILED_CONDITION_TEXT, RELEASE_BEFORE_DEPLOYED_TEXT, RELEASE_BEFORE_PAIRABLE_TEXT, RELEASE_BEFORE_STOPPED_TEXT, RELEASE_BEFORE_UNUSABLE_TEXT,
  retakeOffer, type LatestDeployment,
} from "@vg/shared/release";
import { BEFORE_RUN_ID_PATTERN } from "@vg/shared/store";
import { html } from "hono/html";
import { EMAIL_PATTERN } from "./auth.ts";
import type { BeforeDocsView, ResultRow, RunPage, RunRow } from "./data.ts";
import { KEY_PATTERN, type CheckInput } from "./launch.ts";
import {
  buttonClass, conditionNext, configNow, expiryOf, hidden, layout, releasePath, REQUIRED, retakeBefore, runPath, shaOrUnreadable, startsNewCycle, STATE_TEXT, stateBadge, unconfirmedOf, when, type Html,
} from "./views.ts";

// ---- リリース前チェック（spec §5.1・§5.8、計画 2.3） ----

/** 読み取りに失敗した値。組にできるかを確かめられないまま候補や撮り直しを出さない */
export type Unreadable = "unreadable";
export type Latest = LatestDeployment | Unreadable;

/** 拒否で終わった「後」を除いて 10 件出すために読む件数（拒否が続いても、撮った「後」が一覧から消えにくくする） */
export const RELEASE_AFTERS_READ = 30;
const RELEASE_AFTERS_SHOWN = 10;

export const releaseCheckPath = (siteId: string, query = ""): string => `/sites/${encodeURIComponent(siteId)}/release-check${query}`;

/** リリース前チェックを使えるサイト（kind: app の stg。spec §5.1） */
export const releaseCheckable = (site: SiteConfig | undefined): site is SiteConfig => site?.kind === "app" && site.environments.stg !== undefined;

// 既にデプロイした人もまだの人もいる条件（期限・設定・イメージ）で、どちらにも当てはまる次にすること
const REDO_TEXT = "デプロイの前なら「デプロイ前を撮る」から撮り直してください。デプロイした後なら、STG を前の版に戻してから「デプロイ前を撮る」から行ってください";
const REDEPLOY_TEXT = "自分の版を STG に入れ直してから（デプロイした人と調整して）、同じ「前」で同じ SHA を入れて押してください";
const UNREADABLE_TEXT = "組にできるかを確かめられませんでした。開き直してください";
const OTHERS_BEFORE_TEXT = "他の人の「前」です。その人のデプロイの前の状態なので、自分のリリースの比較元とは限りません";

/**
 * 「後」と組にできるか（リリース ID に関わらない条件）。digest は撮影ジョブのイメージダイジェストで、無ければ「前」自身の値で比べる（確かめない）。
 * 最後に確かめるのは prepare で、画面は same_version を見ない（リリース ID は押すときに入力するため）
 */
export function releasePairing(site: SiteConfig, docs: BeforeDocsView, latest: LatestDeployment, digest: string | undefined, now: number): FailedCondition | undefined {
  if (docs.run === "malformed") return "before_failed";
  const summary = docs.summary === "malformed" ? undefined : docs.summary;
  const r = beforeCondition(
    { kind: "release-after", siteId: site.id, env: "stg", configHash: configHash(site), imageDigest: digest ?? docs.run?.imageDigest ?? "" },
    { run: docs.run, summary },
    latest,
    new Date(now),
  );
  return Result.isFailure(r) ? r.error : undefined;
}

/**
 * 組にできない「前」の次にすること（spec §5.1・§7）。deployed は、その「前」の撮影の開始の後に別の版が本番に出たか。
 * 期限切れなどが先に当たっても本番に出た版を含む版に戻す案内を優先するのは、「前の版」に戻して撮り直すと本番に出た版の変化を見逃すため
 */
function unusableNext(cond: FailedCondition, deployed: boolean): string {
  if (cond === "deployed_since_before" || (deployed && !CHOOSE_AGAIN.has(cond))) return RELEASE_BEFORE_DEPLOYED_TEXT;
  if (cond === "failed_shards" || cond === "before_failed") return RELEASE_BEFORE_UNUSABLE_TEXT;
  if (cond === "expired" || cond === "config_mismatch" || cond === "digest_mismatch") return REDO_TEXT;
  return conditionNext("release-after", "stg", cond) ?? REDO_TEXT;
}

const CHOOSE_AGAIN: ReadonlySet<FailedCondition> = new Set(["not_found", "site_env_mismatch", "kind_mismatch", "not_finished"]);
// 版の無い「前」を除くのは、deployedSinceBefore が版を比べられず、記録が撮影の開始の後にあるだけで真になるため
const deployedAfter = (docs: BeforeDocsView, latest: LatestDeployment): boolean =>
  docs.run !== undefined && docs.run !== "malformed" && docs.run.stgVersionBefore !== undefined && deployedSinceBefore(docs.run, latest);

const withinValid = (docs: BeforeDocsView, now: number): boolean =>
  docs.run !== undefined && docs.run !== "malformed" && docs.run.completedAt !== undefined && now - docs.run.completedAt.toMillis() <= BEFORE_VALID_MS;

const shaText = (v: string | undefined): string => shaOrUnreadable(v ?? "");

/** 撮り直せない「後」の次にすること。「後」を撮った人はデプロイ済みなので、「デプロイの前なら」の文は出さない */
function blockedNext(cond: FailedCondition, before: BeforeDocsView | Unreadable | undefined, latest: Latest): string {
  const deployed = before !== undefined && before !== "unreadable" && latest !== "unreadable" && deployedAfter(before, latest);
  return conditionNext("release-after", "stg", deployed && !CHOOSE_AGAIN.has(cond) ? "deployed_since_before" : cond) ?? REDO_TEXT;
}

const openCheck = (siteId: string): Html => html`<p><a href="${releaseCheckPath(siteId)}">リリース前チェックの画面を開く</a></p>`;

/**
 * 拒否・失敗した「後」からの戻り方。same_sha は同じ「前」と同じ SHA で押し直せる、same_before は SHA を入れ直す（入力の誤りでありうる）、
 * open は同じ「前」では組にならないので画面を開くだけ（拒否の欄が戻し方を出す）
 */
function retryOf(run: RunPage["run"]): "same_sha" | "same_before" | "open" {
  if (run.state === "failed") return "same_sha";
  switch (run.rejectReason) {
    case "running":
    case "lock_check_failed":
    case "deploying":
      return "same_sha";
    case "version_mismatch":
      return "same_before";
    case "no_valid_before":
      return run.failedCondition === "not_finished" ? "same_sha" : run.failedCondition === "same_version" ? "same_before" : "open";
    default:
      return "open";
  }
}

// ---- 起動の本文（POST /sites/:siteId/release-check） ----

/** 形が違えば undefined、リリース ID だけが読めなければ invalid_sha（vg-run の入力検証で実行を FAILED にせず、画面で 400 にする） */
export function releaseLaunchInput(siteId: string, body: Readonly<Record<string, unknown>>, email: string): CheckInput | "invalid_sha" | undefined {
  const { kind, key, beforeRunId, releaseId } = body;
  if (typeof key !== "string" || !KEY_PATTERN.test(key) || !EMAIL_PATTERN.test(email)) return undefined;
  // env を本文から受け取らないのは、リリース前チェックは stg だけで、別の環境を送らせる道を作らないため
  const base = { siteId, env: "stg", idempotencyKey: key, triggeredBy: email } as const;
  if (kind === "release-before") return beforeRunId === undefined && releaseId === undefined ? { ...base, kind } : undefined;
  if (kind !== "release-after" || typeof beforeRunId !== "string" || !BEFORE_RUN_ID_PATTERN.test(beforeRunId) || typeof releaseId !== "string") return undefined;
  const sha = normalizeSha(releaseId);
  return sha === undefined ? "invalid_sha" : { ...base, kind, beforeRunId, releaseId: sha };
}

// ---- 画面 ----

export type ReleaseBefore = Readonly<{
  id: string;
  /** 一覧（新しい順）から来たか。?before で指定した一覧の外の「前」は表に出さない */
  listed: boolean;
  docs: BeforeDocsView;
}>;

export type ReleaseCheckInput = Readonly<{
  site: SiteConfig;
  /** 新しい順。先頭に ?before で指定した一覧の外の「前」を足したものを含む */
  befores: readonly ReleaseBefore[] | Unreadable;
  latest: Latest;
  afters: readonly RunRow[] | Unreadable;
  /** ?before で指定した「前」の ID（形を確かめた後の値） */
  requested: string | undefined;
  requestedInvalid: boolean;
  /** ?sha= を正規化した値（リリース ID の欄の初期値） */
  sha: string | undefined;
  /** 描いたときに作る冪等キー（ui-<uuid>）。「前」と「後」で別にする */
  keys: Readonly<{ before: string; after: string }>;
  /** 入口の verify で確かめた、画面を開いた人のメール */
  viewer: string;
  digest: string | undefined;
  now: number;
}>;

const sameEmail = (a: string | undefined, b: string): boolean => a !== undefined && a.toLowerCase() === b.toLowerCase();

// 前後の空白と大文字を許すのは、サーバーが normalizeSha で直して受けるため
const SHA_INPUT_PATTERN = "\\s*[0-9a-fA-F]{40}\\s*";

export function releaseCheckPage(input: ReleaseCheckInput): Html {
  const { site, now } = input;
  const action = releaseCheckPath(site.id);
  // 一覧を出せないときは、撮ってある「前」が分からないので主にしない
  const beforeFirst = input.befores !== "unreadable" && input.latest !== "unreadable" && startsNewCycle(input.befores.filter((b) => b.listed).map((b) => b.docs), now);
  const beforeForm = html`<section class="box"><h2>デプロイ前を撮る</h2>
<p>撮影が終わるまで（数十分）、STG にデプロイしないでください。終わったら知らせます（サイトや通知先の設定によっては届かないので、押した後に開く画面を開き直して確かめてください）。</p>
<form method="post" action="${action}" autocomplete="off">${hidden("kind", "release-before")}${hidden("key", input.keys.before)}
<p class="buttons"><button type="submit"${buttonClass(beforeFirst)}>デプロイ前を撮る</button></p></form></section>`;
  const unreadable = html`<p class="warn">読めませんでした。開き直してください。</p>`;
  const afterHeading = html`<h2>デプロイ後を撮って比べる</h2>`;
  const listHeading = html`<h2>撮った「前」</h2>`;

  const beforeBlocks = (() => {
    if (input.befores === "unreadable" || input.latest === "unreadable") {
      return html`<section class="box">${afterHeading}${unreadable}</section>${listHeading}${unreadable}`;
    }
    const latest = input.latest;
    const rows = input.befores.map((b) => ({ ...b, failed: releasePairing(site, b.docs, latest, input.digest, now) }));
    const runOf = (r: (typeof rows)[number]) => (r.docs.run === "malformed" || r.docs.run === undefined ? undefined : r.docs.run);
    const pairable = rows.filter((r) => r.failed === undefined);
    const requested = input.requested === undefined ? undefined : rows.find((r) => r.id === input.requested);
    const requestedFailed: FailedCondition | undefined =
      input.requestedInvalid ? "not_found" : input.requested === undefined ? undefined : requested === undefined ? "not_found" : requested.failed;
    const own = pairable.find((r) => sameEmail(runOf(r)?.triggeredBy, input.viewer));
    const selected = input.requested !== undefined || input.requestedInvalid ? (requestedFailed === undefined ? input.requested : undefined) : own?.id;
    const selectedOthers = requested !== undefined && requestedFailed === undefined && !sameEmail(runOf(requested)?.triggeredBy, input.viewer);
    const capturing = rows.some((r) => r.failed === "not_finished");
    // 本番に別の版が出た「前」があれば、その戻し方を先に出す。「前の版」に戻して撮り直すと、本番に出た版の変化が「前」に入らず見逃すため（§7）。
    // 期限を過ぎた「前」は見ない。本番に出した後の次のリリースで、使い終えた「前」のせいで毎回「戻して撮る・迂回で出す」と案内してしまうため
    // 期限の内かは、組の条件の判定の順ではなく時刻で見る（撮影の失敗は期限より先に判定されるため）
    const deployedWithin = rows.some((r) => r.failed === "deployed_since_before" || (r.failed !== undefined && !CHOOSE_AGAIN.has(r.failed) && withinValid(r.docs, now) && deployedAfter(r.docs, latest)));
    // 指定した「前」の行が戻し方を出しているときは重ねない。指定の誤り（無い「前」など）では、選び直す先も無いので待つか撮るよう案内する
    const noCandidate = requestedFailed !== undefined && !CHOOSE_AGAIN.has(requestedFailed) ? ""
      : capturing ? (requestedFailed === "not_finished" ? "" : "撮影中の「前」は、終わるのを待ってから開き直してください。")
      : deployedWithin ? `${RELEASE_BEFORE_DEPLOYED_TEXT}。`
      : requestedFailed !== undefined || rows.length === 0 ? "デプロイの前に「デプロイ前を撮る」から撮ってください。"
      : `${REDO_TEXT}。`;

    const requestedLine = requestedFailed === undefined
      ? selectedOthers ? html`<p class="warn">${OTHERS_BEFORE_TEXT}</p>` : ""
      : html`<p class="warn">指定した「前」は組にできません（満たさなかった条件：${FAILED_CONDITION_TEXT[requestedFailed]}）。${requestedFailed === "not_finished" ? "撮影が終わるのを待ってから開き直してください" : unusableNext(requestedFailed, requested !== undefined && deployedAfter(requested.docs, latest))}</p>`;
    const afterForm = pairable.length === 0
      ? html`<p class="warn">組にできる「前」がありません。${noCandidate}</p>`
      : html`<form method="post" action="${action}" class="decide" autocomplete="off">
${hidden("kind", "release-after")}${hidden("key", input.keys.after)}
<fieldset><legend>組にする「前」${REQUIRED}</legend>
${pairable.map((r) => {
  const run = runOf(r);
  const others = !sameEmail(run?.triggeredBy, input.viewer);
  return html`<p><label class="choice"><input type="radio" name="beforeRunId" value="${r.id}" required${r.id === selected ? html` checked` : ""}><span>${run === undefined ? r.id : when(run.startedAt)}（${run?.triggeredBy ?? "—"}${others ? "。他の人の「前」" : ""}・STG の版 <code>${shaText(run?.stgVersionBefore)}</code>）</span></label></p>`;
})}
</fieldset>
<p><label>リリース ID（STG に入れた commit SHA）${REQUIRED}<br><input type="text" name="releaseId" value="${input.sha ?? ""}" required pattern="${SHA_INPUT_PATTERN}" title="40 桁の 16 進の commit SHA" size="44" spellcheck="false"></label></p>
<p class="note">撮影が終わるまで、STG にデプロイしないでください。</p>
<p class="buttons"><button type="submit"${buttonClass(selected !== undefined && !selectedOthers && (!capturing || input.requested !== undefined))}>デプロイ後を撮って比べる</button></p>
</form>`;
    const listed = rows.filter((r) => r.listed);
    const list = listed.length === 0
      ? html`<p>まだありません。</p>`
      : html`<table>
<thead><tr><th>開始</th><th>撮った人</th><th>状態</th><th>「後」と組にできるか</th><th>有効期限</th><th>確認できなかったページ</th><th>STG の版</th></tr></thead>
<tbody>
${listed.map((r) => {
  const run = runOf(r);
  if (run === undefined) return html`<tr><td data-label="開始">${r.id}</td><td colspan="6">読めませんでした</td></tr>`;
  return html`<tr><td data-label="開始"><a href="${runPath(r.id)}">${when(run.startedAt)}</a></td><td data-label="撮った人">${run.triggeredBy}</td><td data-label="状態">${stateBadge(run.state)}</td><td data-label="「後」と組にできるか">${r.failed === undefined ? "組にできます" : `組にできません（${FAILED_CONDITION_TEXT[r.failed]}）`}</td><td data-label="有効期限">${r.failed === undefined ? expiryOf(run) : "—"}</td><td data-label="確認できなかったページ">${unconfirmedOf(r.docs, site.id) ?? "—"}</td><td data-label="STG の版"><code>${shaText(run.stgVersionBefore)}</code></td></tr>`;
})}
</tbody>
</table>`;
    return html`<section class="box">${afterHeading}${requestedLine}${afterForm}</section>${listHeading}${list}`;
  })();

  const afterList = (() => {
    if (input.afters === "unreadable") return unreadable;
    const shown = input.afters.filter((r) => r.run.state !== "rejected").slice(0, RELEASE_AFTERS_SHOWN);
    if (shown.length === 0) return html`<p>まだありません。</p>`;
    const groups = Map.groupBy(shown, (r) => r.run.releaseId ?? "");
    return html`<ul>${[...groups].map(([sha, runs]) => html`<li>${sha === "" ? "リリース ID なし" : html`<code>${sha}</code>（<a href="${releasePath(site.id)}?sha=${encodeURIComponent(sha)}">承認の進み具合と判定</a>）`}
<ul>${runs.map((r) => html`<li><a href="${runPath(r.id)}">${when(r.run.startedAt)} に始めたチェック</a>：${STATE_TEXT[r.run.state]}</li>`)}</ul></li>`)}</ul>`;
  })();

  return layout("リリース前チェック", html`<h1>リリース前チェック（${site.name}）</h1>
<p><a href="${releasePath(site.id)}">本番デプロイの判定</a></p>
${beforeForm}
${beforeBlocks}
<h2>リリースごとのチェック</h2>
${afterList}`);
}

// ---- チェック結果の画面に足すもの（spec §5.1、計画 2.3） ----

export type ReleaseExtrasInput = Readonly<{
  page: RunPage;
  results: readonly ResultRow[];
  sites: readonly SiteConfig[] | undefined;
  /** release-after の「前」。読み取りに失敗したら unreadable */
  before: BeforeDocsView | Unreadable | undefined;
  /** 最新の本番デプロイの記録（undefined は記録が無い） */
  latest: Latest;
  digest: string | undefined;
  now: number;
}>;

/** リリース前チェックの「前」の撮影中・失敗・完了の表示 */
export function releaseBeforeBlock(input: ReleaseExtrasInput, siteId: string): Html | "" {
  const { run, summary } = input.page;
  const again = html`<p><a href="${releaseCheckPath(siteId)}">リリース前チェックの画面を開く</a></p>`;
  if (run.state === "active") return html`<p class="box warn">撮影中です。終わるまで STG にデプロイしないでください。</p>`;
  if (run.state === "failed") return html`<section class="box danger"><p><strong>${RELEASE_BEFORE_STOPPED_TEXT}</strong></p>${again}</section>`;
  // 拒否は結果の画面の拒否の欄が次にすることを出すので、押し直す場所への道だけを足す
  if (run.state === "rejected") return html`<div class="box">${again}</div>`;
  if (run.state !== "finalized" && run.state !== "notified") return "";
  const site = input.sites?.find((s) => s.id === siteId);
  const latest = input.latest;
  const unconfirmed = summary !== undefined && Object.hasOwn(summary.perSite, siteId) ? summary.perSite[siteId]?.unconfirmed : undefined;
  const facts = html`<p>確認できなかったページ：${unconfirmed ?? "—"} 件／STG の版：<code>${shaText(run.stgVersionBefore)}</code></p>`;
  if (input.sites === undefined || latest === "unreadable") return html`<section class="box warn"><p>${UNREADABLE_TEXT}</p>${facts}</section>`;
  const failed: FailedCondition | undefined = site === undefined ? "config_mismatch" : releasePairing(site, { run, summary }, latest, input.digest, input.now);
  if (failed === undefined) {
    return html`<section class="box"><p><strong>${RELEASE_BEFORE_PAIRABLE_TEXT}。</strong></p><p>有効期限：${expiryOf(run)}</p>${facts}
<p><a class="button" href="${releaseCheckPath(siteId, `?before=${encodeURIComponent(input.page.id)}`)}">デプロイ後を撮って比べる</a></p></section>`;
  }
  return html`<section class="box warn"><p><strong>${unusableNext(failed, deployedAfter({ run, summary }, latest))}</strong></p><p>満たさなかった条件：${FAILED_CONDITION_TEXT[failed]}</p>${facts}${again}</section>`;
}

/** リリース前チェックの「後」の入力した値・押し直し・撮り直し・判定の画面へのリンク */
export function releaseAfterBlock(input: ReleaseExtrasInput, siteId: string): Html | "" {
  const { page } = input;
  const run = page.run;
  const sha = run.releaseId;
  const beforeId = run.beforeRunId;
  const retryQuery = (withSha: boolean) => `?before=${encodeURIComponent(beforeId ?? "")}${withSha && sha !== undefined ? `&sha=${encodeURIComponent(sha)}` : ""}`;
  const facts = html`<section class="box"><p>入力した SHA：<code>${shaText(sha)}</code>／組にした「前」：${beforeId === undefined || !BEFORE_RUN_ID_PATTERN.test(beforeId) ? "—" : html`<a href="${runPath(beforeId)}">開く</a>`}</p>
${run.state === "active" ? html`<p class="warn">撮影が終わるまで、STG にデプロイしないでください。</p>` : ""}
<p><a href="${releasePath(siteId)}${sha === undefined ? "" : `?sha=${encodeURIComponent(sha)}`}">この版の本番デプロイの判定</a></p></section>`;
  if (run.state === "rejected" || run.state === "failed") {
    const retry = retryOf(run);
    return html`${facts}<p class="box">${retry === "open"
      ? html`<a href="${releaseCheckPath(siteId)}">リリース前チェックの画面を開く</a>`
      : html`<a class="button" href="${releaseCheckPath(siteId, retryQuery(retry === "same_sha"))}">同じ「前」で押し直す</a>`}</p>`;
  }
  if (run.state !== "finalized" && run.state !== "notified") return facts;

  const changed = run.shards.filter((id) => page.shards[id]?.status === "version_changed");
  const atClose = changed.length === 0 ? "" : html`<p>STG が今返している版：<code>${shaText(page.shards[changed[0]!]?.versionAtClose)}</code></p>`;
  const reasons = new Map(input.results.map((r) => [r.id, r.result.unconfirmedReason]));
  const config = configNow(input.sites, siteId);
  // 今のイメージで比べるのは、リリース前チェックの画面と同じ判定にし、撮り直しの先で「イメージの違い」にならないため
  const after = { ...run, imageDigest: input.digest ?? run.imageDigest };
  // 記録を読めないときも、撮り直す理由（失敗・確認できなかったページ）の無い「後」には何も足さないので、先に記録を見ずに確かめる
  const offer = retakeOffer(after, config, page.summary, reasons, retakeBefore(input.before), input.latest === "unreadable" ? undefined : input.latest, new Date(input.now));
  if (input.latest === "unreadable" && offer.kind !== "none") {
    return html`${facts}${atClose === "" ? "" : html`<section class="box warn">${atClose}</section>`}<p class="box warn">撮り直せるかを確かめられませんでした。開き直してください。</p>`;
  }
  switch (offer.kind) {
    case "none":
      return html`${facts}${atClose === "" ? "" : html`<section class="box warn">${atClose}</section>`}`;
    case "offer":
      return html`${facts}<section class="box">${changed.length === 0 ? html`<p>撮影できなかった部分か、確認できなかったページがあります。</p>` : html`${atClose}<p>${REDEPLOY_TEXT}。</p>`}
<p><a class="button" href="${releaseCheckPath(siteId, retryQuery(true))}">同じ「前」で撮り直す</a></p></section>`;
    case "unreadable":
      return html`${facts}<section class="box warn">${atClose}<p>${config.kind === "unreadable" ? "サイト設定を読めないため、撮り直せるかを確かめられませんでした" : "「前」の状態を確かめられませんでした"}。開き直してください。</p></section>`;
    case "blocked":
      return html`${facts}<section class="box warn">${atClose}<p>同じ「前」では撮り直せません（満たさなかった条件：${FAILED_CONDITION_TEXT[offer.condition]}）。</p>
<p>次にすること：${blockedNext(offer.condition, input.before, input.latest)}</p>${openCheck(siteId)}</section>`;
  }
}
