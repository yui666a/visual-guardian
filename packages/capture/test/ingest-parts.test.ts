import assert from "node:assert/strict";
import { test } from "node:test";
import { compare, encodePng, type Image, type Region } from "@vg/shared/diff";
import type { Manifest, ManifestPage } from "@vg/shared/manifest";
import { pageKey } from "@vg/shared/models";
import {
  capRegions, missingFromBaselines, missingFromBefore, notifyCrop, planPage, pngSize, shardCounts, shouldCompareCarry, shrunk,
  toResultLists, UNREADABLE_VERSION, verifiedVersion,
} from "../src/ingest.ts";
import { parseBaselineId, type BaselineEntry, type BeforeResult, type VisualDecision } from "@vg/shared/store";

const BASE = "https://www.example.com";
const url = (path: string) => `${BASE}${path}`;
const axes = { roles: ["anon"], viewports: ["desktop", "mobile"] } as const;

const solid = (width: number, height: number, v = 255): Image => ({ width, height, data: new Uint8Array(width * height * 4).fill(v) });

test("pngSize は、pngjs が書いた PNG の IHDR から幅と高さを読む", () => {
  assert.deepEqual(pngSize(encodePng(solid(37, 11))), { width: 37, height: 11 });
});

test("pngSize は、33 バイト未満・署名の違い・IHDR が先頭に無い・幅か高さが 0 のとき undefined を返す", () => {
  const png = encodePng(solid(2, 2));
  assert.equal(pngSize(png.subarray(0, 23)), undefined);
  const badSig = Buffer.from(png);
  badSig[1] = 0;
  assert.equal(pngSize(badSig), undefined);
  const badChunk = Buffer.from(png);
  badChunk[12] = 0x58;
  assert.equal(pngSize(badChunk), undefined);
  const zeroWidth = Buffer.from(png);
  zeroWidth.writeUInt32BE(0, 16);
  assert.equal(pngSize(zeroWidth), undefined);
  const zeroHeight = Buffer.from(png);
  zeroHeight.writeUInt32BE(0, 20);
  assert.equal(pngSize(zeroHeight), undefined);
});

/** IHDR（任意の値）と IEND だけの PNG。CRC は確かめないので 0 にする */
const pngChunks = (...chunks: readonly (readonly [string, Buffer])[]): Buffer => Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  ...chunks.map(([type, data]) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, data, Buffer.alloc(4)]);
  }),
]);
const ihdr = (width: number, height: number, bitDepth = 8, interlace = 0): Buffer => {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(width, 0);
  d.writeUInt32BE(height, 4);
  d[8] = bitDepth;
  d[9] = 6;
  d[12] = interlace;
  return d;
};

test("pngSize は、IHDR が先頭に 1 つだけで、8bit でインターレースが無く、IEND で終わる PNG だけを受け付ける", () => {
  assert.deepEqual(pngSize(pngChunks(["IHDR", ihdr(10, 20)], ["IEND", Buffer.alloc(0)])), { width: 10, height: 20 });
  assert.deepEqual(pngSize(pngChunks(["IHDR", ihdr(10, 20)], ["IDAT", Buffer.alloc(5)], ["IEND", Buffer.alloc(0)])), { width: 10, height: 20 });
  // 2 つ目の IHDR で寸法を上書きして、寸法の確かめを迂回させない
  assert.equal(pngSize(pngChunks(["IHDR", ihdr(10, 20)], ["IHDR", ihdr(20_000, 20_000)], ["IEND", Buffer.alloc(0)])), undefined);
  // インターレースの PNG は、pngjs が展開の大きさに上限を付けずに展開する
  assert.equal(pngSize(pngChunks(["IHDR", ihdr(10, 20, 8, 1)], ["IEND", Buffer.alloc(0)])), undefined);
  assert.equal(pngSize(pngChunks(["IHDR", ihdr(10, 20, 16)], ["IEND", Buffer.alloc(0)])), undefined);
  assert.equal(pngSize(pngChunks(["IHDR", ihdr(10, 20)], ["IDAT", Buffer.alloc(5)])), undefined);
  assert.equal(pngSize(pngChunks(["IHDR", ihdr(10, 20)], ["IDAT", Buffer.alloc(5)]).subarray(0, 40)), undefined);
  assert.equal(pngSize(pngChunks(["IHDR", Buffer.alloc(12)], ["IEND", Buffer.alloc(0)])), undefined);
  // IEND の後ろにバイトがあると pngjs は例外にする
  assert.equal(pngSize(Buffer.concat([pngChunks(["IHDR", ihdr(10, 20)], ["IEND", Buffer.alloc(0)]), Buffer.from([0])])), undefined);
});

test("parseBaselineId は、{siteId}_{env}_{role}_{viewport}_{pageKey} を分け、形が違えば undefined を返す", () => {
  assert.deepEqual(parseBaselineId("s1_prod_anon_desktop_0123456789abcdef", "s1", "prod"), { role: "anon", viewport: "desktop", pageKey: "0123456789abcdef" });
  for (const id of [
    "s1_prod_anon_desktop", "s1_prod_anon_desktop_0123456789abcdef_x", "s2_prod_anon_desktop_0123456789abcdef", "s1_stg_anon_desktop_0123456789abcdef",
    "s1_prod_Anon_desktop_0123456789abcdef", "s1_prod_anon_watch_0123456789abcdef", "s1_prod_anon_desktop_0123456789ABCDEF", "s1_prod_anon_desktop_0123",
  ]) assert.equal(parseBaselineId(id, "s1", "prod"), undefined, id);
});

const baseline = (path: string, over: Partial<BaselineEntry> = {}): BaselineEntry => {
  const p = { role: "anon", viewport: "desktop", pageKey: pageKey(url(path)), ...over } as const;
  return { id: `s1_prod_${p.role}_${p.viewport}_${p.pageKey}`, url: url(path), version: 1, retired: false, ...p, ...over };
};
const keys = (...paths: string[]) => new Set(paths.map((p) => pageKey(url(p))));

test("missingFromBaselines は、集めた URL に無いか、ロールか画面幅が設定に無い基準画像を見つからなくなったページにし、retired は数えない", () => {
  const removedViewport = baseline("/a", { viewport: "tablet" });
  const removedRole = baseline("/a", { role: "admin" });
  const gone = baseline("/gone");
  const retiredGone = baseline("/old", { retired: true });
  const m = missingFromBaselines([baseline("/a"), gone, retiredGone, removedViewport, removedRole], keys("/a"), axes);
  assert.deepEqual(m.missing.map((b) => b.id).sort(), [gone.id, removedViewport.id, removedRole.id].sort());
  assert.equal(m.configuredCount, 2);
  assert.equal(m.goneCount, 1);
});

test("縮小の確認は、ちょうど 50% では縮小にならず、50% を超えると縮小になり、分母が 0 なら確かめない", () => {
  const half = missingFromBaselines([baseline("/a"), baseline("/b")], keys("/a"), axes);
  assert.equal(shrunk(half), false);
  const over = missingFromBaselines([baseline("/a"), baseline("/b"), baseline("/c")], keys("/a"), axes);
  assert.equal(shrunk(over), true);
  assert.equal(shrunk(missingFromBaselines([], keys("/a"), axes)), false);
  // 設定から外した画面幅の基準画像は分母にも分子にも入らない
  const outOfConfig = missingFromBaselines([baseline("/a"), baseline("/x", { viewport: "tablet" }), baseline("/y", { viewport: "tablet" })], keys("/a"), axes);
  assert.equal(shrunk(outOfConfig), false);
  assert.equal(outOfConfig.missing.length, 2);
});

const before = (path: string, over: Partial<Omit<BeforeResult, "status" | "shot">> & Readonly<{ status?: "unconfirmed" }> = {}): BeforeResult => {
  const common = { id: `s1_stg_anon_desktop_${pageKey(url(path))}`, url: url(path), role: "anon", viewport: "desktop", ...over } as const;
  return over.status === "unconfirmed" ? { ...common, status: "unconfirmed" } : { ...common, status: "captured", shot: `shot${path}` };
};

test("missingFromBefore は、今回の urls に無い「前」のページと、設定に無いロールの「前」のページを返し、urls にあって撮らなかったページは返さない", () => {
  const gone = before("/gone");
  const oldRole = before("/a", { role: "admin" });
  const notShotButCollected = before("/later");
  const got = missingFromBefore([before("/a"), gone, oldRole, notShotButCollected], keys("/a", "/later"), axes);
  assert.deepEqual(got.map((b) => b.id).sort(), [gone.id, oldRole.id].sort());
});

test("planPage: 毎日の見守りは、retired でない基準画像があれば比べ、無いか retired だけなら new にする", () => {
  assert.deepEqual(planPage("daily", undefined, { kind: "baseline", baseline: baseline("/a", { version: 0 }) }), { kind: "compare_baseline", baselineVersion: 0 });
  assert.deepEqual(planPage("daily", undefined, { kind: "baseline", baseline: baseline("/a", { version: 3 }) }), { kind: "compare_baseline", baselineVersion: 3 });
  assert.deepEqual(planPage("daily", undefined, { kind: "baseline", baseline: baseline("/a", { retired: true, version: 5 }) }), { kind: "new", baselineVersion: 5 });
  assert.deepEqual(planPage("daily", undefined, { kind: "baseline", baseline: undefined }), { kind: "new" });
});

test("planPage: 理由のあるページは、その理由の unconfirmed にし、比べていないので基準画像の版を持たない", () => {
  assert.deepEqual(planPage("daily", "unstable", { kind: "baseline", baseline: baseline("/a", { version: 2 }) }), { kind: "unconfirmed", reason: "unstable" });
  assert.deepEqual(planPage("daily", "timeout", { kind: "baseline", baseline: undefined }), { kind: "unconfirmed", reason: "timeout" });
});

test("planPage: 「前」の撮影は captured にし、retired でない基準画像の版だけを記録する", () => {
  assert.deepEqual(planPage("release-before", undefined, { kind: "baseline", baseline: baseline("/a", { version: 4 }) }), { kind: "captured", baselineVersion: 4 });
  assert.deepEqual(planPage("update-before", undefined, { kind: "baseline", baseline: baseline("/a", { version: 4, retired: true }) }), { kind: "captured" });
});

test("planPage: 「後」は、「前」が無ければ new、captured でなければ no_before、captured なら「前」の画像と比べる", () => {
  assert.deepEqual(planPage("update-after", undefined, { kind: "before", before: undefined }), { kind: "new" });
  assert.deepEqual(planPage("update-after", undefined, { kind: "before", before: before("/a", { status: "unconfirmed" }) }), { kind: "unconfirmed", reason: "no_before" });
  assert.deepEqual(planPage("update-after", undefined, { kind: "before", before: before("/a", { baselineVersion: 5 }) }), { kind: "compare_before", shot: "shot/a", baselineVersion: 5 });
  assert.deepEqual(planPage("release-after", undefined, { kind: "before", before: before("/a") }), { kind: "compare_before", shot: "shot/a" });
});

test("planPage: 「後」のページに理由があれば、「前」が無くても captured でなくても、その理由のままにする", () => {
  assert.deepEqual(planPage("release-after", "denied", { kind: "before", before: undefined }), { kind: "unconfirmed", reason: "denied" });
  assert.deepEqual(planPage("release-after", "denied", { kind: "before", before: before("/a", { status: "unconfirmed" }) }), { kind: "unconfirmed", reason: "denied" });
});

const decision = (over: Partial<VisualDecision>): VisualDecision => ({ resultId: "r1", scope: "visual", decision: "approve", atMillis: 1, ...over });

test("shouldCompareCarry は、前回が changed で、その結果の見た目の最新の判断が承認でないときだけ真", () => {
  assert.equal(shouldCompareCarry("changed", "r1", []), true);
  assert.equal(shouldCompareCarry("unchanged", "r1", []), false);
  assert.equal(shouldCompareCarry(undefined, "r1", []), false);
  assert.equal(shouldCompareCarry("changed", "r1", [decision({ atMillis: 1 }), decision({ decision: "reject", atMillis: 2 })]), true);
  assert.equal(shouldCompareCarry("changed", "r1", [decision({ decision: "reject", atMillis: 1 }), decision({ atMillis: 2 })]), false);
  assert.equal(shouldCompareCarry("changed", "r1", [decision({ scope: "health" })]), true);
  assert.equal(shouldCompareCarry("changed", "r1", [decision({ resultId: "r2" })]), true);
});

const emptyList = { items: [], total: 0 };
const page = (path: string, over: Partial<ManifestPage> = {}): ManifestPage => ({
  url: url(path), role: "anon", viewport: "desktop",
  healthIssues: emptyList, blockedRequests: emptyList, failedResources: emptyList, console: emptyList, ignoreCandidates: emptyList,
  ...over,
});

test("toResultLists は、manifest の一覧を写して総件数を付け、切られた一覧にだけ truncated を付ける", () => {
  const lists = toResultLists(page("/a", {
    console: { items: ["e1"], total: 3 },
    blockedRequests: { items: [{ reason: "write", method: "POST", url: url("/api") }], total: 1 },
    healthIssues: { items: [], total: 2 },
  }));
  assert.deepEqual(lists.console, ["e1"]);
  assert.equal(lists.consoleTotal, 3);
  assert.equal(lists.blockedRequestsTotal, 1);
  assert.equal(lists.healthIssuesTotal, 2);
  assert.deepEqual(lists.truncated, { console: true, healthIssues: true });
});

test("capRegions は、帯でない領域を面積の大きい順に並べてから切る", () => {
  const got = capRegions([{ x: 0, y: 0, w: 20, h: 20 }, { x: 0, y: 0, w: 40, h: 40 }, { x: 0, y: 0, w: 30, h: 30 }]);
  assert.deepEqual(got.regions.map((r) => r.w), [40, 30, 20]);
});

test("capRegions は、帯でない領域を 50 件に切り、帯は件数に関わらず残し、帯を含む総件数を付ける", () => {
  const inner: Region[] = Array.from({ length: 60 }, (_, i) => ({ x: i, y: 0, w: 30, h: 30 }));
  const bands: Region[] = [{ x: 100, y: 0, w: 2, h: 500, band: true }, { x: 0, y: 499, w: 100, h: 1, band: true }];
  const got = capRegions([...inner, ...bands]);
  assert.equal(got.regions.length, 52);
  assert.deepEqual(got.regions.slice(-2), [{ x: 100, y: 0, w: 2, h: 500 }, { x: 0, y: 499, w: 100, h: 1 }]);
  assert.ok(got.regions.every((r) => !("band" in r)));
  assert.equal(got.regionsTotal, 62);
  assert.equal(got.truncated, true);
  assert.equal(capRegions(bands).truncated, false);
});

const okManifest = (pages: ManifestPage[], shootSeconds = 60): Extract<Manifest, { status: "ok" }> => ({
  status: "ok", runId: "r", shardId: "s1_prod", imageDigest: "d", urls: [], urlCount: 0, offOriginUrlCount: 0, skippedUrlCount: 0, shootSeconds, pages,
});

test("shardCounts は、止めた通信の総件数を足し、全ページがログインの失敗か設定の確認待ちのロールを挙げ、画像のあるページの数で撮影の秒数を割る", () => {
  const counts = shardCounts(okManifest([
    page("/a", { role: "admin", unconfirmedReason: "login_failed", blockedRequests: { items: [], total: 4 } }),
    page("/b", { role: "admin", unconfirmedReason: "login_failed" }),
    page("/a", { role: "staff", unconfirmedReason: "login_failed" }),
    page("/b", { role: "staff" }),
    page("/c", { role: "staff", unconfirmedReason: "unstable", blockedRequests: { items: [], total: 1 } }),
    page("/a", { role: "guest", unconfirmedReason: "pin_mismatch" }),
    page("/b", { role: "guest", unconfirmedReason: "login_failed" }),
  ], 30), ["admin", "staff", "viewer", "guest"]);
  assert.equal(counts.blockedCount, 5);
  assert.deepEqual(counts.loginFailedRoles, ["admin", "guest"]);
  assert.equal(counts.pageSeconds, 15);
});

test("shardCounts は、画像のあるページが 0 件なら pageSeconds を持たない", () => {
  assert.equal("pageSeconds" in shardCounts(okManifest([page("/a", { unconfirmedReason: "timeout" })]), ["anon"]), false);
});

test("verifiedVersion は、40 桁の 16 進だけを残し、それ以外と無いときは unreadable にする", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  assert.equal(verifiedVersion(sha), sha);
  assert.equal(verifiedVersion(` ${sha}\n`), sha);
  assert.equal(verifiedVersion("@all"), UNREADABLE_VERSION);
  assert.equal(verifiedVersion(undefined), UNREADABLE_VERSION);
});

test("notifyCrop は、高さ 27,000px の差分画像から、赤枠の周りを長辺 2,000px 以下で切り出す", () => {
  const diff = solid(1440, 27_000);
  const got = notifyCrop(diff, [{ x: 100, y: 20_000, w: 300, h: 200 }]);
  assert.ok(got);
  assert.deepEqual([got.width, got.height], [500, 400]);
  const tall = notifyCrop(diff, [{ x: 0, y: 0, w: 50, h: 26_000 }]);
  assert.ok(tall);
  assert.ok(Math.max(tall.width, tall.height) <= 2_000);
});

test("notifyCrop は、「後」の下端に接する帯でも差分画像の範囲に収まり、例外にならない", () => {
  const diff = solid(375, 1000);
  const got = notifyCrop(diff, [{ x: 0, y: 999, w: 375, h: 1, band: true }]);
  assert.ok(got);
  assert.ok(got.width <= 375 && got.height <= 1000);
});

test("notifyCrop は、高さ全体の右の帯があっても、帯でない領域の周りだけを切り出す", () => {
  const diff = solid(1441, 27_000);
  const got = notifyCrop(diff, [{ x: 200, y: 300, w: 50, h: 50 }, { x: 1440, y: 0, w: 1, h: 27_000, band: true }]);
  assert.ok(got);
  assert.deepEqual([got.width, got.height], [250, 250]);
});

test("notifyCrop は、離れた 2 つの領域を囲む矩形を切り出し、帯だけのときは帯の周りを切り出す", () => {
  const diff = solid(1000, 5000);
  const two = notifyCrop(diff, [{ x: 100, y: 100, w: 10, h: 10 }, { x: 800, y: 4000, w: 10, h: 10 }]);
  assert.ok(two);
  assert.equal(two.height, 2000);
  const bandOnly = notifyCrop(diff, [{ x: 0, y: 4990, w: 1000, h: 10, band: true }]);
  assert.ok(bandOnly);
  assert.deepEqual([bandOnly.width, bandOnly.height], [1000, 110]);
  assert.equal(notifyCrop(diff, []), undefined);
});

test("notifyCrop の切り出しは、差分画像の同じ位置の画素を写す", () => {
  const diff = solid(400, 400, 0);
  const k = (150 * 400 + 150) * 4;
  diff.data.set([255, 0, 0, 255], k);
  const got = notifyCrop(diff, [{ x: 150, y: 150, w: 1, h: 1 }]);
  assert.ok(got);
  const o = (100 * got.width + 100) * 4;
  assert.deepEqual([...got.data.subarray(o, o + 4)], [255, 0, 0, 255]);
});

test("notifyCrop は、縮めるときも、切り出した範囲の同じ相対位置の画素を写す", () => {
  const diff = solid(4200, 400, 0);
  const mark = (x: number, y: number) => diff.data.set([255, 0, 0, 255], (y * diff.width + x) * 4);
  // 領域 (100,150)-(4100,250) に余白を付けると、切り出しは x 0..4200・y 50..350 の 4200×300 になり、2000×143 に縮む。
  // 出力の (ox, oy) は、元の (floor(ox × 4200 / 2000), 50 + floor(oy × 300 / 143)) を写す
  mark(2100, 50 + 148);
  mark(4197, 50 + 297);
  const got = notifyCrop(diff, [{ x: 100, y: 150, w: 4000, h: 100 }]);
  assert.ok(got);
  assert.deepEqual([got.width, got.height], [2000, 143]);
  const at = (x: number, y: number) => [...got.data.subarray((y * got.width + x) * 4, (y * got.width + x) * 4 + 4)];
  assert.deepEqual(at(1000, 71), [255, 0, 0, 255]);
  assert.deepEqual(at(1999, 142), [255, 0, 0, 255]);
  assert.deepEqual(at(999, 71), [0, 0, 0, 0]);
});

test("compare の領域は、capRegions と notifyCrop にそのまま渡せる（帯の印が付く）", () => {
  const got = compare(solid(100, 100), solid(100, 120), { pixelThreshold: 0.1, shiftTolerancePx: 1, dilatePx: 8, minRegionPx: 400 });
  assert.ok(got.regions.some((r) => r.band === true));
  assert.ok(notifyCrop(solid(100, 120), got.regions));
});
