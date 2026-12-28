import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { Timestamp, type Firestore } from "@google-cloud/firestore";
import { serve } from "@hono/node-server";
import { Result } from "@praha/byethrow";
import { decide, decideBatch, resendAuditLogs, type ApprovalDeps, type AuditLog } from "@vg/shared/approvals";
import { gcsBlobStore } from "@vg/shared/blob-gcs";
import { decodePng, drawRegions, encodePng, type Image } from "@vg/shared/diff";
import { baselineObjectPath, pageKey, resultId, type PageRef } from "@vg/shared/models";
import { chromium, type Browser, type Page } from "playwright";
import { emulatorTest } from "../../shared/test/emulator.ts";
import { FakeBucket } from "../../shared/test/gcs-fake.ts";
import { createApp } from "../src/app.ts";
import type { Launcher } from "../src/launch.ts";
import { firestorePreparations } from "../src/site-secrets.ts";
import type { SitesPort } from "../src/sites.ts";
import { releasePort } from "../src/deploy.ts";
import { firestoreData, type Blobs } from "../src/data.ts";
import { readActiveGeneration } from "@vg/shared/config-store";
import { firestoreSiteChanges } from "@vg/shared/site-changes";
import { buildGeneration } from "@vg/shared/site-generation";
import { IAP_ISSUER, IAP_JWT_HEADER, iapVerify, keyStoreFromEnv } from "../src/iap.ts";
import { approvalDoc, resultDoc, rid, runDoc, shardDoc, site, siteInput, summaryDoc, T0, T1 } from "./fixtures.ts";

const AUDIENCE = "/projects/123456/locations/asia-northeast1/services/vg-web";
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const keys = { k1: publicKey.export({ type: "spki", format: "pem" }).toString() };

function jwt(): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const input = `${b64({ alg: "ES256", kid: "k1", typ: "JWT" })}.${b64({ iss: IAP_ISSUER, aud: AUDIENCE, iat, exp: iat + 600, sub: "accounts.google.com:1", email: "dev@example.com" })}`;
  return `${input}.${sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

/** 本物と同じ gcsBlobStore を通すので、置いたときの型（text/html）が応答に漏れないことを確かめられる。objects の鍵は `<用途>/<パス>` */
type StoredObject = Readonly<{ body: Buffer; contentType: string }>;
function memoryBlobs(objects: Readonly<Record<string, StoredObject>>): Blobs {
  const buckets = { artifacts: new FakeBucket(), baselines: new FakeBucket() };
  for (const [key, o] of Object.entries(objects)) {
    const purpose = key.startsWith("baselines/") ? "baselines" : "artifacts";
    buckets[purpose].put(key.slice(purpose.length + 1), o.body, { contentType: o.contentType });
  }
  return { artifacts: gcsBlobStore(buckets.artifacts), baselines: gcsBlobStore(buckets.baselines) };
}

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
    copyToBaselines: async (src, dst) => {
      if (stored[`artifacts/${src}`] === undefined) return { kind: "source_missing" };
      if (baselines.has(dst)) return { kind: "exists", createdAt: new Date() };
      const g = String(generation++);
      baselines.set(dst, g);
      return { kind: "created", version: g, createdAt: new Date() };
    },
    log,
  };
}

const noSecrets: SitesPort["secrets"] = { setOrigin: async () => {}, replaceValue: async () => {}, disableAll: async () => {} };
const noSites: SitesPort = {
  config: { read: async () => ({ kind: "not_found" }), createOnce: async () => ({ kind: "exists", version: "", bytes: Buffer.alloc(0) }), replaceIf: async () => "conflict" },
  changes: { find: async () => undefined, begin: async () => "exists", revise: async () => {}, finish: async () => {} },
  deployLock: async () => undefined, slots: [], staticEgressSlots: [], allowPrivateHosts: false, secrets: noSecrets, preparations: { read: async () => undefined, begin: async () => {}, finish: async () => {} },
};
type WebOptions = Readonly<{ seed?: (db: Firestore) => Promise<void>; objects?: Readonly<Record<string, StoredObject>>; log?: AuditLog; sites?: (db: Firestore) => SitesPort; launch?: Launcher }>;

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
    verify: iapVerify({ audience: AUDIENCE, keys: store }),
    // 画像の期限（imagesExpireAt）を固定のデータに合わせる。実際の時刻にすると、期限の日を過ぎたら画像が出なくなる
    now: () => T1.toMillis(),
    warn: () => {},
    decide: (by, input) => decide(approvals, by, input),
    launch: opts.launch ?? (async () => { throw new Error("この e2e はチェックを起動しない"); }),
    executionState: async () => { throw new Error("e2e はチェックを起動しない"); },
    sites: opts.sites?.(db) ?? noSites,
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

/** 画像の表示の切り替えを、マウスで選ぶ */
const pickView = (page: Page, name: string) => page.locator(".views-switch label", { hasText: name }).click();

const signedIn = (browser: Browser) => browser.newContext({ extraHTTPHeaders: { [IAP_JWT_HEADER]: jwt() }, acceptDownloads: true });

emulatorTest("トップ・チェック結果・比較の画面を開け、集計に数えないシャードの結果は出ない", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.goto(`${base}/`);
    const top = await page.locator("main").innerText();
    assert.match(top, /会社 HP\s+確認待ち 2 件／(?:.*／)?注意あり 1 件/);
    assert.match(top, /毎日の見守り/, "最近のチェックに run の行がある");
    await page.goto(`${base}/runs/${RUN}`);
    const text = await page.locator("main").innerText();
    assert.match(text, /変化あり（1 件）/);
    assert.doesNotMatch(await page.content(), /biz\.example\.com\/hidden/, "取り込みに失敗したシャードの結果は HTML のどこにも出さない");
    assert.match(text, /撮影できなかった部分/);
    assert.doesNotMatch(text, /hidden/, "取り込みに失敗したシャードの結果は出さない");
    await page.getByRole("link", { name: "変化あり" }).click();
    await page.waitForURL(new RegExp(`/results/${CHANGED}$`));
    assert.equal(await page.locator(".stage > figure img").count(), 3);
    assert.equal(await page.locator(".url").first().evaluate((e) => getComputedStyle(e).unicodeBidi), "isolate", "URL は周りの文から切り離して左から右に描く");
    await page.waitForFunction(() => [...document.querySelectorAll(".stage > figure img")].every((i) => i instanceof HTMLImageElement && i.complete && i.naturalWidth > 0), undefined, { timeout: 10_000 });
    await pickView(page, "スライダー");
    await page.locator('input[type="range"]').fill("30");
    assert.match(await page.locator(".slider-top").evaluate((e) => (e instanceof HTMLElement ? e.style.clipPath : "")), /^inset\(0(px)? 70% 0(px)? 0(px)?\)$/, "CSP の下でもスライダーのスクリプトが動く");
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
/** 判断を記録した後の画面（留まる・次の結果・一覧のどれか）が出るまで待つ */
const recorded = (page: Page) => page.locator('[data-notice="recorded"], [data-notice="next"], [data-notice="all_done"]').waitFor();
const noticeOf = async (page: Page) => (await page.locator("[data-notice]").innerText()).trim();
/** app.js が動き終えた（done を URL から外した）ところまで待つ */
const scriptRan = (page: Page) => page.waitForURL((u) => !u.searchParams.has("done"));
const visualForm = (page: Page) => page.locator('form[aria-labelledby="h-visual"]');
/** 帯にある見た目の判断のボタン（フォームの外にあり、form 属性で結び付く） */
const visualButton = (page: Page, name: string) => page.getByRole("group", { name: "見た目の判断" }).getByRole("button", { name });

emulatorTest("変化ありを承認すると基準の版が上がり、IAP の利用者で記録され、監査ログの行が出る", async (db) => {
  const logs: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.goto(`${base}/runs/${A_RUN}/results/${idOf(CHANGED_URL)}`);
    await visualButton(page, "承認する").click();
    await recorded(page);
    await page.goto(`${base}/runs/${A_RUN}/results/${idOf(CHANGED_URL)}`);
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
    await visualButton(first, "承認する").click();
    await recorded(first);
    await visualButton(second, "承認する").click();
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
    await visualButton(page, "差し戻す").click();
    await recorded(page);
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
    await visualButton(page, "承認する").click();
    await recorded(page);
    const created = await db.doc(`baselines/${idOf(NEW_URL)}`).get();
    assert.deepEqual([created.get("version"), created.get("retired"), created.get("object")], [1, false, baselineObjectPath(refOf(NEW_URL), 1)]);
    await page.goto(`${base}/runs/${A_RUN}/results/${idOf(MISSING_URL)}`);
    await visualButton(page, "承認する").click();
    await recorded(page);
    await page.goto(`${base}/runs/${A_RUN}/results/${idOf(MISSING_URL)}`);
    const retired = await db.doc(`baselines/${idOf(MISSING_URL)}`).get();
    assert.deepEqual([retired.get("version"), retired.get("retired")], [2, true]);
    const text = await page.locator("main").innerText();
    assert.match(text, /基準の画像から外しました/);
    assert.match(text, /基準の画像は外しました。ページが戻ると『新しいページ』として出ます/);
    assert.equal(await visualForm(page).count(), 0, "外した結果には見た目のフォームを出さない");
  }, { seed: approvalSeed([NEW_URL]), objects: approvalObjects([NEW_URL]) });
});

emulatorTest("判断すると、まだ判断していない次の結果へ一覧の順に移り、最後まで行けば先頭の残りへ戻り、全て判断すると一覧に戻る", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    const at = (url: string) => page.waitForURL((u) => u.pathname.endsWith(`/results/${idOf(url)}`) && !u.searchParams.has("done"));
    // 並びは、変化あり → 新しいページ → 見つからなくなったページ
    await page.goto(`${base}/runs/${A_RUN}/results/${idOf(NEW_URL)}`);
    await visualButton(page, "差し戻す").click();
    await at(MISSING_URL);
    assert.equal(await noticeOf(page), "前の結果の判断を記録しました。これは、まだ判断していない次の結果です");
    assert.equal(await page.evaluate(() => document.activeElement?.className), "stage", "そのまま画像を送れる");
    await page.waitForTimeout(900);
    await visualButton(page, "承認する").click();
    await at(CHANGED_URL);
    await page.waitForTimeout(900);
    await visualButton(page, "承認する").click();
    await page.waitForURL((u) => u.pathname === `/runs/${A_RUN}` && !u.searchParams.has("done"));
    assert.equal(await noticeOf(page), "記録しました。まだ判断していない確認待ちの結果はありません");
    assert.equal((await approvalsOf(db)).length, 3);
  }, { seed: approvalSeed([NEW_URL]), objects: approvalObjects([NEW_URL, CHANGED_URL]) });
});

emulatorTest("次の結果へ移った直後の押下は、見ていない結果の判断として送らず、少し待てば送れる", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.goto(`${base}/runs/${A_RUN}/results/${idOf(NEW_URL)}`);
    // 移った画面のスクリプトが動いた直後に押す（手の速さに頼らないため）
    await page.addInitScript(() => addEventListener("DOMContentLoaded", () => {
      if (sessionStorage.getItem("test-press") === null) return;
      (document.querySelector('button[form="f-visual"][value="approve"]') as HTMLButtonElement | null)?.click();
    }));
    await page.evaluate(() => sessionStorage.setItem("test-press", "1"));
    await visualButton(page, "承認する").click();
    await page.locator('[data-notice="next"]').waitFor();
    await page.waitForTimeout(900);
    assert.deepEqual((await approvalsOf(db)).map((d) => d.get("resultId")), [idOf(NEW_URL)]);
    await visualButton(page, "差し戻す").click();
    await page.locator('[data-notice="next"]').waitFor();
    await page.waitForURL(new RegExp(idOf(CHANGED_URL)));
    assert.equal((await approvalsOf(db)).length, 2);
  }, { seed: approvalSeed([NEW_URL]), objects: approvalObjects([NEW_URL, CHANGED_URL]) });
});

emulatorTest("次の結果へ移った直後に押したことが、画像の処理で遅れて届いても、判断として送らない", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.goto(`${base}/runs/${A_RUN}/results/${idOf(MISSING_URL)}?done=next`);
    await scriptRan(page);
    // 押した時刻が移った直後で、届いたのは 0.9 秒の後という click を作る
    await page.waitForTimeout(900);
    await page.evaluate(() => {
      const button = document.querySelector('button[form="f-visual"][value="approve"]') as HTMLButtonElement;
      const late = new MouseEvent("click", { bubbles: true, cancelable: true });
      Object.defineProperty(late, "timeStamp", { value: 1 });
      button.dispatchEvent(late);
    });
    await page.waitForTimeout(500);
    assert.equal((await approvalsOf(db)).length, 0);
    await visualButton(page, "差し戻す").click();
    await recorded(page);
    assert.equal((await approvalsOf(db)).length, 1);
  }, { seed: approvalSeed([]), objects: approvalObjects([CHANGED_URL]) });
});

emulatorTest("別の判断の欄に書きかけがあれば、記録した後も同じ結果に留まり、書きかけを戻す", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.goto(`${base}/runs/${A_RUN}/results/${idOf(CHANGED_URL)}`);
    const health = page.locator('form[aria-labelledby="h-health"]').getByRole("textbox");
    await health.fill("API の 500 は既知です");
    await visualButton(page, "差し戻す").click();
    await page.locator('[data-notice="recorded"]').waitFor();
    assert.match(new URL(page.url()).pathname, new RegExp(`${idOf(CHANGED_URL)}$`));
    await scriptRan(page);
    assert.equal(await health.inputValue(), "API の 500 は既知です");
  }, { seed: approvalSeed([]), objects: approvalObjects([CHANGED_URL]) });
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
    await visualButton(page, "承認する").click();
    await recorded(page);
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
        // 見た目は帯のボタンを押す
        const b = document.querySelector(form === "h-visual" ? `button[form="f-visual"][value="${value}"]` : `form[aria-labelledby="${form}"] button[value="${value}"]`);
        if (!(b instanceof HTMLButtonElement)) throw new Error(`${form} の ${value} のボタンがありません`);
        return b;
      };
      button("h-visual", "reject").click();
      button("h-health", "approve").click();
      await new Promise((r) => setTimeout(r, 50));
      return button("h-visual", "reject").disabled;
    });
    assert.equal(disabled, true, "送った後は押したボタンを無効にする");
    await recorded(page);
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

emulatorTest("先頭の ←・修飾キー付き・押し続け・変換中・処理済みの keydown と、入力欄・スライダーのつまみの中の → では移らない", async (db) => {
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
    ];
    for (const [name, act] of cases) {
      await page.goto(resultUrl(base, ORDER[0]));
      await pickView(page, "スライダー");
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
    await page.locator('input[name="view"][value="before"]').focus();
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
        (document.querySelector('button[form="f-visual"][value="reject"]') as HTMLButtonElement).click();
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
    await recorded(page);
    assert.match(new URL(page.url()).pathname, atResult(idOf(MISSING_URL)), "送信の結果で、次の結果へ移る");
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

// ---- 比較の画面の配置（帯・画像の領域・判断と詳細の欄） ----

const L_RUN = "daily-20261203-1";
const key = (n: number) => `c00000000000000${n}`;
/** 一覧の順（変化あり 4 件 → 新しいページ → 見つからなくなったページ → 確認できなかった） */
const L = {
  short: rid("corp", key(1)),
  attention: rid("corp", key(2)),
  narrow: rid("corp", key(3)),
  baselined: rid("corp", key(4)),
  single: rid("corp", key(5)),
  missing: rid("corp", key(6)),
  unconfirmed: rid("corp", key(7)),
} as const;
const LONG_URL = `https://www.example.com/news/${"a".repeat(110)}?utm_source=newsletter`;
const lUrl = (base: string, id: string, query = "") => `${base}/runs/${L_RUN}/results/${id}${query}`;
const tall = { shot: "public/runs/l/e/after.png", base: "public/runs/l/e/before.png", diff: "public/runs/l/e/diff.png" };

const layoutSeed = async (db: Firestore): Promise<void> => {
  const changed = (id: string, over: Record<string, unknown> = {}) => resultDoc({ status: "changed", url: "https://www.example.com/", images: tall, baselineKey: id, ...over });
  const docs: Record<string, Record<string, unknown>> = {
    [`runs/${L_RUN}`]: runDoc(),
    [`runSummaries/${L_RUN}`]: summaryDoc({ needsDecision: { visual: [L.short, L.attention, L.narrow, L.baselined, L.single, L.missing], health: [L.attention], unconfirmed: [L.unconfirmed] } }),
    [`runs/${L_RUN}/shards/corp_prod`]: shardDoc(),
    [`runs/${L_RUN}/results/${L.short}`]: changed(L.short),
    [`runs/${L_RUN}/results/${L.attention}`]: changed(L.attention, { url: LONG_URL, healthIssues: [{ cause: "http_status", method: "GET", url: "https://www.example.com/api", resourceType: "fetch", status: 500 }], healthIssuesTotal: 1 }),
    [`runs/${L_RUN}/results/${L.narrow}`]: changed(L.narrow, { viewport: "mobile", images: { shot: "public/runs/l/e/narrow.png", base: "public/runs/l/e/narrow.png" } }),
    [`runs/${L_RUN}/results/${L.baselined}`]: changed(L.baselined),
    [`runs/${L_RUN}/results/${L.single}`]: resultDoc({ status: "new", url: "https://www.example.com/new", images: { shot: tall.shot }, baselineKey: L.single }),
    [`runs/${L_RUN}/results/${L.missing}`]: resultDoc({ status: "missing", url: `${LONG_URL}&${"b".repeat(300)}`, images: { base: tall.base }, baselineKey: L.missing }),
    [`runs/${L_RUN}/results/${L.unconfirmed}`]: resultDoc({ status: "unconfirmed", unconfirmedReason: "timeout", url: "https://www.example.com/slow", baselineKey: L.unconfirmed }),
    "approvals/l-base": approvalDoc({ auditId: "l-base", runId: L_RUN, resultId: L.baselined, baselineVersionFrom: 1, baselineVersionTo: 2 }),
  };
  for (const [path, data] of Object.entries(docs)) await db.doc(path).set(data);
};

/** 大きさを決めた PNG。「前」（3600px）は「後」（3000px）より高い。撮る範囲は画面の大きさに切り詰められるので、先に画面をその大きさにする */
let layoutPngs: Promise<Readonly<Record<string, StoredObject>>> | undefined;
const layoutObjects = (): Promise<Readonly<Record<string, StoredObject>>> => (layoutPngs ??= (async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent('<body style="margin:0;height:100vh;background:linear-gradient(#a8dadc,#1d3557)">');
    const png = async (width: number, height: number): Promise<StoredObject> => {
      await page.setViewportSize({ width, height });
      return { body: await page.screenshot(), contentType: "image/png" };
    };
    return {
      "artifacts/public/runs/l/e/before.png": await png(1280, 3600),
      "artifacts/public/runs/l/e/after.png": await png(1280, 3000),
      "artifacts/public/runs/l/e/diff.png": await png(1280, 3000),
      "artifacts/public/runs/l/e/narrow.png": await png(390, 2000),
    };
  } finally {
    await browser.close();
  }
})());

const withLayout = async (db: Firestore, fn: (base: string, browser: Browser) => Promise<void>) => withWeb(db, fn, { seed: layoutSeed, objects: await layoutObjects() });
const rect = (page: Page, selector: string) => page.locator(selector).first().evaluate((e) => {
  const r = e.getBoundingClientRect();
  return { top: r.top, bottom: r.bottom, width: r.width, height: r.height };
});
const focused = (page: Page) => page.evaluate(() => document.activeElement?.className || document.activeElement?.tagName);
const checkedView = (page: Page) => page.locator('input[name="view"]:checked').getAttribute("value");
const sized = async (browser: Browser, width: number, height: number): Promise<Page> => {
  const page = await (await signedIn(browser)).newPage();
  await page.setViewportSize({ width, height });
  return page;
};

emulatorTest("PC の幅では 1 画面に収め、注意あり付きで URL の長い結果でも画像の領域が画面の高さの 6 割以上を占める。URL の短い結果の帯は低く収まり、リンクにした URL だけを 2 行で切る。2 枚は画面の幅を半分ずつ使い、判断と詳細の見出しは最初の画面の下端に見える", async (db) => {
  await withLayout(db, async (base, browser) => {
    for (const [width, height] of [[1440, 900], [1280, 720]] as const) {
      const page = await sized(browser, width, height);
      await page.goto(lUrl(base, L.attention));
      assert.ok((await rect(page, ".stage")).height >= height * 0.6, `${width}×${height} の画像の領域`);
      assert.ok((await rect(page, ".stage")).bottom < height, "画像の領域は最初の画面に収まる");
      assert.ok((await rect(page, "#h-visual")).bottom <= height, "下に続く欄の見出しが見える");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "横にはみ出さない");
      await page.context().close();
    }
    const note = await sized(browser, 1280, 720);
    await note.goto(lUrl(base, L.short));
    assert.ok((await rect(note, ".bar")).height <= 140, `帯の高さ ${(await rect(note, ".bar")).height}`);
    // リンクにしない URL（見つからなくなったページ）は、切ると全文を読む手段が無いので切らない
    const clamp = () => note.locator(".bar-url").evaluate((e) => [getComputedStyle(e).webkitLineClamp, e.scrollHeight <= e.clientHeight] as const);
    await note.goto(lUrl(base, L.attention));
    assert.equal((await clamp())[0], "2", "リンクの URL は 2 行までで切る");
    await note.goto(lUrl(base, L.missing));
    assert.deepEqual(await clamp(), ["none", true], "400 字を超える URL も全部出す");
    const pc = await sized(browser, 1440, 900);
    await pc.goto(lUrl(base, L.short));
    assert.equal(await checkedView(pc), "side");
    assert.ok(Math.abs((await rect(pc, ".f-before")).width - 720) <= 1 && Math.abs((await rect(pc, ".f-after")).width - 720) <= 1);
    assert.equal((await rect(pc, ".f-before img")).top, (await rect(pc, ".f-after .shot")).top, "2 枚の上端がそろう");
    for (const width of [1440, 1280, 1024]) {
      await pc.setViewportSize({ width, height: 900 });
      await pc.locator(".pager > span:not(.pager-end)").evaluate((e) => { e.textContent = "全 1234 件中 1234 件目"; });
      const tops = await pc.locator(".pager > :is(a, .pager-end)").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().top));
      assert.deepEqual([tops.length, new Set(tops).size], [2, 1], `幅 ${width} で、件数が 4 桁でも前後のボタンは同じ段`);
      assert.equal(await pc.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
  });
});

emulatorTest("低い画面で帯と結果の文が高くても、画像の領域は 20rem を下回らず、ページをスクロールすれば判断と詳細の欄の末尾まで届く", async (db) => {
  await withLayout(db, async (base, browser) => {
    const page = await sized(browser, 1024, 500);
    await page.goto(lUrl(base, L.attention, "?done=stale_baseline"));
    await scriptRan(page);
    assert.ok((await rect(page, ".stage")).height >= 320, `画像の領域の高さ ${(await rect(page, ".stage")).height}`);
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    assert.ok((await rect(page, ".side")).bottom <= 500 + 1, "欄の下端がスクロールで画面に入る");
    await page.evaluate(() => scrollTo(0, 0));
    assert.ok((await rect(page, ".bar")).top >= 0, "上へ戻せば帯に届く");
  });
});

emulatorTest("スマホの幅では、帯のボタンだけで判断できる結果は最初の画面に画像が見え、判断と詳細の欄は画像の下に続き、コメント欄の下にも承認の効果の文と見た目のボタンを出す。帯からその欄へ移るリンクがある。押す対象は 44px 以上", async (db) => {
  await withLayout(db, async (base, browser) => {
    const page = await sized(browser, 390, 844);
    await page.goto(lUrl(base, L.short));
    assert.equal(await checkedView(page), "after", "狭い画面の既定は「後」の 1 枚");
    assert.ok((await rect(page, ".f-after img")).top <= 844 - 200, `画像の上端 ${(await rect(page, ".f-after img")).top}`);
    assert.ok((await rect(page, ".side")).top >= (await rect(page, ".stage")).bottom, "判断と詳細の欄は画像の下");
    assert.equal(await page.locator("#effect-side").innerText(), "承認すると、この画像を基準の画像にします（戻せません）");
    for (const sel of [".bar-decide button", ".side-decide button", ".views-switch label", ".tools label:not([hidden])"]) {
      const heights = await page.locator(sel).evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
      assert.ok(heights.length > 0 && heights.every((h) => h >= 44), `${sel} の高さ ${heights.join("・")}`);
    }
    await visualForm(page).getByRole("button", { name: "承認する" }).scrollIntoViewIfNeeded();
    assert.equal(await visualForm(page).getByRole("button", { name: "承認する" }).isVisible(), true);
    const jump = page.getByRole("link", { name: "コメントと詳細へ" });
    assert.ok(((await jump.boundingBox())?.height ?? 0) >= 44, "欄へのリンクの高さ");
    await page.evaluate(() => scrollTo(0, 0));
    await jump.click();
    await page.waitForFunction(() => (document.querySelector(".side")?.getBoundingClientRect().top ?? 9999) < innerHeight);
  });
});

emulatorTest("PC の幅でも見た目のコメント欄の下に見た目のボタンを出し、コメント欄から Tab で移る先は見た目のボタンで、注意ありのボタンではない", async (db) => {
  await withLayout(db, async (base, browser) => {
    const page = await sized(browser, 1440, 900);
    await page.goto(lUrl(base, L.attention));
    const inForm = () => page.evaluate(() => {
      const a = document.activeElement;
      return a instanceof HTMLButtonElement || a instanceof HTMLTextAreaElement ? [a.form?.getAttribute("aria-labelledby"), a.tagName, a instanceof HTMLButtonElement ? a.value : ""] : [a?.tagName];
    });
    await visualForm(page).getByRole("textbox").focus();
    await page.keyboard.press("Tab");
    assert.deepEqual(await inForm(), ["h-visual", "BUTTON", "reject"]);
    assert.equal(await page.evaluate(() => document.activeElement?.closest("form")?.id), "f-visual", "コメント欄のすぐ下のボタン（帯のボタンではない）");
    await page.keyboard.press("Tab");
    assert.deepEqual(await inForm(), ["h-visual", "BUTTON", "approve"]);
    await page.keyboard.press("Tab");
    assert.deepEqual(await inForm(), ["h-health", "TEXTAREA", ""]);
    // 読み上げでも、見た目のフォームに送信のボタンがある
    assert.equal(await page.getByRole("form", { name: "見た目の判断" }).getByRole("button", { name: "承認する" }).count(), 1);
    assert.equal(await page.locator("#effect-side").isVisible(), true, "押す前の案内もボタンのそばに出す");
    // コメント欄の下のボタンで送っても、見た目の判断として記録される
    await visualForm(page).getByRole("textbox").fill("下のボタンで送る");
    const posted = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/decisions"));
    await visualForm(page).getByRole("button", { name: "差し戻す" }).click();
    assert.deepEqual(Object.fromEntries(new URLSearchParams((await posted).postData() ?? "")), { scope: "visual", resultId: L.attention, expectedLatest: "", comment: "下のボタンで送る", decision: "reject" });
  });
});

emulatorTest("狭い画面では、帯にボタンの無い判断（注意あり・確認できなかったページ）が要る結果の欄を画像より前に出し、判断の欄が縦に長い画像の下に埋もれない", async (db) => {
  await withLayout(db, async (base, browser) => {
    const page = await sized(browser, 390, 844);
    const tops = async () => [(await rect(page, ".side")).top, (await rect(page, ".stage")).top] as const;
    await page.goto(lUrl(base, L.attention));
    const [side, stage] = await tops();
    assert.ok(side < stage, "注意ありの判断がある結果は判断の欄が先");
    assert.ok((await rect(page, "#h-health")).top < stage, "注意ありの判断は画像より上");
    // 判断の欄が長くても、帯のリンクで画像へ移れる
    assert.ok(stage >= 844, "画像の領域は最初の画面の外");
    await page.getByRole("link", { name: "画像へ" }).click();
    await page.waitForFunction(() => (document.querySelector(".stage")?.getBoundingClientRect().top ?? 9999) < innerHeight);
    assert.equal(new URL(page.url()).hash, "#stage");
    await page.goto(lUrl(base, L.unconfirmed));
    assert.ok((await rect(page, "#h-unconfirmed")).top < 844, "確認できなかっただけの結果は、唯一の判断が最初の画面にある");
    await page.goto(lUrl(base, L.short));
    const [sideAfter, stageFirst] = await tops();
    assert.ok(stageFirst < sideAfter, "帯のボタンだけで判断できる結果は画像が先");
    // 1 画面に収める配置では、順によらず画像が上で、帯のリンクでその判断へ移れる
    const pc = await sized(browser, 1440, 900);
    await pc.goto(lUrl(base, L.attention));
    assert.ok((await rect(pc, ".stage")).bottom <= (await rect(pc, ".side")).top + 1);
    assert.ok((await rect(pc, ".stage")).height >= 900 * 0.6);
    await pc.getByRole("link", { name: "注意ありの判断へ" }).click();
    await pc.waitForFunction(() => (document.querySelector("#h-health")?.getBoundingClientRect().top ?? 9999) < innerHeight - 100);
  });
});

emulatorTest("狭い画面で画像の領域が画面の外にあるとき、表示をタップで切り替えると切り替えた画像を画面に入れる。キーボードで切り替えたときは、フォーカスのある切り替えを画面に残す", async (db) => {
  await withLayout(db, async (base, browser) => {
    for (const [width, height] of [[390, 844], [800, 1000]] as const) {
      const page = await sized(browser, width, height);
      // 注意ありの結果は判断の欄が先で、画像の領域は最初の画面の外にある
      await page.goto(lUrl(base, L.attention));
      assert.ok((await rect(page, ".stage")).top >= height, `${width}×${height}: 画像の領域は最初の画面の外`);
      await pickView(page, "前");
      // 上端は小数の位置になりうるので、1px の幅を見る
      await page.waitForFunction(() => {
        const top = document.querySelector(".f-before")?.getBoundingClientRect().top ?? 9999;
        return top > -1 && top < innerHeight / 2;
      });
      assert.equal(await focused(page), "stage");
      assert.equal(await page.locator(".f-before").isVisible(), true, `${width}×${height}`);
      // キーボードでは、続けて選べるようフォーカスを切り替えに残し、画面を動かさない
      await page.evaluate(() => scrollTo(0, 0));
      await page.locator('input[name="view"]:checked').focus();
      await page.keyboard.press("ArrowRight");
      assert.equal(await checkedView(page), "after");
      assert.equal(await focused(page), "INPUT");
      const radio = await rect(page, ".views-switch label:has(:checked)");
      assert.ok(radio.top >= 0 && radio.bottom <= height, `${width}×${height}: フォーカスのある切り替えは画面の中`);
      await page.context().close();
    }
  });
});

emulatorTest("前後へ移った先でフォーカスを置く画像の領域は、状態と URL を名前に持ち、何の結果に移ったかを読み上げられる", async (db) => {
  await withLayout(db, async (base, browser) => {
    const page = await sized(browser, 1280, 720);
    await page.goto(lUrl(base, L.baselined));
    await page.keyboard.press("ArrowRight");
    await page.waitForURL(lUrl(base, L.single));
    await page.waitForFunction(() => document.activeElement?.className === "stage");
    assert.equal(await page.getByRole("group", { name: "画像：新しいページ・https://www.example.com/new" }).evaluate((e) => e === document.activeElement), true);
  });
});

emulatorTest("強制カラー（ハイコントラスト）では、選んでいる表示を色でなく枠の太さで示す", async (db) => {
  await withLayout(db, async (base, browser) => {
    const page = await sized(browser, 1280, 720);
    await page.emulateMedia({ forcedColors: "active" });
    await page.goto(lUrl(base, L.short));
    const borders = await page.locator(".views-switch label").evaluateAll((els) => els.map((e) => [e.querySelector("input")?.checked, getComputedStyle(e).borderTopWidth] as const));
    assert.deepEqual(borders.filter(([checked]) => checked).map(([, w]) => w), ["3px"]);
    assert.ok(borders.filter(([checked]) => !checked).every(([, w]) => w === "1px"), JSON.stringify(borders));
  });
});

emulatorTest("画像の表示の切り替えはスクリプトが無くても動き、スライダーと「違いに注目」だけはスクリプトが出す", async (db) => {
  await withLayout(db, async (base, browser) => {
    const context = await browser.newContext({ extraHTTPHeaders: { [IAP_JWT_HEADER]: jwt() }, javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto(lUrl(base, L.short));
    const shown = () => page.locator(".stage > figure, .stage > .f-slider").evaluateAll((els) => els.filter((e) => getComputedStyle(e).display !== "none").map((e) => e.className));
    assert.deepEqual(await shown(), ["f-after"]);
    assert.equal(await page.locator(".frames").isVisible(), true, "スクリプトが無ければ、違いは赤枠の画像で出す");
    await page.locator(".tools label", { hasText: /^違い$/ }).click();
    assert.equal(await page.locator(".frames").isVisible(), false);
    assert.equal(await page.locator(".tools label", { hasText: "違いに注目" }).isVisible(), false);
    assert.equal(await page.locator(".views-switch label", { hasText: "スライダー" }).isVisible(), false);
    await pickView(page, "前");
    assert.deepEqual(await shown(), ["f-before"]);
    await pickView(page, "2 枚");
    assert.deepEqual(await shown(), ["f-before", "f-after"]);
    const scripted = await sized(browser, 1280, 720);
    await scripted.goto(lUrl(base, L.short));
    await pickView(scripted, "スライダー");
    assert.equal(await scripted.locator(".f-slider").isVisible(), true);
    assert.equal(await scripted.locator(".stage > figure").first().isVisible(), false);
  });
});

emulatorTest("「承認する」は、ポインタを乗せても、送って無効になっても、文字と地の色が 4.5:1 以上に分かれる", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.goto(`${base}/runs/${RUN}/results/${CHANGED}`);
    const button = page.locator('.bar-decide button[value="approve"]');
    const ratio = () => button.evaluate((e) => {
      const luminance = (color: string) => {
        const [r, g, b] = (color.match(/[\d.]+/g) ?? []).map(Number).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const style = getComputedStyle(e);
      const [hi, lo] = [luminance(style.color), luminance(style.backgroundColor)].sort((x, y) => y - x);
      return (hi! + 0.05) / (lo! + 0.05);
    });
    assert.ok((await ratio()) >= 4.5, "通常");
    await button.hover();
    assert.ok((await ratio()) >= 4.5, "ポインタを乗せたとき");
    await button.evaluate((e) => { (e as HTMLButtonElement).disabled = true; });
    assert.ok((await ratio()) >= 4.5, "無効になったとき");
  });
});

emulatorTest("画像が 1 枚の結果は切り替えを出さず、画像を出す", async (db) => {
  await withLayout(db, async (base, browser) => {
    const page = await sized(browser, 1280, 720);
    await page.goto(lUrl(base, L.single));
    assert.equal(await page.locator(".views-switch").count(), 0);
    assert.equal(await page.locator(".f-after img").isVisible(), true);
    assert.equal(await visualButton(page, "承認する").isVisible(), true);
  });
});

emulatorTest("幅 768px 以上の既定は「2 枚」で、利用者が選んだ表示だけを覚えて次の結果でも選ぶ", async (db) => {
  await withLayout(db, async (base, browser) => {
    const page = await sized(browser, 1280, 720);
    await page.goto(lUrl(base, L.short));
    assert.equal(await checkedView(page), "side");
    assert.equal(await page.evaluate(() => sessionStorage.getItem("vg-view")), null, "既定で選んだだけの表示は覚えない");
    await pickView(page, "前");
    await page.keyboard.press("ArrowRight");
    await page.waitForURL(lUrl(base, L.attention));
    assert.equal(await checkedView(page), "before");
  });
});

emulatorTest("切り替えをマウスで選ぶとフォーカスが画像の領域へ移り、直後の → で次の結果へ移って、そのまま ↓ で画像を送れる。キーボードで選んだときと一覧から開いたときは移さない", async (db) => {
  await withLayout(db, async (base, browser) => {
    const page = await sized(browser, 1280, 720);
    await page.goto(lUrl(base, L.short));
    assert.equal(await focused(page), "BODY", "開いた直後はフォーカスを動かさない");
    await pickView(page, "後");
    assert.equal(await focused(page), "stage");
    await page.keyboard.press("ArrowRight");
    await page.waitForURL(lUrl(base, L.attention));
    await page.waitForFunction(() => document.activeElement?.className === "stage");
    await page.locator(".f-after img").first().evaluate((i) => (i as HTMLImageElement).decode());
    await page.keyboard.press("ArrowDown");
    await page.waitForFunction(() => (document.querySelector(".stage")?.scrollTop ?? 0) > 0);
    assert.equal(await page.evaluate(() => sessionStorage.getItem("vg-focus")), null, "印は使ったら消す");
    // キーボードでは、ラジオの中の矢印キーで続けて選べる
    await page.locator('input[name="view"]:checked').focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await checkedView(page), "slider");
    assert.equal(await focused(page), "INPUT");
    await stays(page, L.attention);
    // 一覧へ戻るリンクでは印を置かない
    await page.locator('[data-nav="list"]').click();
    await page.waitForURL(`${base}/runs/${L_RUN}`);
    assert.equal(await page.evaluate(() => sessionStorage.getItem("vg-focus")), null);
    // 遷移が確定せずに残った別の結果への印では、フォーカスを動かさずに印だけ消す
    await page.evaluate((path) => sessionStorage.setItem("vg-focus", path), new URL(lUrl(base, L.narrow)).pathname);
    await page.goto(lUrl(base, L.short));
    assert.equal(await focused(page), "BODY");
    assert.equal(await page.evaluate(() => sessionStorage.getItem("vg-focus")), null);
    // 画像の領域が最初の画面の外にあるとき（狭い画面で判断の欄が先）は、移った先で状態の見出しにフォーカスを置き、ページを動かさない
    const phone = await sized(browser, 390, 844);
    await phone.goto(lUrl(base, L.short));
    await phone.keyboard.press("ArrowRight");
    await phone.waitForURL(lUrl(base, L.attention));
    await phone.waitForFunction(() => document.activeElement?.tagName === "H1");
    assert.ok((await rect(phone, ".stage")).top >= 844, "画像の領域は最初の画面の外");
    assert.equal(await phone.evaluate(() => scrollY), 0);
    // 画像の領域が最初の画面にある結果では、狭い画面でも画像の領域に置く
    await phone.keyboard.press("ArrowRight");
    await phone.waitForURL(lUrl(base, L.narrow));
    await phone.waitForFunction(() => document.activeElement?.className === "stage");
    // 表示をマウスで選んだとき、画像の領域が見えていれば、フォーカスを移してもページを動かさない（見比べている位置を保つ）
    await phone.goto(lUrl(base, L.short));
    await phone.evaluate(() => scrollTo(0, 100));
    await pickView(phone, "後");
    assert.equal(await focused(phone), "stage");
    assert.equal(await phone.evaluate(() => scrollY), 100);
  });
});

/** 違いの見せ方を確かめる画像。「前」の白地に対し、「後」は (100,50) から 40×20 と、下端に近い (200,2900) から 60×30 が変わり、領域の外の (300,400) にも 1px の差がある */
const DIFF_REGIONS = [{ x: 100, y: 50, w: 40, h: 20 }, { x: 200, y: 2900, w: 60, h: 30 }] as const;
const diffImages = (): Readonly<Record<string, StoredObject>> => {
  const white = () => ({ width: 1280, height: 3000, data: new Uint8Array(1280 * 3000 * 4).fill(255) });
  const after = white();
  const put = (x: number, y: number) => after.data.set([200, 30, 30, 255], (y * 1280 + x) * 4);
  for (const r of DIFF_REGIONS) for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) put(x, y);
  put(300, 400);
  const png = (img: Image): StoredObject => ({ body: encodePng(img), contentType: "image/png" });
  return {
    "artifacts/public/runs/l/e/before.png": png(white()),
    "artifacts/public/runs/l/e/after.png": png(after),
    "artifacts/public/runs/l/e/diff.png": png(drawRegions(after, [...DIFF_REGIONS])),
  };
};
const withDiff = (db: Firestore, over: Readonly<Record<string, unknown>>, fn: (base: string, browser: Browser) => Promise<void>, objects: Readonly<Record<string, StoredObject>> = diffImages()) => withWeb(db, fn, {
  objects,
  seed: async (d) => {
    await layoutSeed(d);
    await d.doc(`runs/${L_RUN}/results/${L.short}`).update({ regions: DIFF_REGIONS, regionsTotal: DIFF_REGIONS.length, ...over });
  },
});
const painted = (page: Page) => page.locator('.shot[data-paint="done"]').waitFor();
const tool = (page: Page, name: RegExp) => page.locator(".tools label", { hasText: name });

emulatorTest("違いの領域の中の変わった画素だけを緑で塗り、「違い」を切ると消え、選んだ状態を次の結果でも保つ", async (db) => {
  await withDiff(db, {}, async (base, browser) => {
    const page = await sized(browser, 1440, 900);
    await page.goto(lUrl(base, L.short));
    await painted(page);
    const tiles = await page.locator(".paint canvas").evaluateAll((els) => els.map((e) => {
      const c = e as HTMLCanvasElement;
      const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
      return [c.width, c.height, [...d.slice(0, 4)], d.filter((v, i) => i % 4 === 3 && v === 255).length];
    }));
    assert.deepEqual(tiles, [[40, 20, [0, 200, 60, 255], 800], [60, 30, [0, 200, 60, 255], 1800]], "領域の外の 1px は塗らない");
    // 表示の大きさによらず、画像の同じ位置に重なる
    const at = await page.evaluate(() => {
      const [img, tile] = [document.querySelector(".shot img")!, document.querySelector(".paint canvas")!].map((e) => e.getBoundingClientRect());
      const scale = img!.width / 1280;
      return [(tile!.left - img!.left) / scale, (tile!.top - img!.top) / scale, tile!.width / scale];
    });
    for (const [i, want] of [100, 50, 40].entries()) assert.ok(Math.abs(at[i]! - want) < 1, JSON.stringify(at));
    assert.equal(await page.locator(".paint").isVisible(), true);
    assert.equal(await page.locator(".frames").isVisible(), false, "塗れたら赤枠は出さない");
    await tool(page, /^違い$/).click();
    assert.equal(await page.locator(".paint").isVisible(), false);
    assert.equal(await page.locator(".frames").isVisible(), false);
    assert.equal(await focused(page), "stage", "直後の → で次の結果へ移れる");
    await page.keyboard.press("ArrowRight");
    await page.waitForURL(lUrl(base, L.attention));
    assert.equal(await page.locator('.tools input[name="diff"]').isChecked(), false);
  });
});

emulatorTest("「違いに注目」を入れると領域の外だけが暗くなり、違いが見えていなければ、いちばん上の違いまで送る", async (db) => {
  await withDiff(db, {}, async (base, browser) => {
    const page = await sized(browser, 1440, 900);
    await page.goto(lUrl(base, L.short));
    await painted(page);
    await tool(page, /^違い$/).click();
    assert.equal(await page.locator(".dim").isVisible(), false, "最初は暗くしない");
    await tool(page, /違いに注目/).click();
    const pixel = async (x: number, y: number) => {
      const box = (await page.locator(".shot").boundingBox())!;
      const scale = box.width / 1280;
      const png = decodePng(await page.screenshot({ clip: { x: Math.round(box.x + x * scale), y: Math.round(box.y + y * scale), width: 1, height: 1 } }));
      return [...png.data.slice(0, 3)];
    };
    assert.deepEqual(await pixel(120, 60), [200, 30, 30], "違いの中は元の色のまま");
    assert.ok((await pixel(600, 300)).every((v) => v < 110), "違いの外は暗い");
    await tool(page, /違いに注目/).click();
    await page.locator(".stage").evaluate((e) => { e.scrollTop = 500; });
    await tool(page, /違いに注目/).click();
    await page.waitForFunction(() => {
      const [hole, area] = [document.querySelector("[data-hole]")!, document.querySelector(".stage")!].map((e) => e.getBoundingClientRect());
      return hole!.top >= area!.top && hole!.bottom <= area!.bottom;
    });
  });
});

emulatorTest("領域が上限で切られた結果では、違いを赤枠の画像で出す", async (db) => {
  await withDiff(db, { regionsTotal: 80 }, async (base, browser) => {
    const page = await sized(browser, 1440, 900);
    await page.goto(lUrl(base, L.short));
    await scriptRan(page);
    assert.equal(await page.locator(".frames").isVisible(), true);
    assert.equal(await tool(page, /違いに注目/).count(), 0);
  });
});

emulatorTest("「前」の画像を読めなければ、違いを赤枠の画像で出し、「違いに注目」は使える", async (db) => {
  const { "artifacts/public/runs/l/e/before.png": _, ...rest } = diffImages();
  await withDiff(db, {}, async (base, browser) => {
    const page = await sized(browser, 1440, 900);
    await page.goto(lUrl(base, L.short));
    await page.locator(".shot:not([data-paint]) .dim").waitFor({ state: "attached" });
    assert.equal(await page.locator(".frames").isVisible(), true);
    await tool(page, /違いに注目/).click();
    assert.equal(await page.locator(".dim").isVisible(), true);
  }, rest);
});

emulatorTest("ページが短く・狭くなったことを示す 1px の帯は、「後」の画素が変わっていなくても、一部だけ変わっていても、全体を塗る", async (db) => {
  const white = (): Image => ({ width: 1280, height: 3000, data: new Uint8Array(1280 * 3000 * 4).fill(255) });
  const after = white();
  for (let x = 0; x < 100; x++) after.data.set([0, 0, 0, 255], (2999 * 1280 + x) * 4);
  const png = (img: Image): StoredObject => ({ body: encodePng(img), contentType: "image/png" });
  await withDiff(db, { regions: [{ x: 1279, y: 0, w: 1, h: 3000 }, { x: 0, y: 2999, w: 1279, h: 1 }], regionsTotal: 2 }, async (base, browser) => {
    const page = await sized(browser, 1440, 900);
    await page.goto(lUrl(base, L.short));
    await painted(page);
    const tiles = await page.locator(".paint canvas").evaluateAll((els) => els.map((e) => {
      const c = e as HTMLCanvasElement;
      const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
      return [c.width, c.height, d.filter((v, i) => i % 4 === 3 && v === 255).length];
    }));
    assert.deepEqual(tiles, [[1, 1024, 1024], [1, 1024, 1024], [1, 952, 952], [1279, 1, 1279]]);
  }, { "artifacts/public/runs/l/e/before.png": png(white()), "artifacts/public/runs/l/e/after.png": png(after), "artifacts/public/runs/l/e/diff.png": png(after) });
});

emulatorTest("「違いに注目」を入れたまま「前」から「後」へ切り替えても、違いが見えていなければ、いちばん上の違いまで送る", async (db) => {
  await withDiff(db, { regions: [DIFF_REGIONS[1]], regionsTotal: 1 }, async (base, browser) => {
    const page = await sized(browser, 1440, 900);
    await page.goto(lUrl(base, L.short));
    await painted(page);
    await tool(page, /違いに注目/).click();
    await pickView(page, "前");
    await page.locator(".stage").evaluate((e) => { e.scrollTop = 0; });
    await pickView(page, "後");
    await page.waitForFunction(() => {
      const [hole, area] = [document.querySelector("[data-hole]")!, document.querySelector(".stage")!].map((e) => e.getBoundingClientRect());
      return hole!.top >= area!.top && hole!.bottom <= area!.bottom;
    });
  });
});

emulatorTest("帯のボタンで送ると、下のコメント欄の内容も記録され、書いてあるあいだはそのことを帯に出す。無効のまま開き直した画面と bfcache から戻った画面では帯のボタンを押せる", async (db) => {
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    const barButtons = () => page.locator('button[form="f-visual"]').evaluateAll((els) => els.map((b) => (b as HTMLButtonElement).disabled));
    // Firefox は再読み込みの後もスクリプトで変えた無効の状態を引き継ぐ。無効のまま届いた HTML で、読み込み時に有効へ戻すことを確かめる
    await page.route("**/results/*", async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replaceAll(' form="f-visual"', ' form="f-visual" disabled');
      assert.equal(body.match(/form="f-visual" disabled/g)?.length, 2, "帯の 2 つのボタンを無効にして返す");
      await route.fulfill({ response, body });
    }, { times: 1 });
    await page.goto(`${base}/runs/${A_RUN}/results/${idOf(CHANGED_URL)}`);
    await page.locator(".views-switch label", { hasText: "スライダー" }).waitFor();
    assert.deepEqual(await barButtons(), [false, false], "読み込み時");
    // Chromium の Playwright は bfcache を使わないので、戻ったときのイベントを合成する
    await page.evaluate(() => {
      for (const b of document.querySelectorAll('button[form="f-visual"]')) (b as HTMLButtonElement).disabled = true;
      dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    assert.deepEqual(await barButtons(), [false, false]);
    assert.equal(await page.locator("[data-draft-note]").isVisible(), false);
    await visualForm(page).getByRole("textbox").fill("帯から送る");
    assert.equal(await page.locator("[data-draft-note]").isVisible(), true);
    await visualButton(page, "差し戻す").click();
    await recorded(page);
    assert.deepEqual((await approvalsOf(db)).map((d) => [d.get("scope"), d.get("decision"), d.get("comment")]), [["visual", "reject", "帯から送る"]]);
  }, { seed: approvalSeed([]), objects: approvalObjects([CHANGED_URL]) });
});

emulatorTest("スライダーは、つまみの幅を画像の枠にそろえ、「前」のほうが高くても枠が「前」の高さに合って下の欄に重ならない", async (db) => {
  await withLayout(db, async (base, browser) => {
    const page = await sized(browser, 390, 844);
    await page.goto(lUrl(base, L.short));
    await pickView(page, "スライダー");
    await page.locator(".slider-top").evaluate((i) => (i as HTMLImageElement).decode());
    const [frame, top, range] = [await rect(page, ".slider-frame"), await rect(page, ".slider-top"), await rect(page, '.slider-head input[type="range"]')];
    assert.ok(Math.abs(frame.bottom - top.bottom) < 1 && top.height > 0, "枠は高いほう（前）の下端まで");
    assert.ok((await rect(page, ".side")).top >= frame.bottom, "判断と詳細の欄は枠の下");
    assert.ok(Math.abs(range.width - frame.width) < 1, "つまみの幅は枠の幅");
    // 画像の領域より狭い画像でも、つまみは画像の幅
    const pc = await sized(browser, 1280, 720);
    await pc.goto(lUrl(base, L.narrow));
    await pickView(pc, "スライダー");
    await pc.locator(".slider-top").evaluate((i) => (i as HTMLImageElement).decode());
    const [narrowFrame, narrowRange] = [await rect(pc, ".slider-frame"), await rect(pc, '.slider-head input[type="range"]')];
    assert.equal(narrowFrame.width, 390);
    // 画像の領域より狭い画像は、実寸のまま出す（引き伸ばさない）
    await pickView(pc, "後");
    await pc.locator(".f-after img").evaluate((i) => (i as HTMLImageElement).decode());
    assert.equal((await rect(pc, ".f-after img")).width, 390);
    assert.ok(Math.abs(narrowRange.width - 390) < 1, `つまみの幅 ${narrowRange.width}`);
  });
});

emulatorTest("画面から足すと、二度押ししても 1 件だけ載り、最初の撮影の run の画面へ移る。誤りは送った内容を残して先頭に出す", async (db) => {
  const bucket = new FakeBucket();
  bucket.put("sites/active", "g-0");
  bucket.put("sites/g-0.json", JSON.stringify(Result.unwrap(buildGeneration({ sources: [siteInput], mattermostUsers: {}, retired: [], activated: {}, slots: ["s01", "s02", "s03"] }))));
  const config = gcsBlobStore(bucket);
  const audit: string[] = [];
  const launched: unknown[] = [];
  const sites = (): SitesPort => ({
    config, changes: firestoreSiteChanges({ db, log: (event) => void audit.push(event), newAuditId: randomUUID }),
    deployLock: async () => undefined, slots: ["s01", "s02", "s03"], staticEgressSlots: [], allowPrivateHosts: false, secrets: noSecrets, preparations: firestorePreparations(db),
  });
  // 起動した run と prepare の結果を書き、run の画面へ移れるようにする
  const launch: Launcher = async (input) => {
    launched.push(input);
    const runId = `ops-${input.siteId}-${input.idempotencyKey.slice("ops-".length)}`;
    await db.doc(`runs/${runId}`).set(runDoc({ siteIds: [input.siteId], shards: [`${input.siteId}_prod`], state: "active", triggeredBy: input.triggeredBy }));
    await db.doc("prepareOutcomes/exec-1").set({ runId, outcome: "created", createdAt: T0 });
    return Result.succeed("exec-1");
  };
  await withWeb(db, async (base, browser) => {
    const page = await (await signedIn(browser)).newPage();
    await page.goto(`${base}/sites`);
    await page.getByRole("link", { name: "サイトを足す" }).click();
    await page.getByLabel("名前").fill("新しい店");
    await page.getByLabel("URL", { exact: false }).first().fill("https://www.example.com");
    await page.getByRole("button", { name: "足して最初の撮影をする" }).click();
    const problems = page.locator("[data-problems]");
    assert.match(await problems.innerText(), /もうあります（会社 HP）/);
    assert.equal(await problems.evaluate((el) => el === document.activeElement), true, "誤りの要約にフォーカスを置く");
    assert.equal(await page.getByLabel("名前").inputValue(), "新しい店");

    await page.getByLabel("URL", { exact: false }).first().fill("https://new-shop.example.com");
    await page.getByRole("button", { name: "足して最初の撮影をする" }).dblclick();
    await page.waitForURL(/\/runs\/ops-newshopexample-/);
    assert.match(await page.locator("main").innerText(), /撮影中です/);
    const g = (await readActiveGeneration(config)).generation;
    assert.deepEqual(g.sites.map((s) => [s.id, s.slot, s.state]), [["corp", "s01", "active"], ["newshopexample", "s02", "onboarding"]]);
    assert.deepEqual([launched.length, audit], [1, ["site_config_changed"]]);

    // 書きかけの設定があるときは、ほかのボタンでも、画面を離れるときでも確かめる
    const asked: string[] = [];
    let answer = false;
    page.on("dialog", (d) => {
      asked.push(d.type());
      void (answer ? d.accept() : d.dismiss());
    });
    const settings = `${base}/sites/newshopexample/settings`;
    await page.goto(settings);
    await page.getByLabel("名前").fill("書きかけ");
    await page.getByRole("button", { name: "見守りを始める" }).click();
    await page.getByRole("link", { name: "サイトの一覧" }).click();
    assert.deepEqual([asked, page.url(), await page.getByLabel("名前").inputValue()], [["confirm", "confirm"], settings, "書きかけ"]);
    await page.goto(`${base}/sites`).catch(() => undefined);
    assert.deepEqual([asked.pop(), page.url()], ["beforeunload", settings], "リンクのほかの移り方");
    await page.getByRole("button", { name: "保存する" }).click();
    await page.getByText("保存しました。").waitFor();
    assert.equal(asked.length, 2, "保存では確かめない");
    await page.getByLabel("名前").fill("捨てる");
    answer = true;
    await page.getByRole("button", { name: "見守りを始める" }).click();
    await page.getByText("始めました。", { exact: false }).waitFor();
    assert.deepEqual([asked.length, (await readActiveGeneration(config)).generation.sites[1]?.name], [3, "書きかけ"]);
  }, { sites, launch });
});
