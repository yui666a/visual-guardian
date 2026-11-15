import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSiteById, parseSite, sitesDir } from "../src/config.ts";

const minimal = { id: "corphp", name: "会社 HP", baseUrl: "https://www.example.co.jp", pages: { sitemap: "/wp-sitemap.xml" } };
const rejects = (patch: Record<string, unknown>) => assert.throws(() => parseSite({ ...minimal, ...patch }));

test("省略した項目に既定値を補う", () => {
  const s = parseSite(minimal);
  assert.deepEqual(s.pages, { sitemap: "/wp-sitemap.xml", include: [], exclude: [], maxPages: 100 });
  assert.deepEqual(s.viewports, ["desktop", "mobile"]);
  assert.deepEqual(s.ignore, []);
  assert.deepEqual(s.block, { hosts: [], paths: [] });
  assert.equal(s.fixedClock, true);
  assert.deepEqual(s.threshold, {
    pixelThreshold: 0.1, shiftTolerancePx: 1, dilatePx: 8, minRegionPx: 400,
    maxHeightPx: { desktop: 27000, mobile: 60000, tablet: 48000 },
  });
});

test("maxHeightPx は書かれていない画面幅にだけ既定値を補う", () => {
  const s = parseSite({ ...minimal, threshold: { maxHeightPx: { mobile: 1000 } } });
  assert.deepEqual(s.threshold.maxHeightPx, { desktop: 27000, mobile: 1000, tablet: 48000 });
});

test("ignore の mode の既定は mask", () => {
  assert.deepEqual(parseSite({ ...minimal, ignore: [{ selector: ".a" }] }).ignore, [{ selector: ".a", mode: "mask" }]);
});

test("未知のキーを弾く", () => {
  rejects({ unknown: 1 });
  rejects({ pages: { sitemap: "/s.xml", typo: 1 } });
});

test("id は英小文字と数字だけで 20 文字まで", () => {
  rejects({ id: "corp-hp" });
  rejects({ id: "Corp" });
  rejects({ id: "a".repeat(21) });
  assert.equal(parseSite({ ...minimal, id: "a".repeat(20) }).id, "a".repeat(20));
});

test("baseUrl は http(s) の origin だけ", () => {
  rejects({ baseUrl: "ftp://example.co.jp" });
  rejects({ baseUrl: "https://example.co.jp/sub/" });
  rejects({ baseUrl: "https://example.co.jp/?a=1" });
  rejects({ baseUrl: "not a url" });
  assert.equal(parseSite({ ...minimal, baseUrl: "http://localhost:8080/" }).baseUrl, "http://localhost:8080/");
});

test("sitemap が無く include が空なら弾く", () => {
  rejects({ pages: {} });
  rejects({ pages: { include: [] } });
  assert.ok(parseSite({ ...minimal, pages: { include: ["/"] } }));
});

test("viewports は 1 つ以上で重複しない", () => {
  rejects({ viewports: [] });
  rejects({ viewports: ["desktop", "desktop"] });
  rejects({ viewports: ["watch"] });
});

test("maxPages × 画面幅の数は 600 まで", () => {
  assert.ok(parseSite({ ...minimal, pages: { sitemap: "/s.xml", maxPages: 300 } }));
  rejects({ pages: { sitemap: "/s.xml", maxPages: 301 } });
  assert.ok(parseSite({ ...minimal, pages: { sitemap: "/s.xml", maxPages: 200 }, viewports: ["desktop", "mobile", "tablet"] }));
  rejects({ pages: { sitemap: "/s.xml", maxPages: 201 }, viewports: ["desktop", "mobile", "tablet"] });
});

test("画面幅 × maxHeightPx は MAX_PIXELS まで", () => {
  // desktop 1440 × 27777 = 39,998,880、× 27778 = 40,000,320
  assert.ok(parseSite({ ...minimal, threshold: { maxHeightPx: { desktop: 27777 } } }));
  rejects({ threshold: { maxHeightPx: { desktop: 27778 } } });
  rejects({ threshold: { maxHeightPx: { desktop: 0 } } });
  rejects({ threshold: { maxHeightPx: { desktop: 1.5 } } });
});

test("設定ファイルが無いときは、置き場所を確かめるよう案内する", async () => {
  await assert.rejects(loadSiteById("/nonexistent-vg-sites", "abc"), /\/nonexistent-vg-sites\/abc\.yaml がありません。サイト設定の置き場所（VG_SITES_DIR）/);
});

test("VG_SITES_DIR は、未設定なら既定の置き場所、絶対パスならその場所になり、相対パスは受け付けない", (t) => {
  const saved = process.env.VG_SITES_DIR;
  t.after(() => (saved === undefined ? delete process.env.VG_SITES_DIR : (process.env.VG_SITES_DIR = saved)));
  delete process.env.VG_SITES_DIR;
  assert.equal(sitesDir(), "config/sites");
  process.env.VG_SITES_DIR = "";
  assert.equal(sitesDir(), "config/sites");
  process.env.VG_SITES_DIR = "/Users/me/vg-sites";
  assert.equal(sitesDir(), "/Users/me/vg-sites");
  process.env.VG_SITES_DIR = "vg-sites";
  assert.throws(sitesDir, /VG_SITES_DIR は絶対パスで指定してください: vg-sites/);
});
