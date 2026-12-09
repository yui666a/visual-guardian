import { Timestamp } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { configHash, type Env, type SiteConfig } from "@vg/shared/config";
import type { FailedCondition, RejectReason } from "@vg/shared/models";
import { beforeCondition, FAILED_CONDITION_TEXT } from "@vg/shared/release";
import { html } from "hono/html";
import type { BeforeDocsView, RunView } from "./data.ts";
import { ENV_TEXT, layout, REJECT_TEXT, runPath, STATE_TEXT, when } from "./views.ts";

type Html = ReturnType<typeof html>;

// ---- 起動した直後（run がまだ無い）の画面（計画 2.3、spec §5.8） ----

export type Pending = Readonly<{ kind: "preparing" } | { kind: "not_started" } | { kind: "rejected"; reason: RejectReason | undefined }>;

export function pendingPage(p: Pending): Html {
  switch (p.kind) {
    case "preparing":
      return layout("準備しています", html`<h1>受け付けました</h1><p class="box">準備しています。しばらくしてから開き直してください。</p>`);
    case "not_started":
      return layout("始められませんでした", html`<h1>始められませんでした</h1><p class="box warn">押し直してください。続くときは運用チームに連絡してください。</p>`);
    case "rejected": {
      const t = p.reason === undefined ? undefined : REJECT_TEXT[p.reason];
      return layout("受け付けられませんでした", html`<h1>受け付けられませんでした</h1>
<section class="box warn">${t === undefined ? html`<p>受け付けられませんでした。</p>` : html`<p><strong>${t.text}</strong></p><p>次にすること：${t.next}</p>`}</section>`);
    }
  }
}

// ---- 更新前後チェックの画面（spec §5.1・§5.8、計画 2.3） ----

export type BeforeEntry = Readonly<{
  id: string;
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

const DAY_MS = 24 * 60 * 60 * 1000;
const NOTICE_USED = "この「前」は既に別の更新の比較に使われています。間の更新で起きた変化を見逃すおそれがあります";
const NOTICE_RETAKE = "撮り直しなら問題ありません。別の更新の後なら「更新前を撮る」から";

/** 更新前後チェックの組の条件。imageDigest を空にするのは、update-* はイメージダイジェストの一致を求めないため（§5.1） */
export function updatePairing(site: SiteConfig, env: Env, docs: BeforeDocsView, now: number): FailedCondition | undefined {
  if (docs.run === "malformed") return "before_failed";
  const summary = docs.summary === "malformed" ? undefined : docs.summary;
  const r = beforeCondition({ kind: "update-after", siteId: site.id, env, configHash: configHash(site), imageDigest: "" }, { run: docs.run, summary }, undefined, new Date(now));
  return Result.isFailure(r) ? r.error : undefined;
}

const expiryOf = (run: RunView): string => (run.completedAt === undefined ? "—" : when(Timestamp.fromMillis(run.completedAt.toMillis() + DAY_MS)));
const unconfirmedOf = (docs: BeforeDocsView, siteId: string): number | undefined =>
  docs.summary === undefined || docs.summary === "malformed" || !Object.hasOwn(docs.summary.perSite, siteId) ? undefined : docs.summary.perSite[siteId]?.unconfirmed;

const hidden = (name: string, value: string) => html`<input type="hidden" name="${name}" value="${value}">`;

export function updatePage(input: UpdatePageInput): Html {
  const { site, env, now } = input;
  const action = `/sites/${encodeURIComponent(site.id)}/update`;
  const rows = input.befores.map((b) => ({ ...b, failed: updatePairing(site, env, b.docs, now) }));
  const pairable = rows.filter((r) => r.failed === undefined);
  const requested = input.requested === undefined ? undefined : rows.find((r) => r.id === input.requested);
  const requestedFailed: FailedCondition | undefined =
    input.requestedInvalid ? "not_found" : input.requested === undefined ? undefined : requested === undefined ? "not_found" : requested.failed;
  const selected = input.requested !== undefined || input.requestedInvalid ? (requestedFailed === undefined ? input.requested : undefined) : pairable[0]?.id;
  const notice = (r: (typeof rows)[number]): string | undefined => (input.retake && r.id === input.requested ? NOTICE_RETAKE : r.usedByOtherAfter ? NOTICE_USED : undefined);

  const list = html`<table>
<thead><tr><th>開始</th><th>状態</th><th>「後」と組にできるか</th><th>有効期限</th><th>確認できなかったページ</th></tr></thead>
<tbody>
${rows.map((r) => {
  const run = r.docs.run;
  if (run === undefined || run === "malformed") return html`<tr><td>${r.id}</td><td colspan="4">読めませんでした</td></tr>`;
  return html`<tr><td><a href="${runPath(r.id)}">${when(run.startedAt)}</a></td><td>${STATE_TEXT[run.state]}</td><td>${r.failed === undefined ? "組にできます" : `組にできません（${FAILED_CONDITION_TEXT[r.failed]}）`}</td><td>${expiryOf(run)}</td><td>${unconfirmedOf(r.docs, site.id) ?? "—"}</td></tr>`;
})}
</tbody>
</table>`;

  const afterForm = pairable.length === 0
    ? html`<p class="box warn">組にできる「前」がありません。更新の前なら「更新前を撮る」から撮ってください。</p>`
    : html`<form method="post" action="${action}">
${hidden("kind", "update-after")}${hidden("env", env)}${hidden("key", input.keys.after)}
<fieldset><legend>組にする「前」</legend>
${pairable.map((r) => {
  const run = r.docs.run === "malformed" || r.docs.run === undefined ? undefined : r.docs.run;
  const n = notice(r);
  return html`<p><label><input type="radio" name="beforeRunId" value="${r.id}" required${r.id === selected ? html` checked` : ""}> ${run === undefined ? r.id : when(run.startedAt)}（${run?.triggeredBy ?? "—"}）</label>${n === undefined ? "" : html`<br><span class="warn">${n}</span>`}</p>`;
})}
</fieldset>
<p class="buttons"><button type="submit">更新後を撮って比べる</button></p>
</form>`;

  return layout("更新前後チェック", html`<h1>更新前後チェック（${site.name}・${ENV_TEXT[env]}）</h1>
<section class="box"><h2>更新前を撮る</h2>
<p>撮影が終わるまで（数十分）、更新しないでください。終わったら本人あてに知らせます。</p>
<form method="post" action="${action}">${hidden("kind", "update-before")}${hidden("env", env)}${hidden("key", input.keys.before)}
<p class="buttons"><button type="submit">更新前を撮る</button></p></form></section>
<section class="box"><h2>更新後を撮って比べる</h2>
${requestedFailed === undefined ? "" : html`<p class="warn">指定した「前」は組にできません（満たさなかった条件: ${FAILED_CONDITION_TEXT[requestedFailed]}）</p>`}
${afterForm}</section>
<h2>撮った「前」</h2>
${rows.length === 0 ? html`<p>まだありません。</p>` : list}`);
}
