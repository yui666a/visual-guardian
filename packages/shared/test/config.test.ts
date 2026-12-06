import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Result } from "@praha/byethrow";
import { loadSite, loadSiteById, parseSite, siteErrorText, type LoadSiteByIdError, type SiteConfig, type SiteInput } from "../src/config.ts";

const minimal = { id: "corphp", name: "会社 HP", baseUrl: "https://www.example.co.jp", pages: { sitemap: "/wp-sitemap.xml" } } as const satisfies SiteInput;
const parsed = (input: SiteInput) => Result.unwrap(parseSite(input));
const rejectsInput = (input: unknown) => {
  const r = parseSite(input);
  assert.ok(Result.isFailure(r), JSON.stringify(input));
  assert.equal(r.error.kind, "invalid_site");
};
const rejects = (patch: Partial<SiteInput>) => rejectsInput({ ...minimal, ...patch });
// 未知のキーなど、SiteInput に合わない設定を渡すので、型を付けない
const rejectsUntyped = (patch: Record<string, unknown>) => rejectsInput({ ...minimal, ...patch });
const failsWith = async (loaded: Result.ResultAsync<SiteConfig, LoadSiteByIdError>, kind: LoadSiteByIdError["kind"], text: RegExp, label?: string) => {
  const r = await loaded;
  assert.ok(Result.isFailure(r), label);
  assert.equal(r.error.kind, kind, label);
  assert.match(siteErrorText(r.error), text, label);
};

test("省略した項目に既定値を補う", () => {
  const s = parsed(minimal);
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
  const s = parsed({ ...minimal, threshold: { maxHeightPx: { mobile: 1000 } } });
  assert.deepEqual(s.threshold.maxHeightPx, { desktop: 27000, mobile: 1000, tablet: 48000 });
});

test("maxHeightPx の画面幅に undefined を渡しても、その画面幅の既定値を補う", () => {
  const s = parsed({ ...minimal, threshold: { maxHeightPx: { desktop: undefined, mobile: 1000 } } });
  assert.deepEqual(s.threshold.maxHeightPx, { desktop: 27000, mobile: 1000, tablet: 48000 });
});

test("ignore の mode の既定は mask", () => {
  assert.deepEqual(parsed({ ...minimal, ignore: [{ selector: ".a" }] }).ignore, [{ selector: ".a", mode: "mask" }]);
});

test("未知のキーを弾く", () => {
  rejectsUntyped({ unknown: 1 });
  rejectsUntyped({ pages: { sitemap: "/s.xml", typo: 1 } });
});

test("id は英小文字と数字だけで 20 文字まで", () => {
  rejects({ id: "corp-hp" });
  rejects({ id: "Corp" });
  rejects({ id: "a".repeat(21) });
  assert.equal(parsed({ ...minimal, id: "a".repeat(20) }).id, "a".repeat(20));
});

test("baseUrl は http(s) の origin だけ", () => {
  rejects({ baseUrl: "ftp://example.co.jp" });
  rejects({ baseUrl: "https://example.co.jp/sub/" });
  rejects({ baseUrl: "https://example.co.jp/?a=1" });
  rejects({ baseUrl: "not a url" });
  assert.equal(parsed({ ...minimal, baseUrl: "http://localhost:8080/" }).baseUrl, "http://localhost:8080/");
});

test("sitemap が無く include が空なら弾く", () => {
  rejects({ pages: {} });
  rejects({ pages: { include: [] } });
  assert.ok(parsed({ ...minimal, pages: { include: ["/"] } }));
});

test("viewports は 1 つ以上で重複しない", () => {
  rejects({ viewports: [] });
  rejects({ viewports: ["desktop", "desktop"] });
  rejectsUntyped({ viewports: ["watch"] });
});

test("maxPages × 画面幅の数は 600 まで", () => {
  assert.ok(parsed({ ...minimal, pages: { sitemap: "/s.xml", maxPages: 300 } }));
  rejects({ pages: { sitemap: "/s.xml", maxPages: 301 } });
  assert.ok(parsed({ ...minimal, pages: { sitemap: "/s.xml", maxPages: 200 }, viewports: ["desktop", "mobile", "tablet"] }));
  rejects({ pages: { sitemap: "/s.xml", maxPages: 201 }, viewports: ["desktop", "mobile", "tablet"] });
});

test("画面幅 × maxHeightPx は MAX_PIXELS まで", () => {
  // desktop 1440 × 27777 = 39,998,880、× 27778 = 40,000,320
  assert.ok(parsed({ ...minimal, threshold: { maxHeightPx: { desktop: 27777 } } }));
  rejects({ threshold: { maxHeightPx: { desktop: 27778 } } });
  // mobile 390 × 102564 = 39,999,960、× 102565 = 40,000,350
  assert.ok(parsed({ ...minimal, threshold: { maxHeightPx: { mobile: 102_564 } } }));
  rejects({ threshold: { maxHeightPx: { mobile: 102_565 } } });
  // tablet 820 × 48780 = 39,999,600、× 48781 = 40,000,420
  assert.ok(parsed({ ...minimal, threshold: { maxHeightPx: { tablet: 48_780 } } }));
  rejects({ threshold: { maxHeightPx: { tablet: 48_781 } } });
  rejects({ threshold: { maxHeightPx: { desktop: 0 } } });
  rejects({ threshold: { maxHeightPx: { desktop: 1.5 } } });
});

test("設定ファイルが無いときは、置き場所を確かめるよう案内する", async () => {
  await failsWith(loadSiteById("/nonexistent-vg-sites", "abc"), "site_not_found", /^\/nonexistent-vg-sites\/abc\.yaml がありません。サイト設定は config\/sites\/<id>\.yaml に置いてください$/);
});

async function sitesWithOutsider(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "vg-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "sites");
  await mkdir(dir);
  await writeFile(join(dir, "corp1.yaml"), JSON.stringify({ ...minimal, id: "corp1" } as const satisfies SiteInput));
  await writeFile(join(root, "x.yaml"), JSON.stringify({ ...minimal, id: "x" } as const satisfies SiteInput));
  return dir;
}

test("id と同じ名前の設定を置き場所から読む", async (t) => {
  assert.equal(Result.unwrap(await loadSiteById(await sitesWithOutsider(t), "corp1")).id, "corp1");
});

test("置き場所の外の設定を指す id を弾く", async (t) => {
  const dir = await sitesWithOutsider(t);
  for (const id of ["../x", "x/../../x"]) await failsWith(loadSiteById(dir, id), "invalid_site_id", /^サイト id が不正です/, id);
});

test("空の id と、英小文字と数字以外を含む id を弾く", async (t) => {
  const dir = await sitesWithOutsider(t);
  // 失敗したことだけを見ないのは、id の検証が消えても「ファイルが無い」で失敗する id があるため
  for (const id of ["Corp", "corp-hp", "/corp1", "", "corp1\n"]) {
    await failsWith(loadSiteById(dir, id), "invalid_site_id", /^サイト id が不正です/, JSON.stringify(id));
  }
});

async function siteFile(t: TestContext, body: string): Promise<string> {
  const path = join(await sitesWithOutsider(t), "corp2.yaml");
  await writeFile(path, body);
  return path;
}

test("YAML として読めない設定は、構文の誤りも、引用符なしの *.html（未定義の別名）も、失敗を返す", async (t) => {
  await failsWith(loadSite(await siteFile(t, "id: [")), "broken_yaml", /Flow sequence/);
  await failsWith(loadSite(await siteFile(t, "id: corp2\npages:\n  exclude:\n    - *.html\n")), "broken_yaml", /alias/i);
});

test("id とファイル名が違う設定は、どちらの名前も伝える", async (t) => {
  await failsWith(loadSite(await siteFile(t, JSON.stringify({ ...minimal, id: "corp1" } as const satisfies SiteInput))), "site_id_mismatch", /^corp2\.yaml の id が corp1 になっています$/);
});

test("規則に合わない設定は、合わない項目と理由を伝える", async (t) => {
  await failsWith(loadSite(await siteFile(t, JSON.stringify({ ...minimal, id: "corp2", baseUrl: "https://www.example.co.jp/sub/" } as const satisfies SiteInput))), "invalid_site", /"baseUrl"[\s\S]*http\(s\) の origin/);
});

test("設定ファイルの場所がフォルダのときなど、ファイルが無いこと以外で読めないときは例外のまま投げる", async (t) => {
  const dir = await sitesWithOutsider(t);
  await mkdir(join(dir, "corp3.yaml"));
  await assert.rejects(loadSiteById(dir, "corp3"), /EISDIR/);
});

test("規則に合わない設定の文は、zod の誤りの一覧の JSON", () => {
  const r = parseSite({ ...minimal, viewports: ["desktop", "desktop"] } as const satisfies SiteInput);
  assert.ok(Result.isFailure(r));
  assert.deepEqual(JSON.parse(siteErrorText(r.error)), [{ code: "custom", path: ["viewports"], message: "viewports が重複しています" }]);
});
