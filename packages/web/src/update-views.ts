import { Result } from "@praha/byethrow";
import { configHash, type Env, type SiteConfig } from "@vg/shared/config";
import type { FailedCondition, RejectReason } from "@vg/shared/models";
import { beforeCondition, FAILED_CONDITION_TEXT, retakeOffer, UPDATE_BEFORE_PAIRABLE_TEXT, UPDATE_BEFORE_UNUSABLE_TEXT } from "@vg/shared/release";
import { html } from "hono/html";
import type { BeforeDocsView, ResultRow, RunPage, RunView } from "./data.ts";
import { releaseAfterBlock, releaseBeforeBlock, type Latest } from "./release-check.ts";
import { buttonClass, configNow, ENV_TEXT, expiryOf, hidden, layout, REJECT_TEXT, REQUIRED, retakeBefore, runPath, startsNewCycle, stateBadge, unconfirmedOf, updateAfterExpiredNext, updateRedoNext, when } from "./views.ts";

type Html = ReturnType<typeof html>;

// ---- 起動した直後（run がまだ無い）の画面（計画 2.3、spec §5.8） ----

export type Pending = Readonly<{ kind: "preparing" } | { kind: "not_started" } | { kind: "rejected"; reason: RejectReason | undefined }>;

/** siteHref は、サイトを足した直後の撮影のとき（足したことと、撮り直す場所が分かるように） */
export function pendingPage(p: Pending, siteHref?: string): Html {
  const toSite = siteHref === undefined ? "" : html`<p><a class="button" href="${siteHref}">サイトの画面を開く</a></p>`;
  switch (p.kind) {
    case "preparing":
      return layout("準備しています", html`<h1>受け付けました</h1><p class="box">準備しています。しばらくしてから開き直してください。</p>${toSite}`);
    case "not_started":
      return layout("始められませんでした", html`<h1>始められませんでした</h1><p class="box danger">押し直してください。続くときは運用チームに連絡してください。</p>${toSite}`);
    case "rejected": {
      const t = p.reason === undefined ? undefined : REJECT_TEXT[p.reason];
      return layout("受け付けられませんでした", html`<h1>受け付けられませんでした</h1>
<section class="box danger">${t === undefined ? html`<p>受け付けられませんでした。</p>` : html`<p><strong>${t.text}</strong></p><p>次にすること：${t.next}</p>`}</section>${toSite}`);
    }
  }
}

// ---- 更新前後チェックの画面（spec §5.1・§5.8、計画 2.3） ----

export type BeforeEntry = Readonly<{
  id: string;
  /** 一覧（そのサイト・環境の新しい順）から来たか。?before で指定した一覧の外の「前」は表に出さない */
  listed: boolean;
  docs: BeforeDocsView;
  /** その「前」を比較元にした、拒否で終わっていない別の update-after がある */
  usedByOtherAfter: boolean;
}>;

export type UpdatePageInput = Readonly<{
  site: SiteConfig;
  env: Env;
  /** 新しい順。先頭に ?before で指定した一覧の外の「前」を足したものを含む */
  befores: readonly BeforeEntry[];
  /** ?before で指定した「前」の ID（形を確かめた後の値） */
  requested: string | undefined;
  /** ?before に形の合わない値が来た */
  requestedInvalid: boolean;
  retake: boolean;
  /** 描いたときに作る冪等キー（ui-<uuid>）。「前を撮る」と「後を撮って比べる」で別にする */
  keys: Readonly<{ before: string; after: string }>;
  now: number;
}>;

const NOTICE_USED = "この「前」は既に別の更新の比較に使われています。間の更新で起きた変化を見逃すおそれがあります";
const NOTICE_RETAKE = "撮り直しなら問題ありません。別の更新の後なら「更新前を撮る」から";

/** 更新前後チェックの組の条件。imageDigest を空にするのは、update-* はイメージダイジェストの一致を求めないため（§5.1） */
export function updatePairing(site: SiteConfig, env: Env, docs: BeforeDocsView, now: number): FailedCondition | undefined {
  if (docs.run === "malformed") return "before_failed";
  const summary = docs.summary === "malformed" ? undefined : docs.summary;
  const r = beforeCondition({ kind: "update-after", siteId: site.id, env, configHash: configHash(site), imageDigest: "" }, { run: docs.run, summary }, undefined, new Date(now));
  return Result.isFailure(r) ? r.error : undefined;
}

export function updatePage(input: UpdatePageInput): Html {
  const { site, env, now } = input;
  const action = `/sites/${encodeURIComponent(site.id)}/update`;
  const rows = input.befores.map((b) => ({ ...b, failed: updatePairing(site, env, b.docs, now) }));
  const pairable = rows.filter((r) => r.failed === undefined);
  const requested = input.requested === undefined ? undefined : rows.find((r) => r.id === input.requested);
  const requestedFailed: FailedCondition | undefined =
    input.requestedInvalid ? "not_found" : input.requested === undefined ? undefined : requested === undefined ? "not_found" : requested.failed;
  const selected = input.requested !== undefined || input.requestedInvalid ? (requestedFailed === undefined ? input.requested : undefined) : pairable[0]?.id;
  const listed = rows.filter((r) => r.listed);
  // 撮影中の「前」で撮り直しを案内しないのは、終われば組にできる「前」を捨てさせるため
  const capturing = rows.some((r) => r.failed === "not_finished");
  const notice = (r: (typeof rows)[number]): string | undefined => (input.retake && r.id === input.requested ? NOTICE_RETAKE : r.usedByOtherAfter ? NOTICE_USED : undefined);

  const chosen = pairable.find((r) => r.id === selected);
  // 使用済みの「前」で「後」を勧めると、間の更新で起きた変化を見逃す。撮り直しは同じ「前」を使うのが正しい
  // 新しい「前」を撮影中なら、指定したときを除いて、終わるのを待てばよい古い「前」を勧めない
  const afterFirst = chosen !== undefined && notice(chosen) !== NOTICE_USED && (!capturing || input.requested !== undefined);

  const list = html`<table>
<thead><tr><th>開始</th><th>状態</th><th>「後」と組にできるか</th><th>有効期限</th><th>確認できなかったページ</th></tr></thead>
<tbody>
${listed.map((r) => {
  const run = r.docs.run;
  if (run === undefined || run === "malformed") return html`<tr><td data-label="開始">${r.id}</td><td colspan="4">読めませんでした</td></tr>`;
  return html`<tr><td data-label="開始"><a href="${runPath(r.id)}">${when(run.startedAt)}</a></td><td data-label="状態">${stateBadge(run.state)}</td><td data-label="「後」と組にできるか">${r.failed === undefined ? "組にできます" : `組にできません（${FAILED_CONDITION_TEXT[r.failed]}）`}</td><td data-label="有効期限">${r.failed === undefined ? expiryOf(run) : "—"}</td><td data-label="確認できなかったページ">${unconfirmedOf(r.docs, site.id) ?? "—"}</td></tr>`;
})}
</tbody>
</table>`;

  const afterForm = pairable.length === 0
    ? html`<p class="warn">組にできる「前」がありません。${capturing ? (requestedFailed === "not_finished" ? "" : "撮影中の「前」は、終わるのを待ってから開き直してください。") : rows.length === 0 ? "更新の前なら「更新前を撮る」から撮ってください。" : updateRedoNext(env)}</p>`
    : html`<form method="post" action="${action}${input.retake ? "?retake=1" : ""}">
${hidden("kind", "update-after")}${hidden("env", env)}${hidden("key", input.keys.after)}
<fieldset><legend>組にする「前」${REQUIRED}</legend>
${pairable.map((r) => {
  const run = r.docs.run === "malformed" || r.docs.run === undefined ? undefined : r.docs.run;
  const n = notice(r);
  // 警告をラベルの外に置いて aria-describedby で結ぶのは、ラジオを移ったときにスクリーンリーダーが読むため
  return html`<p><label class="choice"><input type="radio" name="beforeRunId" value="${r.id}" required${r.id === selected ? html` checked` : ""}${n === undefined ? "" : html` aria-describedby="notice-${r.id}"`}><span>${run === undefined ? r.id : when(run.startedAt)}（${run?.triggeredBy ?? "—"}）</span></label>${n === undefined ? "" : html`<br><span class="warn" id="notice-${r.id}">${n}</span>`}</p>`;
})}
</fieldset>
<p class="buttons"><button type="submit"${buttonClass(afterFirst)}>更新後を撮って比べる</button></p>
</form>`;

  return layout("更新前後チェック", html`<h1>更新前後チェック（${site.name}・${ENV_TEXT[env]}）</h1>
<section class="box"><h2>更新前を撮る</h2>
<p>撮影が終わるまで（数十分）、更新しないでください。終わったら知らせます（サイトや通知先の設定によっては届かないので、押した後に開く画面を開き直して確かめてください）。</p>
<form method="post" action="${action}">${hidden("kind", "update-before")}${hidden("env", env)}${hidden("key", input.keys.before)}
<p class="buttons"><button type="submit"${buttonClass(startsNewCycle(listed.map((r) => r.docs), now))}>更新前を撮る</button></p></form></section>
<section class="box"><h2>更新後を撮って比べる</h2>
${requestedFailed === undefined ? "" : html`<p class="warn">指定した「前」は組にできません（満たさなかった条件：${FAILED_CONDITION_TEXT[requestedFailed]}）${requestedFailed === "not_finished" ? "。撮影が終わるのを待ってから開き直してください" : CHOOSE_AGAIN.has(requestedFailed) ? "" : `。${updateRedoNext(env)}`}</p>`}
${afterForm}</section>
<h2>撮った「前」</h2>
${listed.length === 0 ? html`<p>まだありません。</p>` : list}`);
}

// ---- チェック結果の画面に足すもの（spec §5.1、計画 2.3） ----

export type RunExtrasInput = Readonly<{
  page: RunPage;
  results: readonly ResultRow[];
  sites: readonly SiteConfig[] | undefined;
  /** update-after・release-after の「前」。読み取りに失敗したら unreadable */
  before: BeforeDocsView | "unreadable" | undefined;
  /** release-* だけ。最新の本番デプロイの記録（読めなければ unreadable） */
  latest?: Latest;
  /** 撮影ジョブのイメージダイジェスト（VG_CAPTURE_IMAGE_DIGEST） */
  digest?: string;
  now: number;
}>;

const CHOOSE_AGAIN: ReadonlySet<FailedCondition> = new Set(["not_found", "site_env_mismatch", "kind_mismatch"]);

const updatePath = (siteId: string, env: Env, query: string): string => `/sites/${encodeURIComponent(siteId)}/update?env=${env}${query}`;

/** 更新前後チェックの「前」の撮影中・完了の表示 */
function updateBeforeBlock(input: RunExtrasInput, siteId: string): Html | "" {
  const { run, summary } = input.page;
  if (run.state === "active") return html`<p class="box warn">撮影中です。終わるまで更新しないでください。</p>`;
  if (run.state !== "finalized" && run.state !== "notified") return "";
  const site = input.sites?.find((s) => s.id === siteId);
  const failed: FailedCondition | "unreadable" | undefined =
    input.sites === undefined ? "unreadable" : site === undefined ? "config_mismatch" : updatePairing(site, run.env, { run, summary }, input.now);
  const unconfirmed = summary !== undefined && Object.hasOwn(summary.perSite, siteId) ? summary.perSite[siteId]?.unconfirmed : undefined;
  const unconfirmedLine = html`<p>確認できなかったページ：${unconfirmed ?? "—"} 件</p>`;
  const facts = html`<p>確認できなかったページ：${unconfirmed ?? "—"} 件／有効期限：${expiryOf(run)}</p>`;
  if (failed === "unreadable") return html`<section class="box warn"><p>サイト設定を読めないため、「後」と組にできるかを確かめられませんでした。開き直してください。</p>${facts}</section>`;
  if (failed !== undefined) {
    // 撮影の失敗のほかは集計の後に変わる条件（期限・設定）で、既に更新した人がいるので、撮り直しを言い切らない
    const lead = failed === "failed_shards" || failed === "before_failed" ? `${UPDATE_BEFORE_UNUSABLE_TEXT}。` : updateRedoNext(run.env);
    return html`<section class="box warn"><p><strong>${lead}</strong></p><p>満たさなかった条件：${FAILED_CONDITION_TEXT[failed]}</p>${unconfirmedLine}</section>`;
  }
  return html`<section class="box"><p><strong>${UPDATE_BEFORE_PAIRABLE_TEXT}。</strong></p>${facts}<p><a class="button" href="${updatePath(siteId, run.env, `&before=${encodeURIComponent(input.page.id)}`)}">更新後を撮って比べる</a></p></section>`;
}

/** 更新前後チェックの「後」の「同じ『前』で撮り直す」 */
function retakeBlock(input: RunExtrasInput, siteId: string): Html | "" {
  const { page } = input;
  const run = page.run;
  const reasons = new Map(input.results.map((r) => [r.id, r.result.unconfirmedReason]));
  const before = retakeBefore(input.before);
  const config = configNow(input.sites, siteId);
  const offer = retakeOffer(run, config, page.summary, reasons, before, undefined, new Date(input.now));
  switch (offer.kind) {
    case "none":
      return "";
    case "offer":
      return html`<section class="box"><p>撮影できなかった部分か、確認できなかったページがあります。</p>
<p><a class="button" href="${updatePath(siteId, run.env, `&before=${encodeURIComponent(run.beforeRunId ?? "")}&retake=1`)}">同じ「前」で撮り直す</a></p></section>`;
    case "unreadable":
      return html`<p class="box warn">${config.kind === "unreadable" ? "サイト設定を読めないため、撮り直せるかを確かめられませんでした" : "「前」の状態を確かめられませんでした"}。開き直してください。</p>`;
    case "blocked":
      // 組にできない「前」は、指定の誤り（無い・別のサイトや種類）でなければ撮り直しても組にならず、更新済みなので「前」も撮れない
      return html`<section class="box warn"><p>同じ「前」では撮り直せません（満たさなかった条件：${FAILED_CONDITION_TEXT[offer.condition]}）。</p>
${CHOOSE_AGAIN.has(offer.condition) ? "" : html`<p>次にすること：${updateAfterExpiredNext(run.env)}</p>`}</section>`;
  }
}

export function runExtras(input: RunExtrasInput): Html | "" {
  const run = input.page.run;
  const [siteId, ...others] = run.siteIds;
  if (siteId === undefined || others.length > 0) return "";
  if (run.kind === "update-before") return updateBeforeBlock(input, siteId);
  if (run.kind === "update-after") return retakeBlock(input, siteId);
  const release = { ...input, latest: input.latest, digest: input.digest };
  if (run.kind === "release-before") return releaseBeforeBlock(release, siteId);
  if (run.kind === "release-after") return releaseAfterBlock(release, siteId);
  return "";
}
