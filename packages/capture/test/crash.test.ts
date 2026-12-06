import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Result } from "@praha/byethrow";
import type { Browser, BrowserContext } from "playwright";
import { launch, newContext, type NetLog } from "../src/browser.ts";
import { parseSite, type SiteConfig, type SiteInput } from "@vg/shared/config";
import { shootPage, type Shot } from "../src/shoot.ts";
import { startFixture } from "./fixture/server.ts";

// 壊れた実装では撮影が返らなくなるので、テストの全体を止めないように期限を付ける
const LIMIT = { timeout: 60_000 };

const html = (body: string) => `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`;
const ok: Parameters<typeof startFixture>[0] = Object.fromEntries(
  ["/", "/a", "/c"].map((p) => [p, (_q, r) => { r.writeHead(200, { "content-type": "text/html; charset=utf-8" }); r.end(html(`<h1>${p}</h1>`)); }]),
);
const page = (body: string): NonNullable<typeof ok>[string] => (_q, r) => { r.writeHead(200, { "content-type": "text/html; charset=utf-8" }); r.end(html(body)); };

let onHang = () => {};
let fx: Awaited<ReturnType<typeof startFixture>>;
before(async () => {
  fx = await startFixture({
    ...ok,
    "/hang": () => onHang(),
    "/500": (_q, r) => { r.writeHead(500); r.end(); },
    "/broken-then": page(`<h1>壊す</h1><script>Object.prototype.then = (f) => f(undefined)</script>`),
    "/broken-measure": page(`<h1>壊す</h1><script>let n = 0; const c = document.createElement.bind(document);
      document.createElement = (t, ...a) => { if (t === "style" && ++n === 2) Math.max = () => NaN; return c(t, ...a); };</script>`),
  });
});
after(async () => { await fx?.close(); });

const site = () => Result.unwrap(parseSite({ id: "t", name: "t", baseUrl: fx.baseUrl, pages: { include: ["/"] } } as const satisfies SiteInput));
const url = (path: string) => new URL(path, fx.baseUrl).href;
const hitsOf = (path: string) => fx.hits.filter((h) => h.path === path).length;
const gone = (path: string) => ({ message: `撮影中にブラウザが落ちました（desktop ${url(path)}）` });

/** ブラウザを起動して渡し、終わったら必ず閉じる。crash はブラウザの本体を落とす。 */
async function withBrowser(run: (env: { browser: Browser; context: BrowserContext; log: NetLog; s: SiteConfig; crash: () => Promise<void> }) => Promise<void>): Promise<void> {
  const browser = await launch();
  try {
    const s = site();
    const { context, log } = await newContext(browser, s, "desktop");
    const cdp = await browser.newBrowserCDPSession();
    const crash = async () => {
      const down = new Promise((done) => browser.once("disconnected", done));
      void cdp.send("Browser.crash").catch(() => {});
      await down;
    };
    await run({ browser, context, log, s, crash });
  } finally {
    await browser.close();
  }
}

const reasonOf = (s: Shot) => s.kind === "unconfirmed" ? s.reason : undefined;

/** newPage だけを差し替えたコンテキスト。 */
const withNewPage = (context: BrowserContext, newPage: BrowserContext["newPage"]): BrowserContext =>
  Object.create(context, { newPage: { value: newPage } });

test("読み込みの最中にブラウザが落ちたら、再試行せずに例外にする", LIMIT, () => withBrowser(async ({ context, log, s, crash }) => {
  onHang = () => void crash();
  await assert.rejects(shootPage(context, log, s, "desktop", url("/hang")), gone("/hang"));
  assert.equal(hitsOf("/hang"), 1);
}));

test("newPage が返らないままブラウザが落ちても、例外にする", LIMIT, () => withBrowser(async ({ context, log, s, crash }) => {
  const stuck = withNewPage(context, () => { void crash(); return new Promise(() => {}); });
  await assert.rejects(shootPage(stuck, log, s, "desktop", url("/")), gone("/"));
}));

test("始める前にブラウザが落ちていたら、ページを開こうとせずに例外にする", LIMIT, () => withBrowser(async ({ context, log, s, crash }) => {
  await crash();
  const stuck = withNewPage(context, () => new Promise(() => {}));
  await assert.rejects(shootPage(stuck, log, s, "desktop", url("/")), gone("/"));
}));

test("切断の知らせより先に撮影の結果が返っても、ブラウザが落ちていれば例外にする", LIMIT, () => withBrowser(async ({ browser, context, log, s, crash }) => {
  // 切断の知らせだけが届かないブラウザ
  const unnotified = Object.create(browser, { once: { value: () => browser } });
  const late = Object.create(context, {
    browser: { value: () => unnotified },
    newPage: { value: async () => {
      if (browser.isConnected()) await crash();
      throw new Error("開けない");
    } },
  });
  await assert.rejects(shootPage(late, log, s, "desktop", url("/")), gone("/"));
}));

test("newPage の失敗と 5xx は、再試行の後そのページの結果になり、失敗の文の 1 行目を残す", LIMIT, () => withBrowser(async ({ context, log, s }) => {
  let opened = 0;
  const failing = withNewPage(context, async () => { opened++; throw new Error("開けない\n2 行目"); });
  const shot = await shootPage(failing, log, s, "desktop", url("/"));
  assert.deepEqual([shot.kind, reasonOf(shot), shot.error, opened], ["unconfirmed", "error", "開けない", 3]);
  const e = await shootPage(context, log, s, "desktop", url("/500"));
  assert.deepEqual([e.kind, reasonOf(e), e.httpStatus, e.error], ["unconfirmed", "http_error", 500, "HTTP 500"]);
}));

test("種類の違う失敗が続いたら、最後の失敗をそのページの結果にする", LIMIT, () => withBrowser(async ({ context, log, s }) => {
  let opened = 0;
  const lastFails = withNewPage(context, async () => {
    if (++opened < 3) return context.newPage();
    throw new Error("開けない");
  });
  const shot = await shootPage(lastFails, log, s, "desktop", url("/500"));
  assert.deepEqual([shot.kind, reasonOf(shot), shot.httpStatus, shot.error, opened], ["unconfirmed", "error", undefined, "開けない", 3]);
}));

test("描画のプロセスだけが落ちたページは、再試行の後 error になり、次のページは撮れる", LIMIT, () => withBrowser(async ({ browser, context, log, s }) => {
  // 受け手の数を返す関数は、Playwright の型に無い
  const listeners = (): unknown => Reflect.apply(Reflect.get(browser, "listenerCount"), browser, ["disconnected"]);
  const listenersBefore = listeners();
  let opened = 0;
  const crashing = withNewPage(context, async () => {
    opened++;
    const p = await context.newPage();
    // load の後につなぐと、落とす前に撮り終えることがある
    const cdp = await context.newCDPSession(p);
    p.on("load", () => void cdp.send("Page.crash").catch(() => {}));
    return p;
  });
  const shot = await shootPage(crashing, log, s, "desktop", url("/a"));
  assert.deepEqual([shot.kind, reasonOf(shot), opened], ["unconfirmed", "error", 3]);
  assert.equal((await shootPage(context, log, s, "desktop", url("/c"))).kind, "ok");
  assert.equal(listeners(), listenersBefore, "切断の受け手を残さない");
}));

test("サイトの JS が測った寸法を壊しても、そのページの error にして例外にしない", LIMIT, () => withBrowser(async ({ context, log, s }) => {
  for (const path of ["/broken-then", "/broken-measure"]) {
    const shot = await shootPage(context, log, s, "desktop", url(path));
    assert.deepEqual([shot.kind, reasonOf(shot), hitsOf(path)], ["unconfirmed", "error", 3], path);
  }
}));

test("ページの外の例外（撮った PNG の復号）は、再試行せずにそのまま投げる", LIMIT, () => withBrowser(async ({ context, log, s }) => {
  const broken = withNewPage(context, async () => {
    const p = await context.newPage();
    p.screenshot = async () => Buffer.from("PNG ではない");
    return p;
  });
  const before = hitsOf("/c");
  await assert.rejects(shootPage(broken, log, s, "desktop", url("/c")), (e: Error) => !e.message.includes("ブラウザが落ちました"));
  assert.equal(hitsOf("/c") - before, 1);
  assert.equal(context.pages().length, 0, "ページは閉じる");
}));

/** parent を親に持つ Chromium（起動したブラウザの本体）の pid。ほかの Chromium には触らない。 */
function chromiumChildren(parent: number): number[] {
  return execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8" }).split("\n").flatMap((line) => {
    const [pid, ppid, ...command] = line.trim().split(/\s+/);
    return Number(ppid) === parent && /chrom|headless/i.test(command.join(" ")) ? [Number(pid)] : [];
  });
}

test("vg run の途中でブラウザが落ちると、終了コード 1 で止まり、残りのページを開かず、結果も通知も出さない", { timeout: 120_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vg-crash-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const crashSite = await startFixture({ ...ok, "/b": () => chromiumChildren(child.pid!).forEach((pid) => process.kill(pid, "SIGKILL")) });
  t.after(() => crashSite.close());
  // 実装が壊れて run が最後まで進んだときに、本物の通知を送らない
  const { VG_MATTERMOST_WEBHOOK: _webhook, ...env } = process.env;
  await mkdir(join(dir, "config/sites"), { recursive: true });
  await writeFile(join(dir, "config/sites/crash.yaml"), `id: crash\nname: テスト\nbaseUrl: ${crashSite.baseUrl}\npages: { include: [/a, /b, /c] }\nviewports: [desktop]\n`);
  const vg = (...args: string[]) => spawn(process.execPath, [fileURLToPath(new URL("../src/poc/cli.ts", import.meta.url)), ...args], { cwd: dir, env });
  const child = vg("run", "--site", "crash");
  t.after(() => { child.kill("SIGKILL"); });
  let stdout = "";
  let stderr = "";
  // webhook が無いので、通知を送ると標準出力に出る
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  const code = await new Promise((done) => child.on("close", done));

  assert.equal(code, 1);
  assert.ok(stderr.includes(`止まりました: 撮影中にブラウザが落ちました（desktop ${crashSite.baseUrl}b）`), stderr);
  assert.match(stderr, /もう一度 run してください/);
  assert.equal(stdout, "");
  assert.deepEqual(crashSite.hits.map((h) => h.path).filter((p) => p === "/b" || p === "/c"), ["/b"]);
  const runs = await readdir(join(dir, "data/crash/runs"));
  const files = await readdir(join(dir, "data/crash/runs", runs[0]));
  assert.ok(!files.includes("result.json") && !files.includes("report.html"), files.join());

  const adopt = vg("adopt", "--site", "crash", "--run", runs[0]);
  assert.equal(await new Promise((done) => adopt.on("close", done)), 1, "採用できない");
});
