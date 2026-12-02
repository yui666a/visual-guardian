import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { BaselineKey } from "../src/baseline-key.ts";
import { RunId } from "../src/run-id.ts";
import type { PageRecord, RunResult } from "../src/result.ts";
import { adopt, baselineFile, readBaselines, runDir, siteDir, type BaselineEntry } from "../src/store.ts";

const SITE = "fx";
const OLD_RUN = RunId.schema.parse("20261101-090000");
const RUN = RunId.schema.parse("20261103-090000");
const NOW = new Date("2026-11-03T01:00:00.123Z");

const entry = (path: string) => ({ url: `https://www.example.co.jp${path}`, viewport: "desktop", runId: OLD_RUN }) as const satisfies BaselineEntry;
const key = (path: string) => BaselineKey.of(entry(path).url, "desktop");
const record = { shots: 2, blocked: { total: 0, items: [] }, failedResources: { total: 0, items: [] }, consoleErrors: { total: 0, items: [] } } as const satisfies PageRecord;
const result = {
  kind: "completed", urlCount: 2, selectedCount: 2, offOriginCount: 0, skippedCount: 0, runId: RUN, siteId: SITE, siteName: "テスト", startedAt: "2026-11-03T00:00:00Z", finishedAt: "2026-11-03T00:10:00Z",
  pages: [
    { key: key("/kept"), url: entry("/kept").url, viewport: "desktop", kind: "changed", ...record, files: { after: `${key("/kept")}.png`, before: `${key("/kept")}.before.png`, diff: `${key("/kept")}.diff.png` }, regions: [], regionCount: 0 },
    { key: key("/new"), url: entry("/new").url, viewport: "desktop", kind: "new", ...record, files: { after: `${key("/new")}.png` } },
    { key: key("/gone"), url: entry("/gone").url, viewport: "desktop", kind: "missing", files: {} },
  ],
} as const satisfies RunResult;

let workDir: string;
// data/ はカレントディレクトリからの相対パスなので、一時フォルダに移ってリポジトリの data/ を汚さない
before(async () => {
  workDir = await mkdtemp(join(tmpdir(), "vg-store-"));
  process.chdir(workDir);
});
after(() => rm(workDir, { recursive: true, force: true }));

/** /kept と /gone の基準画像があり、run では /kept が変わり、/new ができ、/gone が無くなった状態を作る。 */
beforeEach(async () => {
  await rm("data", { recursive: true, force: true });
  await mkdir(join(siteDir(SITE), "baselines"), { recursive: true });
  await mkdir(runDir(SITE, RUN), { recursive: true });
  for (const path of ["/kept", "/gone"]) await writeFile(baselineFile(SITE, key(path)), `old ${path}`);
  await writeFile(join(siteDir(SITE), "baselines.json"), JSON.stringify({ [key("/kept")]: entry("/kept"), [key("/gone")]: entry("/gone") }, null, 2));
  for (const path of ["/kept", "/new"]) await writeFile(join(runDir(SITE, RUN), `${key(path)}.png`), `new ${path}`);
  await writeFile(join(runDir(SITE, RUN), "result.json"), JSON.stringify(result));
});

test("退避には採用前の一覧と画像が入り、README の手順で戻すと採用前と同じになる", async () => {
  const original = await readBaselines(SITE);
  const { backup } = await adopt(SITE, RUN, NOW);
  assert.deepEqual([...(await readBaselines(SITE)).keys()].sort(), [key("/kept"), key("/new")].sort());

  for (const name of ["baselines", "baselines.json"]) {
    await rm(join(siteDir(SITE), name), { recursive: true });
    await cp(join(backup, name), join(siteDir(SITE), name), { recursive: true });
  }
  assert.deepEqual(await readBaselines(SITE), original);
  assert.equal(await readFile(baselineFile(SITE, key("/kept")), "utf8"), "old /kept");
  assert.equal(await readFile(baselineFile(SITE, key("/gone")), "utf8"), "old /gone");
});

/** 基準画像と baselines.json の中身、run のフォルダにある退避の名前。 */
async function snapshot() {
  const site = siteDir(SITE);
  const names = (await readdir(join(site, "baselines"))).sort();
  return {
    images: await Promise.all(names.map(async (n) => [n, await readFile(join(site, "baselines", n), "utf8")])),
    json: await readFile(join(site, "baselines.json"), "utf8"),
    backups: (await readdir(runDir(SITE, RUN))).filter((n) => n.startsWith("baselines.bak-")),
  };
}

const { kind: _, ...oldForm } = result;
const sitemapFailed = {
  kind: "sitemap_failed", runId: RUN, siteId: SITE, siteName: "テスト", startedAt: "2026-11-03T00:00:00Z", finishedAt: "2026-11-03T00:10:00Z",
  sitemapFailure: { url: "https://www.example.co.jp/sitemap.xml", reason: "http_status", status: 503 },
} as const satisfies RunResult;
const refused: [string, string | null, RegExp][] = [
  ["サイトマップを取得できなかった run", JSON.stringify(sitemapFailed), /採用できません/],
  ["result.json が無い run", null, /ENOENT/],
  ["JSON として読めない result.json", "{", /JSON/],
  ["run の kind が無い、古い形の result.json", JSON.stringify(oldForm), /もう一度 run してください/],
  ["知らないページの kind がある result.json", JSON.stringify({ ...result, pages: [...result.pages, { ...result.pages[0], kind: "extra" }] }), /想定していない値です/],
];
for (const [name, json, message] of refused) {
  test(`${name}を採用しようとしても、基準画像も一覧も変わらず、退避も作られない`, async () => {
    const path = join(runDir(SITE, RUN), "result.json");
    if (json === null) await rm(path);
    else await writeFile(path, json);
    const original = await snapshot();
    await assert.rejects(adopt(SITE, RUN, NOW), message);
    assert.deepEqual(await snapshot(), original);
    assert.deepEqual(original.backups, []);
  });
}

test("runId の形が違えば、採用せずに断る", async () => {
  const original = await snapshot();
  await assert.rejects(adopt(SITE, "../20261103-090000", NOW), /runId が不正です/);
  assert.deepEqual(await snapshot(), original);
});
