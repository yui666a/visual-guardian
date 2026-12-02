import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Result } from "@praha/byethrow";
import { BaselineKey } from "../src/baseline-key.ts";
import { RunId } from "../src/run-id.ts";
import type { PageRecord, RunResult } from "../src/result.ts";
import { adopt, adoptErrorText, baselineFile, readBaselines, runDir, siteDir, type BaselineEntry } from "../src/store.ts";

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
  const { backup } = Result.unwrap(await adopt(SITE, RUN, NOW));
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
  sitemapFailure: { kind: "http_status", url: "https://www.example.co.jp/sitemap.xml", status: 503 },
} as const satisfies RunResult;
const writeResult = (json: string) => writeFile(join(runDir(SITE, RUN), "result.json"), json);

test("採用は、写した件数・外した件数・今作った退避の場所を返す", async () => {
  const backup = join(runDir(SITE, RUN), "baselines.bak-20261103-100000-123");
  assert.deepEqual(await adopt(SITE, RUN, NOW), Result.succeed({ adopted: 2, removed: 1, backup }));
  assert.deepEqual((await snapshot()).backups, ["baselines.bak-20261103-100000-123"]);
});

test("サイトマップを取得できなかった run の採用は断り、基準画像も一覧も変えず、退避も作らない", async () => {
  await writeResult(JSON.stringify(sitemapFailed));
  const original = await snapshot();
  const r = await adopt(SITE, RUN, NOW);
  assert.ok(Result.isFailure(r));
  assert.deepEqual(r.error, { kind: "sitemap_failed_run" });
  assert.equal(adoptErrorText(r.error), "ページの一覧を取得できなかった実行は採用できません");
  assert.deepEqual(await snapshot(), original);
  assert.deepEqual(original.backups, []);
});

test("result.json の無い run（無いか、途中で止まった run）の採用は断り、何も変えない", async () => {
  await rm(join(runDir(SITE, RUN), "result.json"));
  const original = await snapshot();
  const r = await adopt(SITE, RUN, NOW);
  assert.ok(Result.isFailure(r));
  assert.deepEqual(r.error, { kind: "run_not_found", runId: RUN });
  assert.equal(adoptErrorText(r.error), `run が無いか、途中で止まっています（result.json がありません）: ${RUN}`);
  assert.deepEqual(await snapshot(), original);
});

const broken = [
  ["JSON として読めない result.json", "{", /JSON/],
  ["run の kind が無い、古い形の result.json", JSON.stringify(oldForm), /もう一度 run してください/],
  ["知らないページの kind がある result.json", JSON.stringify({ ...result, pages: [...result.pages, { ...result.pages[0], kind: "extra" }] }), /想定していない値です/],
] as const satisfies readonly (readonly [string, string, RegExp])[];
for (const [name, json, message] of broken) {
  test(`${name}を採用しようとしたら例外を投げ、基準画像も一覧も変えず、退避も作らない`, async () => {
    await writeResult(json);
    const original = await snapshot();
    await assert.rejects(adopt(SITE, RUN, NOW), message);
    assert.deepEqual(await snapshot(), original);
    assert.deepEqual(original.backups, []);
  });
}

test("退避を作る途中で失敗したら例外を投げ、仮のフォルダも正式な名前の退避も残さない", async () => {
  // 基準画像のフォルダの場所がファイルだと、退避へ写すところで失敗する
  const baselinesPath = join(siteDir(SITE), "baselines");
  await rm(baselinesPath, { recursive: true });
  await writeFile(baselinesPath, "x");
  const original = await readdir(runDir(SITE, RUN));
  await assert.rejects(adopt(SITE, RUN, NOW));
  assert.deepEqual(await readdir(runDir(SITE, RUN)), original);
  assert.equal(await readFile(baselinesPath, "utf8"), "x");
});

test("退避は仮の名前のフォルダで作る。書きかけの退避を、正式な名前で残さないため", async () => {
  // 仮の名前のフォルダの baselines.json をフォルダにして、写し終える前に止める
  await mkdir(join(runDir(SITE, RUN), "backup-tmp-20261103-100000-123", "baselines.json"), { recursive: true });
  const original = await snapshot();
  await assert.rejects(adopt(SITE, RUN, NOW), /EISDIR/);
  assert.deepEqual(await snapshot(), original);
  assert.deepEqual((await readdir(runDir(SITE, RUN))).filter((n) => n.startsWith("backup-tmp-")), []);
});

test("初めての採用（基準画像のフォルダが無い）でも退避を作れる", async () => {
  await rm(join(siteDir(SITE), "baselines"), { recursive: true });
  await rm(join(siteDir(SITE), "baselines.json"));
  const { backup } = Result.unwrap(await adopt(SITE, RUN, NOW));
  assert.deepEqual(await readdir(join(backup, "baselines")), []);
  assert.deepEqual(JSON.parse(await readFile(join(backup, "baselines.json"), "utf8")), {});
});

/** /new の画像を書く先をフォルダにして、/kept を書き換えた後で止まるようにする。 */
const blockNewImage = () => mkdir(baselineFile(SITE, key("/new")));

test("基準画像を書き換える途中で止まったら、今作った退避を持つ失敗を返し、一覧は書き換えない", async () => {
  await blockNewImage();
  const json = await readFile(join(siteDir(SITE), "baselines.json"), "utf8");
  const r = await adopt(SITE, RUN, NOW);
  assert.ok(Result.isFailure(r) && r.error.kind === "adopt_interrupted");
  assert.equal(r.error.backup, join(runDir(SITE, RUN), "baselines.bak-20261103-100000-123"));
  assert.equal(await readFile(baselineFile(SITE, key("/kept")), "utf8"), "new /kept", "止まる前の画像は書き換わっている");
  assert.equal(await readFile(join(siteDir(SITE), "baselines.json"), "utf8"), json);
  assert.equal(await readFile(join(r.error.backup, "baselines", `${key("/kept")}.png`), "utf8"), "old /kept");
  assert.equal(await readFile(join(r.error.backup, "baselines.json"), "utf8"), json);
});

test("続けて 2 回止まっても、それぞれ別の退避を作り、最も早い退避に採用前の状態が残る", async () => {
  await blockNewImage();
  const first = await adopt(SITE, RUN, NOW);
  const second = await adopt(SITE, RUN, new Date(NOW.getTime() + 1));
  assert.ok(Result.isFailure(first) && first.error.kind === "adopt_interrupted");
  assert.ok(Result.isFailure(second) && second.error.kind === "adopt_interrupted");
  assert.ok(first.error.backup < second.error.backup);
  assert.equal(await readFile(join(first.error.backup, "baselines", `${key("/kept")}.png`), "utf8"), "old /kept");
  assert.equal(await readFile(join(second.error.backup, "baselines", `${key("/kept")}.png`), "utf8"), "new /kept");
});

test("途中で止まったときの文は、原因、やり直しか戻し方、今作った退避の場所、退避の選び方を伝える", () => {
  assert.equal(adoptErrorText({ kind: "adopt_interrupted", backup: "data/fx/b", cause: new Error("disk full") }), [
    "disk full",
    "もう一度 adopt するか、README の「採用を取り消す」の手順で戻してください。",
    "この adopt を始める直前の状態は data/fx/b にあります。同じ run を続けて採用した中で時刻が最も早い退避が、採用前の状態です。",
  ].join("\n"));
});
