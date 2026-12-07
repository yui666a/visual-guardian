import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import { RUN_KIND_NAMES, SHARD_ERRORS, UNCONFIRMED_REASONS } from "@vg/shared/models";
import {
  approvalViewSchema, resultViewSchema, runViewSchema, shardViewSchema, summaryViewSchema,
  type ApprovalRow, type ResultView, type RunPage, type RunRow,
} from "../src/data.ts";
import {
  isBroadSelector, pendingFor, REJECT_TEXT, resultPage, runPage, sections, shardReasonText, siteStatus, topPage, UNCONFIRMED_TEXT,
} from "../src/views.ts";
import { approvalDoc, biz, LATER, resultDoc, rid, runDoc, shardDoc, site, summaryDoc, T0, T1 } from "./fixtures.ts";

const render = async (v: unknown): Promise<string> => String(await v);
const RUN = "daily-20261201-1";

const runRow = (id: string, over: Record<string, unknown> = {}): RunRow => ({ id, run: runViewSchema.parse(runDoc(over)) });
const page = (over: Readonly<{ run?: Record<string, unknown>; summary?: Record<string, unknown> | null; shards?: Record<string, Record<string, unknown>> }> = {}): RunPage => ({
  ...runRow(RUN, over.run),
  ...(over.summary === null ? {} : { summary: summaryViewSchema.parse(summaryDoc(over.summary ?? {})) }),
  shards: Object.fromEntries(Object.entries(over.shards ?? { corp_prod: shardDoc() }).map(([k, v]) => [k, shardViewSchema.parse(v)])),
});
const row = (id: string, over: Record<string, unknown> = {}): Readonly<{ id: string; result: ResultView }> => ({ id, result: resultViewSchema.parse(resultDoc(over)) });
const approval = (over: Record<string, unknown> = {}): ApprovalRow => {
  const doc = approvalDoc(over);
  return { ...approvalViewSchema.parse(doc), auditId: doc.auditId };
};

const ID = { changed: rid("corp", "c000000000000001"), news: rid("corp", "c000000000000002"), missing: rid("corp", "c000000000000003"), quietAttention: rid("corp", "c000000000000004"), unconfirmed: rid("corp", "c000000000000005"), quiet: rid("corp", "c000000000000006"), captured: rid("corp", "c000000000000007") };

describe("sections", () => {
  test("変化あり・新しいページ・見つからなくなったページ・注意あり・確認できなかった・異常なしの順に分け、異常なしは畳む", () => {
    const rows = [
      row(ID.quiet), row(ID.unconfirmed, { status: "unconfirmed", unconfirmedReason: "timeout" }), row(ID.captured, { status: "captured" }),
      row(ID.quietAttention), row(ID.missing, { status: "missing" }), row(ID.news, { status: "new" }), row(ID.changed, { status: "changed" }),
    ];
    const got = sections(rows, new Set([ID.quietAttention, ID.changed]));
    assert.deepEqual(got.map((s) => [s.key, s.rows.map((r) => r.id)]), [
      ["changed", [ID.changed]], ["new", [ID.news]], ["missing", [ID.missing]], ["attention", [ID.quietAttention]],
      ["unconfirmed", [ID.unconfirmed]], ["quiet", [ID.quiet, ID.captured]],
    ]);
    assert.equal(got.at(-1)?.folded, true);
  });
});

describe("runPage", () => {
  test("注意ありは needsDecision.health で決め、一覧が上限で空になった結果も「注意あり」の節に出す", async () => {
    const rows = [row(ID.quietAttention, { healthIssues: [], healthIssuesTotal: 0 }), row(ID.quiet)];
    const out = await render(runPage({ page: page({ summary: { needsDecision: { visual: [], health: [ID.quietAttention], unconfirmed: [] } } }), results: rows, approvals: [], sites: [site] }));
    assert.match(out, /<h3>注意あり（1 件）<\/h3>/);
    assert.match(out, /<details><summary>異常なし・撮影済み（1 件）<\/summary>/);
  });

  test("確認待ちは、そのサイトの visual と health の重複を除いた数", () => {
    assert.equal(pendingFor("corp", { visual: [ID.changed, rid("biz")], health: [ID.changed, ID.quietAttention] }), 2);
  });

  test("集計に数えないシャードのサイトには、確認待ちの件数の代わりに確認していないことを出す", async () => {
    const out = await render(runPage({
      page: page({ run: { siteIds: ["corp", "biz"], shards: ["corp_prod", "biz_prod"], ingestShards: ["corp_prod", "biz_prod"] }, shards: { corp_prod: shardDoc(), biz_prod: shardDoc({ status: "failed", ingest: "failed", error: "ingest_failed" }) } }),
      results: [], approvals: [], sites: [site, biz],
    }));
    const bizSection = out.slice(out.indexOf("<h2>業務システム</h2>"));
    assert.match(bizSection, /撮影できなかったため確認していません/);
    assert.doesNotMatch(bizSection, /確認待ち/);
    assert.match(out.slice(out.indexOf("<h2>会社 HP</h2>"), out.indexOf("<h2>業務システム</h2>")), /確認待ち 0 件/);
    // busy のシャード（取り込みに回さない）と、シャードの文書が無いサイトも同じ
    const cases: Record<string, Record<string, unknown>>[] = [{ corp_prod: shardDoc(), biz_prod: { status: "busy" } }, { corp_prod: shardDoc() }];
    for (const shards of cases) {
      const other = await render(runPage({ page: page({ run: { siteIds: ["corp", "biz"], shards: ["corp_prod", "biz_prod"], ingestShards: ["corp_prod"] }, shards }), results: [], approvals: [], sites: [site, biz] }));
      assert.match(other.slice(other.indexOf("<h2>業務システム</h2>")), /撮影できなかったため確認していません/, JSON.stringify(shards));
    }
  });

  test("afterDeployment があれば「リリース（SHA）の後の最初のチェック」を出す", async () => {
    const sha = "a".repeat(40);
    assert.match(await render(runPage({ page: page({ run: { afterDeployment: sha } }), results: [], approvals: [], sites: [site] })), new RegExp(`リリース（${sha}）の後の最初のチェック`));
  });

  test("拒否された run には理由の文言と次の操作、no_valid_before には満たさなかった条件と条件ごとの案内を出す", async () => {
    const out = await render(runPage({ page: page({ run: { state: "rejected", rejectReason: "no_valid_before", failedCondition: "same_version" }, summary: null }), results: [], approvals: [], sites: [site] }));
    assert.match(out, /組にできる「前」がありません/);
    assert.match(out, /満たさなかった条件：「前」を撮ったときに STG に今回の版が既に入っていた/);
    assert.match(out, /同じ「前」で正しい SHA を入れて押し直してください。入力が正しければ、STG を前の版に戻して「デプロイ前を撮る」から行ってください/);
    const unknown = await render(runPage({ page: page({ run: { state: "rejected", rejectReason: "no_valid_before", failedCondition: "brand_new" }, summary: null }), results: [], approvals: [], sites: [site] }));
    assert.match(unknown, /満たさなかった条件：brand_new/);
    assert.match(unknown, /条件に応じて「前」を撮り直してください/);
  });

  test("version_mismatch には STG が返した版を、no_valid_before には「前」の版と入力した SHA を出す", async () => {
    const mismatch = (observed: string) => render(runPage({ page: page({ run: { kind: "release-after", env: "stg", shards: ["corp_stg"], state: "rejected", rejectReason: "version_mismatch" }, summary: null }), results: [], approvals: [], sites: [site], versions: { observed } }));
    assert.match(await mismatch("b".repeat(40)), new RegExp(`STG が返した版：<code>${"b".repeat(40)}</code>`));
    assert.match(await mismatch("unreadable"), /STG が返した版：<code>読めない値<\/code>/);
    const noRecord = await render(runPage({ page: page({ run: { kind: "release-after", env: "stg", shards: ["corp_stg"], state: "rejected", rejectReason: "version_mismatch" }, summary: null }), results: [], approvals: [], sites: [site] }));
    assert.match(noRecord, /STG が返した版：<code>読めない値<\/code>/, "取り込みの前に拒否されて記録が無いときも出す");
    const noBefore = await render(runPage({
      page: page({ run: { kind: "release-after", env: "stg", shards: ["corp_stg"], state: "rejected", rejectReason: "no_valid_before", failedCondition: "same_version", releaseId: "c".repeat(40) }, summary: null }),
      results: [], approvals: [], sites: [site], versions: { before: "c".repeat(40) },
    }));
    assert.match(noBefore, new RegExp(`「前」の版：<code>${"c".repeat(40)}</code>／入力した SHA：<code>${"c".repeat(40)}</code>`));
  });

  test("更新前後チェックの「後」で「前」が期限切れなら、「前」を撮り直せないことを環境ごとに案内する", async () => {
    const at = async (env: string) => render(runPage({ page: page({ run: { kind: "update-after", env, shards: [`corp_${env}`], state: "rejected", rejectReason: "no_valid_before", failedCondition: "expired" }, summary: null }), results: [], approvals: [], sites: [site] }));
    assert.match(await at("prod"), /WP は更新済みなので、今から「前」を撮っても比べられません。次の毎日の見守りで確認されます/);
    assert.match(await at("stg"), /更新済みなので「前」を撮り直せません/);
  });

  test("running の「（「前」はそのまま使えます）」は「後」の run にだけ付ける", async () => {
    const at = (kind: string) => render(runPage({ page: page({ run: { kind, env: "stg", shards: ["corp_stg"], state: "rejected", rejectReason: "running" }, summary: null }), results: [], approvals: [], sites: [site] }));
    assert.match(await at("release-after"), /終わってから押し直してください（「前」はそのまま使えます）/);
    const before = await at("release-before");
    assert.match(before, /終わってから押し直してください/);
    assert.doesNotMatch(before, /そのまま使えます/);
  });

  test("失敗した run にも、実行全体の確認不要の履歴を出す", async () => {
    const out = await render(runPage({ page: page({ run: { kind: "release-after", env: "stg", shards: ["corp_stg"], state: "failed", failReason: "error" }, summary: null }), results: [], approvals: [approval({ scope: "run", resultId: undefined, decision: "waive", comment: "C で修正済み" })], sites: [site] }));
    assert.match(out, /実行全体の確認不要/);
    assert.match(out, /C で修正済み/);
  });

  test("一覧の行に、確認できなかった理由と「前回から続いている違い」を出す", async () => {
    const out = await render(runPage({ page: page(), results: [row(ID.unconfirmed, { status: "unconfirmed", unconfirmedReason: "denied" }), row(ID.changed, { status: "changed", carriedFrom: "daily-20261130-1" })], approvals: [], sites: [site] }));
    assert.match(out, /アクセスを拒否されました（403）/);
    assert.match(out, /前回から続いている違い/);
  });

  test("撮影中と失敗の run には一覧を出さない", async () => {
    const active = await render(runPage({ page: page({ run: { state: "active" }, summary: null }), results: [row(ID.quiet)], approvals: [], sites: [site] }));
    assert.match(active, /撮影中です/);
    assert.doesNotMatch(active, /異常なし・撮影済み/);
    assert.match(await render(runPage({ page: page({ run: { state: "failed", failReason: "timeout" }, summary: null }), results: [], approvals: [], sites: [site] })), /時間内に終わりませんでした/);
  });

  test("撮影できなかった部分を、シャードの状態から決めた理由で出し、通信の一覧のダウンロードを出す", async () => {
    const p = page({
      run: { siteIds: ["corp", "biz"], shards: ["corp_prod", "biz_prod"], ingestShards: ["corp_prod", "biz_prod"] },
      summary: { failedShards: ["biz_prod"], perSite: {} },
      shards: { corp_prod: shardDoc({ requestLogPath: "public/runs/r/e/requests/corp_prod.ndjson" }), biz_prod: shardDoc({ status: "sitemap_failed", error: "fetch_failed", ingest: undefined }) },
    });
    const out = await render(runPage({ page: p, results: [], approvals: [], sites: [site, biz] }));
    assert.match(out, /業務システム（本番）：撮影の結果を取り込めませんでした/, "サイト名と環境で出し、ingestShards にあり ingest が無ければ取り込みの失敗");
    assert.doesNotMatch(out, /biz_prod/);
    assert.match(out, /href="\/files\/artifacts\/public\/runs\/r\/e\/requests\/corp_prod\.ndjson"/);
  });

  test("種類の呼び名は通知と同じ（リリース前チェック（デプロイ前）など）", async () => {
    const expected = {
      daily: "毎日の見守り",
      "release-before": "リリース前チェック（デプロイ前）",
      "release-after": "リリース前チェック（デプロイ後）",
      "update-before": "更新前後チェック（更新前）",
      "update-after": "更新前後チェック（更新後）",
    };
    assert.deepEqual(RUN_KIND_NAMES, expected);
    for (const [kind, name] of Object.entries(expected)) {
      const env = kind.startsWith("release") ? "stg" : "prod";
      const out = await render(runPage({ page: page({ run: { kind, env, shards: [`corp_${env}`] }, summary: null }), results: [], approvals: [], sites: [site] }));
      assert.ok(out.includes(`<h1>${name}</h1>`), kind);
    }
  });
});

describe("shardReasonText", () => {
  test("通知と同じ順で見分け、取り込みの失敗は ingest が無いか ingest_failed のときだけ、撮影ジョブの失敗は「撮影できませんでした」", () => {
    assert.equal(shardReasonText(undefined, true), "撮影の結果を取り込めませんでした", "取り込みに回して書かれずに落ちた");
    assert.equal(shardReasonText(shardViewSchema.parse({ status: "ok" }), true), "撮影の結果を取り込めませんでした");
    assert.equal(shardReasonText(shardViewSchema.parse({ status: "failed", ingest: "failed", error: "ingest_failed" }), true), "撮影の結果を取り込めませんでした");
    assert.equal(shardReasonText(shardViewSchema.parse({ status: "failed", ingest: "failed", error: "no_manifest" }), true), "撮影できませんでした", "撮影ジョブが manifest を書かずに落ちた");
    assert.equal(shardReasonText(shardViewSchema.parse({ status: "failed", ingest: "failed", error: "invalid_manifest" }), true), "撮影できませんでした");
    assert.equal(shardReasonText(undefined, false), "撮影できませんでした", "取り込みに回していない");
    assert.equal(shardReasonText(shardViewSchema.parse({ status: "busy" }), false), "別のチェックが実行中でした");
    assert.equal(shardReasonText(shardViewSchema.parse({ status: "lock_check_failed" }), false), "実行中のチェックの状態を確かめられませんでした");
    assert.equal(shardReasonText(shardViewSchema.parse({ status: "version_changed" }), false), "撮影の途中で版が変わりました");
    assert.equal(shardReasonText(shardViewSchema.parse({ status: "prereject", error: "bad_version" }), false), "STG の版を読めませんでした");
    assert.equal(shardReasonText(shardViewSchema.parse({ status: "sitemap_failed", error: "sitemap_shrunk" }), false), "見つからなくなるページが基準の画像の半分を超えました");
  });

  test("シャードの理由と確認できなかった理由の文言は、値の一覧を漏れなく覆う", () => {
    for (const e of SHARD_ERRORS) assert.ok(shardReasonText(shardViewSchema.parse({ status: "failed", error: e }), false).length > 0, e);
    assert.deepEqual(Object.keys(UNCONFIRMED_TEXT).sort(), [...UNCONFIRMED_REASONS].sort());
    assert.equal(Object.keys(REJECT_TEXT).length, 9);
  });
});

describe("siteStatus と topPage", () => {
  const counts = (pending: number, unconfirmed = 0, failedShards = false) => () => ({ pending, unconfirmed, failedShards });

  test("最新の集計済みの run の項目がすべて 0 のときだけ「異常なし」", async () => {
    const ok = siteStatus([runRow("d1")], counts(0));
    assert.equal(ok.kind, "summary");
    const out = await render(topPage({ sites: [site], statuses: [{ siteId: "corp", status: ok }], recent: [] }));
    assert.match(out, /会社 HP<\/strong>：<a href="\/runs\/d1">異常なし<\/a>/);
    const ng = await render(topPage({ sites: [site], statuses: [{ siteId: "corp", status: siteStatus([runRow("d1")], counts(2, 1, true)) }], recent: [] }));
    assert.match(ng, /確認待ち 2 件／確認できなかったページ 1 件／撮影できなかった部分があります/);
  });

  test("より新しい run が撮影中なら「撮影中」、失敗・拒否なら「直近のチェックが完了していません」を添える", async () => {
    const active = siteStatus([runRow("d2", { state: "active" }), runRow("d1")], counts(0));
    assert.deepEqual(active.kind === "summary" ? active.newer?.kind : undefined, "active");
    const failed = siteStatus([runRow("d2", { state: "failed" }), runRow("d1")], counts(0));
    const out = await render(topPage({ sites: [site], statuses: [{ siteId: "corp", status: failed }], recent: [] }));
    assert.match(out, /href="\/runs\/d2" class="badge warn">直近のチェックが完了していません/);
  });

  test("集計済みの run が無く最新が撮影中なら「撮影中」、毎日の見守りを読めなければ「状態を読めませんでした」", async () => {
    const out = await render(topPage({ sites: [site, biz], statuses: [
      { siteId: "corp", status: siteStatus([runRow("d1", { state: "active" })], counts(0)) },
      { siteId: "biz", status: undefined },
    ], recent: [] }));
    assert.match(out, /会社 HP<\/strong>：<a href="\/runs\/d1">撮影中<\/a>/);
    assert.match(out, /業務システム<\/strong>：<span class="warn">状態を読めませんでした/);
  });

  test("集計済みの run が無ければ最新の run が完了していないことを、run が無ければ「まだチェックがありません」を出す", async () => {
    const incomplete = siteStatus([runRow("d2", { state: "failed" }), runRow("d1", { state: "rejected" })], counts(0));
    assert.deepEqual(incomplete, { kind: "incomplete", latest: runRow("d2", { state: "failed" }) });
    assert.deepEqual(siteStatus([], counts(0)), { kind: "none" });
    assert.match(await render(topPage({ sites: [site], statuses: [{ siteId: "corp", status: { kind: "none" } }], recent: [] })), /まだチェックがありません/);
  });

  test("サイト設定を読めなければ、サイト名の代わりにサイト id を出す", async () => {
    const out = await render(topPage({ sites: undefined, statuses: [{ siteId: "corp", status: { kind: "none" } }], recent: [runRow("d1")] }));
    assert.match(out, /サイト設定を読めませんでした/);
    assert.match(out, /<strong>corp<\/strong>/);
  });
});

const view = (r: ReturnType<typeof row>, over: Readonly<{ summary?: Record<string, unknown>; approvals?: readonly ApprovalRow[]; now?: number; images?: Parameters<typeof resultPage>[0]["images"] }> = {}) =>
  render(resultPage({
    page: page({ summary: over.summary ?? {} }), id: r.id, result: r.result, images: over.images ?? {}, approvals: over.approvals ?? [], sites: [site], now: over.now ?? T1.toMillis(),
  }));

describe("resultPage", () => {
  const xss = "<img src=x onerror=alert(1)>";

  test("撮影から来た文字列はエスケープし、javascript: の URL はリンクにしない", async () => {
    const r = row(ID.changed, {
      status: "changed",
      url: "javascript:alert(1)",
      errors: { console: [xss, "javascript:alert(1)"], failedResources: [{ cause: "request_failed", method: "GET", url: "javascript:", resourceType: "image", errorText: xss }], pageError: xss },
      blockedRequests: [{ reason: "write", method: "POST", url: "https://www.example.com/<script>" }],
      ignoreCandidates: [{ selector: `div[title="${xss}"]`, region: { x: 0, y: 0, w: 1, h: 1 } }],
    });
    const out = await view(r);
    assert.doesNotMatch(out, /<img src=x/);
    assert.match(out, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.doesNotMatch(out, /href="javascript:/);
    assert.doesNotMatch(out, /<script>/);
  });

  test("リンクにするのは missing 以外の結果の http(s) の URL だけ", async () => {
    assert.match(await view(row(ID.changed, { status: "changed" })), /<a class="url" href="https:\/\/www\.example\.com\/" target="_blank" rel="noopener noreferrer">/);
    assert.doesNotMatch(await view(row(ID.missing, { status: "missing" })), /href="https:\/\/www\.example\.com\/"/);
  });

  test("前・後・違いの画像を中継の URL で出し、前と後があればスライダーを hidden で出す", async () => {
    const out = await view(row(ID.changed, { status: "changed" }), {
      images: { before: { bucket: "baselines", path: "corp/prod/anon/desktop/p/v1.png" }, after: { bucket: "artifacts", path: "public/runs/r/e/a b.png" }, diff: { bucket: "artifacts", path: "public/x/diff.png" } },
    });
    assert.match(out, /src="\/files\/baselines\/corp\/prod\/anon\/desktop\/p\/v1\.png"/);
    assert.match(out, /src="\/files\/artifacts\/public\/runs\/r\/e\/a%20b\.png"/);
    assert.match(out, /<div class="slider" data-slider hidden>/);
    assert.match(out, /<script src="\/static\/app\.js" defer><\/script>/);
  });

  test("画像の期限が分からないときは、期限切れにせず画像を出す", async () => {
    const out = await view(row(ID.changed, { status: "changed" }), { summary: { imagesExpireAt: {} }, images: { after: { bucket: "artifacts", path: "a.png" } } });
    assert.match(out, /src="\/files\/artifacts\/a\.png"/);
  });

  test("「前」の画像だけ期限を過ぎているときは、保存していないと言わずに保存期間が過ぎたことを出す", async () => {
    const r = row(ID.missing, { status: "missing" });
    const only = await render(resultPage({ page: page(), id: r.id, result: r.result, images: {}, beforeExpired: true, approvals: [], sites: [site], now: T1.toMillis() }));
    assert.match(only, /画像の保存期間が過ぎています/);
    assert.doesNotMatch(only, /保存していません/);
    const changed = row(ID.changed, { status: "changed" });
    const withAfter = await render(resultPage({ page: page(), id: changed.id, result: changed.result, images: { after: { bucket: "artifacts", path: "a.png" } }, beforeExpired: true, approvals: [], sites: [site], now: T1.toMillis() }));
    assert.match(withAfter, /「前」の画像は保存期間が過ぎています/);
  });

  test("画像をもともと持たない結果は、期限の後も「保存していません」と出す", async () => {
    const out = await view(row(ID.quiet), { now: LATER.toMillis() });
    assert.match(out, /このページの画像は保存していません/);
    assert.doesNotMatch(out, /保存期間が過ぎています/);
  });

  test("基準の画像（baselines）だけの結果は、run の期限の後も基準の画像を出す", async () => {
    const out = await view(row(ID.missing, { status: "missing" }), { now: LATER.toMillis(), images: { before: { bucket: "baselines", path: "corp/prod/anon/desktop/k/v2.png" } } });
    assert.match(out, /src="\/files\/baselines\/corp\/prod\/anon\/desktop\/k\/v2\.png"/);
    assert.doesNotMatch(out, /保存期間が過ぎています/);
  });

  test("保存した画像のパスが弾かれたとき、期限の前は「表示できません」、後は「保存期間が過ぎています」", async () => {
    const images = { after: { bucket: "artifacts" as const, path: "a/../b.png" } };
    assert.match(await view(row(ID.changed, { status: "changed" }), { images, now: LATER.toMillis() - 1 }), /画像を表示できません/);
    assert.match(await view(row(ID.changed, { status: "changed" }), { images, now: LATER.toMillis() }), /画像の保存期間が過ぎています/);
  });

  test("画像の期限ちょうどから「画像の保存期間が過ぎています」を出し、画像を出さない", async () => {
    const images = { after: { bucket: "artifacts" as const, path: "a.png" } };
    const before = await view(row(ID.changed, { status: "changed" }), { images, now: LATER.toMillis() - 1 });
    assert.match(before, /src="\/files\/artifacts\/a\.png"/);
    const at = await view(row(ID.changed, { status: "changed" }), { images, now: LATER.toMillis() });
    assert.match(at, /画像の保存期間が過ぎています/);
    assert.doesNotMatch(at, /\/files\//);
  });

  test("class も id も無い、または撮影ジョブが作らない形の ignore の候補には、広い範囲を隠すおそれの警告を出す", async () => {
    assert.equal(isBroadSelector("main > div:nth-of-type(2)"), true);
    assert.equal(isBroadSelector("div.ad"), false);
    assert.equal(isBroadSelector("#hero"), false);
    assert.equal(isBroadSelector("main > div.a:nth-of-type(2)"), false);
    for (const s of ["div:not(.x)", ":is(main, .a)", ".a, main", "div.x *", "[id=x]", "body .x", "a.b ~ c.d", "html.js", "body.home", "BODY.home > main"]) assert.equal(isBroadSelector(s), true, s);
    // 撮影ジョブは class・id を CSS.escape で逃がす（Tailwind の md:flex、数字で始まる id など）。正しい候補なので警告しない
    for (const s of ["div.md\\:flex", "#\\31 23", "div.w-\\[10px\\] > p", "section.\\32 xl"]) assert.equal(isBroadSelector(s), false, s);
    const out = await view(row(ID.changed, { status: "changed", ignoreCandidates: [{ selector: "main", region: { x: 1, y: 2, w: 3, h: 4 } }] }));
    assert.match(out, /元にした違いの領域：x 1・y 2・幅 3・高さ 4/);
    assert.match(out, /class も id も無いか、撮影ジョブが作らない形のセレクタです/);
  });

  test("一覧が上限で切られていれば、残りの件数と全件数を、件数が分からなければ省略したことを出す", async () => {
    const out = await view(row(ID.changed, { errors: { console: ["a"], failedResources: [] }, consoleTotal: 120, truncated: { console: true } }));
    assert.match(out, /ほか 119 件（全 120 件）/);
    const unknown = await view(row(ID.changed, { errors: { console: ["a"], failedResources: [] }, consoleTotal: 1, truncated: { console: true } }));
    assert.match(unknown, /ほかにもあります（上限で省略）/);
    assert.doesNotMatch(unknown, /ほか 0 件/);
  });

  test("ある画像の分だけ切り替えを出し、最初にある画像を選んでおく。画像が 1 枚も無ければ保存していないことを出す", async () => {
    const out = await view(row(ID.news, { status: "new" }), { images: { after: { bucket: "artifacts", path: "a.png" } } });
    assert.match(out, /<input type="radio" name="view" id="v-after" checked>/);
    assert.doesNotMatch(out, /id="v-before"|id="v-diff"/);
    assert.match(await view(row(ID.quiet)), /このページの画像は保存していません/);
    assert.match(await view(row(ID.quiet), { images: { after: { bucket: "artifacts", path: "a/../b.png" } } }), /画像を表示できません/);
  });

  test("「前」の run の画像（撮影済み・確認できなかった）は「後」でなく「撮影した画像」と出す", async () => {
    for (const over of [{ status: "captured" }, { status: "unconfirmed", unconfirmedReason: "unstable" }]) {
      const r = row(ID.captured, over);
      const out = await render(resultPage({ page: page({ run: { kind: "release-before", env: "stg", shards: ["corp_stg"] } }), id: r.id, result: r.result, images: { after: { bucket: "artifacts", path: "a.png" } }, approvals: [], sites: [site], now: T1.toMillis() }));
      assert.match(out, /<label for="v-after">撮影した画像<\/label>/, over.status);
      assert.doesNotMatch(out, />後</, over.status);
    }
    assert.match(await view(row(ID.changed, { status: "changed" }), { images: { after: { bucket: "artifacts", path: "a.png" } } }), /<label for="v-after">後<\/label>/);
  });

  test("撮影時のエラーが無ければ「ありません」と出す", async () => {
    assert.match(await view(row(ID.quiet)), /<h2>撮影時のエラー<\/h2><p>ありません<\/p>/);
  });

  test("注意ありの止めた通信は、書き込みと WebSocket を見分けて出す", async () => {
    const out = await view(row(ID.quiet, { healthIssues: [{ cause: "blocked", reason: "websocket", method: "GET", url: "wss://chat.example.com/" }, { cause: "blocked", reason: "write", method: "POST", url: "https://www.example.com/api" }], healthIssuesTotal: 2 }));
    assert.match(out, /止めた通信（WebSocket） GET/);
    assert.match(out, /止めた通信（書き込み） POST/);
  });

  test("属性の中の値もエスケープする（URL に \" を含めても属性を閉じさせない）", async () => {
    const out = await view(row(ID.changed, { status: "changed", url: 'https://www.example.com/a"onmouseover="alert(1)' }));
    assert.doesNotMatch(out, /"onmouseover="/);
    assert.match(out, /href="https:\/\/www\.example\.com\/a&quot;onmouseover=&quot;alert\(1\)"/);
  });

  test("環境・画面幅・止めた通信の理由は日本語で出す", async () => {
    const out = await view(row(ID.changed, { viewport: "mobile", blockedRequests: [{ reason: "tracker", method: "GET", url: "https://t.example.com/" }], blockedRequestsTotal: 1 }));
    assert.match(out, /本番・ログインなし・スマホ/);
    assert.match(out, /解析・広告 GET/);
  });

  describe("判断の記録", () => {
    const needs = { needsDecision: { visual: [ID.changed], health: [], unconfirmed: [] } };

    test("needsDecision に入っている scope だけを、新しい順の履歴で出し、無ければ「まだ判断されていません」", async () => {
      const r = row(ID.changed, { status: "changed" });
      assert.match(await view(r, { summary: needs }), /見た目の判断<\/h3><p>まだ判断されていません/);
      assert.doesNotMatch(await view(r, { summary: needs }), /注意ありの判断/);
      const rows = [approval({ auditId: "a2", resultId: ID.changed, decision: "reject", at: T1 }), approval({ auditId: "a1", resultId: ID.changed, at: T0 })];
      const out = await view(r, { summary: needs, approvals: rows });
      assert.ok(out.indexOf("差し戻し") < out.indexOf("<strong>承認"), "新しい順");
    });

    test("種類を読めない判断は「判断（種類を読めません）」、メールが空なら「—」と出し、baselineVersionTo があれば基準の更新を添える", async () => {
      const out = await view(row(ID.changed, { status: "changed" }), { summary: needs, approvals: [approval({ resultId: ID.changed, decision: undefined, userEmail: "", baselineVersionTo: 4 })] });
      assert.match(out, /<strong>判断（種類を読めません）<\/strong> <span class="note">—・/);
      assert.match(out, /基準の画像を更新しました（版 4）/);
    });

    test("コメントはエスケープし、改行を保つ（white-space: pre-wrap）", async () => {
      const out = await view(row(ID.changed), { summary: needs, approvals: [approval({ resultId: ID.changed, comment: "1 行目\n<script>alert(1)</script>" })] });
      assert.match(out, /<p class="comment">1 行目\n&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/p>/);
    });

    test("承認の行に、基準の画像への効果（更新・外した・更新しない理由）を添える", async () => {
      const a = (over: Record<string, unknown>) => approval({ resultId: ID.changed, ...over });
      assert.match(await view(row(ID.changed, { status: "changed" }), { summary: needs, approvals: [a({ baselineVersionFrom: 1, baselineVersionTo: 2 })] }), /基準の画像を更新しました（版 2）/);
      const missingNeeds = { needsDecision: { visual: [ID.missing], health: [], unconfirmed: [] } };
      assert.match(await view(row(ID.missing, { status: "missing" }), { summary: missingNeeds, approvals: [approval({ resultId: ID.missing, baselineVersionTo: 3 })] }), /基準の画像から外しました/);
      assert.match(await view(row(ID.changed), { summary: needs, approvals: [a({ baselineKept: "before_mismatch" })] }), /更新前の時点で基準の画像と違っていたため、基準は更新しません/);
      assert.match(await view(row(ID.changed), { summary: needs, approvals: [a({ baselineKept: "advanced" })] }), /「前」を撮った後に基準の画像が更新されていたため、基準は更新しません/);
      for (const kept of ["exists", "missing_after", "something_new", "constructor", "toString"]) {
        assert.doesNotMatch(await view(row(ID.changed), { summary: needs, approvals: [a({ baselineKept: kept })] }), /基準の画像を|基準は更新しません/, kept);
      }
    });
  });
});

test("src は hono/html から html だけを import し、エスケープを外す書き方（raw、isEscaped、動的な import）を使わない", async () => {
  const dir = new URL("../src/", import.meta.url);
  for (const name of await readdir(dir)) {
    const source = await readFile(new URL(name, dir), "utf8");
    const fromHonoHtml = source.match(/\bfrom\s*["']hono\/(?:html|utils\/html)["']/g) ?? [];
    const allowed = source.match(/^import \{ html \} from "hono\/html";$/gm) ?? [];
    assert.equal(fromHonoHtml.length, allowed.length, `${name}: hono/html から html 以外を import している`);
    assert.doesNotMatch(source, /\braw\s*\(|isEscaped|import\(\s*["'`]hono/, name);
  }
});

test("区切りが空・.・.. のパスの画像とダウンロードは出さない", async () => {
  const out = await view(row(ID.changed, { status: "changed" }), { images: { after: { bucket: "artifacts", path: "public/../x.png" }, diff: { bucket: "artifacts", path: "public//x.png" } } });
  assert.doesNotMatch(out, /\/files\//);
});
