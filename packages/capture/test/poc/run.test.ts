import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import { Result } from "@praha/byethrow";
import { chromium } from "playwright";
import { BaselineKey } from "../../src/poc/baseline-key.ts";
import { parseSite, type SiteInput } from "@vg/shared/config";
import { buildMessage, exitCode, isAllClear, notify, notifyEnvErrorText, parseNotifyEnv } from "../../src/poc/notify.ts";
import { renderReport } from "../../src/poc/report.ts";
import type { PageRecord, PageResult, RunResult } from "../../src/poc/result.ts";
import { RunId } from "../../src/poc/run-id.ts";
import { runSite } from "../../src/poc/run.ts";
import { adopt, readBaselines, runDir, siteDir } from "../../src/poc/store.ts";
import { startFixture } from "../fixture/server.ts";

// 1 つのサイトの状態を書き換えながら、run → adopt → run の一周を確かめる
const state = { broken: false, pages: ["/a", "/b", "/x", "/y"], yStatus: 200, sitemapStatus: 200 };
const send = (r: ServerResponse, status: number, body: string, type = "text/html; charset=utf-8") => { r.writeHead(status, { "content-type": type }); r.end(body); };
// broken は /a だけを崩す
const page = (title: string) => `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font-family:sans-serif}h1{margin:${state.broken && title === "A" ? 120 : 20}px 20px}</style></head><body><h1>${title}</h1><p style="height:600px;background:#eef">本文</p></body></html>`;
let fx: Awaited<ReturnType<typeof startFixture>>;
let workDir: string;
let clock = Date.parse("2026-11-03T00:00:00Z");
const now = () => new Date((clock += 1000));
const WEBHOOK = "https://mm.example/hooks/x";
const RUN_ID = RunId.schema.parse("20261103-090000");

before(async () => {
  fx = await startFixture({
    "/sitemap.xml": (_q, r) => state.sitemapStatus === 200
      ? send(r, 200, `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${state.pages.map((p) => `<url><loc>${fx.baseUrl.slice(0, -1)}${p}</loc></url>`).join("")}</urlset>`, "application/xml")
      : send(r, state.sitemapStatus, "error"),
    "/a": (_q, r) => send(r, 200, page("A")),
    "/b": (_q, r) => send(r, 200, page("B")),
    "/c": (_q, r) => send(r, 200, page("C")),
    "/x": (_q, r) => send(r, 200, page("X")),
    "/y": (_q, r) => send(r, state.yStatus, page("Y")),
  });
  // data/ はカレントディレクトリからの相対パスなので、一時フォルダに移ってリポジトリの data/ を汚さない
  workDir = await mkdtemp(join(tmpdir(), "vg-"));
  process.chdir(workDir);
});
after(async () => { await fx.close(); await rm(workDir, { recursive: true, force: true }); });

const site = () => Result.unwrap(parseSite({ id: "fx", name: "テスト", baseUrl: fx.baseUrl, pages: { sitemap: "/sitemap.xml" }, viewports: ["desktop"] } as const satisfies SiteInput));
const pagesOf = (r: RunResult) => {
  assert.ok(r.kind === "completed");
  return r.pages;
};
const outcomes = (r: RunResult) => Object.fromEntries(pagesOf(r).map((p) => [new URL(p.url).pathname, p.kind]));
const record = { shots: 2, blocked: { total: 0, items: [] }, failedResources: { total: 0, items: [] }, consoleErrors: { total: 0, items: [] } } as const satisfies PageRecord;
const completed = {
  kind: "completed", runId: RUN_ID, siteId: "x", siteName: "X", startedAt: "2026-11-03T00:00:00Z", finishedAt: "",
  urlCount: 0, selectedCount: 0, offOriginCount: 0, skippedCount: 0, pages: [],
} as const satisfies RunResult;

test("run → adopt → run の一周", async (t) => {
  const first = await runSite(site(), { now: now() });
  await t.test("初回は全て新しいページで、異常なしにはならない", () => {
    assert.deepEqual(outcomes(first), { "/a": "new", "/b": "new", "/x": "new", "/y": "new" });
    assert.equal(isAllClear(first), false);
  });

  const adopted = Result.unwrap(await adopt("fx", first.runId, now()));
  await t.test("adopt は new を基準画像にし、採用前の状態を残す", async () => {
    assert.equal(adopted.adopted, 4);
    assert.equal((await readBaselines("fx")).size, 4);
    assert.ok((await stat(join(adopted.backup, "baselines.json"))).isFile());
  });

  const second = await runSite(site(), { now: now() });
  await t.test("変わっていなければ全て異常なしで、通知は 1 行", () => {
    assert.deepEqual(outcomes(second), { "/a": "unchanged", "/b": "unchanged", "/x": "unchanged", "/y": "unchanged" });
    assert.ok(pagesOf(second).every((p) => "shots" in p && p.shots === 1), "基準画像と同じに写ったページは 1 枚で終える");
    assert.equal(isAllClear(second), true);
    assert.equal(exitCode(second, true), 0);
    assert.equal(exitCode(second, false), 1, "投稿に失敗したら 1");
    assert.match(buildMessage(second), /^チェック結果（テスト、\d+\/\d+ \d\d:\d\d）：全 4 件異常なし ✅$/);
  });

  state.broken = true;
  state.pages = ["/a", "/b", "/c", "/y"];
  state.yStatus = 404;
  const third = await runSite(site(), { now: now() });
  await t.test("CSS を壊すと変化ありになり、前・後・違いの画像が run のフォルダにできる", async () => {
    assert.deepEqual(outcomes(third), { "/a": "changed", "/b": "unchanged", "/c": "new", "/y": "unconfirmed", "/x": "missing" });
    assert.equal(exitCode(third, true), 1);
    assert.deepEqual(JSON.parse(await readFile(join(runDir("fx", third.runId), "result.json"), "utf8")).runId, third.runId);
    const a = pagesOf(third).find((p) => p.url.endsWith("/a"));
    assert.ok(a?.kind === "changed");
    const files = await readdir(runDir("fx", third.runId));
    for (const f of [a.files.before, a.files.after, a.files.diff]) assert.ok(files.includes(f), f);
    assert.ok(a.regions.length > 0);
    const msg = buildMessage(third);
    assert.match(msg, /変化あり 1 件 \/ 確認できなかった 1 件 \/ 新しいページ 1 件 \/ 見つからなくなった 1 件 \/ 異常なし 1 件/);
    assert.match(msg, new RegExp(`fx/runs/${third.runId}/report.html`));
  });

  await t.test("adopt は missing を外し、unchanged・unconfirmed は変えない", async () => {
    const keyOf = (path: string) => pagesOf(third).find((p) => p.url.endsWith(path))!.key;
    const png = (path: string) => readFile(join(siteDir("fx"), "baselines", `${keyOf(path)}.png`));
    const [bBefore, yBefore] = [await png("/b"), await png("/y")];
    const r = Result.unwrap(await adopt("fx", third.runId, now()));
    assert.deepEqual([r.adopted, r.removed], [2, 1]);
    assert.deepEqual(await readFile(join(r.backup, "baselines", `${keyOf("/b")}.png`)), bBefore, "退避の baselines/ の直下に基準画像がある");
    const baselines = await readBaselines("fx");
    assert.deepEqual([...baselines.values()].map((b) => new URL(b.url).pathname).sort(), ["/a", "/b", "/c", "/y"]);
    assert.equal(baselines.get(keyOf("/b"))?.runId, first.runId);
    assert.equal(baselines.get(keyOf("/y"))?.runId, first.runId);
    assert.deepEqual(await png("/b"), bBefore);
    assert.deepEqual(await png("/y"), yBefore);
    assert.equal(baselines.get(keyOf("/a"))?.runId, third.runId);
  });

  await t.test("最初の adopt の退避にも baselines/ のフォルダがあり、README の手順で戻せる", async () => {
    assert.ok((await stat(join(adopted.backup, "baselines"))).isDirectory());
  });

  state.sitemapStatus = 503;
  const failed = await runSite(site(), { now: now() });
  await t.test("サイトマップを取得できなければ、ページの結果も missing も作らず、採用もできない", async () => {
    assert.ok(failed.kind === "sitemap_failed");
    assert.ok(!("pages" in failed));
    assert.deepEqual(failed.sitemapFailure, { kind: "http_status", url: `${fx.baseUrl}sitemap.xml`, status: 503 });
    assert.equal(exitCode(failed, true), 1, "通知を送れても 1");
    assert.match(buildMessage(failed), /^チェックできませんでした（テスト）：ページの一覧を取得できませんでした\n- `.+sitemap\.xml` サーバーがエラーを返しました（503）$/);
    assert.deepEqual(await adopt("fx", failed.runId, now()), Result.fail({ kind: "sitemap_failed_run" }));
  });
  state.sitemapStatus = 200;

  await t.test("report.html を file:// で開くと画像が読み込まれる", async () => {
    const browser = await chromium.launch();
    const p = await browser.newPage();
    await p.goto(pathToFileURL(join(runDir("fx", third.runId), "report.html")).href);
    const widths = await p.$$eval("img", (imgs) => Promise.all(imgs.map((i) => (i.decode().catch(() => {}), new Promise<number>((r) => i.complete ? r(i.naturalWidth) : (i.onload = i.onerror = () => r(i.naturalWidth)))))));
    await browser.close();
    assert.ok(widths.length >= 4);
    assert.ok(widths.every((w) => w > 0), JSON.stringify(widths));
  });
});

test("report.html は撮ったサイトに由来する文字列をエスケープする", () => {
  const url = "https://x/\"><script>alert(1)</script>";
  const html = renderReport({
    ...completed, siteName: "<b>名前</b>", pages: [{
      ...record, key: BaselineKey.of(url, "desktop"), url, viewport: "desktop", kind: "unconfirmed", reason: "error",
      consoleErrors: { total: 1, items: ["<script>alert(2)</script>"] }, files: {},
    }],
  });
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<b>名前"));
  assert.match(html, /&lt;script&gt;alert\(2\)/);
  assert.match(html, /Content-Security-Policy/);
});

test("report.html はページの URL を読める文字に戻して出し、区切りの %2F と壊れた %xx は元のまま出す", () => {
  const urls = ["https://x/%E6%B1%82%E4%BA%BA/a%2Fb/", "https://x/%E3/", "https://x/%3Cscript%3E/"];
  const html = renderReport({
    ...completed, pages: urls.map((url) => ({
      ...record, key: BaselineKey.of(url, "desktop"), url, viewport: "desktop", kind: "unconfirmed", reason: "error", files: {},
    } as const satisfies PageResult)),
  });
  assert.match(html, /https:\/\/x\/求人\/a%2Fb\//);
  assert.match(html, /https:\/\/x\/%E3\//);
  assert.match(html, /https:\/\/x\/&lt;script&gt;\//);
});

test("通知の URL は ` と @ を %xx にしてコードスパンで囲み、10 件を超えた分は件数で出す", () => {
  const url = (i: number) => `https://x/p${i}?q=\`@channel`;
  const pages = Array.from({ length: 12 }, (_, i) => ({
    ...record, key: BaselineKey.of(url(i), "mobile"), url: url(i), viewport: "mobile", kind: "changed", files: { after: "a.png", before: "b.png", diff: "d.png" }, regions: [], regionCount: 0,
  } as const satisfies PageResult));
  const msg = buildMessage({ ...completed, pages });
  assert.match(msg, /- 変化あり（スマホ） `https:\/\/x\/p0\?q=%60%40channel`/);
  assert.match(msg, /- ほか 2 件/);
  assert.equal(msg.split("\n").filter((l) => l.startsWith("- 変化あり")).length, 10);
});

test("通知の URL は読める文字に戻して出し、戻すと改行や文字の向きを変える文字が出るものは元のまま出す", () => {
  const urls = ["https://x/%E6%B1%82%E4%BA%BA/", "https://x/a%0A-%20@channel/", "https://x/%E2%80%AEgpj.exe/"];
  const pages = urls.map((url) => ({
    ...record, key: BaselineKey.of(url, "mobile"), url, viewport: "mobile", kind: "changed", files: { after: "a.png", before: "b.png", diff: "d.png" }, regions: [], regionCount: 0,
  } as const satisfies PageResult));
  const msg = buildMessage({ ...completed, pages });
  assert.match(msg, /`https:\/\/x\/求人\/`/);
  assert.match(msg, /`https:\/\/x\/a%0A-%20%40channel\/`/);
  assert.match(msg, /`https:\/\/x\/%E2%80%AEgpj\.exe\/`/);
});

test("撮れたページが 0 件なら異常なしにしない", () => {
  assert.equal(isAllClear(completed), false);
});

test("投稿に失敗したら、文と理由を標準出力に出して false を返す", async () => {
  const ok = await notify("本文", { webhook: WEBHOOK }, async () => new Response("", { status: 500 }));
  assert.equal(ok, false);
  const ok2 = await notify("本文", { webhook: WEBHOOK }, async (_u, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)), { text: "本文" });
    return new Response("ok");
  });
  assert.equal(ok2, true);
});

test("通信できずに投稿に失敗したら、種類と原因のコードだけを出し、webhook の URL（投稿の認証情報）を出さない", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const failWith = (error: unknown) => notify("本文", { webhook: WEBHOOK }, () => Promise.reject(error));
  const codes = [
    [new TypeError(`fetch failed ${WEBHOOK}`, { cause: Object.assign(new Error(WEBHOOK), { code: "ENOTFOUND" }) }), "TypeError ENOTFOUND"],
    [new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }), "TypeError ECONNREFUSED"],
    [new TypeError("fetch failed", { cause: { code: 1 } }), "TypeError"],
    [new TypeError("fetch failed", { cause: null }), "TypeError"],
    [new TypeError("fetch failed", { cause: "ENOTFOUND" }), "TypeError"],
    [new TypeError("fetch failed", { cause: new Error(WEBHOOK) }), "TypeError"],
    [new TypeError("fetch failed"), "TypeError"],
    ["文字列の例外", "error"],
  ] as const satisfies readonly (readonly [unknown, string])[];
  for (const [error, text] of codes) assert.equal(await failWith(error), false, text);
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), codes.map(([, text]) => `本文\n（Mattermost への投稿に失敗しました: ${text}）`));
});

test("channel を渡すと、webhook の既定のチャンネルの代わりにそこへ投稿する", async () => {
  const ok = await notify("本文", { webhook: WEBHOOK, channel: "@someone" }, async (_u, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)), { text: "本文", channel: "@someone" });
    return new Response("ok");
  });
  assert.equal(ok, true);
});

test("webhook が無ければ投稿せず、検証していない環境変数も読まない", async (t) => {
  t.mock.method(console, "log", () => {});
  process.env.VG_MATTERMOST_WEBHOOK = WEBHOOK;
  t.after(() => { delete process.env.VG_MATTERMOST_WEBHOOK; });
  assert.equal(await notify("本文", {}, () => assert.fail("投稿しない")), true);
});

test("環境変数は、webhook が http か https の URL であることを確かめ、空文字は無いものとして扱う", () => {
  const parse = (env: NodeJS.ProcessEnv) => Result.unwrap(parseNotifyEnv(env));
  assert.deepEqual(parse({ VG_MATTERMOST_WEBHOOK: WEBHOOK, VG_MATTERMOST_CHANNEL: "@someone" }), { webhook: WEBHOOK, channel: "@someone" });
  assert.deepEqual(parse({ VG_MATTERMOST_WEBHOOK: ` ${WEBHOOK}\n` }).webhook, WEBHOOK);
  for (const env of [{}, { VG_MATTERMOST_WEBHOOK: "", VG_MATTERMOST_CHANNEL: "" }]) {
    assert.deepEqual([parse(env).webhook, parse(env).channel], [undefined, undefined]);
  }
});

test("webhook が URL でなければ、変数の名前だけを伝え、値（投稿の認証情報）を出さない", () => {
  for (const webhook of ["mm.example/hooks/secret", "ftp://mm.example/hooks/secret", "secret"]) {
    const r = parseNotifyEnv({ VG_MATTERMOST_WEBHOOK: webhook });
    assert.ok(Result.isFailure(r));
    assert.deepEqual(r.error, { kind: "invalid_env", names: ["VG_MATTERMOST_WEBHOOK"] });
    assert.equal(notifyEnvErrorText(r.error), "環境変数 VG_MATTERMOST_WEBHOOK には、http か https の URL を書いてください");
  }
});

test("同じ秒に 2 回起動すると、後の実行はフォルダの作成で失敗する", async () => {
  const t0 = new Date(Date.parse("2026-12-01T00:00:00Z"));
  const s = Result.unwrap(parseSite({ id: "fx", name: "テスト", baseUrl: fx.baseUrl, pages: { include: ["/a"] }, viewports: ["desktop"] } as const satisfies SiteInput));
  await runSite(s, { now: t0 });
  await assert.rejects(runSite(s, { now: t0 }), /EEXIST/);
});

test("baselines.json にあって画像が無いページは、新しいページとして扱い、実行を止めない", async () => {
  const s = Result.unwrap(parseSite({ id: "fx", name: "テスト", baseUrl: fx.baseUrl, pages: { include: ["/a"] }, viewports: ["desktop"] } as const satisfies SiteInput));
  const key = [...await readBaselines("fx")].find(([, b]) => b.url.endsWith("/a"))![0];
  await rm(join(siteDir("fx"), "baselines", `${key}.png`));
  const r = await runSite(s, { now: now() });
  assert.equal(pagesOf(r).find((p) => p.key === key)?.kind, "new");
});

test("壊れた基準画像（途中までしか書かれていない PNG）のページも、新しいページとして扱う", async () => {
  const s = Result.unwrap(parseSite({ id: "fx", name: "テスト", baseUrl: fx.baseUrl, pages: { include: ["/b"] }, viewports: ["desktop"] } as const satisfies SiteInput));
  const key = [...await readBaselines("fx")].find(([, b]) => b.url.endsWith("/b"))![0];
  await writeFile(join(siteDir("fx"), "baselines", `${key}.png`), Buffer.from("\x89PNG\r\n"));
  const r = await runSite(s, { now: now() });
  assert.equal(pagesOf(r).find((p) => p.key === key)?.kind, "new");
});

test("見つからなくなったページの基準画像が無くても、実行を止めず、画像の無い missing にする", async () => {
  const s = Result.unwrap(parseSite({ id: "fx", name: "テスト", baseUrl: fx.baseUrl, pages: { include: ["/a"] }, viewports: ["desktop"] } as const satisfies SiteInput));
  const key = [...await readBaselines("fx")].find(([, b]) => b.url.endsWith("/c"))![0];
  await rm(join(siteDir("fx"), "baselines", `${key}.png`));
  const page = pagesOf(await runSite(s, { now: now() })).find((p) => p.key === key);
  assert.deepEqual([page?.kind, page?.files], ["missing", {}]);
});

test("集めた・撮った・別のサイトだった・件数の上限で撮らなかった URL の数を、run の結果に残す", async () => {
  const include = ["/a", "/b", "/c", "/x", "https://other.example/1", "https://other.example/2"];
  const s = Result.unwrap(parseSite({ id: "fx", name: "テスト", baseUrl: fx.baseUrl, pages: { include, maxPages: 1 }, viewports: ["desktop"] } as const satisfies SiteInput));
  const r = await runSite(s, { now: now() });
  assert.ok(r.kind === "completed");
  assert.deepEqual([r.urlCount, r.selectedCount, r.offOriginCount, r.skippedCount], [4, 1, 2, 3]);
});

test("同じ run を同じ秒に 2 回 adopt しても、退避は別の名前になる", async () => {
  const dirs = (await readdir(join(siteDir("fx"), "runs"))).sort();
  const last = RunId.schema.parse(dirs.at(-1));
  const t0 = new Date(Date.parse("2026-12-02T00:00:00.100Z"));
  const a = Result.unwrap(await adopt("fx", last, t0));
  const b = Result.unwrap(await adopt("fx", last, new Date(t0.getTime() + 1)));
  assert.notEqual(a.backup, b.backup);
});
