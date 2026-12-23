import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { Readable } from "node:stream";
import { Timestamp, type Firestore } from "@google-cloud/firestore";
import { serve } from "@hono/node-server";
import { Result } from "@praha/byethrow";
import { decide, decideBatch, resendAuditLogs, type ApprovalDeps, type AuditLog, type CopyResult } from "@vg/shared/approvals";
import { baselineObjectPath, pageKey, resultId, type PageRef } from "@vg/shared/models";
import { chromium, type Browser, type Page } from "playwright";
import { emulatorTest } from "../../shared/test/emulator.ts";
import { createApp } from "../src/app.ts";
import { releasePort } from "../src/deploy.ts";
import { firestoreData, streamBlobs, type Blobs } from "../src/data.ts";
import { IAP_ISSUER, IAP_JWT_HEADER, keyStoreFromEnv, verifyIap } from "../src/iap.ts";
import { resultDoc, rid, runDoc, shardDoc, site, summaryDoc, T0, T1 } from "./fixtures.ts";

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

/** 判断の記録の口。GCS は偽物（artifacts は objects にあるか、baselines は写した名前と generation を覚える） */
function approvalDeps(db: Firestore, stored: Readonly<Record<string, StoredObject>>, log: AuditLog): ApprovalDeps {
  const baselines = new Map<string, string>();
  let generation = 1000;
  return {
    db,
    now: () => new Date(),
    newAuditId: randomUUID,
    artifacts: { exists: async (path) => stored[`artifacts/${path}`] !== undefined },
    baselines: {
      copyFromArtifacts: async (src, dst): Promise<CopyResult> => {
        if (stored[`artifacts/${src}`] === undefined) return { kind: "source_missing" };
        if (baselines.has(dst)) return { kind: "exists", createdAt: new Date() };
        const g = String(generation++);
        baselines.set(dst, g);
        return { kind: "created", generation: g, createdAt: new Date() };
      },
    },
    log,
  };
}

type WebOptions = Readonly<{ seed?: (db: Firestore) => Promise<void>; objects?: Readonly<Record<string, StoredObject>>; log?: AuditLog }>;

/** emulator のデータベースに固定のデータを入れ、web をこのプロセスの中で起動して、Chromium で開く */
async function withWeb(db: Firestore, fn: (base: string, browser: Browser) => Promise<void>, opts: WebOptions = {}): Promise<void> {
  await (opts.seed ?? seed)(db);
  const stored = opts.objects ?? objects;
  const approvals = approvalDeps(db, stored, opts.log ?? (() => {}));
  // 鍵は本番と同じ環境変数の口（VG_IAP_PUBLIC_KEYS）から読む
  const store = Result.unwrap(keyStoreFromEnv({ VG_IAP_PUBLIC_KEYS: JSON.stringify(keys) }, () => {}));
  const app = createApp({
    data: firestoreData(db, async () => [site], () => {}),
    blobs: memoryBlobs(stored),
    verify: (token) => verifyIap(token, { audience: AUDIENCE, keys: store }),
    // 画像の期限（imagesExpireAt）を固定のデータに合わせる。実際の時刻にすると、期限の日を過ぎたら画像が出なくなる
    now: () => T1.toMillis(),
    warn: () => {},
    decide: (by, input) => decide(approvals, by, input),
    launch: async () => { throw new Error("e2e はチェックを起動しない"); },
    executionState: async () => { throw new Error("e2e はチェックを起動しない"); },
    decideBatch: (by, inputs) => decideBatch(approvals, by, inputs),
    release: releasePort({ db, now: () => new Date(), newAuditId: randomUUID, notifier: { escape: (s) => s, postChannel: async () => {}, postTo: async () => {} }, log: () => {}, postCommitTimeoutMs: 10_000 }),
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

// ---- 判断の記録（計画 7 章の承認の行） ----

const A_RUN = "daily-20261202-1";
const DAY_MS = 24 * 60 * 60 * 1000;
const refOf = (url: string): PageRef => ({ siteId: "corp", env: "prod", role: "anon", viewport: "desktop", pageKey: pageKey(url) });
/** 結果の ID と baselineKey は URL から作った pageKey で組む（decide が鍵を照合するため） */
const idOf = (url: string): string => resultId(refOf(url));
const CHANGED_URL = "https://www.example.com/changed-a";
const NEW_URL = "https://www.example.com/new-b";
const MISSING_URL = "https://www.example.com/missing-c";
const shotOf = (url: string) => `public/runs/${A_RUN}/e/${pageKey(url)}.png`;

function approvalObjects(urls: readonly string[]): Record<string, StoredObject> {
  const png = { body: PNG, contentType: "image/png" };
  return Object.fromEntries([
    ...urls.map((u) => [`artifacts/${shotOf(u)}`, png] as const),
    ["artifacts/public/runs/a/e/base.png", png],
    ["artifacts/public/runs/a/e/diff.png", png],
  ]);
}

/** newUrls の new と、変化あり（注意ありにも入る）・見つからなくなったページを 1 件ずつ持つ毎日の見守り。画像の期限は実際の時刻から 30 日後（decide はサーバーの時刻で比べるため） */
const approvalSeed = (newUrls: readonly string[]) => async (db: Firestore): Promise<void> => {
  const ids = [CHANGED_URL, MISSING_URL, ...newUrls].map(idOf);
  const baseline = (url: string) => ({ url, version: 1, retired: false, updatedAt: T0, object: baselineObjectPath(refOf(url), 1), generation: "1", approvedBy: "dev@example.com", sourceResultPath: "x" });
  const docs: Record<string, Record<string, unknown>> = {
    [`runs/${A_RUN}`]: runDoc(),
    [`runSummaries/${A_RUN}`]: summaryDoc({ needsDecision: { visual: ids, health: [idOf(CHANGED_URL)], unconfirmed: [] }, imagesExpireAt: { corp: Timestamp.fromMillis(Date.now() + 30 * DAY_MS) } }),
    [`runs/${A_RUN}/shards/corp_prod`]: shardDoc(),
    [`runs/${A_RUN}/results/${idOf(CHANGED_URL)}`]: resultDoc({
      status: "changed", url: CHANGED_URL, baselineKey: idOf(CHANGED_URL), baselineVersion: 1,
      images: { shot: shotOf(CHANGED_URL), base: "public/runs/a/e/base.png", diff: "public/runs/a/e/diff.png" },
    }),
    [`runs/${A_RUN}/results/${idOf(MISSING_URL)}`]: resultDoc({ status: "missing", url: MISSING_URL, baselineKey: idOf(MISSING_URL), baselineVersion: 1, images: {} }),
    [`baselines/${idOf(CHANGED_URL)}`]: baseline(CHANGED_URL),
    [`baselines/${idOf(MISSING_URL)}`]: baseline(MISSING_URL),
    ...Object.fromEntries(newUrls.map((u) => [`runs/${A_RUN}/results/${idOf(u)}`, (() => {
      const { baselineVersion: _v, ...doc } = resultDoc({ status: "new", url: u, baselineKey: idOf(u), images: { shot: shotOf(u) } });
      return doc;
    })()])),
  };
  const writer = db.bulkWriter();
  for (const [path, data] of Object.entries(docs)) void writer.set(db.doc(path), data);
  await writer.close();
};

const approvalsOf = async (db: Firestore) => (await db.collection("approvals").get()).docs;
const noticeOf = async (page: Page) => (await page.locator("[data-notice]").innerText()).trim();
/** app.js が動き終えた（done を URL から外した）ところまで待つ */
const scriptRan = (page: Page) => page.waitForURL((u) => !u.searchParams.has("done"));
const visualForm = (page: Page) => page.locator('form[aria-labelledby="h-visual"]');

emulatorTest("変化ありを承認すると基準の版が上がり、IAP の利用者で記録され、監査ログの行が出る", async (db) => {
  const logs: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.goto(`${base}/runs/${A_RUN}/results/${idOf(CHANGED_URL)}`);
    await visualForm(page).getByRole("button", { name: "承認する" }).click();
    await page.locator('[data-notice="recorded"]').waitFor();
    assert.equal(await noticeOf(page), "記録しました");
    await scriptRan(page);
    assert.match(await page.locator("main").innerText(), /基準の画像を更新しました（版 2）/);
    assert.equal((await db.doc(`baselines/${idOf(CHANGED_URL)}`).get()).get("version"), 2);
    const [a] = await approvalsOf(db);
    assert.deepEqual([a?.get("userSub"), a?.get("userEmail"), a?.get("decision"), a?.get("baselineVersionTo")], ["accounts.google.com:1", "dev@example.com", "approve", 2]);
    assert.deepEqual(logs.filter((l) => l.event === "approval").map((l) => l.fields["auditId"]), [a?.id]);
  }, { seed: approvalSeed([]), objects: approvalObjects([CHANGED_URL]), log: (event, fields) => void logs.push({ event, fields }) });
});

emulatorTest("2 つのタブで同じ結果を開き、片方で承認した後にもう片方で承認すると「古くなりました」になり、記録は 1 件", async (db) => {
  await withWeb(db, async (base, browser) => {
    const ctx = await signedIn(browser);
    const [first, second] = [await ctx.newPage(), await ctx.newPage()];
    for (const p of [first, second]) await p.goto(`${base}/runs/${A_RUN}/results/${idOf(CHANGED_URL)}`);
    await visualForm(first).getByRole("button", { name: "承認する" }).click();
    await first.locator('[data-notice="recorded"]').waitFor();
    await visualForm(second).getByRole("button", { name: "承認する" }).click();
    await second.locator('[data-notice="stale_latest"]').waitFor();
    assert.match(await noticeOf(second), /この結果は古くなりました/);
    assert.equal((await approvalsOf(db)).length, 1);
  }, { seed: approvalSeed([]), objects: approvalObjects([CHANGED_URL]) });
});

emulatorTest("101 件の新しいページを「全て選ぶ」で一括承認すると、100 件と 1 件の 2 回に分けて送り、全て基準の画像になる", async (db) => {
  const urls = Array.from({ length: 101 }, (_, i) => `https://www.example.com/new-${i}`);
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    const sizes: number[] = [];
    page.on("request", (r) => {
      if (r.url().endsWith("/decisions/batch")) sizes.push((r.postDataJSON() as { items: unknown[] }).items.length);
    });
    await page.goto(`${base}/runs/${A_RUN}`);
    await page.getByRole("checkbox", { name: "新しいページ（会社 HP）を全て選ぶ" }).check();
    await page.getByRole("button", { name: "選んだ結果を承認する" }).click();
    await page.getByText("101 件のうち 101 件を記録しました").waitFor({ timeout: 90_000 });
    assert.deepEqual(sizes, [100, 1]);
    const created = await db.collection("baselines").get();
    assert.equal(created.docs.filter((d) => urls.map(idOf).includes(d.id) && d.get("version") === 1).length, 101);
  }, { seed: approvalSeed(urls), objects: approvalObjects(urls) });
});

emulatorTest("100 件ちょうどの一括承認は 1 回で送る", async (db) => {
  const urls = Array.from({ length: 100 }, (_, i) => `https://www.example.com/new-${i}`);
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    const sizes: number[] = [];
    page.on("request", (r) => {
      if (r.url().endsWith("/decisions/batch")) sizes.push((r.postDataJSON() as { items: unknown[] }).items.length);
    });
    await page.goto(`${base}/runs/${A_RUN}`);
    await page.getByRole("checkbox", { name: "新しいページ（会社 HP）を全て選ぶ" }).check();
    await page.getByRole("button", { name: "選んだ結果を承認する" }).click();
    await page.getByText("100 件のうち 100 件を記録しました").waitFor({ timeout: 90_000 });
    assert.deepEqual(sizes, [100]);
  }, { seed: approvalSeed(urls), objects: approvalObjects(urls) });
});

emulatorTest("差し戻した結果を一括承認すると、差し戻しの判断を expectedLatest にして送り、記録できる", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.goto(`${base}/runs/${A_RUN}/results/${idOf(NEW_URL)}`);
    await visualForm(page).getByRole("button", { name: "差し戻す" }).click();
    await page.locator('[data-notice="recorded"]').waitFor();
    const [rejected] = await approvalsOf(db);
    const sent: unknown[] = [];
    page.on("request", (r) => {
      if (r.url().endsWith("/decisions/batch")) sent.push(...(r.postDataJSON() as { items: unknown[] }).items);
    });
    await page.goto(`${base}/runs/${A_RUN}`);
    await page.getByRole("checkbox", { name: `選ぶ：${NEW_URL}（ログインなし・PC）` }).check();
    await page.getByRole("button", { name: "選んだ結果を承認する" }).click();
    await page.getByText("1 件のうち 1 件を記録しました").waitFor();
    assert.deepEqual(sent, [{ resultId: idOf(NEW_URL), expectedLatest: rejected?.id }]);
  }, { seed: approvalSeed([NEW_URL]), objects: approvalObjects([NEW_URL]) });
});

emulatorTest("新しいページの承認で基準の画像が版 1 ででき、見つからなくなったページの承認で基準の画像が外れる", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.goto(`${base}/runs/${A_RUN}/results/${idOf(NEW_URL)}`);
    await visualForm(page).getByRole("button", { name: "承認する" }).click();
    await page.locator('[data-notice="recorded"]').waitFor();
    const created = await db.doc(`baselines/${idOf(NEW_URL)}`).get();
    assert.deepEqual([created.get("version"), created.get("retired"), created.get("object")], [1, false, baselineObjectPath(refOf(NEW_URL), 1)]);
    await page.goto(`${base}/runs/${A_RUN}/results/${idOf(MISSING_URL)}`);
    await visualForm(page).getByRole("button", { name: "承認する" }).click();
    await page.locator('[data-notice="recorded"]').waitFor();
    const retired = await db.doc(`baselines/${idOf(MISSING_URL)}`).get();
    assert.deepEqual([retired.get("version"), retired.get("retired")], [2, true]);
    const text = await page.locator("main").innerText();
    assert.match(text, /基準の画像から外しました/);
    assert.match(text, /基準の画像は外しました。ページが戻ると『新しいページ』として出ます/);
    assert.equal(await visualForm(page).count(), 0, "外した結果には見た目のフォームを出さない");
  }, { seed: approvalSeed([NEW_URL]), objects: approvalObjects([NEW_URL]) });
});

emulatorTest("Origin が違う POST と Origin の無い POST は、フォームも一括承認も 403 で、何も記録しない", async (db) => {
  await withWeb(db, async (base, browser) => {
    const ctx = await signedIn(browser);
    const form = { scope: "visual", resultId: idOf(CHANGED_URL), decision: "approve", comment: "", expectedLatest: "" };
    const batch = JSON.stringify({ items: [{ resultId: idOf(CHANGED_URL), expectedLatest: null }] });
    for (const headers of [{ origin: "https://evil.example.com" }, {}] as Record<string, string>[]) {
      assert.equal((await ctx.request.post(`${base}/runs/${A_RUN}/decisions`, { form, headers, maxRedirects: 0 })).status(), 403, JSON.stringify(headers));
      assert.equal((await ctx.request.post(`${base}/runs/${A_RUN}/decisions/batch`, { data: batch, headers: { ...headers, "content-type": "application/json" } })).status(), 403, JSON.stringify(headers));
    }
    assert.equal((await approvalsOf(db)).length, 0);
  }, { seed: approvalSeed([]), objects: approvalObjects([CHANGED_URL]) });
});

emulatorTest("監査ログの 1 行を出す前に止めた承認は auditPending のまま残り、check-daily の出し直しで reemitted 付きで出て外れる", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.goto(`${base}/runs/${A_RUN}/results/${idOf(CHANGED_URL)}`);
    await visualForm(page).getByRole("button", { name: "承認する" }).click();
    await page.locator('[data-notice="recorded"]').waitFor();
  }, {
    seed: approvalSeed([]),
    objects: approvalObjects([CHANGED_URL]),
    log: (event) => {
      if (event === "approval") throw new Error("stdout に書けませんでした");
    },
  });
  const [a] = await approvalsOf(db);
  assert.equal(a?.get("auditPending"), true);
  // check-daily の手順 5 が呼ぶ関数（呼ぶことは capture の ops-modes.test.ts が確かめている）
  const lines: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  await resendAuditLogs({ db, log: (event, fields) => void lines.push({ event, fields }) });
  const line = lines.find((l) => l.event === "approval");
  assert.deepEqual([line?.fields["auditId"], line?.fields["reemitted"]], [a?.id, true]);
  assert.equal((await db.doc(`approvals/${a?.id}`).get()).get("auditPending"), false);
});

emulatorTest("一括承認の要求が 200 以外を返すか、通信に失敗するか、応答の形が崩れていると、「途中で止まりました」を出す", async (db) => {
  await withWeb(db, async (base, browser) => {
    for (const fail of ["status", "abort", "shape"] as const) {
      const page = await (await signedIn(browser)).newPage();
      await page.route("**/decisions/batch", (route) =>
        fail === "abort" ? route.abort() : fail === "status" ? route.fulfill({ status: 500, json: { recorded: 1, stale: 0, items: [] } }) : route.fulfill({ status: 200, json: { recorded: "x", stale: 0, items: [] } }));
      await page.goto(`${base}/runs/${A_RUN}`);
      await page.getByRole("checkbox", { name: `選ぶ：${NEW_URL}（ログインなし・PC）` }).check();
      await page.getByRole("button", { name: "選んだ結果を承認する" }).click();
      await page.getByText("途中で止まりました（0 / 1 件まで送りました）").waitFor();
      await page.close();
    }
    assert.equal((await approvalsOf(db)).length, 0);
  }, { seed: approvalSeed([NEW_URL]), objects: approvalObjects([NEW_URL]) });
});

emulatorTest("判断を送ったら押したボタンが無効になり、続けて別のフォームのボタンを押しても送らず、先に押した判断だけが記録される", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    let posts = 0;
    await page.route("**/decisions", async (route) => {
      posts++;
      await new Promise((r) => setTimeout(r, 1_000));
      await route.continue();
    });
    await page.goto(`${base}/runs/${A_RUN}/results/${idOf(CHANGED_URL)}`);
    // 同じタスクで 2 つのフォームを続けて送ると、防止が無ければ後の送信が先の送信の遷移を置き換えて、後の判断だけが記録される
    // （HTML の plan to navigate）。locator.click は遷移の確定まで待つので、DOM の click で押す
    const disabled = await page.evaluate(async () => {
      const button = (form: string, value: string) => {
        const b = document.querySelector(`form[aria-labelledby="${form}"] button[value="${value}"]`);
        if (!(b instanceof HTMLButtonElement)) throw new Error(`${form} の ${value} のボタンがありません`);
        return b;
      };
      button("h-visual", "reject").click();
      button("h-health", "approve").click();
      await new Promise((r) => setTimeout(r, 50));
      return button("h-visual", "reject").disabled;
    });
    assert.equal(disabled, true, "送った後は押したボタンを無効にする");
    await page.locator('[data-notice="recorded"]').waitFor();
    assert.equal(posts, 1);
    assert.deepEqual((await approvalsOf(db)).map((d) => [d.get("scope"), d.get("decision")]), [["visual", "reject"]]);
  }, { seed: approvalSeed([]), objects: approvalObjects([CHANGED_URL]) });
});

emulatorTest("古くなって戻った画面には書いたコメントを戻し、記録できたら送ったフォームの分だけを消し、送った後でない画面には戻さない", async (db) => {
  await withWeb(db, async (base, browser) => {
    const ctx = await signedIn(browser);
    const [first, second] = [await ctx.newPage(), await ctx.newPage()];
    const health = (p: Page) => p.locator('form[aria-labelledby="h-health"]');
    const url = `${base}/runs/${A_RUN}/results/${idOf(CHANGED_URL)}`;
    for (const p of [first, second]) await p.goto(url);
    await health(first).getByRole("button", { name: "承認する" }).click();
    await first.locator('[data-notice="recorded"]').waitFor();
    await visualForm(second).getByRole("textbox").fill("見た目の書きかけ");
    await health(second).getByRole("textbox").fill("API の 500 は既知です");
    await health(second).getByRole("button", { name: "確認不要にする" }).click();
    await second.locator('[data-notice="stale_latest"]').waitFor();
    await scriptRan(second);
    assert.equal(await health(second).getByRole("textbox").inputValue(), "API の 500 は既知です", "古くなって戻ったら欄に戻す");
    assert.equal(await visualForm(second).getByRole("textbox").inputValue(), "見た目の書きかけ", "送らなかったフォームの書きかけも戻す");
    await health(second).getByRole("button", { name: "確認不要にする" }).click();
    await second.locator('[data-notice="recorded"]').waitFor();
    await scriptRan(second);
    assert.equal(await health(second).getByRole("textbox").inputValue(), "", "記録できたフォームの分は消す");
    assert.equal(await visualForm(second).getByRole("textbox").inputValue(), "見た目の書きかけ", "ほかのフォームの書きかけは残す");
    await second.goto(url);
    assert.equal(await visualForm(second).getByRole("textbox").inputValue(), "", "送った後でない画面には書きかけを戻さない");
    assert.deepEqual((await approvalsOf(db)).map((d) => [d.get("decision"), d.get("comment")]).sort(), [["approve", ""], ["waive", "API の 500 は既知です"]]);
  }, { seed: approvalSeed([]), objects: approvalObjects([CHANGED_URL]) });
});

emulatorTest("一括承認の結果は、古くなった・記録できなかった・確かめられなかった件数と、文のある結果の名前と文の一覧を出す", async (db) => {
  const urls = ["https://www.example.com/n0", "https://www.example.com/n1", "https://www.example.com/n2", "https://www.example.com/n3"];
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.route("**/decisions/batch", (route) => route.fulfill({
      status: 200,
      json: {
        recorded: 1, stale: 1,
        items: [
          { index: 0, kind: "recorded", text: "" },
          { index: 1, kind: "failed", text: "古い" },
          { index: 2, kind: "failed", text: "期限" },
          { index: 3, kind: "unknown", text: "不明" },
          { index: "length", kind: "failed", text: "形の崩れた番号" },
        ],
      },
    }));
    await page.goto(`${base}/runs/${A_RUN}`);
    await page.getByRole("checkbox", { name: "新しいページ（会社 HP）を全て選ぶ" }).check();
    await page.getByRole("button", { name: "選んだ結果を承認する" }).click();
    await page.getByText("4 件のうち 1 件を記録しました（古くなった 1 件、記録できなかった 1 件、記録できたか確かめられなかった 1 件）").waitFor();
    // 名前は送った順（画面のチェックボックスの並び）の index で引く
    const sent = await page.locator(`input[data-pick][data-section="corp:new"]`).evaluateAll((els) => els.map((e) => (e instanceof HTMLInputElement ? (e.dataset["name"] ?? "") : "")));
    assert.deepEqual(await page.locator("[data-batch-items] li").allInnerTexts(), [`${sent[1]}：古い`, `${sent[2]}：期限`, `${sent[3]}：不明`, "：形の崩れた番号"]);
    assert.deepEqual(await page.locator("[data-batch-items] li bdi").allInnerTexts(), [sent[1], sent[2], sent[3], ""], "名前は bdi に入れる");
    assert.deepEqual([...sent].sort(), urls.map((u) => `${u}（ログインなし・PC）`).sort());
  }, { seed: approvalSeed(urls), objects: approvalObjects(urls) });
});

// ---- 比較の画面の前後の移動 ----

/** 既定の種の run の、チェック結果の画面の一覧の順（変化あり → 新しいページ → 注意あり） */
const ORDER = [CHANGED, JS_URL, XSS] as const;
const resultUrl = (base: string, id: string) => `${base}/runs/${RUN}/results/${id}`;
const atResult = (id: string) => new RegExp(`/results/${id}$`);
const stays = async (page: Page, id: string) => {
  await page.waitForTimeout(300);
  assert.match(page.url(), atResult(id));
};
const keydown = (page: Page, init: KeyboardEventInit, target = "body") =>
  page.evaluate(([sel, i]) => document.querySelector(sel!)!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true, ...(i as KeyboardEventInit) })), [target, init] as const);

emulatorTest("比較の画面で → を押すと一覧と同じ順の次の結果へちょうど 1 つ移り、最後では移らず、← と移動のリンクでも移る", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.goto(resultUrl(base, ORDER[0]));
    await page.keyboard.press("ArrowRight");
    await page.waitForURL(atResult(ORDER[1]));
    await stays(page, ORDER[1]);
    await page.keyboard.press("ArrowRight");
    await page.waitForURL(atResult(ORDER[2]));
    await page.keyboard.press("ArrowRight");
    await stays(page, ORDER[2]);
    await page.keyboard.press("ArrowLeft");
    await page.waitForURL(atResult(ORDER[1]));
    await page.locator('[data-nav="next"]').click();
    await page.waitForURL(atResult(ORDER[2]));
    await page.goto(resultUrl(base, ORDER[1]));
    for (const sel of ['[data-nav="next"]', '[data-nav="prev"]', '[data-nav="list"]']) {
      assert.ok(((await page.locator(sel).boundingBox())?.height ?? 0) >= 44, `${sel} の高さ`);
    }
  });
});

emulatorTest("先頭の ←・修飾キー付き・押し続け・変換中・処理済みの keydown と、入力欄・スライダー・スライダーの枠の中の → では移らない", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    const cases: readonly (readonly [string, () => Promise<unknown>])[] = [
      ["先頭の ←", () => page.keyboard.press("ArrowLeft")],
      ["Alt+→", () => page.keyboard.press("Alt+ArrowRight")],
      ["Ctrl", () => keydown(page, { ctrlKey: true })],
      ["Meta", () => keydown(page, { metaKey: true })],
      ["Shift", () => keydown(page, { shiftKey: true })],
      ["押し続け", () => keydown(page, { repeat: true })],
      ["変換中", () => keydown(page, { isComposing: true })],
      ["処理済み", () => page.evaluate(() => {
        document.body.addEventListener("keydown", (e) => e.preventDefault(), { once: true });
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
      })],
      ["コメント欄", async () => { await visualForm(page).getByRole("textbox").focus(); await page.keyboard.press("ArrowRight"); }],
      ["スライダー", async () => { await page.locator('[data-slider] input[type="range"]').focus(); await page.keyboard.press("ArrowRight"); }],
      ["スライダーの枠", () => keydown(page, {}, ".slider-frame")],
    ];
    for (const [name, act] of cases) {
      await page.goto(resultUrl(base, ORDER[0]));
      await page.locator("[data-slider]").waitFor({ state: "visible" });
      await act();
      await stays(page, ORDER[0]);
      // 否定の操作で移っていれば、素の → で 2 つ先に着く
      await page.locator("h1").click();
      await page.keyboard.press("ArrowRight");
      await page.waitForURL(atResult(ORDER[1]));
      await stays(page, ORDER[1]);
      assert.match(page.url(), atResult(ORDER[1]), name);
    }
  });
});

emulatorTest("狭い画面で画像の切り替え（ラジオ）にフォーカスがあるときは → で移らない", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(resultUrl(base, ORDER[0]));
    await page.locator("#v-before").focus();
    await page.keyboard.press("ArrowRight");
    await stays(page, ORDER[0]);
    await page.locator("h1").click();
    await page.keyboard.press("ArrowRight");
    await page.waitForURL(atResult(ORDER[1]));
  });
});

emulatorTest("修飾キー付きで移動のリンクを押しても今の画面は移らない", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.goto(resultUrl(base, ORDER[0]));
    await page.locator('[data-nav="next"]').click({ modifiers: ["ControlOrMeta"] });
    await stays(page, ORDER[0]);
    // 修飾キー付きのクリックで移っていれば、素の → で 2 つ先に着く
    await page.locator("h1").click();
    await page.keyboard.press("ArrowRight");
    await page.waitForURL(atResult(ORDER[1]));
    await stays(page, ORDER[1]);
  });
});

emulatorTest("判断の送信中は → でも前・次・一覧へ戻るのリンクでも移らず「送信中です」を出し、応答が来ると送った結果の文が出る", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    await page.route("**/decisions", async (route) => {
      await held;
      await route.continue();
    });
    // 新しいページは、変化あり・新しいページ・見つからなくなったページの並びの真ん中で、前と次の両方のリンクを持つ
    const id = idOf(NEW_URL);
    await page.goto(`${base}/runs/${A_RUN}/results/${id}`);
    let seen: Readonly<{ status: string; href: string }>;
    try {
      // POST が止めた経路に入った後は page.evaluate が返らないので、送信から確かめるまでを 1 回の evaluate の中で行う。
      // locator.click と keyboard.press は遷移の確定まで待つので使わない
      seen = await page.evaluate(async () => {
        const before = location.href;
        (document.querySelector('form[aria-labelledby="h-visual"] button[value="reject"]') as HTMLButtonElement).click();
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
        for (const n of ["prev", "next", "list"]) (document.querySelector(`[data-nav="${n}"]`) as HTMLAnchorElement).click();
        const status = () => document.querySelector("[data-nav-status]")?.textContent ?? "";
        for (let i = 0; i < 60 && status() === ""; i++) await new Promise((r) => requestAnimationFrame(r));
        return { status: status(), href: location.href === before ? "same" : location.href };
      });
    } finally {
      // 失敗しても止めた応答を流し、ブラウザを閉じられるようにする
      release();
    }
    assert.equal(seen.status, "送信中です。結果が出てから移ってください");
    assert.equal(seen.href, "same");
    await page.locator('[data-notice="recorded"]').waitFor();
    assert.match(new URL(page.url()).pathname, atResult(id));
    assert.deepEqual((await approvalsOf(db)).map((d) => [d.get("resultId"), d.get("decision")]), [[id, "reject"]]);
  }, { seed: approvalSeed([NEW_URL]), objects: approvalObjects([NEW_URL]) });
});

// ---- 書きかけのコメント ----

/** confirm と beforeunload の確認を数え、answers の順に受け入れる（true）か断る（false） */
function dialogs(page: Page, answers: boolean[]) {
  const seen: string[] = [];
  page.on("dialog", (d) => {
    seen.push(d.type());
    void (answers.shift() === true ? d.accept() : d.dismiss());
  });
  return seen;
}

emulatorTest("書きかけがあると、移動のリンクと → で確認が出て、断ると移らず、受け入れると確認は 1 回だけで移る", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    const seen = dialogs(page, [false, false, true]);
    await page.goto(resultUrl(base, ORDER[0]));
    await visualForm(page).getByRole("textbox").fill("見た目の書きかけ");
    await page.locator("h1").click();
    await page.locator('[data-nav="next"]').click({ modifiers: ["ControlOrMeta"] });
    await stays(page, ORDER[0]);
    assert.deepEqual(seen, [], "新しいタブに開くクリックでは確認を出さない");
    await page.keyboard.press("ArrowRight");
    await stays(page, ORDER[0]);
    await page.locator('[data-nav="next"]').click();
    await stays(page, ORDER[0]);
    await page.keyboard.press("ArrowRight");
    await page.waitForURL(atResult(ORDER[1]));
    assert.deepEqual(seen, ["confirm", "confirm", "confirm"], "移ると決めた後に beforeunload の確認を重ねない");
  });
});

emulatorTest("移ると決めた後に遷移が確定しなくても、bfcache から戻った（pageshow）後は送信中の文を消し、書きかけの確認（confirm と beforeunload）をまた出す", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    // Playwright の Chromium は bfcache を切って起動するので goBack は使えない。204 で遷移を確定させず、今の文書のまま pageshow を送る
    await page.route(`**/results/${ORDER[1]}`, (route) => route.fulfill({ status: 204 }));
    const seen = dialogs(page, [true, false, false]);
    await page.goto(resultUrl(base, ORDER[0]));
    await visualForm(page).getByRole("textbox").fill("見た目の書きかけ");
    await page.locator("h1").click();
    await page.keyboard.press("ArrowRight");
    await stays(page, ORDER[0]);
    // 送信中に押して出た文が残った状態から戻ったことにする
    await page.evaluate(() => {
      document.querySelector("[data-nav-status]")!.textContent = "送信中です。結果が出てから移ってください";
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    assert.equal(await page.locator("[data-nav-status]").textContent(), "");
    await page.keyboard.press("ArrowRight");
    await stays(page, ORDER[0]);
    // locator.click は 204 で止めた遷移の確定を待ち続けるので、DOM の click で押す
    await Promise.all([page.waitForEvent("dialog"), page.evaluate(() => (document.querySelector("header a") as HTMLAnchorElement).click())]);
    await stays(page, ORDER[0]);
    assert.deepEqual(seen, ["confirm", "confirm", "beforeunload"]);
  });
});

emulatorTest("送った後に戻した書きかけのある画面で、ほかのリンクで離れようとすると beforeunload の確認が出る", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    const seen = dialogs(page, [false]);
    const url = resultUrl(base, ORDER[0]);
    await page.goto(url);
    await page.evaluate((id) => sessionStorage.setItem("vg-drafts", JSON.stringify({ [`${location.pathname.replace(/\/results\/.*$/, "")}/decisions|visual|${id}`]: "戻した書きかけ" })), ORDER[0]);
    await page.goto(`${url}?done=stale_latest`);
    assert.equal(await visualForm(page).getByRole("textbox").inputValue(), "戻した書きかけ");
    // beforeunload の確認は、利用者が操作した後のページでだけ出る
    await page.locator("h1").click();
    await Promise.all([page.waitForEvent("dialog"), page.locator("header a").click({ noWaitAfter: true })]);
    await stays(page, ORDER[0]);
    assert.deepEqual(seen, ["beforeunload"]);
  });
});

emulatorTest("コメントを書いた画面で、ほかのリンクで離れようとすると beforeunload の確認が 1 回出て、断ると移らない", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    const seen = dialogs(page, [false]);
    await page.goto(resultUrl(base, ORDER[0]));
    await visualForm(page).getByRole("textbox").fill("見た目の書きかけ");
    await page.locator("h1").click();
    await Promise.all([page.waitForEvent("dialog"), page.locator("header a").click({ noWaitAfter: true })]);
    await stays(page, ORDER[0]);
    assert.deepEqual(seen, ["beforeunload"]);
  });
});

const UA_RUN = "ui-corp-update-after-1";
const uaSeed = async (db: Firestore): Promise<void> => {
  const docs: Record<string, Record<string, unknown>> = {
    [`runs/${UA_RUN}`]: runDoc({ kind: "update-after" }),
    [`runSummaries/${UA_RUN}`]: summaryDoc({ needsDecision: { visual: [CHANGED], health: [], unconfirmed: [] } }),
    [`runs/${UA_RUN}/shards/corp_prod`]: shardDoc(),
    [`runs/${UA_RUN}/results/${CHANGED}`]: resultDoc({ status: "changed", url: "https://www.example.com/changed", images: { shot: "public/runs/r/e/shot.png" } }),
  };
  for (const [path, data] of Object.entries(docs)) await db.doc(path).set(data);
};

emulatorTest("チェック結果の画面の「実行全体の確認不要」の書きかけも、一括承認の送信中に書いたものを含めて、離れるときに確認が出る。修飾キー付きのクリックでは出ない", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    const seen = dialogs(page, [false]);
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    await page.route("**/decisions/batch", async (route) => {
      await held;
      await route.fulfill({ status: 500 });
    });
    await page.goto(`${base}/runs/${UA_RUN}`);
    await page.locator("input[data-pick]").first().check();
    await page.locator("[data-batch-start]").click();
    // 一括承認の送信中（sending）に書くと、書きかけの判定は偽になり確認を外す。終わった後に付け直すかを見る
    await page.locator('form[aria-labelledby="h-run"] textarea').fill("更新に合わせて変えた");
    release();
    await page.locator("[data-batch-status]").filter({ hasText: "途中で止まりました" }).waitFor();
    await page.locator("header a").click({ modifiers: ["ControlOrMeta"] });
    await page.waitForTimeout(300);
    assert.deepEqual(seen, [], "新しいタブに開くクリックでは確認を出さない");
    await page.locator("h1").click();
    await Promise.all([page.waitForEvent("dialog"), page.locator("header a").click({ noWaitAfter: true })]);
    await page.waitForTimeout(300);
    assert.deepEqual(seen, ["beforeunload"]);
    assert.match(page.url(), new RegExp(`/runs/${UA_RUN}$`));
  }, { seed: uaSeed });
});

// ---- 固定の上部 ----

/** 固定のときに上部の高さと等しくなる scroll-padding-top と、スライダーの枠の上限 */
const stickyState = (page: Page) => page.evaluate(() => {
  const review = document.querySelector(".review") as HTMLElement;
  const frame = document.querySelector(".slider-frame") as HTMLElement;
  return { h: review.offsetHeight, padding: getComputedStyle(document.documentElement).scrollPaddingTop, frameMax: getComputedStyle(frame).maxHeight, inner: innerHeight };
});

emulatorTest("幅 1024・高さ 700 以上では比較の画面の上部を固定し、その高さを scroll-padding-top とスライダーの枠の上限に使い、それより狭い・低い画面では固定しない", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.goto(resultUrl(base, ORDER[0]));
    await page.locator("[data-slider]").waitFor({ state: "visible" });
    assert.equal((await stickyState(page)).padding, "auto", "1280×600");
    // 高さだけで条件をまたいでも測り直す
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.waitForFunction(() => getComputedStyle(document.documentElement).scrollPaddingTop === (document.querySelector(".review") as HTMLElement).offsetHeight + "px");
    const fixed = await stickyState(page);
    assert.equal(fixed.frameMax, `${fixed.inner - fixed.h - 96}px`, "枠は画面から上部と、境目の文と range の分を引いた高さまで");
    assert.deepEqual(await page.locator(".review").evaluate((e) => { const c = getComputedStyle(e); return [c.position, c.maxHeight, c.overflowY, c.backgroundColor, c.zIndex]; }), ["sticky", `${fixed.inner / 2}px`, "auto", "rgb(255, 255, 255)", "2"]);
    assert.equal(await page.locator(".url").first().evaluate((e) => getComputedStyle(e).unicodeBidi), "isolate", "URL は周りの文から切り離して左から右に描く");
    // 上部の大きさだけが変わっても測り直す（上部は 50vh の上限に当たりうるので、縮める側で確かめる）
    await page.locator(".review-decide").evaluate((e) => { (e as HTMLElement).style.display = "none"; });
    await page.waitForFunction((before) => {
      const h = (document.querySelector(".review") as HTMLElement).offsetHeight;
      return h !== before && getComputedStyle(document.documentElement).scrollPaddingTop === h + "px";
    }, fixed.h);
    for (const [w, h, expect] of [[1024, 700, "fixed"], [1023, 700, "auto"], [1024, 699, "auto"], [1000, 720, "auto"]] as const) {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForFunction((fixedExpected) => {
        const padding = getComputedStyle(document.documentElement).scrollPaddingTop;
        return fixedExpected ? padding === (document.querySelector(".review") as HTMLElement).offsetHeight + "px" : padding === "auto";
      }, expect === "fixed");
      assert.equal(await page.locator(".review").evaluate((e) => getComputedStyle(e).position), expect === "fixed" ? "sticky" : "static", `${w}×${h}`);
    }
  });
});
