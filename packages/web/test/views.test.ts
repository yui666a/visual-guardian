import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import { Result } from "@praha/byethrow";
import { latestDecisions } from "@vg/shared/approvals";
import { parseSite } from "@vg/shared/config";
import { RUN_KIND_NAMES, SHARD_ERRORS, UNCONFIRMED_REASONS } from "@vg/shared/models";
import {
  approvalViewSchema, resultViewSchema, runViewSchema, shardViewSchema, summaryViewSchema,
  type ApprovalRow, type ResultView, type RunPage, type RunRow,
} from "../src/data.ts";
import {
  afterDecision, isBroadSelector, NOTICE_TEXT, pendingFor, REJECT_TEXT, resultPage, runPage, sections, shardReasonText, siteCounts, siteStatus, topPage, UNCONFIRMED_TEXT,
} from "../src/views.ts";
import { APP_CSS, APP_JS } from "../src/static.ts";
import { approvalDoc, biz, counts as resultCounts, LATER, resultDoc, rid, runDoc, shardDoc, site, siteInput, summaryDoc, T0, T1, unlabeledCells, primaryButtons } from "./fixtures.ts";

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
    const out = await render(runPage({ now: T1.toMillis(), page: page({ summary: { needsDecision: { visual: [], health: [ID.quietAttention], unconfirmed: [] } } }), results: rows, approvals: [], sites: [site] }));
    assert.match(out, /<h3>注意あり（1 件）<\/h3>/);
    assert.match(out, /<details><summary>異常なし・撮影済み（1 件）<\/summary>/);
  });

  test("確認待ちは、そのサイトの visual と health の重複を除いた数", () => {
    assert.equal(pendingFor("corp", { visual: [ID.changed, rid("biz")], health: [ID.changed, ID.quietAttention] }, new Map()), 2);
  });

  test("集計に数えないシャードのサイトには、確認待ちの件数の代わりに確認していないことを出す", async () => {
    const out = await render(runPage({
      now: T1.toMillis(),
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
      const other = await render(runPage({ now: T1.toMillis(), page: page({ run: { siteIds: ["corp", "biz"], shards: ["corp_prod", "biz_prod"], ingestShards: ["corp_prod"] }, shards }), results: [], approvals: [], sites: [site, biz] }));
      assert.match(other.slice(other.indexOf("<h2>業務システム</h2>")), /撮影できなかったため確認していません/, JSON.stringify(shards));
    }
  });

  test("afterDeployment のあるサイトごとに「<サイト名>：リリース（SHA）の後の最初のチェック」を出す", async () => {
    const sha = "a".repeat(40);
    const out = await render(runPage({ now: T1.toMillis(), page: page({ run: { siteIds: ["corp", "biz"], afterDeployment: { biz: sha } } }), results: [], approvals: [], sites: [site, biz] }));
    assert.match(out, new RegExp(`業務システム：リリース（${sha}）の後の最初のチェック`));
    assert.doesNotMatch(out, /会社 HP：リリース/);
  });

  test("拒否された run には理由の文言と次の操作、no_valid_before には満たさなかった条件と条件ごとの案内を出す", async () => {
    const out = await render(runPage({ now: T1.toMillis(), page: page({ run: { state: "rejected", rejectReason: "no_valid_before", failedCondition: "same_version" }, summary: null }), results: [], approvals: [], sites: [site] }));
    assert.match(out, /組にできる「前」がありません/);
    assert.match(out, /満たさなかった条件：「前」を撮ったときに STG に今回の版が既に入っていた/);
    assert.match(out, /同じ「前」で正しい SHA を入れて押し直してください。入力が正しければ、STG を前の版に戻して「デプロイ前を撮る」から行ってください/);
    const unknown = await render(runPage({ now: T1.toMillis(), page: page({ run: { state: "rejected", rejectReason: "no_valid_before", failedCondition: "brand_new" }, summary: null }), results: [], approvals: [], sites: [site] }));
    assert.match(unknown, /満たさなかった条件：brand_new/);
    assert.match(unknown, /条件に応じて「前」を撮り直してください/);
  });

  test("version_mismatch には STG が返した版を、no_valid_before には「前」の版と入力した SHA を出す", async () => {
    const mismatch = (observed: string) => render(runPage({ now: T1.toMillis(), page: page({ run: { kind: "release-after", env: "stg", shards: ["corp_stg"], state: "rejected", rejectReason: "version_mismatch" }, summary: null }), results: [], approvals: [], sites: [site], versions: { observed } }));
    assert.match(await mismatch("b".repeat(40)), new RegExp(`STG が返した版：<code>${"b".repeat(40)}</code>`));
    assert.match(await mismatch("unreadable"), /STG が返した版：<code>読めない値<\/code>/);
    const noRecord = await render(runPage({ now: T1.toMillis(), page: page({ run: { kind: "release-after", env: "stg", shards: ["corp_stg"], state: "rejected", rejectReason: "version_mismatch" }, summary: null }), results: [], approvals: [], sites: [site] }));
    assert.match(noRecord, /STG が返した版：<code>読めない値<\/code>/, "取り込みの前に拒否されて記録が無いときも出す");
    const noBefore = await render(runPage({
      now: T1.toMillis(),
      page: page({ run: { kind: "release-after", env: "stg", shards: ["corp_stg"], state: "rejected", rejectReason: "no_valid_before", failedCondition: "same_version", releaseId: "c".repeat(40) }, summary: null }),
      results: [], approvals: [], sites: [site], versions: { before: "c".repeat(40) },
    }));
    assert.match(noBefore, new RegExp(`「前」の版：<code>${"c".repeat(40)}</code>／入力した SHA：<code>${"c".repeat(40)}</code>`));
  });

  test("組にできる「前」が無い拒否の次にすることは、「後」の種類と満たさなかった条件で分ける（計画 3.1）", async () => {
    const next = async (kind: string, env: string, failedCondition: string) => {
      const out = await render(runPage({ now: T1.toMillis(), page: page({ run: { kind, env, shards: [`corp_${env}`], state: "rejected", rejectReason: "no_valid_before", failedCondition }, summary: null }), results: [], approvals: [], sites: [site] }));
      return /次にすること：([^<]+)</.exec(out)?.[1];
    };
    for (const c of ["failed_shards", "before_failed", "config_mismatch"]) {
      assert.equal(await next("update-after", "prod", c), "更新の前なら「更新前を撮る」から撮り直してください。更新済みなら、今から「前」を撮っても比べられません。次の毎日の見守りで確認されます", c);
      assert.equal(await next("update-after", "stg", c), "更新の前なら「更新前を撮る」から撮り直してください。更新済みなら、「前」を撮り直せません", c);
    }
    for (const c of ["expired", "failed_shards", "before_failed", "config_mismatch", "digest_mismatch"]) {
      assert.equal(await next("release-after", "stg", c), "STG を前の版に戻して「デプロイ前を撮る」から行ってください", c);
    }
    assert.equal(await next("update-after", "prod", "brand_new"), "更新の前なら「更新前を撮る」から撮り直してください。更新済みなら、今から「前」を撮っても比べられません。次の毎日の見守りで確認されます");
    const noCondition = await render(runPage({ now: T1.toMillis(), page: page({ run: { kind: "update-after", env: "stg", shards: ["corp_stg"], state: "rejected", rejectReason: "no_valid_before" }, summary: null }), results: [], approvals: [], sites: [site] }));
    assert.match(noCondition, /次にすること：更新の前なら「更新前を撮る」から撮り直してください。更新済みなら、「前」を撮り直せません/);
    for (const kind of ["update-after", "release-after"]) {
      assert.equal(await next(kind, "stg", "not_finished"), "「前」の撮影が終わるのを待ってから、同じ「前」を選んで押し直してください", kind);
      for (const c of ["not_found", "site_env_mismatch", "kind_mismatch"]) assert.equal(await next(kind, "stg", c), "組にする「前」を選び直してください", `${kind} ${c}`);
    }
  });

  test("更新前後チェックの「後」で「前」が期限切れなら、「前」を撮り直せないことを環境ごとに案内する", async () => {
    const at = async (env: string) => render(runPage({ now: T1.toMillis(), page: page({ run: { kind: "update-after", env, shards: [`corp_${env}`], state: "rejected", rejectReason: "no_valid_before", failedCondition: "expired" }, summary: null }), results: [], approvals: [], sites: [site] }));
    assert.match(await at("prod"), /WP は更新済みなので、今から「前」を撮っても比べられません。次の毎日の見守りで確認されます/);
    assert.match(await at("stg"), /更新済みなので「前」を撮り直せません/);
  });

  test("running の「（「前」はそのまま使えます）」は「後」の run にだけ付ける", async () => {
    const at = (kind: string) => render(runPage({ now: T1.toMillis(), page: page({ run: { kind, env: "stg", shards: ["corp_stg"], state: "rejected", rejectReason: "running" }, summary: null }), results: [], approvals: [], sites: [site] }));
    assert.match(await at("release-after"), /終わってから押し直してください（「前」はそのまま使えます）/);
    const before = await at("release-before");
    assert.match(before, /終わってから押し直してください/);
    assert.doesNotMatch(before, /そのまま使えます/);
  });

  test("失敗した run にも、実行全体の確認不要の履歴を出す", async () => {
    const out = await render(runPage({ now: T1.toMillis(), page: page({ run: { kind: "release-after", env: "stg", shards: ["corp_stg"], state: "failed", failReason: "error" }, summary: null }), results: [], approvals: [approval({ scope: "run", resultId: undefined, decision: "waive", comment: "C で修正済み" })], sites: [site] }));
    assert.match(out, /実行全体の確認不要/);
    assert.match(out, /C で修正済み/);
  });

  test("一覧の行に、確認できなかった理由と「前回から続いている違い」を出す", async () => {
    const out = await render(runPage({ now: T1.toMillis(), page: page(), results: [row(ID.unconfirmed, { status: "unconfirmed", unconfirmedReason: "denied" }), row(ID.changed, { status: "changed", carriedFrom: "daily-20261130-1" })], approvals: [], sites: [site] }));
    assert.match(out, /アクセスを拒否されました（403）/);
    assert.match(out, /前回から続いている違い/);
  });

  test("撮影中と失敗の run には一覧を出さない", async () => {
    const active = await render(runPage({ now: T1.toMillis(), page: page({ run: { state: "active" }, summary: null }), results: [row(ID.quiet)], approvals: [], sites: [site] }));
    assert.match(active, /撮影中です/);
    assert.doesNotMatch(active, /異常なし・撮影済み/);
    assert.match(await render(runPage({ now: T1.toMillis(), page: page({ run: { state: "failed", failReason: "timeout" }, summary: null }), results: [], approvals: [], sites: [site] })), /時間内に終わりませんでした/);
  });

  test("撮影できなかった部分を、シャードの状態から決めた理由で出し、通信の一覧のダウンロードを出す", async () => {
    const p = page({
      run: { siteIds: ["corp", "biz"], shards: ["corp_prod", "biz_prod"], ingestShards: ["corp_prod", "biz_prod"] },
      summary: { failedShards: ["biz_prod"], perSite: {} },
      shards: { corp_prod: shardDoc({ requestLogPath: "public/runs/r/e/requests/corp_prod.ndjson" }), biz_prod: shardDoc({ status: "sitemap_failed", error: "fetch_failed", ingest: undefined }) },
    });
    const out = await render(runPage({ now: T1.toMillis(), page: p, results: [], approvals: [], sites: [site, biz] }));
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
      const out = await render(runPage({ now: T1.toMillis(), page: page({ run: { kind, env, shards: [`corp_${env}`] }, summary: null }), results: [], approvals: [], sites: [site] }));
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

describe("色と余白", () => {
  const root = APP_CSS.slice(APP_CSS.indexOf(":root {"), APP_CSS.indexOf("}", APP_CSS.indexOf(":root {")));
  const colors = new Map([...root.matchAll(/--([a-z-]+): (#[0-9a-f]{6})/g)].map((m) => [m[1]!, m[2]!]));
  const luminance = (name: string): number => {
    const hex = colors.get(name) ?? assert.fail(name);
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const ratio = (a: string, b: string): number => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };

  test("文字と地の組は 4.5:1 以上（WCAG 2.2 の 1.4.3）", () => {
    const pairs: readonly (readonly [string, readonly string[]])[] = [
      ["ink", ["page", "surface", "ok-soft", "warn-soft", "danger-soft", "quiet-soft"]],
      ["muted", ["page", "surface", "quiet-soft", "ok-soft", "warn-soft", "danger-soft"]],
      ["accent", ["page", "surface", "ok-soft", "warn-soft", "danger-soft"]],
      ["accent-strong", ["page", "surface", "accent-soft"]],
      ["ok", ["ok-soft", "surface"]],
      ["warn", ["warn-soft", "surface", "page"]],
      ["danger", ["danger-soft", "surface", "page"]],
      ["surface", ["accent", "accent-strong", "danger", "danger-strong"]],
    ];
    for (const [text, grounds] of pairs) for (const ground of grounds) assert.ok(ratio(text, ground) >= 4.5, `${text} と ${ground}: ${ratio(text, ground).toFixed(2)}`);
  });

  test("部品の枠・塗り・フォーカスの輪と地の組は 3:1 以上（1.4.11）", () => {
    for (const part of ["control", "accent", "danger", "ink"]) for (const ground of ["page", "surface"]) assert.ok(ratio(part, ground) >= 3, `${part} と ${ground}: ${ratio(part, ground).toFixed(2)}`);
  });

  test("色の値は :root の外に書かない", () => {
    assert.doesNotMatch(APP_CSS.replace(root, ""), /#[0-9a-f]{3,8}\b|\b(?:rgb|hsl|oklch)a?\(/i);
  });
});

describe("siteStatus と topPage", () => {
  const counts = (pending: number, unconfirmed = 0, failedShards = false) => () => ({ pending, attention: 0, notice: 0, unconfirmed, waived: 0, failedShards });

  test("最新の集計済みの run の項目がすべて 0 のときだけ「異常なし」", async () => {
    const ok = siteStatus([runRow("d1")], counts(0));
    assert.equal(ok.kind, "summary");
    const out = await render(topPage({ sites: [site], statuses: [{ siteId: "corp", status: ok }], recent: [] }));
    assert.match(out, /会社 HP<\/strong> <a href="\/runs\/d1">異常なし<\/a>/);
    for (const [state, badge] of [["paused", "停止中"], ["onboarding", "準備中（毎朝は撮りません）"]] as const) {
      const stopped = await render(topPage({ sites: [{ ...site, state }], statuses: [{ siteId: "corp", status: ok }], recent: [] }));
      assert.ok(stopped.includes(`<span class="badge warn">${badge}</span>`), state);
    }
    assert.doesNotMatch(out, /class="badge/);
    const ng = await render(topPage({ sites: [site], statuses: [{ siteId: "corp", status: siteStatus([runRow("d1")], counts(2, 1, true)) }], recent: [] }));
    assert.match(ng, /確認待ち 2 件／確認できなかったページ 1 件／撮影できなかった部分があります/);
  });

  test("より新しい run が撮影中なら「撮影中」、失敗・拒否なら「直近のチェックが完了していません」を添える", async () => {
    const active = siteStatus([runRow("d2", { state: "active" }), runRow("d1")], counts(0));
    assert.deepEqual(active.kind === "summary" ? active.newer?.kind : undefined, "active");
    const failed = siteStatus([runRow("d2", { state: "failed" }), runRow("d1")], counts(0));
    const out = await render(topPage({ sites: [site], statuses: [{ siteId: "corp", status: failed }], recent: [] }));
    assert.match(out, /href="\/runs\/d2">直近のチェックが完了していません/);
  });

  test("集計済みの run が無く最新が撮影中なら「撮影中」、毎日の見守りを読めなければ「状態を読めませんでした」", async () => {
    const out = await render(topPage({ sites: [site, biz], statuses: [
      { siteId: "corp", status: siteStatus([runRow("d1", { state: "active" })], counts(0)) },
      { siteId: "biz", status: undefined },
    ], recent: [] }));
    assert.match(out, /会社 HP<\/strong> <a href="\/runs\/d1">撮影中<\/a>/);
    assert.match(out, /業務システム<\/strong> <span class="warn">状態を読めませんでした/);
  });

  test("集計済みの run が無ければ最新の run が完了していないことを、run が無ければ「まだチェックがありません」を出す", async () => {
    const incomplete = siteStatus([runRow("d2", { state: "failed" }), runRow("d1", { state: "rejected" })], counts(0));
    assert.deepEqual(incomplete, { kind: "incomplete", latest: runRow("d2", { state: "failed" }) });
    assert.deepEqual(siteStatus([], counts(0)), { kind: "none" });
    assert.match(await render(topPage({ sites: [site], statuses: [{ siteId: "corp", status: { kind: "none" } }], recent: [] })), /まだチェックがありません/);
  });

  const NEEDS = "確認が要るサイト";
  /** 1 サイトだけのトップで、そのサイトが「確認が要るサイト」に入るか */
  const needs = async (status: Parameters<typeof topPage>[0]["statuses"][number]["status"], state: "active" | "paused" | "onboarding" = "active") => {
    const out = await render(topPage({ sites: [{ ...site, state }], statuses: [{ siteId: "corp", status }], recent: [] }));
    return out.includes(`<h2>${NEEDS}（1）</h2>`);
  };

  test("確認待ち・確認不要にしていないページ・撮影の失敗・終わらなかったチェック・読めない状態のサイトを「確認が要るサイト」に出す", async () => {
    const none = { pending: 0, attention: 0, notice: 0, unconfirmed: 0, waived: 0, failedShards: false };
    const done = (over: Partial<typeof none>) => siteStatus([runRow("d1")], () => ({ ...none, ...over }));
    const cases: readonly (readonly [string, Parameters<typeof needs>[0], boolean])[] = [
      ["異常なし", done({}), false],
      ["確認待ち", done({ pending: 1 }), true],
      ["確認できなかった", done({ unconfirmed: 1 }), true],
      ["一部だけ確認不要", done({ unconfirmed: 2, waived: 1 }), true],
      ["全て確認不要", done({ unconfirmed: 2, waived: 2 }), false],
      ["撮影できなかった部分", done({ failedShards: true }), true],
      ["直近が失敗", siteStatus([runRow("d2", { state: "failed" }), runRow("d1")], () => none), true],
      ["直近が拒否", siteStatus([runRow("d2", { state: "rejected" }), runRow("d1")], () => none), true],
      ["集計が無く失敗", siteStatus([runRow("d1", { state: "failed" })], () => none), true],
      ["撮影中で前は異常なし", siteStatus([runRow("d2", { state: "active" }), runRow("d1")], () => none), false],
      ["撮影中で前に確認待ち", siteStatus([runRow("d2", { state: "active" }), runRow("d1")], () => ({ ...none, pending: 1 })), true],
      ["失敗の後の撮影中", siteStatus([runRow("d3", { state: "active" }), runRow("d2", { state: "failed" }), runRow("d1")], () => none), false],
      ["失敗の後の撮影中で、その前に確認待ち", siteStatus([runRow("d3", { state: "active" }), runRow("d2", { state: "failed" }), runRow("d1")], () => ({ ...none, pending: 1 })), true],
      ["集計が無く撮影中", siteStatus([runRow("d1", { state: "active" })], () => none), false],
      ["チェックなし", { kind: "none" }, false],
      ["読めない", undefined, true],
    ];
    for (const [name, status, expected] of cases) assert.equal(await needs(status), expected, name);
    assert.equal(await needs(done({ pending: 1, failedShards: true }), "paused"), false, "停止中は数えない");
    assert.equal(await needs(done({ pending: 1 }), "onboarding"), true, "準備中は、最初の撮影の結果を確かめてもらうので数える");
    assert.equal(await needs(undefined, "paused"), true, "停止中でも読めない状態は数える");
    const stgOnly = Result.unwrap(parseSite({ ...siteInput, environments: { stg: { baseUrl: "https://stg.example.com" } } }));
    const old = await render(topPage({ sites: [stgOnly], statuses: [{ siteId: "corp", status: done({ failedShards: true }) }], recent: [] }));
    assert.doesNotMatch(old, /確認が要るサイト（1）/, "本番を外したサイトの古い結果は数えない");
    assert.match(old, /会社 HP<\/strong> <span class="badge">本番なし<\/span>/);
  });

  test("確認が要るサイトを先に、ほかのサイトを後に、それぞれ設定の順で出す", async () => {
    const status = (n: number) => siteStatus([runRow("d1")], counts(n));
    const out = await render(topPage({ sites: [site, biz], statuses: [{ siteId: "corp", status: status(0) }, { siteId: "biz", status: status(1) }], recent: [] }));
    assert.match(out, /確認が要るサイト（1）[\s\S]*業務システム<\/strong>[\s\S]*そのほかのサイト（1）[\s\S]*会社 HP<\/strong>[\s\S]*サイトを足す・直す/, "毎日は使わない「サイトを足す・直す」は、状態の後に出す");
  });

  test("確認が要るサイトが無ければ、見守りの結果があるときだけそう出す。サイトが無ければ何も出さない", async () => {
    const NONE = /最新の毎日の見守りで、確認が要るサイトはありません/;
    const top = (statuses: Parameters<typeof topPage>[0]["statuses"]) => render(topPage({ sites: [site], statuses, recent: [] }));
    assert.match(await top([{ siteId: "corp", status: siteStatus([runRow("d1")], counts(0)) }]), NONE);
    const first = await top([{ siteId: "corp", status: { kind: "none" } }]);
    assert.doesNotMatch(first, NONE);
    assert.match(first, /毎日の見守りの結果は、まだありません/);
    const empty = await top([]);
    assert.match(empty, /サイトはまだありません/);
    assert.doesNotMatch(empty, /見守りの結果/);
    assert.doesNotMatch(await top([{ siteId: "corp", status: siteStatus([runRow("d1")], counts(0)) }]), /class="box ok"/, "見守りが止まっても古い結果が残るので、済んだことを示す枠にしない");
  });

  test("集計済みの結果がまだ無い撮影中のサイトがあれば、確認が要るサイトが無いとは言い切らない", async () => {
    const shooting = { siteId: "biz", status: siteStatus([runRow("d2", { state: "active" }), runRow("d1", { state: "failed" })], counts(0)) };
    const top = (statuses: Parameters<typeof topPage>[0]["statuses"]) => render(topPage({ sites: [site, biz], statuses, recent: [] }));
    const quiet = { siteId: "corp", status: siteStatus([runRow("d1")], counts(0)) };
    assert.match(await top([quiet, shooting]), /最新の毎日の見守りで、確認が要るサイトはありません（結果がまだ出ていない、撮影中のサイトを除く）/);
    assert.match(await top([quiet, { siteId: "biz", status: siteStatus([runRow("d2", { state: "active" }), runRow("d1")], counts(0)) }]), /確認が要るサイトはありません<\/p>/, "前の結果がある撮影中のサイトは、その結果で決める");
    const only = await top([shooting]);
    assert.match(only, /毎日の見守りの撮影中です。結果はまだ出ていません/);
    assert.doesNotMatch(only, /結果は、まだありません/, "前の結果が無いとは限らない");
  });

  test("停止中のサイトを数えないという注記は、サイト設定を読めて、そのとおりに分けたときだけ出す", async () => {
    const statuses = [{ siteId: "corp", status: siteStatus([runRow("d1")], counts(1)) }];
    assert.match(await render(topPage({ sites: [site], statuses, recent: [] })), /停止中のサイトと本番の無いサイトは、状態を読めないときを除いて「確認が要る」に数えません/);
    const quiet = [{ siteId: "corp", status: siteStatus([runRow("d1")], counts(0)) }];
    assert.doesNotMatch(await render(topPage({ sites: undefined, statuses: quiet, recent: [] })), /確認が要るサイトはありません/, "最近の実行に出たサイトしか分からないので、無いと言い切らない");
    const unreadable = await render(topPage({ sites: undefined, statuses, recent: [] }));
    assert.doesNotMatch(unreadable, /停止中のサイト/);
    assert.doesNotMatch(await render(topPage({ sites: undefined, statuses: [], recent: [] })), /サイトはまだありません/, "読めないだけで、無いとは言わない");
  });

  test("件数は、判断の済んだ結果と別のサイトの結果を数えず、注意ありと確認不要の内数を出す", async () => {
    const other = rid("corp", "c000000000000008");
    const summary = summaryViewSchema.parse(summaryDoc({
      perSite: { corp: resultCounts({ unconfirmed: 2 }), biz: resultCounts({ unconfirmed: 1 }) },
      needsDecision: { visual: [ID.changed, ID.news], health: [ID.changed, ID.quiet, other, rid("biz")], unconfirmed: [ID.unconfirmed, ID.missing, rid("biz")] },
    }));
    const latest = latestDecisions([
      approval({ auditId: "a1", resultId: ID.news }),
      approval({ auditId: "a2", resultId: other, scope: "health", decision: "waive" }),
      approval({ auditId: "a3", resultId: ID.unconfirmed, scope: "unconfirmed", decision: "waive" }),
      approval({ auditId: "a4", resultId: rid("biz"), scope: "unconfirmed", decision: "waive" }),
    ]);
    const got = siteCounts("corp", "daily", summary, latest);
    assert.deepEqual(got, { pending: 1, attention: 0, notice: 2, unconfirmed: 2, waived: 1, failedShards: false });
    const out = await render(topPage({ sites: [site], statuses: [{ siteId: "corp", status: siteStatus([runRow("d1")], () => got) }], recent: [] }));
    assert.match(out, />確認待ち 1 件／確認できなかったページ 2 件（うち確認不要 1 件）／注意あり 2 件<\/a>/);
    assert.deepEqual(siteCounts("corp", "release-after", summary, latest), { pending: 2, attention: 2, notice: 0, unconfirmed: 2, waived: 1, failedShards: false }, "毎日の見守りのほかは、注意ありも確認待ちに数える");
  });

  test("毎日の見守りの変化を全て承認すると、注意ありが残っていても「確認が要るサイト」から外れ、注意ありの件数は出る", async () => {
    const summary = summaryViewSchema.parse(summaryDoc({ needsDecision: { visual: [ID.changed], health: [ID.changed, ID.quiet], unconfirmed: [] } }));
    const status = (approvals: readonly ApprovalRow[]) => siteStatus([runRow("d1")], () => siteCounts("corp", "daily", summary, latestDecisions(approvals)));
    assert.equal(await needs(status([])), true);
    const approved = status([approval({ resultId: ID.changed })]);
    assert.equal(await needs(approved), false);
    assert.match(await render(topPage({ sites: [site], statuses: [{ siteId: "corp", status: approved }], recent: [] })), />注意あり 2 件<\/a>/);
  });

  test("最近のチェックの状態は、失敗と拒否だけを失敗の印にし、集計済みを異常なしに見せない。表の値には全て見出しの名前が付く", async () => {
    const out = await render(topPage({ sites: [site], statuses: [], recent: (["active", "finalized", "notified", "failed", "rejected"] as const).map((state) => runRow(state, { state })) }));
    const badges = [...out.matchAll(/data-label="状態"><span class="([^"]+)">([^<]+)</g)].map((m) => [m[1], m[2]]);
    assert.deepEqual(badges, [["badge", "撮影中"], ["badge", "集計済み"], ["badge", "集計済み"], ["badge danger", "撮影できませんでした"], ["badge danger", "受け付けられませんでした"]]);
    assert.deepEqual(unlabeledCells(out), []);
    assert.match(await render(topPage({ sites: [site], statuses: [], recent: [] })), /<h2>最近のチェック<\/h2>\n<p>まだありません。<\/p>/);
  });

  test("サイト設定を読めなければ、サイト名の代わりにサイト id を出す", async () => {
    const out = await render(topPage({ sites: undefined, statuses: [{ siteId: "corp", status: { kind: "none" } }], recent: [runRow("d1")] }));
    assert.match(out, /サイト設定を読めませんでした/);
    assert.match(out, /<strong>corp<\/strong>/);
  });
});

const view = (r: ReturnType<typeof row>, over: Readonly<{ summary?: Record<string, unknown>; approvals?: readonly ApprovalRow[]; now?: number; images?: Parameters<typeof resultPage>[0]["images"] }> = {}) =>
  render(resultPage({ results: [],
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

  test("ページの URL・題名・通信の URL は読める文字で出し、リンクの href はエンコードのまま", async () => {
    const enc = "https://www.example.com/job/%E9%95%B7%E5%B2%A1/";
    const r = row(ID.changed, {
      status: "changed", url: enc,
      healthIssues: [{ cause: "http_status", status: 404, method: "GET", url: "https://cdn.example.com/%E7%94%BB%E5%83%8F.png", resourceType: "image" }], healthIssuesTotal: 1,
      errors: { console: [], failedResources: [{ cause: "request_failed", method: "GET", url: "https://cdn.example.com/%E5%A4%B1%E6%95%97.css", resourceType: "stylesheet", errorText: "net::ERR_FAILED" }] }, failedResourcesTotal: 1,
      blockedRequests: [{ reason: "write", method: "POST", url: "https://www.example.com/%E9%80%81%E4%BF%A1" }], blockedRequestsTotal: 1,
    });
    const out = await view(r);
    assert.match(out, /<a class="url" href="https:\/\/www\.example\.com\/job\/%E9%95%B7%E5%B2%A1\/" target="_blank" rel="noopener noreferrer">https:\/\/www\.example\.com\/job\/長岡\/<\/a>/);
    assert.match(out, /<title>変化あり \| https:\/\/www\.example\.com\/job\/長岡\/ \| 見た目の守り神<\/title>/);
    assert.match(out, /<span class="url">https:\/\/cdn\.example\.com\/画像\.png<\/span>/);
    assert.match(out, /<span class="url">https:\/\/cdn\.example\.com\/失敗\.css<\/span>/);
    assert.match(out, /<span class="url">https:\/\/www\.example\.com\/送信<\/span>/);
    const missing = await view(row(ID.missing, { status: "missing", url: enc }));
    assert.match(missing, /<span class="url">https:\/\/www\.example\.com\/job\/長岡\/<\/span>/, "リンクにしない側も読める文字");
  });

  test("リンクにするのは missing 以外の結果の http(s) の URL だけ", async () => {
    assert.match(await view(row(ID.changed, { status: "changed" })), /<a class="url" href="https:\/\/www\.example\.com\/" target="_blank" rel="noopener noreferrer">/);
    assert.doesNotMatch(await view(row(ID.missing, { status: "missing" })), /href="https:\/\/www\.example\.com\/"/);
  });

  test("前・後・違いの画像を中継の URL で出し、前と後があればスライダーを出して、その選択肢はスクリプトが出すまで隠す", async () => {
    const out = await view(row(ID.changed, { status: "changed" }), {
      images: { before: { bucket: "baselines", path: "corp/prod/anon/desktop/p/v1.png" }, after: { bucket: "artifacts", path: "public/runs/r/e/a b.png" }, diff: { bucket: "artifacts", path: "public/x/diff.png" } },
    });
    assert.match(out, /src="\/files\/baselines\/corp\/prod\/anon\/desktop\/p\/v1\.png"/);
    assert.match(out, /src="\/files\/artifacts\/public\/runs\/r\/e\/a%20b\.png"/);
    assert.match(out, /<div class="f-slider" data-slider><div class="slider-head"><p class="slider-ends">境目より左が「前」、右が「後」<\/p><input type="range"[^>]*><\/div>\s*<div class="slider-frame">/, "文とつまみは画像の枠より前（上端に留めるため）");
    assert.match(out, /<label data-js hidden><input type="radio" name="view" value="slider">スライダー<\/label>/);
    assert.match(out, /<script src="\/static\/app\.js" defer><\/script>/);
  });

  test("画像の期限が分からないときは、期限切れにせず画像を出す", async () => {
    const out = await view(row(ID.changed, { status: "changed" }), { summary: { imagesExpireAt: {} }, images: { after: { bucket: "artifacts", path: "a.png" } } });
    assert.match(out, /src="\/files\/artifacts\/a\.png"/);
  });

  test("「前」の画像だけ期限を過ぎているときは、保存していないと言わずに保存期間が過ぎたことを出す", async () => {
    const r = row(ID.missing, { status: "missing" });
    const only = await render(resultPage({ results: [], page: page(), id: r.id, result: r.result, images: {}, beforeExpired: true, approvals: [], sites: [site], now: T1.toMillis() }));
    assert.match(only, /画像の保存期間が過ぎています/);
    assert.doesNotMatch(only, /保存していません/);
    const changed = row(ID.changed, { status: "changed" });
    const withAfter = await render(resultPage({ results: [], page: page(), id: changed.id, result: changed.result, images: { after: { bucket: "artifacts", path: "a.png" } }, beforeExpired: true, approvals: [], sites: [site], now: T1.toMillis() }));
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

  test("画像の表示の切り替えは、ある画像の分と、前と後の両方があるときの「2 枚」「スライダー」を出し、「後」を選んでおく。出す画像が 1 枚以下なら切り替えを出さない", async () => {
    const img = (name: string) => ({ bucket: "artifacts", path: `${name}.png` }) as const;
    const options = (out: string) => [...out.matchAll(/<input type="radio" name="view" value="(\w+)"( checked)?>([^<]+)</g)].map((m) => `${m[1]}${m[2] ?? ""}:${m[3]}`);
    const changed = row(ID.changed, { status: "changed" });
    assert.deepEqual(options(await view(changed, { images: { before: img("b"), after: img("a"), diff: img("d") } })), ["side:2 枚", "before:前", "after checked:後", "slider:スライダー"]);
    assert.deepEqual(options(await view(changed, { images: { after: img("a"), diff: img("d") } })), [], "違いは「後」に重ねるので、選ぶ表示は 1 つ");
    assert.match(await view(changed, { images: { diff: img("d") } }), /<figure class="f-diff"><figcaption>違い（赤枠）<\/figcaption><img/, "「後」が無ければ、赤枠の画像を単独で出す");
    const out = await view(row(ID.news, { status: "new" }), { images: { after: img("a") } });
    assert.doesNotMatch(out, /views-switch|data-slider/);
    assert.match(out, /<figure class="f-after">/);
    assert.match(await view(changed, { images: { before: img("b"), after: img("a") } }), /<fieldset class="views-switch"><legend>画像の表示<\/legend>/);
    // 期限の後は画像を文に替えるので、選ぶものが無い
    assert.doesNotMatch(await view(changed, { images: { before: img("b"), after: img("a") }, summary: { imagesExpireAt: { corp: T1 } }, now: T1.toMillis() }), /views-switch/);
    assert.match(await view(row(ID.quiet)), /このページの画像は保存していません/);
    assert.match(await view(row(ID.quiet), { images: { after: { bucket: "artifacts", path: "a/../b.png" } } }), /画像を表示できません/);
  });

  test("違いの領域を全部保存した結果にだけ「違いに注目」と領域を出し、上限で切られた結果では使えない理由と赤枠の画像を出す", async () => {
    const img = (name: string) => ({ bucket: "artifacts", path: `${name}.png` }) as const;
    const images = { before: img("b"), after: img("a"), diff: img("d") };
    const regions = [{ x: 1, y: 2, w: 30, h: 40 }, { x: 5, y: 60, w: 7, h: 8 }];
    const full = await view(row(ID.changed, { status: "changed", regions, regionsTotal: 2 }), { images });
    assert.match(full, /<div class="shot" data-regions="1,2,30,40;5,60,7,8"><img src="[^"]+a\.png" alt="後"><img class="frames" src="[^"]+d\.png" alt="違い（赤枠）"><\/div>/);
    assert.match(full, /<label data-js hidden><input type="checkbox" name="spotlight">違いに注目<\/label>/);
    assert.match(full, /<input type="checkbox" name="diff" checked>/);
    for (const over of [{ regionsTotal: 99 }, { truncated: { regions: true } }]) {
      const cut = await view(row(ID.changed, { status: "changed", regions, ...over }), { images });
      assert.doesNotMatch(cut, /data-regions|name="spotlight"/);
      assert.match(cut, /違いが多いため「違いに注目」は使えません/);
      assert.match(cut, /class="frames"/);
    }
    assert.doesNotMatch(await view(row(ID.news, { status: "new" }), { images: { after: img("a") } }), /class="tools"|class="frames"/);
  });

  test("「前」の見出しには、基準の画像か、前後チェックの「前」かを出す", async () => {
    const r = row(ID.changed, { status: "changed" });
    const note = async (run: Parameters<typeof runDoc>[0]) => (await render(resultPage({ results: [], page: page({ run }), id: r.id, result: r.result, images: { before: { bucket: "artifacts", path: "b.png" } }, approvals: [], sites: [site], now: T1.toMillis() }))).match(/前 <span class="note">([^<]+)/)?.[1];
    assert.equal(await note({}), "基準の画像");
    assert.equal(await note({ kind: "update-after", beforeRunId: "b" }), "更新前");
    assert.equal(await note({ kind: "release-after", beforeRunId: "b" }), "デプロイ前");
  });

  test("「前」の run の画像（撮影済み・確認できなかった）は「後」でなく「撮影した画像」と出す", async () => {
    for (const over of [{ status: "captured" }, { status: "unconfirmed", unconfirmedReason: "unstable" }]) {
      const r = row(ID.captured, over);
      const out = await render(resultPage({ results: [], page: page({ run: { kind: "release-before", env: "stg", shards: ["corp_stg"] } }), id: r.id, result: r.result, images: { after: { bucket: "artifacts", path: "a.png" } }, approvals: [], sites: [site], now: T1.toMillis() }));
      assert.match(out, /<figcaption><span>撮影した画像 </, over.status);
      assert.doesNotMatch(out, />後[ <]/, over.status);
    }
    assert.match(await view(row(ID.changed, { status: "changed" }), { images: { after: { bucket: "artifacts", path: "a.png" } } }), /<figcaption><span>後 </);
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
      assert.match(await view(r, { summary: needs }), /見た目の判断<\/h2><p>まだ判断されていません/);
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

test("app.js は done と一緒に、引き継いだ冪等キー（key）も URL から外す", () => {
  assert.ok(APP_JS.includes(`here.searchParams.delete("key")`));
});

test("app.js は DOM に HTML として解釈させる書き方を使わない", () => {
  for (const api of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "DOMParser", "createContextualFragment", "setHTMLUnsafe", "setHTML", "parseHTMLUnsafe", "srcdoc"]) {
    assert.ok(!APP_JS.includes(api), api);
  }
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

describe("判断のフォームと一括承認", () => {
  const needsAll = { needsDecision: { visual: [ID.changed], health: [ID.changed], unconfirmed: [ID.changed] } };
  const forms = (out: string) => [...out.matchAll(/<form method="post" action="\/runs\/daily-20261201-1\/decisions"[\s\S]*?<\/form>/g)].map((m) => m[0]);
  const buttons = (f: string) => [...f.matchAll(/name="decision" value="(\w+)"/g)].map((m) => m[1]);
  const hidden = (f: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(f)?.[1];

  test("比較の画面は needsDecision の scope ごとにフォームを出し、見た目は承認・差し戻し、注意ありは承認・差し戻し・確認不要、確認できなかったは理由必須の確認不要", async () => {
    const out = await view(row(ID.changed, { status: "changed" }), { summary: needsAll });
    const [visual, health, unconfirmed] = forms(out);
    assert.deepEqual([visual, health, unconfirmed].map((f) => [hidden(f ?? "", "scope"), hidden(f ?? "", "resultId"), buttons(f ?? "")]), [
      ["visual", ID.changed, ["reject", "approve"]],
      ["health", ID.changed, ["waive", "reject", "approve"]],
      ["unconfirmed", ID.changed, ["waive"]],
    ]);
    assert.match(unconfirmed ?? "", /maxlength="1000" rows="2" required/);
    assert.doesNotMatch(visual ?? "", /required/);
  });

  test("expectedLatest は、その scope の最新の判断（at が新しいもの）の文書 ID で、判断が無ければ空", async () => {
    const rows = [
      approval({ auditId: "old", resultId: ID.changed, decision: "reject", at: T0 }),
      approval({ auditId: "new", resultId: ID.changed, decision: "reject", at: T1 }),
      approval({ auditId: "h1", resultId: ID.changed, scope: "health", at: T0 }),
    ];
    const [visual, health, unconfirmed] = forms(await view(row(ID.changed, { status: "changed" }), { summary: needsAll, approvals: rows }));
    assert.deepEqual([visual, health, unconfirmed].map((f) => hidden(f ?? "", "expectedLatest")), ["new", "h1", ""]);
  });

  test("見た目のフォームは、基準にした結果には §5.5 の文（missing なら外した文）、画像の期限の後には期限切れの文に替える", async () => {
    const needs = { needsDecision: { visual: [ID.changed, ID.missing], health: [], unconfirmed: [] } };
    const baselined = await view(row(ID.changed, { status: "changed" }), { summary: needs, approvals: [approval({ resultId: ID.changed, baselineVersionTo: 2 })] });
    assert.equal(forms(baselined).length, 0);
    assert.match(baselined, /既に基準にしました。基準の画像は戻せません/);
    const retired = await view(row(ID.missing, { status: "missing" }), { summary: needs, approvals: [approval({ resultId: ID.missing, baselineVersionTo: 2 })] });
    assert.match(retired, /基準の画像は外しました。ページが戻ると『新しいページ』として出ます/);
    const expired = await view(row(ID.changed, { status: "changed" }), { summary: { ...needs, imagesExpireAt: { corp: T1 } }, now: T1.toMillis() });
    assert.equal(forms(expired).length, 0);
    assert.match(expired, /画像の保存期間が過ぎています。撮り直してください/);
    const kept = await view(row(ID.changed, { status: "changed" }), { summary: needs, approvals: [approval({ resultId: ID.changed, baselineKept: "before_mismatch" })] });
    assert.equal(forms(kept).length, 1, "基準を更新しなかった承認の後は、差し戻しを記録できる");
  });

  test("そのサイトの画像の期限が無い結果には見た目のフォームを出さず（decide が拒むため）、画像は出す", async () => {
    const out = await view(row(ID.changed, { status: "changed" }), {
      summary: { needsDecision: { visual: [ID.changed], health: [], unconfirmed: [] }, imagesExpireAt: {} },
      images: { after: { bucket: "artifacts", path: "a.png" } },
    });
    assert.equal(forms(out).length, 0);
    assert.match(out, /画像の保存期間が過ぎています。撮り直してください/);
    assert.match(out, /src="\/files\/artifacts\/a\.png"/);
  });

  test("種類を読めない判断でも baselineVersionTo があれば、チェックボックスを付けない", async () => {
    const out = await render(runPage({
      now: T1.toMillis(),
      page: page({ summary: { needsDecision: { visual: [ID.news], health: [], unconfirmed: [] } } }),
      results: [row(ID.news, { status: "new" })],
      approvals: [approval({ resultId: ID.news, decision: undefined, baselineVersionTo: 1 })],
      sites: [site],
    }));
    assert.doesNotMatch(out, /data-pick/);
  });

  test("done のコードの文をページの先頭に出し、知らないコードと Object.prototype の名前では何も出さない", async () => {
    const r = row(ID.changed, { status: "changed" });
    const done = (code: string) => render(resultPage({ results: [], page: page({ summary: needsAll }), id: r.id, result: r.result, images: {}, approvals: [], sites: [site], now: T1.toMillis(), done: code }));
    assert.match(await done("stale_baseline"), /<p class="box danger" role="status" data-notice="stale_baseline">この結果は古くなりました。より新しい結果で基準が更新されています/);
    for (const code of ["nope", "constructor", "__proto__", "toString"]) assert.doesNotMatch(await done(code), /data-notice/, code);
    assert.match(await render(runPage({ now: T1.toMillis(), page: page(), results: [], approvals: [], sites: [site], done: "recorded" })), /<p class="box ok" role="status" data-notice="recorded">記録しました/);
  });

  test("判断の後の文は、記録できたら成功、記録できたか分からなければ注意、記録されなかったら失敗の枠で出す", async () => {
    for (const code of Object.keys(NOTICE_TEXT)) {
      const out = await render(runPage({ now: T1.toMillis(), page: page(), results: [], approvals: [], sites: [site], done: code }));
      const tone = code === "recorded" ? "ok" : code === "unknown" ? "warn" : "danger";
      assert.ok(out.includes(`<p class="box ${tone}" role="status" data-notice="${code}">`), code);
    }
  });

  test("主なボタンは「承認する」と一括承認だけで、「差し戻す」「確認不要にする」は補助のボタンにする", async () => {
    const r = row(ID.changed, { status: "changed" });
    const summary = { needsDecision: { visual: [r.id], health: [r.id], unconfirmed: [] } };
    const outs = [
      await render(resultPage({ results: [], page: page({ summary }), id: r.id, result: r.result, images: {}, approvals: [], sites: [site], now: T1.toMillis() })),
      await render(runPage({ now: T1.toMillis(), page: page({ summary }), results: [r], approvals: [], sites: [site] })),
    ];
    const buttons = outs.flatMap((o) => [...o.matchAll(/<button([^>]*)>([^<]+)<\/button>/g)]).map((m) => [m[2]!, m[1]!.includes('class="primary"')] as const);
    assert.deepEqual([...new Set(buttons.map(([text, primary]) => `${text}:${primary}`))].sort(), ["差し戻す:false", "承認する:true", "確認不要にする:false", "選んだ結果を承認する:true"].sort());
  });

  test("基準が新しくなって承認できないと伝える画面では、「承認する」を主なボタンにしない", async () => {
    const r = row(ID.changed, { status: "changed" });
    const summary = { needsDecision: { visual: [r.id], health: [], unconfirmed: [] } };
    const out = (done?: string) => render(resultPage({ results: [], page: page({ summary }), id: r.id, result: r.result, images: {}, approvals: [], sites: [site], now: T1.toMillis(), ...(done === undefined ? {} : { done }) }));
    assert.deepEqual(primaryButtons(await out()), ["承認する", "承認する"]);
    assert.deepEqual(primaryButtons(await out("stale_baseline")), []);
    assert.deepEqual(primaryButtons(await out("stale_latest")), ["承認する", "承認する"], "先に別の判断があっただけなら、確かめて承認できる");
  });

  test("サイトごとの節の先頭に、トップと同じ言い方の件数を出し、判断が無ければ「確認待ち 0 件」と出す", async () => {
    const lead = async (summary: Record<string, unknown>, run: Record<string, unknown> = {}) => /<p class="lead">([^<]*)<\/p>/.exec(await render(runPage({ now: T1.toMillis(), page: page({ summary, run }), results: [], approvals: [], sites: [site] })))?.[1];
    assert.equal(await lead({}), "確認待ち 0 件");
    const summary = { perSite: { corp: resultCounts({ unconfirmed: 1 }) }, needsDecision: { visual: [ID.changed], health: [ID.quiet], unconfirmed: [ID.unconfirmed] } };
    assert.equal(await lead(summary), "確認待ち 1 件／確認できなかったページ 1 件／注意あり 1 件");
    assert.equal(await lead(summary, { kind: "update-after" }), "確認待ち 2 件（うち注意あり 1 件）／確認できなかったページ 1 件");
    assert.equal(await lead({ needsDecision: { visual: [], health: [ID.quiet], unconfirmed: [] } }), "確認待ち 0 件／注意あり 1 件");
  });

  test("注意ありの判断が任意であることは、毎日の見守りの比較の画面にだけ出す", async () => {
    const r = row(ID.quiet);
    const out = (kind: string) => render(resultPage({ results: [], page: page({ run: { kind }, summary: { needsDecision: { visual: [], health: [r.id], unconfirmed: [] } } }), id: r.id, result: r.result, images: {}, approvals: [], sites: [site], now: T1.toMillis() }));
    assert.match(await out("daily"), /まだ判断されていません（毎日の見守りでは、判断しなくてもかまいません）/);
    assert.match(await out("update-after"), /まだ判断されていません<\/p>/);
  });

  test("チェック結果の画面は、見た目の判断が要り、最新が承認でなく、期限の内の結果にだけチェックボックスを付け、最新の判断を人と時刻付きの印で出す", async () => {
    const other = rid("corp", "c000000000000009");
    const rows = [row(ID.changed, { status: "changed" }), row(ID.news, { status: "new" }), row(ID.missing, { status: "missing" }), row(other, { status: "new" })];
    const approvals = [
      approval({ auditId: "r1", resultId: ID.changed, decision: "reject", userEmail: "bob@example.com" }),
      approval({ auditId: "a1", resultId: ID.news }),
    ];
    const summary = { needsDecision: { visual: [ID.changed, ID.news, ID.missing], health: [], unconfirmed: [] } };
    const out = await render(runPage({ now: T1.toMillis(), page: page({ summary }), results: rows, approvals, sites: [site] }));
    const picks = [...out.matchAll(/<input type="checkbox" data-js hidden data-pick data-section="([^"]+)" value="([^"]+)" data-name="[^"]*"( data-expected="([^"]*)")?/g)].map((m) => [m[1], m[2], m[4]]);
    assert.deepEqual(picks, [["corp:changed", ID.changed, "r1"], ["corp:missing", ID.missing, undefined]], "承認済み・needsDecision に無い結果には付けず、判断が無ければ data-expected を付けない");
    assert.match(out, /差し戻し（bob@example\.com・2026\/12\/01 03:40）/);
    assert.match(out, /承認済み（dev@example\.com・/);
    assert.match(out, /<h3>変化あり（1 件）<\/h3><p data-js hidden><label><input type="checkbox" data-select-all="corp:changed" aria-label="変化あり（会社 HP）を全て選ぶ"> 全て選ぶ<\/label><\/p>/);
    assert.match(out, /data-name="https:\/\/www\.example\.com\/（ログインなし・PC）"[^>]*aria-label="選ぶ：https:\/\/www\.example\.com\/（ログインなし・PC）"/, "名前にロールと画面幅を入れる");
    assert.match(out, /承認すると、選んだ画像を基準の画像にします（見つからなくなったページは基準の画像を外します）。戻せません/);
    assert.doesNotMatch(out, /data-select-all="corp:new"/, "選べる結果の無い節には出さない");
    assert.match(out, /<section class="box" data-js hidden data-batch="\/runs\/daily-20261201-1\/decisions\/batch">/);
    assert.match(out, /<script src="\/static\/app\.js" defer><\/script>/);
    const expired = await render(runPage({ now: T1.toMillis(), page: page({ summary: { ...summary, imagesExpireAt: { corp: T1 } } }), results: rows, approvals, sites: [site] }));
    assert.doesNotMatch(expired, /data-pick|data-batch=/, "期限の後はチェックボックスも一括承認の欄も出さない");
  });

  test("実行全体の確認不要のフォームは、終わりの状態でサイトが 1 つの release-after・update-after にだけ出す", async () => {
    const at = (run: Record<string, unknown>) => render(runPage({ now: T1.toMillis(), page: page({ run: { env: "stg", shards: ["corp_stg"], ...run }, summary: null }), results: [], approvals: [], sites: [site] }));
    const hasForm = (out: string) => /name="scope" value="run"/.test(out);
    for (const state of ["finalized", "notified", "failed"]) {
      for (const kind of ["release-after", "update-after"]) assert.ok(hasForm(await at({ kind, state })), `${kind} ${state}`);
    }
    assert.match(await at({ kind: "release-after", state: "failed" }), /理由（必須）[\s\S]*required[\s\S]*value="waive"/);
    for (const run of [{ kind: "daily", state: "finalized", env: "prod", shards: ["corp_prod"] }, { kind: "release-before", state: "finalized" }, { kind: "release-after", state: "active" }, { kind: "release-after", state: "rejected" }, { kind: "release-after", state: "finalized", siteIds: ["corp", "biz"], shards: ["corp_stg", "biz_stg"] }]) {
      assert.ok(!hasForm(await at(run)), JSON.stringify(run));
    }
  });

  test("リリース前チェックの「後」の実行全体の確認不要のフォームの前にだけ、差し戻した変化が直ったときの理由の例（C で修正済み）を出す", async () => {
    const at = (kind: string) => render(runPage({ now: T1.toMillis(), page: page({ run: { kind, env: "stg", shards: ["corp_stg"], state: "notified" }, summary: null }), results: [], approvals: [], sites: [site] }));
    assert.match(await at("release-after"), /<p class="note">例：C（直した版）のチェックで直ったことを確かめたので、C で修正済み<\/p>\n<form[^>]*aria-labelledby="h-run"/);
    assert.doesNotMatch(await at("update-after"), /C で修正済み/);
  });

  test("見た目の判断のボタンのそばに、承認で基準の画像に起きることを run の種類・環境・status で出す", async () => {
    const needs = { needsDecision: { visual: [ID.changed], health: [], unconfirmed: [] } };
    const at = (run: Record<string, unknown>, status: string) => {
      const r = row(ID.changed, { status, env: run["env"] ?? "prod" });
      return render(resultPage({ results: [], page: page({ run, summary: needs }), id: r.id, result: r.result, images: {}, approvals: [], sites: [site], now: T1.toMillis() }));
    };
    assert.match(await at({}, "changed"), /承認すると、この画像を基準の画像にします（戻せません）/);
    assert.match(await at({}, "new"), /承認すると、この画像を基準の画像にします（戻せません）/);
    assert.match(await at({ kind: "update-after" }, "changed"), /承認すると、条件を満たせばこの画像を基準の画像にします（戻せません）/);
    assert.match(await at({}, "missing"), /承認すると、基準の画像を外します（戻せません）/);
    assert.match(await at({ kind: "update-after" }, "new"), /承認すると、条件を満たせばこの画像を基準の画像にします（戻せません）/);
    assert.match(await at({ kind: "update-after" }, "missing"), /承認しても基準の画像は外しません/);
    assert.match(await at({ kind: "update-after", env: "stg", shards: ["corp_stg"] }, "changed"), /承認しても基準の画像は変えません/);
    assert.match(await at({ kind: "release-after", env: "stg", shards: ["corp_stg"] }, "changed"), /承認しても基準の画像は変えません/);
  });

  test("一括承認の欄の説明は、毎日の見守り・本番の更新前後チェック・それ以外で分ける", async () => {
    const at = async (run: Record<string, unknown>) => {
      const r = row(ID.news, { status: "new", env: run["env"] ?? "prod" });
      return render(runPage({ now: T1.toMillis(), page: page({ run, summary: { needsDecision: { visual: [ID.news], health: [], unconfirmed: [] } }, shards: { [`corp_${String(run["env"] ?? "prod")}`]: shardDoc() } }), results: [r], approvals: [], sites: [site] }));
    };
    assert.match(await at({ kind: "update-after" }), /承認すると、条件を満たせば選んだ画像を基準の画像にします（見つからなくなったページは外しません）。戻せません/);
    for (const run of [{ kind: "release-after", env: "stg", shards: ["corp_stg"] }, { kind: "update-after", env: "stg", shards: ["corp_stg"] }]) {
      assert.match(await at(run), /data-batch=[\s\S]*承認しても基準の画像は変えません/, run.kind);
    }
  });

  test("各フォームは scope の見出しを名前にし、注意ありのコメント欄は確認不要に理由が要ることを名前で示す", async () => {
    const out = await view(row(ID.changed, { status: "changed" }), { summary: needsAll });
    for (const scope of ["visual", "health", "unconfirmed"]) assert.match(out, new RegExp(`<h2 id="h-${scope}">[\\s\\S]*?aria-labelledby="h-${scope}"`), scope);
    assert.match(forms(out)[1] ?? "", /コメント（確認不要にするときは必須）/);
  });

  test("実行全体の確認不要のフォームの expectedLatest は、run の判断の最新の文書 ID", async () => {
    const approvals = [approval({ auditId: "r-old", scope: "run", resultId: undefined, decision: "waive", comment: "x", at: T0 }), approval({ auditId: "r-new", scope: "run", resultId: undefined, decision: "waive", comment: "y", at: T1 })];
    const out = await render(runPage({ now: T1.toMillis(), page: page({ run: { kind: "release-after", env: "stg", shards: ["corp_stg"] }, summary: null }), results: [], approvals, sites: [site] }));
    assert.match(out, /name="scope" value="run">[\s\S]*?name="expectedLatest" value="r-new"/);
  });

  test("チェックボックスの属性に出す URL の \" はエスケープする（URL として読めず、そのまま出す文字列で）", async () => {
    const r = row(ID.news, { status: "new", url: '"><script>x</script>' });
    const out = await render(runPage({ now: T1.toMillis(), page: page({ summary: { needsDecision: { visual: [ID.news], health: [], unconfirmed: [] } } }), results: [r], approvals: [], sites: [site] }));
    assert.match(out, /data-name="&quot;&gt;&lt;script&gt;x&lt;\/script&gt;（/);
    assert.doesNotMatch(out, /<script>x/);
    const http = row(ID.news, { status: "new", url: 'https://www.example.com/"><script>x</script>' });
    const out2 = await render(runPage({ now: T1.toMillis(), page: page({ summary: { needsDecision: { visual: [ID.news], health: [], unconfirmed: [] } } }), results: [http], approvals: [], sites: [site] }));
    assert.match(out2, /data-name="https:\/\/www\.example\.com\/%22%3E%3Cscript%3Ex%3C\/script%3E（/, "http の URL は href の直列化で記号が %XX になる");
    assert.doesNotMatch(out2, /<script>x/);
  });

  test("一覧の行の URL とチェックボックスの名前は、パーセントエンコードを読める文字に戻して出す", async () => {
    const r = row(ID.news, { status: "new", url: "https://www.example.com/job/%E9%95%B7%E5%B2%A1/" });
    const out = await render(runPage({ now: T1.toMillis(), page: page({ summary: { needsDecision: { visual: [ID.news], health: [], unconfirmed: [] } } }), results: [r], approvals: [], sites: [site] }));
    assert.match(out, /<span class="url">https:\/\/www\.example\.com\/job\/長岡\/<\/span>/);
    assert.match(out, /data-name="https:\/\/www\.example\.com\/job\/長岡\/（ログインなし・PC）"[^>]*aria-label="選ぶ：https:\/\/www\.example\.com\/job\/長岡\/（/);
    assert.doesNotMatch(out, /%E9%95%B7/);
  });

  test("確認待ちの数は、見た目は最新が承認、注意ありは承認か確認不要のときだけ外し、差し戻しは残す", () => {
    const needs = { visual: [ID.changed, ID.news, ID.missing], health: [ID.changed, ID.quietAttention, ID.unconfirmed] };
    const latest = new Map([
      [`visual:${ID.changed}`, approval({ resultId: ID.changed })],
      [`visual:${ID.news}`, approval({ resultId: ID.news, decision: "reject" })],
      [`health:${ID.changed}`, approval({ resultId: ID.changed, scope: "health", decision: "waive", comment: "既知" })],
      [`health:${ID.quietAttention}`, approval({ resultId: ID.quietAttention, scope: "health", decision: "reject" })],
    ]);
    assert.equal(pendingFor("corp", needs, latest), 4, "news（差し戻し）・missing（判断無し）・quietAttention（差し戻し）・unconfirmed（判断無し）");
  });
});

describe("比較の画面の帯・判断と詳細の欄と前後の移動", () => {
  const two = () => page({ run: { siteIds: ["corp", "biz"], shards: ["corp_prod", "biz_prod"] }, shards: { corp_prod: shardDoc(), biz_prod: shardDoc() } });
  const at = (siteId: string, key: string, over: Record<string, unknown> = {}) => row(rid(siteId, key), { siteId, ...(siteId === "biz" ? { url: "https://biz.example.com/dashboard" } : {}), ...over });
  // サイトと節をわざと混ぜた並び（data.results は文書 ID の順で返すので、画面の順はこれと違う）
  const rows = [
    at("biz", "b000000000000001"), at("corp", "c000000000000001"), at("biz", "b000000000000002", { status: "changed" }),
    at("corp", "c000000000000002", { status: "new" }), at("corp", "c000000000000003", { status: "changed" }), at("corp", "c000000000000004"),
    at("corp", "c000000000000005", { status: "unconfirmed", unconfirmedReason: "timeout" }), at("biz", "b000000000000003", { status: "new" }),
    at("corp", "c000000000000006", { status: "changed" }), at("corp", "c000000000000007", { status: "missing" }), at("corp", "c000000000000008", { status: "new" }),
    at("corp", "c000000000000009", { status: "missing" }), at("corp", "c00000000000000a", { status: "captured" }), at("corp", "c00000000000000b", { status: "unconfirmed", unconfirmedReason: "timeout" }),
  ];
  // 変化あり かつ 注意あり（変化ありの節に入る）と、異常なし かつ 注意あり（注意ありの節に入る）を 2 件ずつ
  const health = [rid("corp", "c000000000000003"), rid("corp", "c000000000000001"), rid("corp", "c000000000000004"), rid("biz", "b000000000000002")];
  const summary = { perSite: { corp: resultCounts(), biz: resultCounts() }, imagesExpireAt: { corp: LATER, biz: LATER }, needsDecision: { visual: [], health, unconfirmed: [] } };
  const compare = (id: string, results: Parameters<typeof resultPage>[0]["results"] = rows, over: Readonly<{ approvals?: readonly ApprovalRow[]; summary?: Record<string, unknown> }> = {}) => {
    const r = rows.find((x) => x.id === id) ?? row(id);
    return render(resultPage({ page: page({ run: { siteIds: ["corp", "biz"], shards: ["corp_prod", "biz_prod"] }, summary: over.summary ?? summary, shards: { corp_prod: shardDoc(), biz_prod: shardDoc() } }), id, result: r.result, images: {}, approvals: over.approvals ?? [], sites: [site, biz], results, now: T1.toMillis() }));
  };
  const hrefOf = (out: string, nav: "prev" | "next") => out.match(new RegExp(`<a href="/runs/${RUN}/results/([^"]+)" data-nav="${nav}"`))?.[1];

  test("前後のリンクは、チェック結果の画面の一覧の並びの隣を指し、位置を「全 N 件中 n 件目」で出す", async () => {
    const listed = await render(runPage({ now: T1.toMillis(), page: { ...two(), summary: summaryViewSchema.parse(summaryDoc(summary)) }, results: rows, approvals: [], sites: [site, biz] }));
    const order = [...listed.matchAll(new RegExp(`<a href="/runs/${RUN}/results/([^"]+)">`, "g"))].map((m) => m[1]);
    assert.equal(order.length, rows.length, "一覧の全ての結果");
    for (const [i, id] of order.entries()) {
      const out = await compare(id!);
      assert.equal(hrefOf(out, "prev"), order[i - 1], `${id} の前`);
      assert.equal(hrefOf(out, "next"), order[i + 1], `${id} の次`);
      assert.match(out, new RegExp(`<span>全 ${order.length} 件中 ${i + 1} 件目</span>`));
    }
  });

  test("前後の移動は「前・位置・次」の順で、矢印は読み上げず、前後のリンクに名前とキーを示し、端は押せない文で出す。一覧へ戻るリンクは帯の先頭に出す", async () => {
    const first = await compare(rid("corp", "c000000000000003"));
    assert.match(first, /<div class="bar">\s*<a class="bar-list" href="\/runs\/daily-20261201-1" data-nav="list"><span aria-hidden="true">← <\/span>一覧へ戻る<\/a>/);
    const nav = first.match(/<nav class="pager" aria-label="結果の移動">[\s\S]*?<\/nav>/)?.[0] ?? "";
    assert.match(nav, /^<nav class="pager" aria-label="結果の移動"><span class="pager-end"><span aria-hidden="true">‹<\/span><span class="vh">前の結果はありません<\/span><\/span>\n<span>全 14 件中 1 件目<\/span>\n<a href="[^"]+" data-nav="next" aria-keyshortcuts="ArrowRight" title="次の結果"><span aria-hidden="true">›<\/span><span class="vh">次の結果<\/span><\/a><p role="status" data-nav-status><\/p><\/nav>$/);
    const last = await compare(rid("biz", "b000000000000001"));
    assert.match(last, /data-nav="prev" aria-keyshortcuts="ArrowLeft"[^>]*>[\s\S]*?<span>全 14 件中 14 件目<\/span>\n<span class="pager-end">[\s\S]*?次の結果はありません/);
  });

  test("判断した後の行き先は、一覧の順で次の、まだ判断していない確認待ちの結果。差し戻した結果と、判断を受け付けない結果は飛ばす", () => {
    const ids = ["1", "2", "3"].map((n) => rid("corp", `d00000000000000${n}`)) as [string, string, string];
    const [a, b, c] = ids;
    const list = ids.map((id, i) => row(id, { status: "changed", url: `https://www.example.com/${i}` }));
    const after = (id: string, decided: readonly ApprovalRow[], over: Readonly<{ visual?: string[]; health?: string[]; kind?: string; expire?: Record<string, unknown> }> = {}) => afterDecision({
      page: page({ run: { kind: over.kind ?? "daily" }, summary: { needsDecision: { visual: over.visual ?? ids, health: over.health ?? [], unconfirmed: [] }, ...(over.expire === undefined ? {} : { imagesExpireAt: over.expire }) } }),
      results: list, approvals: decided, id, now: T1.toMillis(),
    });
    const did = (resultId: string, o: object = {}) => approval({ auditId: `x-${resultId}`, resultId, ...o });
    assert.deepEqual(after(a, [did(a)]), { kind: "next", id: b });
    assert.deepEqual(after(a, [did(a), did(b, { decision: "reject" })]), { kind: "next", id: c }, "差し戻した結果は飛ばす");
    assert.deepEqual(after(c, [did(c), did(b)]), { kind: "next", id: a }, "末尾の次は先頭の残り");
    assert.deepEqual(after(b, [did(a), did(b), did(c)]), { kind: "all_done" });
    assert.deepEqual(after(a, [did(a), did(b, { decision: undefined, baselineVersionTo: 2 })], { visual: [a, b] }), { kind: "left" }, "種類を読めないが基準にした結果には、判断のボタンが出ない");
    assert.deepEqual(after(a, [did(a)], { expire: { corp: T1 } }), { kind: "left" }, "画像の期限切れ");
    assert.deepEqual(after(a, [did(a)], { visual: [a], health: [a, b] }), { kind: "all_done" }, "毎日の見守りの注意ありは確認待ちに数えない");
    assert.deepEqual(after(a, [did(a)], { visual: [a], health: [a, b], kind: "release-after" }), { kind: "stay" }, "同じ結果に注意ありの判断が残っている");
    assert.deepEqual(after(a, [did(a), did(a, { auditId: "h", scope: "health" })], { visual: [a], health: [a, b], kind: "release-after" }), { kind: "next", id: b });
  });

  test("移った先の文は、記録したのが前の結果だと分かる言い方にし、基準を更新しなかった理由があれば注意の色で添える", async () => {
    const notice = async (done: string) => (await render(resultPage({ results: [], page: page(), id: ID.changed, result: row(ID.changed).result, images: {}, approvals: [], sites: [site], now: T1.toMillis(), done }))).match(/<p class="box (\w+)" role="status" data-notice="[^"]+">([^<]+)/)?.slice(1);
    assert.deepEqual(await notice("next"), ["ok", "前の結果の判断を記録しました。これは、まだ判断していない次の結果です"]);
    const [tone, text] = (await notice("next.advanced")) ?? [];
    assert.equal(tone, "warn");
    assert.match(text ?? "", /^前の結果の判断を記録しました。.*記録した承認では、「前」を撮った後に基準の画像が更新されていたため、基準は更新しません/);
    assert.equal(await notice("next.exists"), undefined);
    assert.equal(await notice("next.constructor"), undefined);
  });

  test("一覧に無い結果では前後と位置を出さず、一覧を読めなかったときはそのことを出す。どちらも一覧へ戻るリンクは出す", async () => {
    const missing = await compare(rid("corp", "c0000000000000ff"));
    assert.doesNotMatch(missing, /data-nav="(prev|next)"|件目|前の結果はありません/);
    assert.match(missing, /data-nav="list"[\s\S]*?<span>この結果は一覧に見つかりませんでした<\/span>/);
    const failed = await compare(rid("corp", "c000000000000003"), "failed");
    assert.match(failed, /data-nav="list"[\s\S]*?<span>前後の結果を読めませんでした<\/span>/);
    assert.doesNotMatch(failed, /data-nav="(prev|next)"|件目/);
  });

  test("判断の節は判断と詳細の欄に最新の判断（コメント無し）とフォームを出し、履歴（コメント付き）はその下の「判断の記録」に出す", async () => {
    const id = rid("corp", "c000000000000003");
    const approvals = [approval({ auditId: "a2", resultId: id, decision: "reject", comment: "崩れている", at: T1 }), approval({ auditId: "a1", resultId: id, comment: "最初の判断", at: T0 })];
    const out = await compare(id, rows, { approvals, summary: { ...summary, needsDecision: { visual: [id], health, unconfirmed: [] } } });
    const decide = out.slice(out.indexOf('<section class="side"'), out.indexOf("撮影時のエラー"));
    assert.match(decide, /<h2 id="h-visual">見た目の判断<\/h2><ul class="decisions"><li><strong>差し戻し<\/strong>/);
    assert.match(decide, /aria-labelledby="h-visual"/);
    assert.doesNotMatch(decide, /崩れている|最初の判断/, "最新の行にコメントを出さない");
    assert.match(out, /<section><h2>判断の記録<\/h2><h3>見た目の判断の履歴<\/h3><ul class="decisions">[\s\S]*?崩れている[\s\S]*?最初の判断/);
    assert.equal(out.match(/id="h-visual"/g)?.length, 1, "フォームの名前にする見出しは 1 つ");
    assert.equal(out.match(/id="h-health"/g)?.length, 1);
  });

  test("帯は一覧・状態・判断へのリンク・URL・表示の切り替え・前後の移動・見た目のボタンの順で、その後は画像・判断と詳細の欄の順（帯にボタンの無い判断が要る結果は、欄が先で、リンクはその判断を指す）。見出しは状態の h1 の後に判断・撮影時のエラー・違いの場所・判断の記録の順", async () => {
    const id = rid("corp", "c000000000000003");
    const r = rows.find((x) => x.id === id)!;
    const out = await render(resultPage({
      page: page({ run: { siteIds: ["corp", "biz"], shards: ["corp_prod", "biz_prod"] }, summary: { ...summary, needsDecision: { visual: [id], health, unconfirmed: [id] } }, shards: { corp_prod: shardDoc(), biz_prod: shardDoc() } }),
      id, result: { ...r.result, regions: [{ x: 1, y: 2, w: 3, h: 4 }] }, images: { before: { bucket: "artifacts", path: "b.png" }, after: { bucket: "artifacts", path: "a.png" } },
      approvals: [approval({ resultId: id, decision: "reject" })], sites: [site, biz], results: rows, now: T1.toMillis(),
    }));
    const STAGE = '<div class="stage" id="stage" tabindex="0" role="group" aria-label="画像：変化あり・注意あり・https://www.example.com/">';
    const SIDE = '<section class="side" id="side" aria-label="判断のコメントと詳細">';
    const bar = ['data-nav="list"', "<h1 ", 'class="bar-jump"', '<p class="bar-url"', '<fieldset class="views-switch"', '<nav class="pager"', '<div class="bar-decide"'];
    const ordered = (html: string, marks: readonly string[]) => {
      const at = marks.map((m) => html.indexOf(m));
      assert.ok(at.every((i) => i >= 0), JSON.stringify(at));
      assert.deepEqual(at, [...at].sort((a, b) => a - b));
    };
    // 注意あり・確認できなかったページの判断（帯にボタンが無い）が要る結果は、判断と詳細の欄を画像より前に置く
    // その結果には、欄を飛ばして画像へ移るリンクも出す
    ordered(out, [...bar, SIDE, STAGE]);
    assert.match(out, /<a class="bar-jump" href="#h-health">注意ありの判断へ<\/a><a class="bar-jump to-stage" href="#stage">画像へ<\/a>/);
    const visualOnly = await compare(id, rows, { summary: { ...summary, needsDecision: { visual: [id], health: [], unconfirmed: [] } } });
    assert.doesNotMatch(visualOnly, /href="#stage"/);
    assert.match(visualOnly, /<a class="bar-jump" href="#side">コメントと詳細へ<\/a>/);
    ordered(visualOnly, [...bar.filter((m) => !m.includes("views-switch")), '<div class="stage" id="stage" tabindex="0" role="group" aria-label="画像：変化あり・https://www.example.com/">', SIDE]);
    const none = await compare(id, rows, { summary: { ...summary, needsDecision: { visual: [], health: [], unconfirmed: [] } } });
    ordered(none, ['<div class="stage"', SIDE]);
    for (const html of [out, visualOnly, none]) assert.deepEqual([html.match(/ id="side"/g)?.length, html.match(/ id="stage"/g)?.length], [1, 1], "判断と詳細の欄と画像の領域は 1 つずつ");
    assert.deepEqual([...out.matchAll(/<h([12])[^>]*>([^<]+)/g)].map((m) => `${m[1]}:${m[2]?.trim()}`), ["1:変化あり", "2:見た目の判断", "2:注意ありの判断", "2:確認できなかったページの判断", "2:撮影時のエラー", "2:違いの場所", "2:判断の記録"]);
    assert.ok(out.indexOf("画像の保存期限：") > out.indexOf("判断の記録"), "保存期限の文は欄の末尾");
    // 各フォームのボタンは、そのフォームの見出しとコメント欄のすぐ後に置く（別の判断のボタンを、近いからと押させない）
    const sections = [...out.matchAll(/<section><h2 id="h-(\w+)">[\s\S]*?<\/section>/g)].map((m) => [m[1], m[0]] as const);
    assert.deepEqual(sections.map(([scope]) => scope), ["visual", "health", "unconfirmed"]);
    for (const [scope, html] of sections) {
      assert.match(html, new RegExp(`aria-labelledby="h-${scope}"[\\s\\S]*<textarea[\\s\\S]*<button type="submit" name="decision"[\\s\\S]*</form>`), scope);
      assert.equal(html.match(/<form /g)?.length, 1, scope);
    }
  });

  test("見た目の「承認する」「差し戻す」は帯に置いて下のフォームに結び付け、コメント欄の下にも同じボタンを置く。どちらも「承認する」だけが承認の効果の文を説明にする", async () => {
    const id = rid("corp", "c000000000000003");
    const out = await compare(id, rows, { summary: { ...summary, needsDecision: { visual: [id], health, unconfirmed: [] } } });
    assert.match(out, /<div class="bar-decide" role="group" aria-label="見た目の判断"><p class="buttons"><button type="submit" form="f-visual" name="decision" value="reject">差し戻す<\/button><button type="submit" class="primary" form="f-visual" name="decision" value="approve" aria-describedby="effect-bar">承認する<\/button><\/p><p class="note" id="effect-bar">承認すると、この画像を基準の画像にします（戻せません）<\/p><p class="note" data-draft-note hidden>下のコメント欄の内容も一緒に送ります<\/p><\/div>/);
    assert.match(out, /<form method="post" action="[^"]+" class="decide" data-decide aria-labelledby="h-visual" autocomplete="off" id="f-visual">/);
    assert.match(out, /<div class="side-decide"><p class="note" id="effect-side">承認すると、この画像を基準の画像にします（戻せません）<\/p><p class="buttons"><button type="submit" name="decision" value="reject">差し戻す<\/button><button type="submit" class="primary" name="decision" value="approve" aria-describedby="effect-side">承認する<\/button><\/p><\/div>/);
    assert.equal(out.match(/id="f-visual"/g)?.length, 1);
    // 注意ありのボタンは下のフォームの中だけ
    assert.equal(out.match(/value="waive"/g)?.length, 1);
    assert.equal(out.match(/form="f-visual"/g)?.length, 2);
  });

  test("帯には見た目の最新の判断を印で出し、基準にした後と期限切れではボタンを出さず、期限切れには「期限切れ」の印を出す", async () => {
    const id = rid("corp", "c000000000000003");
    const needs = { ...summary, needsDecision: { visual: [id], health: [], unconfirmed: [] } };
    const bar = (out: string) => out.slice(out.indexOf('<div class="bar">'), out.indexOf('<div class="stage"'));
    const rejected = bar(await compare(id, rows, { approvals: [approval({ resultId: id, decision: "reject" })], summary: needs }));
    assert.match(rejected, /<span class="badge">差し戻し（dev@example\.com・[^）]+）<\/span>/);
    assert.match(rejected, /bar-decide/);
    const baselined = bar(await compare(id, rows, { approvals: [approval({ resultId: id, baselineVersionTo: 2 })], summary: needs }));
    assert.match(baselined, /<span class="badge">承認済み（/);
    assert.doesNotMatch(baselined, /bar-decide|<button|期限切れ/);
    assert.doesNotMatch(bar(await compare(id, rows, { approvals: [approval({ resultId: id, baselineVersionTo: 2 })], summary: { ...needs, imagesExpireAt: {} } })), /期限切れ/, "基準にした後は、期限が過ぎても基準にしたことだけを出す");
    for (const [name, imagesExpireAt] of [["期限の後", { corp: T1, biz: T1 }], ["期限の無いサイト", {}]] as const) {
      const expired = bar(await compare(id, rows, { summary: { ...needs, imagesExpireAt } }));
      assert.match(expired, /<span class="badge warn">期限切れ<\/span>/, name);
      assert.doesNotMatch(expired, /bar-decide|<button/, name);
    }
    assert.doesNotMatch(bar(await compare(id, rows, { summary })), /期限切れ|bar-decide/, "見た目の判断が要らない結果");
  });

  test("「前」の画像が保存期間を過ぎた理由は、画像の領域の先頭に出す", async () => {
    const r = row(ID.changed, { status: "changed" });
    const out = await render(resultPage({ page: page(), id: r.id, result: r.result, images: { after: { bucket: "artifacts", path: "a.png" } }, beforeExpired: true, approvals: [], sites: [site], results: [], now: T1.toMillis() }));
    assert.match(out, /<div class="stage"[^>]*>\s*<p class="note">「前」の画像は保存期間が過ぎています<\/p><figure class="f-after">/);
  });

  test("URL には読める URL の全文を title で添える（1 画面に収める配置では 2 行で切るため）", async () => {
    const r = row(ID.changed, { status: "changed", url: "https://www.example.com/%E5%86%AC?a=%22" });
    const out = await render(resultPage({ results: [], page: page(), id: r.id, result: r.result, images: {}, approvals: [], sites: [site], now: T1.toMillis() }));
    assert.match(out, /<p class="bar-url" title="https:\/\/www\.example\.com\/冬\?a=%22"><a class="url" href="https:\/\/www\.example\.com\/%E5%86%AC\?a=%22"/);
  });

  test("画像を隠す規則と切り替えを出す規則は :has() を解するブラウザにだけ当て、解さないブラウザでは画像を全部出して切り替えを出さない", () => {
    const supports = APP_CSS.indexOf("@supports selector(:has(*)) {");
    const end = APP_CSS.indexOf("\n}\n", supports);
    assert.ok(supports > 0 && end > supports);
    const outside = APP_CSS.slice(0, supports) + APP_CSS.slice(end);
    const inside = APP_CSS.slice(supports, end);
    assert.match(outside, /\.views-switch \{ display: none;/);
    assert.doesNotMatch(outside, /(?:figure|frames)[^{]*\{[^}]*display: none/, "外では画像を隠さない");
    assert.match(inside, /\.views-switch, \.tools \{ display: flex; \}/);
    assert.match(inside, /\.review:has\(\.views-switch\) \.stage > figure \{ display: none; \}/);
  });

  test("一覧が 1 件だけなら前も次も端の文で出し、判断の要らない結果では判断の欄を出さない", async () => {
    const only = rows[0]!;
    const out = await compare(only.id, [only], { summary: { ...summary, needsDecision: { visual: [], health: [], unconfirmed: [] } } });
    assert.match(out, /前の結果はありません[\s\S]*?全 1 件中 1 件目[\s\S]*?次の結果はありません/);
    assert.doesNotMatch(out, /bar-decide|<form|<button/);
  });

  test("履歴が 1 件も無ければ「判断の記録」の節を出さない", async () => {
    const out = await compare(rid("corp", "c000000000000003"));
    assert.match(out, /<h2 id="h-health">注意ありの判断<\/h2><p>まだ判断されていません（毎日の見守りでは、判断しなくてもかまいません）<\/p>/);
    assert.doesNotMatch(out, /判断の記録/);
  });
});

describe("トップの本番デプロイの判定の節", () => {
  test("kind: app のサイトだけを、判定の画面へのリンクで並べる。app のサイトが無いか設定を読めなければ節を出さない", async () => {
    const out = await render(topPage({ sites: [site, biz], statuses: [], recent: [] }));
    assert.match(out, /<h2>本番デプロイの判定<\/h2>\n<ul class="sites"><li><a href="\/sites\/biz\/release">業務システム<\/a><\/li><\/ul>/);
    assert.doesNotMatch(out, /\/sites\/corp\/release/);
    for (const sites of [[site], undefined]) assert.doesNotMatch(await render(topPage({ sites, statuses: [], recent: [] })), /本番デプロイの判定/);
  });

  test("stg のある業務システムには、リリース前チェックの画面へのリンクを並べる", async () => {
    const withStg = { ...biz, environments: { ...biz.environments, stg: { baseUrl: "https://stg.biz.example.com", versionUrl: "/v", apiOrigins: [], expectedErrors: [] } } };
    const out = await render(topPage({ sites: [withStg], statuses: [], recent: [] }));
    assert.match(out, /<li><a href="\/sites\/biz\/release">業務システム<\/a>（<a href="\/sites\/biz\/release-check">リリース前チェック<\/a>）<\/li>/);
  });
});

describe("失敗・撮影中の run の次にすること", () => {
  test("リリース前チェックの「後」の失敗は同じ「前」での押し直しを、「前」の失敗は種類ごとの表示に任せて出さず、ほかは運用チームへの連絡を出す", async () => {
    const failed = (kind: string) => render(runPage({ now: T1.toMillis(), page: page({ run: { kind, state: "failed" } }), results: [], approvals: [], sites: [site] }));
    assert.match(await failed("release-after"), /次にすること：同じ「前」で押し直してください。続くときは運用チームに連絡してください/);
    assert.doesNotMatch(await failed("release-before"), /次にすること/);
    assert.match(await failed("daily"), /次にすること：運用チームに連絡してください/);
  });

  test("撮影中の「前」は、種類ごとの表示があれば「撮影中です。」を重ねない", async () => {
    const active = (kind: string, extra: string) => render(runPage({ now: T1.toMillis(), page: page({ run: { kind, state: "active", completedAt: undefined } }), results: [], approvals: [], sites: [site], extra: extra as never }));
    assert.doesNotMatch(await active("release-before", "<p>x</p>"), /<p class="box">撮影中です。<\/p>/);
    assert.match(await active("release-after", "<p>x</p>"), /<p class="box">撮影中です。<\/p>/);
  });
});
