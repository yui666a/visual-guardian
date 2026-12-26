import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import { serve } from "@hono/node-server";
import { Result } from "@praha/byethrow";
import { gcsBlobStore } from "@vg/shared/blob-gcs";
import { buildGeneration } from "@vg/shared/site-generation";
import { chromium, firefox, webkit, type Browser, type BrowserContext, type Page } from "playwright";
import { FakeBucket } from "../../shared/test/gcs-fake.ts";
import { createApp, type AppDeps } from "../src/app.ts";
import { resultViewSchema, runViewSchema, shardViewSchema, summaryViewSchema, type RunPage, type WebData } from "../src/data.ts";
import { SESSION_TTL_MS } from "../src/login-token.ts";
import { mattermostIdentity } from "../src/mattermost-login.ts";
import { CLIENT_ID, CLIENT_SECRET, fakeMattermost, TEAM_ID } from "./fake-mattermost.ts";
import { biz, bizInput, resultDoc, rid, runDoc, shardDoc, site, siteInput, summaryDoc, T1 } from "./fixtures.ts";

/** CI は Chromium だけ。ほかのブラウザは手元で VG_TEST_BROWSER=firefox・webkit を付けて流す */
const BROWSERS = { chromium, firefox, webkit } as const;
const name = process.env["VG_TEST_BROWSER"] ?? "chromium";
const type = Object.entries(BROWSERS).find(([k]) => k === name)?.[1] ?? assert.fail(`VG_TEST_BROWSER が知らない値: ${name}`);

const RUN = "daily-20261201-1";
const COUNT = 101;
const IDS = Array.from({ length: COUNT }, (_, i) => rid("corp", i.toString(16).padStart(16, "0")));
const SHA = "a".repeat(40);
const RESULT = `/runs/${RUN}/results/${IDS[0]}`;

let browser: Browser;
let certs: string;
before(async () => {
  certs = mkdtempSync(join(tmpdir(), "vg-login-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(certs, "key.pem"), "-out", join(certs, "cert.pem"), "-days", "1", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
  browser = await type.launch();
});
after(async () => {
  await browser?.close();
  if (certs !== undefined) rmSync(certs, { recursive: true });
});

/**
 * 画面を自己署名の https で待ち受けるのは、http では Secure の cookie を保存しないブラウザがあるため。
 * 偽の Mattermost を localhost、画面を 127.0.0.1 に分けるのは、別のサイトからの戻りにして、cookie の SameSite の誤りを見つけるため
 */
async function start(t: TestContext) {
  const mm = await fakeMattermost(t, "", "localhost");
  const clock = { now: T1.toMillis() };
  const decided: Readonly<{ email: string; comment: unknown }>[] = [];
  const batches: number[] = [];
  /** 判断を記録した直後と、一括承認の 1 回を受けたときに、応答の前に待つ */
  const hooks = { recorded: async () => {}, batch: async () => {} };
  const bucket = new FakeBucket();
  bucket.put("sites/active", "g-0");
  bucket.put("sites/g-0.json", JSON.stringify(Result.unwrap(buildGeneration({ sources: [siteInput, bizInput], mattermostUsers: {}, retired: [], activated: {}, slots: ["s01", "s02", "s03"] }))));
  const logs: string[] = [];
  const referers: (string | undefined)[] = [];
  const page: RunPage = {
    id: RUN, run: runViewSchema.parse(runDoc()), shards: { corp_prod: shardViewSchema.parse(shardDoc()) },
    summary: summaryViewSchema.parse(summaryDoc({ needsDecision: { visual: IDS, health: [], unconfirmed: [] } })),
  };
  const result = (id: string) => resultViewSchema.parse(resultDoc({ status: "changed", url: `https://www.example.com/${id}` }));
  const data: Partial<WebData> = {
    sites: async () => [site, biz], recentRuns: async () => [], latestDailyRuns: async () => [], approvals: async () => [],
    run: async (id) => (id === RUN ? page : undefined), results: async () => IDS.map((id) => ({ id, result: result(id) })), result: async (_, id) => result(id),
  };
  const unused = async (): Promise<never> => { throw new Error("このテストでは使わない"); };
  const app = { fetch: (_: Request): Response | Promise<Response> => new Response(null, { status: 503 }) };
  const server = serve({
    fetch: (req: Request) => {
      if (new URL(req.url).pathname === "/static/app.css") referers.push(req.headers.get("referer") ?? undefined);
      return app.fetch(req);
    },
    port: 0, hostname: "127.0.0.1", createServer, serverOptions: { key: readFileSync(join(certs, "key.pem")), cert: readFileSync(join(certs, "cert.pem")) },
  });
  t.after(() => new Promise((done) => { if ("closeAllConnections" in server) server.closeAllConnections(); server.close(done); }));
  await new Promise<void>((done) => server.once("listening", () => done()));
  const address = server.address();
  assert.ok(typeof address === "object" && address !== null);
  const origin = `https://127.0.0.1:${address.port}`;
  mm.state.redirectUri = `${origin}/auth/callback`;
  const config = { mattermostUrl: mm.url, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, teamId: TEAM_ID, origin, sessionKey: "k".repeat(43) };
  const warn: AppDeps["warn"] = (event) => void logs.push(event);
  const created = createApp({
    data: data as WebData, blobs: { artifacts: { open: async () => undefined }, baselines: { open: async () => undefined } },
    decide: async (by, input) => {
      decided.push({ email: by.email, comment: Reflect.get(Object(input), "comment") });
      await hooks.recorded();
      return Result.succeed({ auditId: "a", baseline: { kind: "none" } });
    },
    decideBatch: async (_, inputs) => {
      batches.push(inputs.length);
      await hooks.batch();
      return { recorded: inputs.length - 1, stale: 1, items: [{ index: 0, kind: "failed", error: { kind: "stale", reason: "latest_changed" } }] };
    },
    release: {
      record: unused,
      view: async () => ({
        latest: { id: "biz_1", doc: { auditId: "a", auditPending: false, siteId: "biz", sha: "b".repeat(40), recordedAt: T1, recordedBy: { sub: "s", email: "ops@example.com" } } },
        invalidSha: false, sha: SHA, status: { deploymentId: "biz_1", blockers: [{ reason: "no_check" }] }, progress: [], startedAt: new Map(),
      }),
    },
    launch: unused, executionState: unused,
    sites: {
      config: gcsBlobStore(bucket), changes: { find: async () => undefined, begin: unused, revise: unused, finish: unused }, deployLock: async () => undefined,
      slots: ["s01", "s02", "s03"], staticEgressSlots: [], allowPrivateHosts: false,
      secrets: { setOrigin: unused, replaceValue: unused, disableAll: unused }, preparations: { read: async () => undefined, begin: unused, finish: unused },
    },
    now: () => clock.now, warn, login: { config, identify: mattermostIdentity(config, { warn, onAllowed: async () => {} }) },
  });
  app.fetch = created.fetch;
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  t.after(() => context.close());
  context.setDefaultTimeout(10_000);
  return { mm, clock, decided, batches, hooks, logs, referers, origin, context, expire: () => void (clock.now += SESSION_TTL_MS) };
}
type World = Awaited<ReturnType<typeof start>>;
const open = async (w: World, path: string, context: BrowserContext = w.context): Promise<Page> => {
  const page = await context.newPage();
  await page.goto(w.origin + path);
  await signedIn(page);
  return page;
};
/** URL で待たないのは、Mattermost へ移る画面が、開こうとした URL のまま出るため */
const signedIn = async (page: Page): Promise<void> => {
  await page.locator(".account").waitFor();
  assert.equal(await page.locator(".account span").innerText(), "dev@example.com");
};
const SENDING = { type: "alert", text: "送信中です。結果が出てからログアウトしてください。結果が出なければ、画面を開き直してください" };
/** サーバーの応答を止める。reached は、要求が届いたこと */
function hold() {
  const [arrived, released] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  return { reached: arrived.promise, release: () => released.resolve(), wait: () => (arrived.resolve(), released.promise) };
}
/** 画面が出す確認を、文と種類で集める。confirm には answer で答える */
function dialogs(page: Page, answer: () => boolean) {
  const seen: { type: string; text: string }[] = [];
  page.on("dialog", (d) => {
    seen.push({ type: d.type(), text: d.message() });
    void (answer() ? d.accept() : d.dismiss());
  });
  return seen;
}

describe(`ログイン（${name}）`, { timeout: 60_000 }, () => {
  test("開くと Mattermost の許可の画面へ移り、許可すると開こうとしたページに入る。許可しなければ、その文が出る", async (t) => {
    const w = await start(t);
    w.mm.state.consent = true;
    const page = await w.context.newPage();
    await page.goto(`${w.origin}${RESULT}`);
    await page.locator("#deny").click();
    await page.getByRole("heading", { name: "ログインしていません" }).waitFor();
    await page.goto(`${w.origin}${RESULT}`);
    await page.locator("#allow").click();
    await signedIn(page);
    assert.equal(page.url(), w.origin + RESULT);
  });

  test("複数のタブで同時に開いても、全てのタブが開こうとしたページに入る", async (t) => {
    const w = await start(t);
    // cookie の無いブラウザで同時に開いた 1 回目だけは、1 つを除いて state が合わないので、先に 1 度開いておく
    await (await open(w, "/")).close();
    w.expire();
    const paths = ["/", "/?tab=2", `/runs/${RUN}`];
    const pages = await Promise.all(paths.map((p) => open(w, p)));
    assert.deepEqual(pages.map((p) => p.url()), paths.map((p) => w.origin + p));
    assert.ok(!w.logs.includes("web_login_failed"));
  });

  test("失敗の画面が読む CSS の要求に、code と state の入った URL を載せない", async (t) => {
    const w = await start(t);
    const page = await w.context.newPage();
    await page.goto(`${w.origin}/auth/callback?code=SECRET&state=SECRET`);
    await page.getByRole("heading", { name: "ログインできませんでした" }).waitFor();
    assert.ok(w.referers.length > 0);
    assert.doesNotMatch(w.referers.join(" "), /SECRET|callback/);
  });

  test("送った判断を記録した直後に期限が切れても、ログインを挟んで結果の画面に着く", async (t) => {
    const w = await start(t);
    const page = await open(w, RESULT);
    w.hooks.recorded = async () => w.expire();
    await page.locator('textarea[name="comment"]').first().fill("確認した");
    await page.locator('button[value="approve"]').first().click();
    await page.getByText("記録しました").first().waitFor();
    assert.equal(new URL(page.url()).pathname, RESULT);
    assert.equal(w.decided.length, 1);
    assert.equal(w.logs.filter((e) => e === "web_login").length, 2);
  });

  test("期限が切れてから送ると記録せず、別のタブでログインして再読み込みすれば、同じ内容を 1 回だけ記録する", async (t) => {
    const w = await start(t);
    const page = await open(w, RESULT);
    w.expire();
    await page.locator('textarea[name="comment"]').first().fill("書いた内容");
    await page.locator('button[value="approve"]').first().click();
    await page.getByRole("heading", { name: "ログインが切れています" }).waitFor();
    assert.deepEqual(w.decided, []);
    const [tab] = await Promise.all([w.context.waitForEvent("page"), page.getByRole("link", { name: "別のタブでログインする" }).click()]);
    await signedIn(tab);
    await page.reload();
    await page.getByText("記録しました").first().waitFor();
    assert.deepEqual(w.decided, [{ email: "dev@example.com", comment: "書いた内容" }]);
  });
});

describe(`一括承認とログアウト（${name}）`, { timeout: 60_000 }, () => {
  test("一括承認の途中でログインが切れたら、そうと分かる文と、送れた件数と、次にすることを出す", async (t) => {
    const w = await start(t);
    const page = await open(w, `/runs/${RUN}`);
    await page.locator("input[data-select-all]").first().check();
    w.hooks.batch = async () => w.expire();
    await page.locator("[data-batch-start]").click();
    const status = page.locator("[data-batch-status]");
    await status.getByText("止まりました").waitFor();
    assert.equal(await status.innerText(), "ログインが切れたため止まりました（100 / 101 件まで送りました）。この画面を開き直してログインし、残りを承認してください");
    assert.deepEqual(w.batches, [100]);
    assert.equal(await page.locator("[data-batch-items] li").count(), 1, "それまでの回の結果ごとの文を残す");
    await page.reload();
    await signedIn(page);
    assert.equal(page.url(), `${w.origin}/runs/${RUN}`);
  });

  test("書きかけがあるままログアウトを押すと 1 回だけ確かめ、取り消せば残り、続ければログアウトする", async (t) => {
    const w = await start(t);
    const page = await open(w, RESULT);
    let go = false;
    const seen = dialogs(page, () => go);
    const comment = page.locator('textarea[name="comment"]').first();
    await comment.fill("書きかけ");
    const logout = page.getByRole("button", { name: "ログアウト" });
    await logout.click();
    assert.deepEqual(seen, [{ type: "confirm", text: "書きかけの内容は送られていません。ログアウトしますか" }]);
    assert.equal(await comment.inputValue(), "書きかけ");
    assert.ok(!w.logs.includes("web_logout"));
    go = true;
    await logout.click();
    await page.waitForURL(`${w.origin}/auth/logged-out`);
    assert.deepEqual(seen.map((d) => d.type), ["confirm", "confirm"]);
    assert.deepEqual(w.logs.filter((e) => e === "web_logout"), ["web_logout"]);
  });

  test("設定のフォームと迂回の理由の書きかけも、ログアウトの前に確かめる", async (t) => {
    const w = await start(t);
    for (const [path, field] of [["/sites/new", 'input[name="name"]'], ["/sites/biz/release", 'textarea[name="bypassReason"]']] as const) {
      const page = await open(w, path);
      const seen = dialogs(page, () => false);
      await page.locator(field).fill("書きかけ");
      await page.getByRole("button", { name: "ログアウト" }).click();
      assert.deepEqual(seen.map((d) => d.type), ["confirm"], path);
      assert.equal(await page.locator(field).inputValue(), "書きかけ", path);
    }
    assert.ok(!w.logs.includes("web_logout"));
  });

  test("書きかけが無ければ、確かめずにログアウトする", async (t) => {
    const w = await start(t);
    const page = await open(w, RESULT);
    const seen = dialogs(page, () => true);
    await page.getByRole("button", { name: "ログアウト" }).click();
    await page.waitForURL(`${w.origin}/auth/logged-out`);
    assert.deepEqual(seen, []);
  });

  test("判断の送信中もログアウトを送らず、判断は記録される", async (t) => {
    const w = await start(t);
    const page = await open(w, RESULT);
    const held = hold();
    w.hooks.recorded = held.wait;
    const seen = dialogs(page, () => true);
    // 送信の後に外から押さないのは、応答を待つあいだ、Playwright の操作が遷移の終わりを待って返らないため
    await page.evaluate(() => document.querySelector("form[data-decide]")?.addEventListener("submit", () => setTimeout(() => document.querySelector<HTMLButtonElement>("form[data-logout] button")?.click(), 50)));
    const shown = page.waitForEvent("dialog");
    await page.locator('button[value="approve"]').first().click({ noWaitAfter: true });
    await Promise.all([held.reached, shown]);
    held.release();
    await page.getByText("記録しました").first().waitFor();
    assert.deepEqual(seen, [SENDING]);
    assert.equal(w.decided.length, 1);
    assert.ok(!w.logs.includes("web_logout"));
  });

  test("一括承認の途中はログアウトを送らず、理由を伝える", async (t) => {
    const w = await start(t);
    const page = await open(w, `/runs/${RUN}`);
    const held = hold();
    w.hooks.batch = held.wait;
    const seen = dialogs(page, () => true);
    await page.locator("input[data-pick]").first().check();
    await page.locator("[data-batch-start]").click();
    await held.reached;
    await page.getByRole("button", { name: "ログアウト" }).click();
    assert.deepEqual(seen, [SENDING]);
    held.release();
    await page.getByText("1 件のうち 0 件を記録しました").waitFor();
    assert.ok(!w.logs.includes("web_logout"));
  });
});

test("ヘッダーのメールとログアウトは、長いメールとスマホの幅でもはみ出さず、比較の画面では 1 段に収まる", { timeout: 60_000 }, async (t) => {
  const w = await start(t);
  w.mm.state.user.email = "taro.yamada-with-a-very-long-name@department.mattermost.example.com";
  const page = await w.context.newPage();
  const heightOf = async (selector: string) => (await page.locator(selector).boundingBox())?.height ?? assert.fail(selector);
  for (const path of ["/", RESULT]) {
    await page.setViewportSize({ width: 360, height: 780 });
    await page.goto(w.origin + path);
    await page.locator(".account").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, path);
    assert.ok((await heightOf(".account button")) >= 44, path);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.equal(await heightOf(".account button"), 32);
  assert.ok((await heightOf("header")) < 40);
});
