import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { BaselineKey } from "../../src/poc/baseline-key.ts";
import type { SiteInput } from "@vg/shared/config";
import type { PageRecord, RunResult } from "../../src/poc/result.ts";
import { RunId } from "../../src/poc/run-id.ts";
import { emulatorTest } from "../../../shared/test/emulator.ts";

const script = fileURLToPath(new URL("../../src/poc/cli.ts", import.meta.url));
// 手元の webhook に投稿しないよう、子プロセスに VG_ の変数を渡さない
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("VG_")));
const start = (cwd: string, args: string[], extraEnv: Record<string, string> = {}) => spawnSync(process.execPath, [script, ...args], { cwd, env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 30_000 });

async function workDir(t: TestContext): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "vg-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

for (const args of [["run", "--site", "../x"], ["adopt", "--site", "../x", "--run", "r"]]) {
  test(`不正なサイト id の ${args[0]} は、何も書かず、やり直しを案内せずに終了コード 1`, async (t) => {
    const cwd = await workDir(t);
    const r = start(cwd, args);
    assert.match(r.stderr, /^止まりました: サイト id が不正です: \.\.\/x$/m);
    assert.doesNotMatch(r.stderr, /もう一度/);
    // ブラウザの起動を直接見ないのは、run が起動より前に data/ を作るので、何も書いていなければ起動もしていないため
    assert.deepEqual(await readdir(cwd), []);
    assert.equal(r.status, 1);
  });
}

const RUN = RunId.schema.parse("20261103-090000");
const url = "https://www.example.co.jp/new";
const key = BaselineKey.of(url, "desktop");
const record = { shots: 2, blocked: { total: 0, items: [] }, failedResources: { total: 0, items: [] }, consoleErrors: { total: 0, items: [] } } as const satisfies PageRecord;
const head = { runId: RUN, siteId: "fx", siteName: "テスト", startedAt: "2026-11-03T00:00:00Z", finishedAt: "2026-11-03T00:10:00Z" } as const satisfies Pick<RunResult, "runId" | "siteId" | "siteName" | "startedAt" | "finishedAt">;
const completed = {
  kind: "completed", ...head, urlCount: 1, selectedCount: 1, offOriginCount: 0, skippedCount: 0,
  pages: [{ ...record, key, url, viewport: "desktop", kind: "new", files: { after: `${key}.png` } }],
} as const satisfies RunResult;
const sitemapFailed = { kind: "sitemap_failed", ...head, sitemapFailure: { kind: "network", url: "https://www.example.co.jp/s.xml" } } as const satisfies RunResult;

/** サイト設定 fx と、採用できる run を置いたフォルダ。result を渡さなければ result.json を作らない。 */
async function siteWithRun(t: TestContext, result?: RunResult): Promise<string> {
  const cwd = await workDir(t);
  const runDir = join(cwd, "data/fx/runs", RUN);
  await mkdir(join(cwd, "config/sites"), { recursive: true });
  // 127.0.0.1:1 にはつながらないので、run はサイトマップの失敗で終わる
  await writeFile(join(cwd, "config/sites/fx.yaml"), JSON.stringify({ id: "fx", name: "テスト", kind: "wordpress", dataClass: "public", environments: { prod: { baseUrl: "http://127.0.0.1:1" } }, pages: { sitemap: "/sitemap.xml" } } as const satisfies Omit<SiteInput, "slot">));
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, `${key}.png`), "new");
  if (result) await writeFile(join(runDir, "result.json"), JSON.stringify(result));
  return cwd;
}
const ADOPT = ["adopt", "--site", "fx", "--run", RUN];

/** 何も書き換えずに断ったときの出力: 理由だけで、戻し方もやり直しも案内しない。 */
function assertRefused(r: ReturnType<typeof start>, reason: RegExp) {
  assert.match(r.stderr, reason);
  assert.doesNotMatch(r.stderr, /もう一度 adopt|README|直前の状態/);
  assert.equal(r.stdout, "");
  assert.equal(r.status, 1);
}

test("採用できたら、件数と、採用を始める直前の状態の場所を出して終了コード 0", async (t) => {
  const r = start(await siteWithRun(t, completed), ADOPT);
  assert.match(r.stdout, /^基準画像を 1 件採用し、0 件外しました。この adopt を始める直前の状態は data\/fx\/runs\/20261103-090000\/baselines\.bak-\d{8}-\d{6}-\d{3} にあります。$/m);
  assert.equal(r.status, 0);
});

test("--run を省くと、名前が最も新しい run を採用し、どの run かを出す", async (t) => {
  const cwd = await siteWithRun(t, completed);
  // 古い run と、run ではないもの（runId の形でない名前、ファイル）は選ばない
  await mkdir(join(cwd, "data/fx/runs/20261102-235959"), { recursive: true });
  await mkdir(join(cwd, "data/fx/runs/backup-tmp-1"), { recursive: true });
  await writeFile(join(cwd, "data/fx/runs/20991231-235959"), "");
  const r = start(cwd, ["adopt", "--site", "fx"]);
  assert.match(r.stdout, /^最新の run（20261103-090000）を採用します。\n基準画像を 1 件採用し、0 件外しました。/);
  assert.equal(r.status, 0);
});

test("--run を省いて、最新の run が途中で止まっていれば、1 つ前の run を採用せずに止まる", async (t) => {
  const cwd = await siteWithRun(t, completed);
  await mkdir(join(cwd, "data/fx/runs/20261104-090000"), { recursive: true });
  const r = start(cwd, ["adopt", "--site", "fx"]);
  assert.match(r.stderr, /^止まりました: run が無いか、途中で止まっています（result\.json がありません）: 20261104-090000\n$/);
  assert.equal(r.status, 1);
});

test("--run を省いて、run が 1 つも無ければ、理由だけを出す", async (t) => {
  const cwd = await siteWithRun(t);
  await rm(join(cwd, "data"), { recursive: true });
  assertRefused(start(cwd, ["adopt", "--site", "fx"]), /^止まりました: 採用できる run がありません。先に run してください\n$/);
});

test("採用する runId の形が違えば、理由だけを出す", async (t) => {
  assertRefused(start(await siteWithRun(t, completed), ["adopt", "--site", "fx", "--run", "r"]), /^止まりました: runId が不正です: r\n$/);
});

test("採用する run が無ければ、理由だけを出す", async (t) => {
  assertRefused(start(await siteWithRun(t), ADOPT), /^止まりました: run が無いか、途中で止まっています（result\.json がありません）: 20261103-090000\n$/);
});

test("サイトマップを取得できなかった run を採用しようとしたら、理由だけを出す", async (t) => {
  assertRefused(start(await siteWithRun(t, sitemapFailed), ADOPT), /^止まりました: ページの一覧を取得できなかった実行は採用できません\n$/);
});

test("採用する run の result.json が壊れていれば、何も書き換えていないので、戻し方を案内しない", async (t) => {
  const cwd = await siteWithRun(t, completed);
  await writeFile(join(cwd, "data/fx/runs", RUN, "result.json"), "{");
  assertRefused(start(cwd, ADOPT), /^止まりました: /);
});

test("採用するサイトの設定が無ければ、理由だけを出す", async (t) => {
  assertRefused(start(await workDir(t), ADOPT), /^止まりました: config\/sites\/fx\.yaml がありません。/);
});

test("書き換えの途中で止まったら、原因と、やり直しか戻し方と、退避の場所を案内する", async (t) => {
  const cwd = await siteWithRun(t, completed);
  await mkdir(join(cwd, "data/fx/baselines", `${key}.png`), { recursive: true });
  const r = start(cwd, ADOPT);
  assert.match(r.stderr, /^止まりました: .+\n {2}もう一度 adopt するか、README の「採用を取り消す」の手順で戻してください。\n {2}この adopt を始める直前の状態は data\/fx\/runs\/20261103-090000\/baselines\.bak-\d{8}-\d{6}-\d{3} にあります。/);
  assert.equal(r.status, 1);
});

test("run がサイトマップの失敗で終わったら、通知の文と結果の画面の場所を出し、やり直しは案内しない", async (t) => {
  const r = start(await siteWithRun(t), ["run", "--site", "fx"]);
  assert.match(r.stdout, /^チェックできませんでした（テスト）/m);
  assert.match(r.stdout, /^結果の画面: data\/fx\/runs\/.+\/report\.html$/m);
  assert.equal(r.stderr, "");
  assert.equal(r.status, 1);
});

test("run のフォルダを作った後に止まったら、もう一度 run するよう案内する", async (t) => {
  const cwd = await siteWithRun(t);
  await writeFile(join(cwd, "config/sites/fx.yaml"), JSON.stringify({ id: "fx", name: "テスト", kind: "app", dataClass: "public", environments: { prod: { baseUrl: "http://127.0.0.1:1" } }, pages: { include: ["/"] } } as const satisfies Omit<SiteInput, "slot">));
  // ブラウザの置き場所を無い所にして、フォルダを作った後の起動で止める
  const r = start(cwd, ["run", "--site", "fx"], { PLAYWRIGHT_BROWSERS_PATH: join(cwd, "no-browsers") });
  assert.match(r.stderr, /^止まりました: .+/);
  assert.match(r.stderr, /もう一度 run してください（途中で止まった run は採用できません）。\n$/);
  assert.equal((await readdir(join(cwd, "data/fx/runs"))).length, 2, "run のフォルダができている");
  assert.equal(r.status, 1);
});

test("run のフォルダを作る前に止まったら、途中で止まった run は無いので、やり直しを案内しない", async (t) => {
  const cwd = await siteWithRun(t);
  // 一覧は読めて、run のフォルダを作るところで止まるように、runs/ の場所をファイルにする
  await rm(join(cwd, "data/fx/runs"), { recursive: true });
  await writeFile(join(cwd, "data/fx/runs"), "x");
  const r = start(cwd, ["run", "--site", "fx"]);
  assert.match(r.stderr, /^止まりました: .+\n$/);
  assert.doesNotMatch(r.stderr, /もう一度 run/);
  assert.equal(r.status, 1);
});

test("run するサイトの設定が無ければ、理由だけを出し、やり直しは案内しない", async (t) => {
  const r = start(await workDir(t), ["run", "--site", "fx"]);
  assert.match(r.stderr, /^止まりました: config\/sites\/fx\.yaml がありません。.+\n$/);
  assert.equal(r.status, 1);
});

test("本番（environments.prod）の無いサイトは、data/ を作らずに理由を出して止まる", async (t) => {
  const cwd = await workDir(t);
  await mkdir(join(cwd, "config/sites"), { recursive: true });
  await writeFile(join(cwd, "config/sites/fx.yaml"), JSON.stringify({ id: "fx", name: "テスト", kind: "app", dataClass: "public", environments: { stg: { baseUrl: "http://127.0.0.1:1", versionUrl: "/version.txt" } }, pages: { include: ["/"] } } as const satisfies Omit<SiteInput, "slot">));
  const r = start(cwd, ["run", "--site", "fx"]);
  assert.equal(r.stderr, "止まりました: fx の設定に environments.prod がありません。POC は本番だけを撮ります\n");
  assert.deepEqual(await readdir(cwd), ["config"]);
  assert.equal(r.status, 1);
});

test("run と adopt に config のオプション（--sites・--users・--out）を付けると、使い方を出して終了コード 2", async (t) => {
  for (const args of [["run", "--site", "fx", "--sites", "other"], ["run", "--site", "fx", "--users", "u.yaml"], ["adopt", "--site", "fx", "--run", RUN, "--out", "x.json"]]) {
    const r = start(await workDir(t), args);
    assert.match(r.stderr, /^使い方:/, args.join(" "));
    assert.equal(r.status, 2, args.join(" "));
  }
});

test("コマンドや引数が足りなければ、使い方を出して終了コード 2", async (t) => {
  for (const args of [[], ["adopt"]]) {
    const r = start(await workDir(t), args);
    assert.match(r.stderr, /^使い方:/, args.join(" "));
    assert.equal(r.status, 2, args.join(" "));
  }
});

test("rediff の引数の誤りは、rediff の使い方だけを出して終了コード 2（run・adopt・config の使い方を出さない）", async (t) => {
  for (const args of [["rediff"], ["rediff", "--project", "vg-example-123456", "--run", "r1", "--dilate=abc"], ["rediff", "--project", "vg-example-123456", "--run", "r1", "--sites", "x"]]) {
    const r = start(await workDir(t), args);
    assert.match(r.stderr, /使い方: pnpm vg rediff/, args.join(" "));
    assert.doesNotMatch(r.stderr, /pnpm vg run --site/, args.join(" "));
    assert.equal(r.stdout, "", args.join(" "));
    assert.equal(r.status, 2, args.join(" "));
  }
});

test("閾値のオプションを run・adopt に付けると、rediff の表で読まずに受け付けない", async (t) => {
  for (const args of [["run", "--site", "fx", "--dilate", "3"], ["adopt", "--site", "fx", "--min-region-px", "600"]]) {
    const r = start(await workDir(t), args);
    assert.notEqual(r.status, 0, args.join(" "));
    assert.match(r.stderr, /--(dilate|min-region-px)/, args.join(" "));
  }
});

emulatorTest("rediff は、run が無ければ理由だけを出して終了コード 1（使い方を出さない）", async () => {
  const r = start(tmpdir(), ["rediff", "--project", "vg-example-123456", "--run", "no-such-run"]);
  assert.match(r.stderr, /^止まりました: run no-such-run がありません$/m);
  assert.doesNotMatch(r.stderr, /使い方/);
  assert.equal(r.status, 1);
});

test("webhook が URL でなければ、撮る前に止まって変数の名前だけを出す", async (t) => {
  const cwd = await siteWithRun(t);
  await rm(join(cwd, "data"), { recursive: true });
  const r = start(cwd, ["run", "--site", "fx"], { VG_MATTERMOST_WEBHOOK: "mm.example/hooks/secret" });
  assert.equal(r.stderr, "止まりました: 環境変数 VG_MATTERMOST_WEBHOOK には、http か https の URL を書いてください\n");
  assert.equal(r.stdout, "");
  assert.equal(r.status, 1);
  assert.deepEqual(await readdir(cwd), ["config"], "何も書かない");
});

test("baselines.json が壊れていると、run は理由と直し方を出して止まり、run のフォルダを作らない", async (t) => {
  const cwd = await siteWithRun(t);
  await writeFile(join(cwd, "data/fx/baselines.json"), "null");
  const r = start(cwd, ["run", "--site", "fx"]);
  assert.match(r.stderr, /^止まりました: data\/fx\/baselines\.json の形が正しくありません/);
  assert.match(r.stderr, /README の「採用を取り消す」の手順で戻してください/);
  assert.doesNotMatch(r.stderr, /途中で止まった run/);
  assert.equal(r.status, 1);
  assert.deepEqual(await readdir(join(cwd, "data/fx/runs")), [RUN]);
});

test("baselines.json が壊れていると、adopt は理由と直し方を出して止まり、採用の途中の案内は出さない", async (t) => {
  const cwd = await siteWithRun(t, completed);
  await writeFile(join(cwd, "data/fx/baselines.json"), "null");
  const r = start(cwd, ADOPT);
  assert.match(r.stderr, /^止まりました: data\/fx\/baselines\.json の形が正しくありません/);
  assert.doesNotMatch(r.stderr, /直前の状態|もう一度 adopt するか/);
  assert.equal(r.status, 1);
});

test("run は、検証した webhook に投稿する（投稿に失敗したら、文と失敗したことを出す）", async (t) => {
  const r = start(await siteWithRun(t), ["run", "--site", "fx"], { VG_MATTERMOST_WEBHOOK: "http://127.0.0.1:1/hooks/secret" });
  assert.match(r.stdout, /^チェックできませんでした（テスト）/);
  assert.match(r.stdout, /（Mattermost への投稿に失敗しました: /);
  assert.doesNotMatch(r.stdout + r.stderr, /secret/);
  assert.equal(r.status, 1);
});
