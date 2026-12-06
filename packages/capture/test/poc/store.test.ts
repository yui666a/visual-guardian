import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Result } from "@praha/byethrow";
import { BaselineKey } from "../../src/poc/baseline-key.ts";
import { RunId } from "../../src/poc/run-id.ts";
import type { PageRecord, PageResult, RunResult } from "../../src/poc/result.ts";
import { adopt, adoptErrorText, baselineFile, readBaselines, readResult, runDir, siteDir, type BaselineEntry } from "../../src/poc/store.ts";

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

const [, newPage, missingPage] = result.pages;
// 型に合わない値を渡すこと自体を確かめる行には、型を付けない（付けるとコンパイルが通らない）。型に合い、値だけが食い違う行には付ける
const broken = [
  ["JSON として読めない result.json", "{", /JSON として読めません/],
  ["空の result.json", "", /JSON として読めません/],
  ["null の result.json", "null", /形が正しくありません/],
  ["配列の result.json", "[]", /形が正しくありません/],
  ["run の kind が無い、古い形の result.json", JSON.stringify(oldForm), /形が正しくありません/],
  ["ページの kind が無い、古い形の result.json", JSON.stringify({ ...result, pages: [{ ...newPage, kind: undefined, outcome: "new" }] }), /形が正しくありません/],
  ["知らないページの kind がある result.json", JSON.stringify({ ...result, pages: [{ ...newPage, kind: "extra" }] }), /形が正しくありません/],
  ["鍵が URL と画面幅に合わないページがある result.json", JSON.stringify({ ...result, pages: [{ ...newPage, key: key("/other") }] } as const satisfies RunResult), /鍵が URL と画面幅に合いません/],
  ["鍵が URL と画面幅に合わない missing のページがある result.json", JSON.stringify({ ...result, pages: [{ ...missingPage, key: key("/other") }] } as const satisfies RunResult), /鍵が URL と画面幅に合いません/],
  ["runId がフォルダの名前と違う result.json", JSON.stringify({ ...result, runId: OLD_RUN } as const satisfies RunResult), /runId/],
  ["siteId が置き場所と違う result.json", JSON.stringify({ ...result, siteId: "other" } as const satisfies RunResult), /siteId/],
] as const satisfies readonly (readonly [string, string, RegExp])[];
for (const [name, json, message] of broken) {
  test(`${name}を採用しようとしたら例外を投げ、基準画像も一覧も変えず、退避も作らない`, async () => {
    await writeResult(json);
    const original = await snapshot();
    await assert.rejects(adopt(SITE, RUN, NOW), (e: Error) => {
      assert.match(e.message, message);
      assert.match(e.message, /^data\/fx\/runs\/20261103-090000\/result\.json /, "ファイルの場所を伝える");
      assert.match(e.message, /もう一度 run してください$/, "直し方を伝える");
      return true;
    });
    assert.deepEqual(await snapshot(), original);
    assert.deepEqual(original.backups, []);
  });
}

// 型に合わない値を渡すこと自体を確かめる行には、型を付けない（付けるとコンパイルが通らない）。型に合い、値だけが食い違う行には付ける
const brokenBaselines = [
  ["JSON として読めない", "{", /JSON として読めません/],
  ["空の", "", /JSON として読めません/],
  ["null の", "null", /形が正しくありません/],
  ["配列の", "[]", /形が正しくありません/],
  ["画面幅の名前が違う", JSON.stringify({ [key("/kept")]: { ...entry("/kept"), viewport: "Desktop" } }), /viewport/],
  ["鍵の形が違う", JSON.stringify({ kept_desktop: entry("/kept") }), /kept_desktop/],
  ["鍵と画面幅が食い違う", JSON.stringify({ [key("/kept")]: { ...entry("/kept"), viewport: "mobile" } as const satisfies BaselineEntry }), /鍵が URL と画面幅に合いません/],
  ["鍵と URL が食い違う", JSON.stringify({ [key("/kept")]: { ...entry("/kept"), url: entry("/gone").url } as const satisfies BaselineEntry }), /鍵が URL と画面幅に合いません/],
  ["runId の形が違う", JSON.stringify({ [key("/kept")]: { ...entry("/kept"), runId: "latest" } }), /runId/],
] as const satisfies readonly (readonly [string, string, RegExp])[];
for (const [name, json, message] of brokenBaselines) {
  test(`${name} baselines.json は、読むときに場所と理由と直し方を出して止まり、採用もしない`, async () => {
    await writeFile(join(siteDir(SITE), "baselines.json"), json);
    const original = await snapshot();
    for (const read of [() => readBaselines(SITE), () => adopt(SITE, RUN, NOW)]) {
      await assert.rejects(read(), (e: Error) => {
        assert.match(e.message, message);
        assert.match(e.message, /^data\/fx\/baselines\.json /);
        assert.match(e.message, /README の「採用を取り消す」の手順で戻してください。その採用を取り消していなければ、続けてその run をもう一度 adopt してください（adopt できなければ、もう一度 run してください）$/);
        return true;
      });
    }
    assert.deepEqual(await snapshot(), original);
    assert.deepEqual(original.backups, []);
  });
}

test("baselines.json が無ければ、基準画像は 0 件", async () => {
  await rm(join(siteDir(SITE), "baselines.json"));
  assert.equal((await readBaselines(SITE)).size, 0);
});

test("run が書く 5 種類のページと、サイトマップの失敗を、書いたまま読み戻せる", async () => {
  const id = (path: string) => ({ key: key(path), url: entry(path).url, viewport: "desktop" }) as const satisfies Pick<PageResult, "key" | "url" | "viewport">;
  // 撮れなかったページの shots と、応答が無いときの httpStatus は 0 になる
  const written = {
    ...result, pages: [
      ...result.pages,
      { ...id("/same"), ...record, kind: "unchanged", files: { after: "a.png" } },
      { ...id("/shaky"), ...record, kind: "unconfirmed", reason: "error", shots: 0, httpStatus: 0, finalUrl: "about:blank", error: "", files: {} },
    ],
  } as const satisfies RunResult;
  await writeResult(JSON.stringify(written));
  const read = Result.unwrap(await readResult(SITE, RUN));
  assert.ok(read.kind === "completed");
  assert.deepEqual(read.pages.map((p) => [p.kind, p.key]), written.pages.map((p) => [p.kind, p.key]));

  await writeResult(JSON.stringify(sitemapFailed));
  assert.equal(Result.unwrap(await readResult(SITE, RUN)).kind, "sitemap_failed");
});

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

test("退避を正式な名前に変えるところで失敗しても、例外を投げ、仮のフォルダを残さず、何も書き換えない", async () => {
  // 行き先の無いリンクは「退避が無い」と見えるが、フォルダの名前をそこには変えられない
  await symlink("/nonexistent-vg/backup", join(runDir(SITE, RUN), "baselines.bak-20261103-100000-123"));
  const original = await snapshot();
  await assert.rejects(adopt(SITE, RUN, NOW), /ENOTDIR/);
  assert.deepEqual(await snapshot(), original);
  assert.deepEqual((await readdir(runDir(SITE, RUN))).filter((n) => n.startsWith("backup-tmp-")), []);
});

test("退避の baselines.json は元のファイルの写しで、手で足した項目も残る", async () => {
  // 型に無い項目を足すこと自体を確かめるので、型を付けない（付けるとコンパイルが通らない）
  const json = JSON.stringify({ [key("/kept")]: { ...entry("/kept"), memo: "手で足した項目" } });
  await writeFile(join(siteDir(SITE), "baselines.json"), json);
  const { backup } = Result.unwrap(await adopt(SITE, RUN, NOW));
  assert.equal(await readFile(join(backup, "baselines.json"), "utf8"), json);
});

test("採用する画像は鍵から決め、result.json に書かれたファイル名は使わない", async () => {
  await writeFile(join(siteDir(SITE), "outside.png"), "run のフォルダの外の画像");
  await writeResult(JSON.stringify({ ...result, pages: [{ ...newPage, files: { after: "../../outside.png" } }] } as const satisfies RunResult));
  Result.unwrap(await adopt(SITE, RUN, NOW));
  assert.equal(await readFile(baselineFile(SITE, key("/new")), "utf8"), "new /new");
});

test("同じミリ秒に始まった別の採用が退避を作っていたら、その仮のフォルダに触れず、1 ミリ秒後の名前で退避する", async () => {
  const tmp = join(runDir(SITE, RUN), "backup-tmp-20261103-100000-123");
  await mkdir(tmp);
  await writeFile(join(tmp, "baselines.json"), "別の採用が書いている途中");
  const { backup } = Result.unwrap(await adopt(SITE, RUN, NOW));
  assert.equal(backup, join(runDir(SITE, RUN), "baselines.bak-20261103-100000-124"));
  assert.deepEqual(await readdir(tmp), ["baselines.json"]);
  assert.equal(await readFile(join(tmp, "baselines.json"), "utf8"), "別の採用が書いている途中");
});

test("同じミリ秒の退避が既にあれば、その退避を残し、1 ミリ秒後の名前で退避する", async () => {
  const done = join(runDir(SITE, RUN), "baselines.bak-20261103-100000-123");
  await mkdir(done);
  await writeFile(join(done, "baselines.json"), "先の退避");
  const { backup } = Result.unwrap(await adopt(SITE, RUN, NOW));
  assert.equal(backup, join(runDir(SITE, RUN), "baselines.bak-20261103-100000-124"));
  assert.equal(await readFile(join(done, "baselines.json"), "utf8"), "先の退避");
  assert.deepEqual((await readdir(runDir(SITE, RUN))).filter((n) => n.startsWith("backup-tmp-")), []);
});

test("同じ run を同じ時刻に続けて採用しても断らず、退避は別の名前になり、先の退避が早い順に並ぶ", async () => {
  const first = Result.unwrap(await adopt(SITE, RUN, NOW));
  const second = Result.unwrap(await adopt(SITE, RUN, NOW));
  assert.ok(first.backup < second.backup);
  assert.equal(await readFile(join(first.backup, "baselines", `${key("/kept")}.png`), "utf8"), "old /kept");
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

const blockLater = {
  "基準画像を外す": async () => {
    await rm(baselineFile(SITE, key("/gone")));
    await mkdir(baselineFile(SITE, key("/gone")));
  },
  "一覧を書く": () => mkdir(join(siteDir(SITE), "baselines.json.tmp")),
};
for (const [step, block] of Object.entries(blockLater)) {
  test(`${step}ところで止まっても、今作った退避を持つ失敗を返し、一覧は書き換えない`, async () => {
    await block();
    const json = await readFile(join(siteDir(SITE), "baselines.json"), "utf8");
    const r = await adopt(SITE, RUN, NOW);
    assert.ok(Result.isFailure(r) && r.error.kind === "adopt_interrupted");
    assert.equal(r.error.backup, join(runDir(SITE, RUN), "baselines.bak-20261103-100000-123"));
    assert.equal(await readFile(join(r.error.backup, "baselines", `${key("/kept")}.png`), "utf8"), "old /kept");
    assert.equal(await readFile(join(siteDir(SITE), "baselines.json"), "utf8"), json);
  });
}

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
