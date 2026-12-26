import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Timestamp } from "@google-cloud/firestore";
import type { Blocker } from "@vg/shared/release";
import type { ReleaseView } from "../src/deploy.ts";
import { BLOCKER_TEXT, DEPLOY_NOTICE_TEXT, releasePage } from "../src/release-page.ts";
import { dangerButtons, primaryButtons, unmarkedRequired } from "./fixtures.ts";

const C = "c".repeat(40);
const P = "a".repeat(40);
const KEY = "ui-00000000-0000-0000-0000-000000000000";
const LATEST_ID = "biz_11111111-1111-1111-1111-111111111111";
const at = Timestamp.fromDate(new Date("2026-12-09T01:00:00Z"));
const latest = (over: Readonly<Record<string, unknown>> = {}) => ({
  id: LATEST_ID,
  doc: { auditId: "a", auditPending: false, siteId: "biz", sha: P, recordedAt: at, recordedBy: { sub: "u", email: "ops@example.com" }, ...over },
});
const view = (over: Partial<ReleaseView> = {}): ReleaseView => ({
  latest: latest(), invalidSha: false, sha: C, status: { deploymentId: LATEST_ID, blockers: [] }, progress: [], startedAt: new Map(), ...over,
});
const render = async (v: ReleaseView, done?: string, rawSha?: string): Promise<string> =>
  String(await releasePage({ siteId: "biz", siteName: "業務<システム>", view: v, key: KEY, ...(done === undefined ? {} : { done }), ...(rawSha === undefined ? {} : { rawSha }) }));
const forms = (s: string) => [...s.matchAll(/<form method="post"[\s\S]*?<\/form>/g)].map((m) => m[0]);

describe("判定の画面", () => {
  test("見出しとサイト名（エスケープして）を出す", async () => {
    const s = await render(view());
    assert.match(s, /<h1>リリース前チェック：本番デプロイの判定<\/h1>/);
    assert.match(s, /サイト：業務&lt;システム&gt;/);
  });

  test("記録が 0 件なら、記録がないことと導入時の記録のフォームだけを出し、判定と「本番に出した」は出さない", async () => {
    const s = await render(view({ latest: undefined, status: undefined }));
    assert.match(s, /本番デプロイの記録がありません/);
    assert.match(s, /次にすること：導入時の記録を作る/);
    const [f, ...rest] = forms(s);
    assert.equal(rest.length, 0);
    assert.match(f ?? "", /action="\/sites\/biz\/deployments"/);
    assert.match(f ?? "", /name="expectedDeploymentId" value=""/);
    assert.match(f ?? "", new RegExp(`name="key" value="${KEY}"`));
    assert.match(f ?? "", /<input type="text" name="sha" required/);
    assert.doesNotMatch(s, /リリースして大丈夫です|name="bypassReason"/);
  });

  test("最新の記録の SHA・時刻・記録した人を出し、迂回なら理由（改行を残す）、導入時ならそのことを出す", async () => {
    const plain = await render(view());
    assert.match(plain, new RegExp(`<code>${P}</code>`));
    assert.match(plain, /2026\/12\/09 10:00/);
    assert.match(plain, /ops@example\.com/);
    assert.doesNotMatch(plain, /迂回の理由<\/dt>|導入時の記録）/);
    assert.match(await render(view({ latest: latest({ bypassReason: "障害<の修正>\n2 行目" }) })), /<dt>迂回の理由<\/dt><dd class="comment">障害&lt;の修正&gt;\n2 行目<\/dd>/);
    assert.match(await render(view({ latest: latest({ initial: true }) })), /（導入時の記録）/);
  });

  test("全て完了していれば「リリースして大丈夫です」と、理由の欄の無い「本番に出した」のフォームを出す", async () => {
    const s = await render(view());
    assert.match(s, /data-judgment="ok"[^>]*><strong>リリースして大丈夫です/);
    const [f] = forms(s);
    assert.match(f ?? "", new RegExp(`name="sha" value="${C}"`));
    assert.match(f ?? "", new RegExp(`name="expectedDeploymentId" value="${LATEST_ID}"`));
    assert.doesNotMatch(f ?? "", /bypassReason/);
  });

  test("未完了なら、理由ごとの文言と次の操作、run へのリンクと件数を並べ、迂回の理由を必須にする", async () => {
    const blockers: Blocker[] = [
      { reason: "no_verified_check" },
      { reason: "pending_approval", runId: "ui-biz-release-after-1", resultIds: ["r1", "r2"] },
      { reason: "images_expired", runId: "ui-biz-release-after-2" },
    ];
    const startedAt = new Map([["ui-biz-release-after-1", at], ["ui-biz-release-after-2", at]]);
    const s = await render(view({ status: { deploymentId: LATEST_ID, blockers }, startedAt }));
    assert.match(s, /data-judgment="incomplete"/);
    for (const b of blockers) {
      assert.ok(s.includes(BLOCKER_TEXT[b.reason].text), b.reason);
      assert.ok(s.includes(`次にすること：${BLOCKER_TEXT[b.reason].next}`), b.reason);
    }
    assert.match(s, /承認されていない違いがあります<\/strong>（2 件） <a href="\/runs\/ui-biz-release-after-1">2026\/12\/09 10:00 に始めたチェックの結果を開く<\/a>/);
    assert.match(s, /<a href="\/runs\/ui-biz-release-after-2">/);
    assert.doesNotMatch(s, />ui-biz-release-after-1</, "runId を文字として出さない");
    assert.match(forms(s)[0] ?? "", /<textarea name="bypassReason" maxlength="1000" rows="3" required>/);
  });

  test("「本番に出した」は、判定が未完了なら戻しにくい操作、記録済みの版の出し直しなら補助、それ以外は主なボタンにする", async () => {
    const incomplete = { deploymentId: LATEST_ID, blockers: [{ reason: "no_verified_check" }] as Blocker[] };
    const cases: readonly (readonly [string, Partial<ReleaseView>, boolean, "primary" | "danger" | "補助"])[] = [
      ["完了", {}, false, "primary"],
      ["完了で最新の記録と同じ版", { sha: P }, false, "補助"],
      ["同じ版で続きの操作", { sha: P }, true, "primary"],
      ["未完了", { status: incomplete }, false, "danger"],
      ["未完了で最新の記録と同じ版", { status: incomplete, sha: P }, false, "danger"],
    ];
    for (const [name, over, retry, expected] of cases) {
      const s = String(await releasePage({ siteId: "biz", siteName: "業務", view: view(over), key: KEY, retry }));
      const kind = primaryButtons(s).includes("本番に出した") ? "primary" : dangerButtons(s).includes("本番に出した") ? "danger" : "補助";
      assert.equal(kind, expected, name);
      assert.deepEqual(unmarkedRequired(s), [], name);
    }
    const initial = await render(view({ latest: undefined, status: undefined }));
    assert.deepEqual(primaryButtons(initial), ["本番に出した（導入時の記録）"]);
    assert.deepEqual(unmarkedRequired(initial), []);
  });

  test("記録の後の文は、記録できたら成功、記録できたか分からなければ注意、記録されなかったら失敗の枠で出す", async () => {
    const tones: Readonly<Record<keyof typeof DEPLOY_NOTICE_TEXT, string>> = {
      recorded: "ok", recorded_reason_dropped: "ok", recorded_initial: "ok", unknown_recorded: "ok", unknown: "warn",
      reason_required: "danger", reason_too_long: "danger", stale: "danger", initial_exists: "danger", key_conflict: "danger", invalid_sha: "danger", malformed: "danger",
    };
    for (const [code, tone] of Object.entries(tones)) assert.ok((await render(view(), code)).includes(`<p class="box ${tone}" role="status" data-notice="${code}">`), code);
  });

  test("進み具合は、run ごとの開始の時刻・状態・見た目の判断の数・実行全体の確認不要を出し、集計の済んでいない run には判断の数を出さない", async () => {
    const s = await render(view({
      progress: [
        { runId: "r-new", state: "active", startedAt: at, decided: 0, total: 0, waived: false },
        { runId: "r-failed", state: "failed", startedAt: at, decided: 0, total: 0, waived: false },
        { runId: "r-old", state: "notified", startedAt: at, decided: 1, total: 3, waived: true },
      ],
    }));
    assert.match(s, /<a href="\/runs\/r-new">2026\/12\/09 10:00 に始めたチェック<\/a>：撮影中<\/li>/);
    assert.match(s, /<a href="\/runs\/r-failed">[^<]*<\/a>：撮影できませんでした<\/li>/);
    assert.match(s, /<a href="\/runs\/r-old">[^<]*<\/a>：集計済み／見た目の判断 1 \/ 3 件／<span class="badge">実行全体の確認不要あり<\/span>/);
    assert.match(await render(view()), /この版のリリース前チェックはまだありません/);
  });

  test("読めない SHA なら判定せずに入力の誤りを出して入れた値を欄に戻し、SHA が無ければ入力を促す。どちらも「本番に出した」は出さない", async () => {
    const bad = await render(view({ invalidSha: true, sha: undefined, status: undefined }), undefined, "abc<x>");
    assert.match(bad, /name="sha" value="abc&lt;x&gt;"/);
    assert.ok(bad.includes(DEPLOY_NOTICE_TEXT.invalid_sha));
    assert.deepEqual(forms(bad), []);
    const none = await render(view({ sha: undefined, status: undefined }));
    assert.match(none, /判定する commit SHA を入れてください/);
    assert.deepEqual(forms(none), []);
  });

  test("判定の SHA が最新の記録と同じなら出し直しのときだけ押すよう添え、記録できたか分からなかった続きの画面では（導入時のフォームでも）押し直しても 1 件にまとまると添える", async () => {
    assert.match(await render(view({ sha: P })), /この版は最新のデプロイ記録と同じです/);
    assert.doesNotMatch(await render(view()), /この版は最新のデプロイ記録と同じです/);
    const retry = String(await releasePage({ siteId: "biz", siteName: "業務", view: view({ sha: P }), key: KEY, retry: true }));
    assert.match(retry, /記録できたか分からなかった操作の続きです。押し直しても、記録済みなら 1 件にまとまります/);
    assert.doesNotMatch(retry, /押すと記録がもう 1 件できます/);
    const initialRetry = String(await releasePage({ siteId: "biz", siteName: "業務", view: view({ latest: undefined, status: undefined }), key: KEY, retry: true }));
    assert.match(initialRetry, /記録できたか分からなかった操作の続きです/);
    assert.doesNotMatch(await render(view({ latest: undefined, status: undefined })), /記録できたか分からなかった操作の続きです/);
  });

  test("記録と SHA を選ぶフォームは app.js の書きかけの保存と二度押しの防止（data-decide）の対象で、画面は app.js を読み込む", async () => {
    for (const s of [await render(view({ status: { deploymentId: LATEST_ID, blockers: [{ reason: "no_check" }] } })), await render(view({ latest: undefined, status: undefined }))]) {
      assert.match(forms(s)[0] ?? "", /class="decide" data-decide/);
      assert.match(s, /<script src="\/static\/app\.js" defer><\/script>/);
    }
    assert.match(await render(view()), /<title>リリース前チェック：本番デプロイの判定 \| /);
    assert.match(await render(view()), /<form method="get" action="\/sites\/biz\/release" class="decide" data-decide>/);
  });

  test("done の文言を出し、記録できたときだけ警告の色にしない。知らない done と Object.prototype の名前は出さない", async () => {
    assert.match(await render(view(), "recorded"), /<p class="box ok" role="status" data-notice="recorded">本番デプロイを記録しました。次のリリース前チェックは『デプロイ前を撮る』から/);
    assert.match(await render(view(), "recorded_reason_dropped"), /<p class="box ok" role="status"[^>]*>本番デプロイを記録しました。押した時点で判定が完了していたので、迂回の理由は記録も投稿もしていません/);
    assert.match(await render(view(), "stale"), /<p class="box danger" role="status" data-notice="stale">別の人が先に記録しました/);
    for (const done of ["nothing", "constructor", "toString"]) assert.doesNotMatch(await render(view(), done), /data-notice/, done);
  });
});

test("見出しの下に、stg のあるサイトだけ、リリース前チェックの画面へのリンクを出す", async () => {
  const v: ReleaseView = { latest: undefined, invalidSha: false, sha: undefined, status: undefined, progress: [], startedAt: new Map() };
  const out = String(await releasePage({ siteId: "biz", siteName: "業務", releaseCheck: true, view: v, key: KEY }));
  assert.match(out, /<p>サイト：業務（<a href="\/sites\/biz\/release-check">リリース前チェック<\/a>）<\/p>/);
  assert.match(String(await releasePage({ siteId: "biz", siteName: "業務", view: v, key: KEY })), /<p>サイト：業務<\/p>/, "stg の無いサイトには出さない");
});
