import assert from "node:assert/strict";
import { test } from "node:test";
import { BaselineKey } from "../../src/poc/baseline-key.ts";
import { decodePng, encodePng, type DiffOptions, type Image } from "@vg/shared/diff";
import { judgeShot, missingEntries, missingPage, planAdopt, type MissingEntry } from "../../src/poc/judge.ts";
import type { CompletedRun, PageRecord, PageResult } from "../../src/poc/result.ts";
import { RunId } from "../../src/poc/run-id.ts";
import type { Shot } from "../../src/shoot.ts";
import type { BaselineEntry, Baselines } from "../../src/poc/store.ts";

const OPT = { pixelThreshold: 0.1, shiftTolerancePx: 0, dilatePx: 0, minRegionPx: 1 } as const satisfies DiffOptions;

function blank(width: number, height: number): Image {
  return { width, height, data: new Uint8Array(width * height * 4).fill(255) };
}
/** 白地に、4px おきに黒い 1px の点を count 個打った PNG。点はそれぞれ別の領域になる。 */
function dots(count: number): Buffer {
  const img = blank(40, 40);
  for (let i = 0; i < count; i++) img.data.set([0, 0, 0, 255], ((((i / 10) | 0) * 4) * 40 + (i % 10) * 4) * 4);
  return encodePng(img);
}
const image = dots(0);

const okShot = {
  url: "https://example.com/a", viewport: "desktop", kind: "ok", image, shots: 1, httpStatus: 200,
  blocked: { total: 0, items: [] }, failedResources: { total: 0, items: [] }, consoleErrors: { total: 0, items: [] },
} as const satisfies Shot;

const KEY = BaselineKey.of(okShot.url, okShot.viewport);
const names = (images: readonly { name: string }[]) => images.map((f) => f.name);

test("撮影が確認できなかったページは、基準画像と比べずに unconfirmed とし、理由と撮れた画像・不安定の差の画像を残す", () => {
  const unstableDiff = Buffer.from("diff");
  const shot = { ...okShot, kind: "unconfirmed", reason: "unstable", unstableDiff } as const satisfies Shot;
  const { page, images } = judgeShot(shot, dots(1), OPT);
  assert.ok(page.kind === "unconfirmed");
  assert.equal(page.reason, "unstable");
  assert.deepEqual(page.files, { after: `${KEY}.png`, diff: `${KEY}.diff.png` });
  assert.deepEqual(images, [{ name: `${KEY}.png`, data: image }, { name: `${KEY}.diff.png`, data: unstableDiff }]);
});

test("途中までしか撮れなかったページは、理由と、撮れた画像だけを残す", () => {
  const shot = { ...okShot, kind: "unconfirmed", reason: "too_tall" } as const satisfies Shot;
  const { page, images } = judgeShot(shot, dots(1), OPT);
  assert.ok(page.kind === "unconfirmed");
  assert.equal(page.reason, "too_tall");
  assert.deepEqual(page.files, { after: `${KEY}.png` });
  assert.deepEqual(images, [{ name: `${KEY}.png`, data: image }]);
});

test("撮影の HTTP ステータスと最終 URL を、ページの結果に写す", () => {
  const { image: _, ...noImage } = okShot;
  const httpError = { ...noImage, kind: "unconfirmed", reason: "http_error", httpStatus: 404 } as const satisfies Shot;
  const offOrigin = { ...noImage, kind: "unconfirmed", reason: "off_origin", httpStatus: 200, finalUrl: "https://other.example/x" } as const satisfies Shot;
  const pageOfShot = (shot: Shot) => {
    const { page } = judgeShot(shot, undefined, OPT);
    assert.ok(page.kind === "unconfirmed");
    return [page.reason, page.httpStatus, page.finalUrl];
  };
  assert.deepEqual(pageOfShot(httpError), ["http_error", 404, undefined]);
  assert.deepEqual(pageOfShot(offOrigin), ["off_origin", 200, "https://other.example/x"]);
});

test("画像が撮れずに確認できなかったページは、書く画像が無い", () => {
  const { image: _, ...noImage } = okShot;
  const shot = { ...noImage, kind: "unconfirmed", reason: "error", error: "timeout" } as const satisfies Shot;
  const { page, images } = judgeShot(shot, undefined, OPT);
  assert.ok(page.kind === "unconfirmed");
  assert.equal(page.error, "timeout");
  assert.deepEqual(page.files, {});
  assert.deepEqual(images, []);
});

test("基準画像が無い（baselines.json に無い、または画像のファイルが無い）ページは new で、撮った画像だけを残す", () => {
  const { page, images } = judgeShot(okShot, undefined, OPT);
  assert.equal(page.kind, "new");
  assert.deepEqual(page.files, { after: `${KEY}.png` });
  assert.deepEqual(names(images), [`${KEY}.png`]);
});

test("基準画像が PNG として読めない（途中までしか書かれていない）ページは new で、撮った結果を捨てない", () => {
  const { page, images } = judgeShot(okShot, Buffer.from("\x89PNG\r\n"), OPT);
  assert.equal(page.kind, "new");
  assert.deepEqual(names(images), [`${KEY}.png`]);
});

test("基準画像と変わらないページは unchanged で、撮った画像だけを残す", () => {
  const { page, images } = judgeShot(okShot, dots(0), OPT);
  assert.equal(page.kind, "unchanged");
  assert.deepEqual(page.files, { after: `${KEY}.png` });
  assert.deepEqual(names(images), [`${KEY}.png`]);
  assert.ok(!("regions" in page));
});

test("基準画像から変わったページは changed で、基準画像と差の画像も残し、領域は 50 件で切って総数を regionCount に残す", () => {
  const baseline = dots(60);
  const { page, images } = judgeShot(okShot, baseline, OPT);
  assert.ok(page.kind === "changed");
  assert.equal(page.regions.length, 50);
  assert.equal(page.regionCount, 60);
  assert.deepEqual(page.files, { after: `${KEY}.png`, before: `${KEY}.before.png`, diff: `${KEY}.diff.png` });
  assert.deepEqual(names(images), [`${KEY}.png`, `${KEY}.before.png`, `${KEY}.diff.png`]);
  assert.equal(images[1].data, baseline);
  const diff = decodePng(images[2].data);
  assert.deepEqual([diff.width, diff.height], [40, 40]);
});

const OLD_RUN = RunId.schema.parse("20261101-090000");
const RUN = RunId.schema.parse("20261103-090000");
const URL_OF = (path: string) => `https://www.example.co.jp${path}`;
const keyOf = (path: string) => BaselineKey.of(URL_OF(path), "desktop");
const entryOf = (path: string) => ({ url: URL_OF(path), viewport: "desktop", runId: OLD_RUN }) as const satisfies BaselineEntry;
const baselinesOf = (...paths: string[]): Baselines => new Map(paths.map((p) => [keyOf(p), entryOf(p)]));

test("集めた URL に無い基準画像と、画面幅が今の設定に無い基準画像は missing", () => {
  const baselines = baselinesOf("/kept", "/gone");
  assert.deepEqual(missingEntries(baselines, new Set([URL_OF("/kept")]), ["desktop", "mobile"]), [{ key: keyOf("/gone"), url: URL_OF("/gone"), viewport: "desktop" }]);
  assert.deepEqual(missingEntries(baselines, new Set([URL_OF("/kept"), URL_OF("/gone")]), ["mobile"]).map((m) => m.key), [keyOf("/kept"), keyOf("/gone")]);
});

test("集めた URL にあり、画面幅も今の設定にある基準画像は missing にしない", () => {
  assert.deepEqual(missingEntries(baselinesOf("/kept"), new Set([URL_OF("/kept")]), ["desktop"]), []);
});

test("missing のページは、基準画像の写しがあればそのファイル名を、無ければ空の files を持つ", () => {
  const entry = { key: keyOf("/gone"), url: URL_OF("/gone"), viewport: "desktop" } as const satisfies MissingEntry;
  assert.deepEqual(missingPage(entry, true), { ...entry, kind: "missing", files: { before: `${keyOf("/gone")}.before.png` } });
  assert.deepEqual(missingPage(entry, false), { ...entry, kind: "missing", files: {} });
});

const record = { shots: 2, blocked: { total: 0, items: [] }, failedResources: { total: 0, items: [] }, consoleErrors: { total: 0, items: [] } } as const satisfies PageRecord;
const pageOf = (path: string) => ({ key: keyOf(path), url: URL_OF(path), viewport: "desktop" }) as const satisfies Pick<PageResult, "key" | "url" | "viewport">;
const newPage = { ...pageOf("/new"), ...record, kind: "new", files: { after: "new.png" } } as const satisfies PageResult;
const changedPage = { ...pageOf("/changed"), ...record, kind: "changed", files: { after: "changed.png", before: "b.png", diff: "d.png" }, regions: [], regionCount: 1 } as const satisfies PageResult;
const missingGone = { ...pageOf("/gone"), kind: "missing", files: {} } as const satisfies PageResult;
const unchangedPage = { ...pageOf("/same"), ...record, kind: "unchanged", files: { after: "same.png" } } as const satisfies PageResult;
const unconfirmedPage = { ...pageOf("/shaky"), ...record, kind: "unconfirmed", reason: "unstable", files: { after: "shaky.png", diff: "d.png" } } as const satisfies PageResult;
const runOf = (pages: PageResult[]) => ({
  kind: "completed", runId: RUN, siteId: "fx", siteName: "テスト", startedAt: "2026-11-03T00:00:00Z", finishedAt: "",
  urlCount: 0, selectedCount: 0, offOriginCount: 0, skippedCount: 0, pages,
} as const satisfies CompletedRun);

test("new と changed は画像を写して基準画像にし、runId を記録する", () => {
  const plan = planAdopt(runOf([newPage, changedPage]), baselinesOf("/changed"));
  assert.deepEqual(plan.copies, [keyOf("/new"), keyOf("/changed")]);
  assert.deepEqual(plan.removes, []);
  assert.deepEqual(plan.baselines, new Map([
    [keyOf("/changed"), { url: URL_OF("/changed"), viewport: "desktop", runId: RUN }],
    [keyOf("/new"), { url: URL_OF("/new"), viewport: "desktop", runId: RUN }],
  ]));
});

test("missing は基準画像から外す", () => {
  const plan = planAdopt(runOf([missingGone]), baselinesOf("/gone", "/kept"));
  assert.deepEqual(plan.copies, []);
  assert.deepEqual(plan.removes, [keyOf("/gone")]);
  assert.deepEqual([...plan.baselines.keys()], [keyOf("/kept")]);
});

test("unchanged と unconfirmed は、画像があっても基準画像を変えない", () => {
  const before = baselinesOf("/same", "/shaky");
  const plan = planAdopt(runOf([unchangedPage, unconfirmedPage]), before);
  assert.deepEqual([plan.copies, plan.removes], [[], []]);
  assert.deepEqual(plan.baselines, before);
});

test("採用の計画を立てても、渡した一覧は書き換えない", () => {
  const before = baselinesOf("/changed", "/gone");
  planAdopt(runOf([newPage, changedPage, missingGone]), before);
  assert.deepEqual(before, baselinesOf("/changed", "/gone"));
});
