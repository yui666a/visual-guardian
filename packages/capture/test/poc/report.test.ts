import assert from "node:assert/strict";
import { test } from "node:test";
import { BaselineKey } from "../../src/poc/baseline-key.ts";
import { buildMessage } from "../../src/poc/notify.ts";
import { renderReport } from "../../src/poc/report.ts";
import type { PageRecord, PageResult, RunResult } from "../../src/poc/result.ts";
import { RunId } from "../../src/poc/run-id.ts";

const url = "https://www.example.co.jp/a";
const id = { key: BaselineKey.of(url, "desktop"), url, viewport: "desktop" } as const satisfies Pick<PageResult, "key" | "url" | "viewport">;
const record = { shots: 2, blocked: { total: 0, items: [] }, failedResources: { total: 0, items: [] }, consoleErrors: { total: 0, items: [] } } as const satisfies PageRecord;

const changed = { ...id, ...record, kind: "changed", files: { after: "a.png", before: "b.png", diff: "d.png" }, regions: [], regionCount: 1 } as const satisfies PageResult;
const unstable = { ...id, ...record, kind: "unconfirmed", reason: "unstable", files: { after: "a.png", diff: "d.png" } } as const satisfies PageResult;
const tooTall = { ...id, ...record, kind: "unconfirmed", reason: "too_tall", files: { after: "a.png" } } as const satisfies PageResult;
const failed = { ...id, ...record, kind: "unconfirmed", reason: "http_error", httpStatus: 404, files: {} } as const satisfies PageResult;
const added = { ...id, ...record, kind: "new", files: { after: "a.png" } } as const satisfies PageResult;
const unchanged = { ...id, ...record, kind: "unchanged", files: { after: "a.png" } } as const satisfies PageResult;
const missing = { ...id, kind: "missing", files: { before: "b.png" } } as const satisfies PageResult;
const missingWithoutImage = { ...id, kind: "missing", files: {} } as const satisfies PageResult;

const run = (pages: PageResult[]) => ({
  kind: "completed", runId: RunId.schema.parse("20261103-090000"), siteId: "x", siteName: "X", startedAt: "2026-11-03T00:00:00Z", finishedAt: "",
  urlCount: 1, selectedCount: 1, offOriginCount: 0, skippedCount: 0, pages,
} as const satisfies RunResult);
/** 並んだ画像の [ファイル名, 見出し]。 */
const figures = (page: PageResult) =>
  [...renderReport(run([page])).matchAll(/<img src="([^"]+)"[^>]*><figcaption>([^<]+)<\/figcaption>/g)].map((m) => [m[1], m[2]]);

test("変化ありは、前（基準）・後（今回）・違いの 3 枚を並べる", () => {
  assert.deepEqual(figures(changed), [["b.png", "前（基準）"], ["a.png", "後（今回）"], ["d.png", "違い（赤枠）"]]);
});

test("確認できなかったページは、撮れた画像と揺れた場所があれば並べ、無ければ画像を出さない", () => {
  assert.deepEqual(figures(unstable), [["a.png", "今回"], ["d.png", "揺れた場所（赤枠）"]]);
  assert.deepEqual(figures(tooTall), [["a.png", "今回"]]);
  assert.deepEqual(figures(failed), []);
  assert.match(renderReport(run([failed])), /ページがエラーを返しました（404）/);
});

test("新しいページと異常なしは、今回の 1 枚を出す", () => {
  assert.deepEqual(figures(added), [["a.png", "今回"]]);
  assert.deepEqual(figures(unchanged), [["a.png", "今回"]]);
});

test("見つからなくなったページは、基準画像があれば出す", () => {
  assert.deepEqual(figures(missing), [["b.png", "前（基準）"]]);
  assert.deepEqual(figures(missingWithoutImage), []);
});

test("結果は、変化あり・確認できなかった・新しい・見つからなくなった・異常なしの順に並べる", () => {
  const html = renderReport(run([unchanged, missing, added, failed, changed]));
  assert.deepEqual([...html.matchAll(/<h2>([^（]+)（1 件）<\/h2>/g)].map((m) => m[1]), ["変化あり", "確認できなかった", "新しいページ", "見つからなくなった", "異常なし"]);
});

test("サイトマップの失敗で転送先があるとき、画面は理由に、通知は別のコードスパンに転送先を出す", () => {
  const failedRun = {
    kind: "sitemap_failed", runId: RunId.schema.parse("20261103-090000"), siteId: "x", siteName: "X", startedAt: "2026-11-03T00:00:00Z", finishedAt: "",
    sitemapFailure: { kind: "http_status", url: "https://www.example.co.jp/s.xml", status: 301, location: "https://www.example.co.jp/x.xml" },
  } as const satisfies RunResult;
  assert.match(renderReport(failedRun), /サーバーがエラーを返しました（301 → https:\/\/www\.example\.co\.jp\/x\.xml）/);
  assert.equal(buildMessage(failedRun).split("\n")[1], "- `https://www.example.co.jp/s.xml` サーバーがエラーを返しました（301） 転送先 `https://www.example.co.jp/x.xml`");
});

test("件数の上限で撮らなかったページと、別のサイトの URL の数を、画面に出す", () => {
  const html = renderReport({ ...run([unchanged]), skippedCount: 3, offOriginCount: 2 });
  assert.match(html, /件数の上限のため、3 ページは撮っていません。/);
  assert.match(html, /別のサイトの URL が 2 件あり、撮っていません。/);
});

test("撮ったページは、どの結果でも詳しい記録を出す", () => {
  const consoleErrors = { total: 1, items: ["boom"] } as const satisfies PageRecord["consoleErrors"];
  for (const page of [changed, unstable, added, unchanged]) assert.match(renderReport(run([{ ...page, consoleErrors }])), /<summary>詳しい記録<\/summary>.*画面のエラー（1 件）.*boom/, page.kind);
});

test("別のサイトへ移動したページは、移動先を出す", () => {
  const moved = { ...id, ...record, kind: "unconfirmed", reason: "off_origin", finalUrl: "https://other.example/x", files: {} } as const satisfies PageResult;
  assert.match(renderReport(run([moved])), /別のサイトへ移動しました<br>移動先: <code>https:\/\/other\.example\/x<\/code>/);
});
