import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { Readable } from "node:stream";
import type { Firestore } from "@google-cloud/firestore";
import { serve } from "@hono/node-server";
import { Result } from "@praha/byethrow";
import { chromium, type Browser } from "playwright";
import { emulatorTest } from "../../shared/test/emulator.ts";
import { createApp } from "../src/app.ts";
import { firestoreData, streamBlobs, type Blobs } from "../src/data.ts";
import { IAP_ISSUER, IAP_JWT_HEADER, keyStoreFromEnv, verifyIap } from "../src/iap.ts";
import { resultDoc, rid, runDoc, shardDoc, site, summaryDoc, T1 } from "./fixtures.ts";

const AUDIENCE = "/projects/123456/locations/asia-northeast1/services/vg-web";
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const keys = { k1: publicKey.export({ type: "spki", format: "pem" }).toString() };

function jwt(): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const input = `${b64({ alg: "ES256", kid: "k1", typ: "JWT" })}.${b64({ iss: IAP_ISSUER, aud: AUDIENCE, iat, exp: iat + 600, sub: "accounts.google.com:1", email: "dev@example.com" })}`;
  return `${input}.${sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

/**
 * GCS の createReadStream と同じく、読まれてから response（オブジェクトのメタデータの content-type 付き）か 404 の error を出す偽物。
 * 本物と同じ streamBlobs を通すので、置いたときの型（text/html）が応答に漏れないことを確かめられる
 */
type StoredObject = Readonly<{ body: Buffer; contentType: string }>;
const memoryBlobs = (objects: Readonly<Record<string, StoredObject>>): Blobs =>
  streamBlobs((bucket, name) => {
    const o = objects[`${bucket}/${name}`];
    let started = false;
    return new Readable({
      read() {
        if (started) return;
        started = true;
        setImmediate(() => {
          if (o === undefined) {
            this.destroy(Object.assign(new Error("No such object"), { code: 404 }));
            return;
          }
          this.emit("response", { headers: { "content-type": o.contentType } });
          this.push(o.body);
          this.push(null);
        });
      },
    });
  });

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const RUN = "daily-20261201-1";
const CHANGED = rid("corp", "c000000000000001");
const XSS = rid("corp", "c000000000000002");
const HIDDEN = rid("biz", "c000000000000003");
const JS_URL = rid("corp", "c000000000000004");
const XSS_TEXT = "<img src=x onerror=alert(1)>";

async function seed(db: Firestore): Promise<void> {
  const docs: Record<string, Record<string, unknown>> = {
    [`runs/${RUN}`]: runDoc({ siteIds: ["corp", "biz"], shards: ["corp_prod", "biz_prod"], ingestShards: ["corp_prod", "biz_prod"] }),
    [`runSummaries/${RUN}`]: summaryDoc({ needsDecision: { visual: [CHANGED, JS_URL], health: [XSS], unconfirmed: [] }, failedShards: ["biz_prod"] }),
    [`runs/${RUN}/shards/corp_prod`]: shardDoc({ requestLogPath: "public/runs/r/e/requests/corp_prod.ndjson" }),
    [`runs/${RUN}/shards/biz_prod`]: shardDoc({ status: "failed", ingest: "failed", error: "ingest_failed" }),
    [`runs/${RUN}/results/${CHANGED}`]: resultDoc({
      status: "changed", url: "https://www.example.com/changed",
      images: { shot: "public/runs/r/e/shot.png", base: "public/runs/r/e/base.png", diff: "public/runs/r/e/diff.png" },
      regions: [{ x: 1, y: 2, w: 30, h: 40 }],
    }),
    [`runs/${RUN}/results/${XSS}`]: resultDoc({
      url: "https://www.example.com/xss",
      errors: { console: [XSS_TEXT, "javascript:alert(1)"], failedResources: [{ cause: "request_failed", method: "GET", url: "javascript:", resourceType: "image", errorText: XSS_TEXT }] },
      healthIssues: [{ cause: "http_status", method: "GET", url: "https://www.example.com/api", resourceType: "fetch", status: 500 }], healthIssuesTotal: 1,
    }),
    // 変化ありにするのは、仮に一覧に出たときに、畳んだ「異常なし」の中ではなく見える節に出るようにするため
    [`runs/${RUN}/results/${HIDDEN}`]: resultDoc({ siteId: "biz", status: "changed", url: "https://biz.example.com/hidden" }),
    [`runs/${RUN}/results/${JS_URL}`]: resultDoc({ status: "new", url: "JavaScript:alert(1)" }),
  };
  for (const [path, data] of Object.entries(docs)) await db.doc(path).set(data);
}

const objects: Readonly<Record<string, StoredObject>> = {
  "artifacts/public/runs/r/e/shot.png": { body: PNG, contentType: "text/html" },
  "artifacts/public/runs/r/e/base.png": { body: PNG, contentType: "image/png" },
  "artifacts/public/runs/r/e/diff.png": { body: PNG, contentType: "image/png" },
  "artifacts/public/runs/r/e/requests/corp_prod.ndjson": { body: Buffer.from('{"method":"GET"}\n'), contentType: "text/html" },
  "artifacts/public/runs/r/e/evil.html": { body: Buffer.from("<script>alert(1)</script>"), contentType: "text/html" },
};

/** emulator のデータベースに固定のデータを入れ、web をこのプロセスの中で起動して、Chromium で開く */
async function withWeb(db: Firestore, fn: (base: string, browser: Browser) => Promise<void>): Promise<void> {
  await seed(db);
  // 鍵は本番と同じ環境変数の口（VG_IAP_PUBLIC_KEYS）から読む
  const store = Result.unwrap(keyStoreFromEnv({ VG_IAP_PUBLIC_KEYS: JSON.stringify(keys) }, () => {}));
  const app = createApp({
    data: firestoreData(db, async () => [site], () => {}),
    blobs: memoryBlobs(objects),
    verify: (token) => verifyIap(token, { audience: AUDIENCE, keys: store }),
    // 画像の期限（imagesExpireAt）を固定のデータに合わせる。実際の時刻にすると、期限の日を過ぎたら画像が出なくなる
    now: () => T1.toMillis(),
    warn: () => {},
    decide: async () => { throw new Error("判断の e2e はまだ無い"); },
    decideBatch: async () => { throw new Error("判断の e2e はまだ無い"); },
    scheme: "http",
  });
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  let browser: Browser | undefined;
  try {
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const address = server.address();
    assert.ok(typeof address === "object" && address !== null);
    browser = await chromium.launch();
    await fn(`http://127.0.0.1:${address.port}`, browser);
  } finally {
    await browser?.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  }
}

const signedIn = (browser: Browser) => browser.newContext({ extraHTTPHeaders: { [IAP_JWT_HEADER]: jwt() }, acceptDownloads: true });

emulatorTest("トップ・チェック結果・比較の画面を開け、集計に数えないシャードの結果は出ない", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.goto(`${base}/`);
    const top = await page.locator("main").innerText();
    assert.match(top, /会社 HP：確認待ち 3 件/);
    assert.match(top, /毎日の見守り/, "最近のチェックに run の行がある");
    await page.goto(`${base}/runs/${RUN}`);
    const text = await page.locator("main").innerText();
    assert.match(text, /変化あり（1 件）/);
    assert.doesNotMatch(await page.content(), /biz\.example\.com\/hidden/, "取り込みに失敗したシャードの結果は HTML のどこにも出さない");
    assert.match(text, /撮影できなかった部分/);
    assert.doesNotMatch(text, /hidden/, "取り込みに失敗したシャードの結果は出さない");
    await page.getByRole("link", { name: "変化あり" }).click();
    await page.waitForURL(new RegExp(`/results/${CHANGED}$`));
    assert.equal(await page.locator(".views img").count(), 3);
    const slider = page.locator("[data-slider]");
    await slider.waitFor({ state: "visible" });
    await page.locator('input[type="range"]').fill("30");
    assert.match(await page.locator(".slider-top").evaluate((e) => (e instanceof HTMLElement ? e.style.clipPath : "")), /^inset\(0(px)? 70% 0(px)? 0(px)?\)$/, "CSP の下でもスライダーのスクリプトが動く");
    await page.waitForFunction(() => [...document.querySelectorAll(".views img")].every((i) => i instanceof HTMLImageElement && i.complete && i.naturalWidth > 0), undefined, { timeout: 10_000 });
    assert.equal((await page.request.get(`${base}/runs/${RUN}/results/${HIDDEN}`)).status(), 404);
  });
});

emulatorTest("コンソールに <img onerror> と javascript: を含む結果を開いても、スクリプトは動かず文字列として出て、リンクにならない", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    const dialogs: string[] = [];
    page.on("dialog", (d) => {
      dialogs.push(d.message());
      void d.dismiss();
    });
    const res = await page.goto(`${base}/runs/${RUN}/results/${XSS}`);
    assert.match(res?.headers()["content-security-policy"] ?? "", /script-src 'self'/);
    await page.waitForLoadState("load");
    assert.deepEqual(dialogs, []);
    const text = await page.locator("main").innerText();
    assert.ok(text.includes(XSS_TEXT), "文字列として出る");
    assert.ok(text.includes("javascript:alert(1)"));
    assert.equal(await page.locator('a[href^="javascript:" i]').count(), 0);
    assert.equal(await page.locator("main img[src='x']").count(), 0, "コンソールの欄も img として解釈させない");
    await page.goto(`${base}/runs/${RUN}/results/${JS_URL}`);
    assert.ok((await page.locator("main").innerText()).includes("JavaScript:alert(1)"), "結果の url も javascript: なら文字列で出す");
    assert.equal(await page.locator('a[href^="javascript:" i]').count(), 0);
    assert.deepEqual(dialogs, []);
  });
});

emulatorTest("artifacts に text/html で置いた .png・.ndjson も、image/png・application/x-ndjson（attachment）で nosniff と sandbox を付けて返し、ほかの拡張子は 404", async (db) => {
  await withWeb(db, async (base, browser) => {
    const ctx = await signedIn(browser);
    const png = await ctx.request.get(`${base}/files/artifacts/public/runs/r/e/shot.png`);
    assert.equal(png.headers()["content-type"], "image/png");
    assert.equal(png.headers()["x-content-type-options"], "nosniff");
    assert.equal(png.headers()["content-security-policy"], "sandbox");
    const nd = await ctx.request.get(`${base}/files/artifacts/public/runs/r/e/requests/corp_prod.ndjson`);
    assert.equal(nd.headers()["content-type"], "application/x-ndjson");
    assert.match(nd.headers()["content-disposition"] ?? "", /^attachment/);
    assert.equal(nd.headers()["content-security-policy"], "sandbox");
    assert.equal((await ctx.request.get(`${base}/files/artifacts/public/runs/r/e/evil.html`)).status(), 404);
  });
});

emulatorTest("通信の一覧のリンクを押すとダウンロードになる（sandbox の応答でも）", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.goto(`${base}/runs/${RUN}`);
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "通信の一覧をダウンロード" }).click()]);
    assert.equal(download.suggestedFilename(), "corp_prod.ndjson");
    assert.equal(await download.failure(), null, "ダウンロードが最後まで終わる");
  });
});

emulatorTest("IAP の JWT が無い要求は、画面にも中継にも 401 を返す", async (db) => {
  await withWeb(db, async (base, browser) => {
    const ctx = await browser.newContext();
    for (const path of ["/", `/runs/${RUN}`, "/files/artifacts/public/runs/r/e/shot.png"]) {
      assert.equal((await ctx.request.get(`${base}${path}`)).status(), 401, path);
    }
  });
});
