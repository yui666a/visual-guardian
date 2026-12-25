import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Result } from "@praha/byethrow";
import { credentialUseHash, parseSite, type SiteInput } from "@vg/shared/config";
import { FIXED_TIME } from "@vg/shared/capture-input";
import { pageKey, type RunKind } from "@vg/shared/models";
import { LIST_KEYS, listItemBytes, parseManifest, type Manifest } from "@vg/shared/manifest";
import { runCaptureJob, taskDeadline, TASK_MARGIN_MS, TASK_TIMEOUT_MS, type CaptureJobArgs } from "../src/shoot.ts";
import { localBlobStore } from "@vg/shared/blob-local";
import { blobSink, type Sink } from "../src/sink.ts";
import type { SecretSource } from "../src/secrets.ts";
import { launch } from "../src/browser.ts";
import { startFixture } from "./fixture/server.ts";

const html = (r: ServerResponse, body: string, status = 200) => {
  r.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  r.end(`<!doctype html><html><body style="margin:0">${body}</body></html>`);
};
let crashOnStuck: (() => void) | undefined;
const P = "a".repeat(40);
const Q = "b".repeat(40);
let versionOf: (n: number) => { status: number; body: string } = () => ({ status: 200, body: P });
const versionReads: { at: number; body: string }[] = [];
let versionHeaders: Record<string, string | undefined> = {};
const versioned = (type: string, body: string) => (_q: IncomingMessage, r: ServerResponse) => {
  const v = versionHeaders[(_q.url ?? "").split("?")[0]!];
  r.writeHead(200, { "content-type": type, ...(v === undefined ? {} : { "x-v": v }) });
  r.end(body);
};
// Basic 認証の要るパスが受けた Authorization（無ければ null）
const basicSeen: { path: string; method: string; authorization: string | null }[] = [];
const BASIC_CREDS = { username: "shooter", password: "pw-basic" };
let appUnauthorized = false;
const basicOnly = (body: (q: IncomingMessage, r: ServerResponse) => void) => (q: IncomingMessage, r: ServerResponse) => {
  basicSeen.push({ path: (q.url ?? "").split("?")[0]!, method: q.method ?? "", authorization: q.headers.authorization ?? null });
  if (q.headers.authorization !== `Basic ${Buffer.from("shooter:pw-basic").toString("base64")}`) {
    q.resume();
    r.writeHead(401, { "www-authenticate": 'Basic realm="stg"' });
    r.end();
    return;
  }
  body(q, r);
};
const PAGES = {
  // 撮る前の Basic 認証の確認は baseUrl（/）を取る。appUnauthorized のときは、アプリ自身がログインのフォームを Basic 以外の 401 で返す
  "/": basicOnly((_q, r) => {
    if (!appUnauthorized) return html(r, "<h1>top</h1>");
    r.writeHead(401, { "content-type": "text/html; charset=utf-8", "www-authenticate": 'FormBased realm="app"' });
    r.end("<form>login</form>");
  }),
  "/basic-sitemap.xml": basicOnly((_q, r) => {
    r.writeHead(200, { "content-type": "application/xml" });
    r.end(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>/basic</loc></url></urlset>`);
  }),
  // 同じ origin の許した POST と、別の origin（127.0.0.1）の Basic 認証の要る画像を読む
  "/basic": basicOnly((_q, r) => html(r, `<h1>basic</h1><img src="${fx.baseUrl.replace("localhost", "127.0.0.1")}basic-other.png" width="10" height="10">
    <script>fetch("/basic-post", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "action=search" })</script>`)),
  "/basic-post": basicOnly((q, r) => { q.resume(); r.writeHead(200, { "content-type": "application/json" }); r.end("{}"); }),
  "/basic-other.png": basicOnly((_q, r) => { r.writeHead(200, { "content-type": "image/png" }); r.end(); }),
  "/a": (_q: IncomingMessage, r: ServerResponse) => html(r, `<h1>a</h1>`),
  // 1 回目だけ 503 を返し、再試行で撮れる
  "/flaky": (_q: IncomingMessage, r: ServerResponse, n: number) => (n === 1 ? html(r, "混雑", 503) : html(r, `<h1>flaky</h1>`)),
  "/always-500": (_q: IncomingMessage, r: ServerResponse) => html(r, "エラー", 500),
  "/away": (_q: IncomingMessage, r: ServerResponse) => { r.writeHead(302, { location: fx.baseUrl.replace("localhost", "127.0.0.1") }); r.end(); },
  "/b": (_q: IncomingMessage, r: ServerResponse) => html(r, `<h1>b</h1>`),
  "/a~": (_q: IncomingMessage, r: ServerResponse) => html(r, `<h1>a~</h1>`),
  "/missing": (_q: IncomingMessage, r: ServerResponse) => html(r, "なし", 404),
  "/forbidden": (_q: IncomingMessage, r: ServerResponse) => html(r, "禁止", 403),
  // 測った寸法を壊す（時間切れ以外のページの例外）
  "/broken": (_q: IncomingMessage, r: ServerResponse) => html(r, `<h1>broken</h1><script>Math.max = () => NaN</script>`),
  // スクロールと待ちを返らなくする（時間切れ）
  "/stuck": (_q: IncomingMessage, r: ServerResponse) => {
    crashOnStuck?.();
    html(r, `<div style="height:3000px"></div><script>window.setTimeout = () => 0</script>`);
  },
  // 注意ありの原因と、止めた書き込みとコンソールエラーを、クエリ付きの URL で出す
  "/noisy": (_q: IncomingMessage, r: ServerResponse) => html(r, `<h1>noisy</h1><script>
    fetch("/api500?token=secret-q");
    for (let i = 0; i < 60; i++) fetch("/write?token=secret-q&i=" + i, { method: "POST", body: "secret-body" }).catch(() => {});
    for (let i = 0; i < 60; i++) console.error("err " + i + " " + "x".repeat(400));
    fetch("/long-" + "a".repeat(5000)).catch(() => {});
  </script>`),
  "/api500": (_q: IncomingMessage, r: ServerResponse) => { r.writeHead(500); r.end(); },
  "/sitemap.xml": (_q: IncomingMessage, r: ServerResponse) => {
    r.writeHead(200, { "content-type": "application/xml" });
    r.end(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${["/a", "/b", "/a%7E", "/missing"].map((l) => `<url><loc>${l}</loc></url>`).join("")}</urlset>`);
  },
  // リリース前チェックの版。n 回目の読み取りに versionOf(n) を返し、読んだ時刻と本文を残す
  "/v": (_q: IncomingMessage, r: ServerResponse) => {
    const v = versionOf(versionReads.length + 1);
    versionReads.push({ at: Date.now(), body: v.body });
    r.writeHead(v.status, { "content-type": "text/plain" });
    r.end(v.body);
  },
  "/v-away": (_q: IncomingMessage, r: ServerResponse) => { r.writeHead(302, { location: `${fx.baseUrl.replace("localhost", "127.0.0.1")}v-target` }); r.end(); },
  "/v-target": (_q: IncomingMessage, r: ServerResponse) => { r.writeHead(200, { "content-type": "text/plain" }); r.end(P); },
  // 版のヘッダー（versionHeaders のパスごとの値。undefined なら付けない）を返す本文・API・EventSource・画像・フォントと、ヘッダーの無い 401 の API
  "/vh": versioned("text/html; charset=utf-8", `<!doctype html><html><head><style>@font-face{font-family:f;src:url(/vh.woff)}</style></head><body style="margin:0">
    <h1 style="font-family:f">vh</h1><img src="/vh.png" width="10" height="10"><script>
    fetch("/vh-api"); fetch("/vh-401"); const es = new EventSource("/vh-sse"); es.onmessage = () => es.close();
  </script></body></html>`),
  "/vh-api": versioned("application/json", "{}"),
  "/vh-sse": versioned("text/event-stream", "data: x\n\n"),
  "/vh.png": versioned("image/png", ""),
  "/vh.woff": versioned("font/woff", ""),
  // 本文は 4xx・5xx で、load の前に読むスクリプトが版のヘッダーを持つ（撮らなかったページと、全ての試行が失敗したページ）
  "/vh-404": (_q: IncomingMessage, r: ServerResponse) => html(r, `<script src="/vh.js"></script>`, 404),
  "/vh-500": (_q: IncomingMessage, r: ServerResponse) => html(r, `<script src="/vh.js"></script>`, 500),
  "/vh.js": versioned("text/javascript", ""),
  "/vh-401": (_q: IncomingMessage, r: ServerResponse) => { r.writeHead(401, { "content-type": "application/json" }); r.end("{}"); },
  "/big-sitemap.xml": (_q: IncomingMessage, r: ServerResponse) => {
    r.writeHead(200, { "content-type": "application/xml" });
    r.end(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${Array.from({ length: 5_003 }, (_, i) => `<url><loc>/p${i}</loc></url>`).join("")}</urlset>`);
  },
};

let fx: Awaited<ReturnType<typeof startFixture>>;
before(async () => { fx = await startFixture(PAGES); });
after(async () => { await fx?.close(); });

const DIGEST = "sha256:0123";
const EXEC = "vg-cap-t-abc12";
type Overrides = { site?: Partial<SiteInput>; env?: Record<string, unknown>; config?: Record<string, unknown> };
const config = (o: Overrides = {}) => Buffer.from(JSON.stringify({
  runId: "daily-20260101-1", kind: "daily", env: "prod", imageDigest: DIGEST, fixedTime: FIXED_TIME, baselineUrls: [],
  site: { id: "t", slot: "s01", name: "t", kind: "app", dataClass: "public", environments: { prod: { baseUrl: fx.baseUrl, ...o.env } }, pages: { include: ["/a"] }, viewports: ["desktop"], ...o.site },
  ...o.config,
}));

async function run(o: Overrides = {}, extra: Partial<CaptureJobArgs> = {}, wrapSink: (s: Sink) => Sink = (s) => s) {
  const dir = await mkdtemp(join(tmpdir(), "vg-job-"));
  const events: { event: string; fields?: Readonly<Record<string, unknown>> }[] = [];
  const result = await runCaptureJob({
    runId: "daily-20260101-1", slot: "s01", execution: EXEC, imageDigest: DIGEST, config: config(o),
    openSink: (outDir) => wrapSink(blobSink(localBlobStore(dir), outDir, 60_000)), deadline: Date.now() + 10 * 60_000,
    log: (event, fields) => events.push({ event, fields }), ...extra, writeLimitMs: extra.writeLimitMs ?? 0,
  });
  const cfg = JSON.parse(config(o).toString()) as { kind: RunKind; env: string };
  const out = join(dir, "s01/out/runs/daily-20260101-1", EXEC, `t_${cfg.env}`);
  const files = await readdir(out).catch(() => [] as string[]);
  const manifest = files.includes("manifest.json") ? JSON.parse(await readFile(join(out, "manifest.json"), "utf8")) as Manifest : undefined;
  // 取り込み（ingest）と同じ検査に通す。撮影ジョブの出力が取り込みで拒否されないことを、全てのテストで確かめる
  if (manifest) {
    const s = JSON.parse(config(o).toString()).site;
    const checked = parseManifest(manifest, {
      runId: "daily-20260101-1", shardId: `t_${cfg.env}`, imageDigest: DIGEST, baseUrl: fx.baseUrl, roles: ["anon"],
      viewports: s.viewports ?? ["desktop", "mobile"], kind: cfg.kind, shardCount: 1, maxPages: s.pages?.maxPages ?? 100,
    });
    assert.ok(Result.isSuccess(checked), JSON.stringify(Result.isFailure(checked) && checked.error.issues));
  }
  const requests = files.includes("requests.ndjson") ? (await readFile(join(out, "requests.ndjson"), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
  await rm(dir, { recursive: true, force: true });
  return { result, files: files.sort(), manifest, requests, events, out };
}
const okPages = (m: Manifest | undefined) => {
  assert.ok(m && (m.status === "ok"), JSON.stringify(m));
  return m.pages;
};

test("撮ったページの画像を 1 枚ずつ、requests.ndjson、manifest.json を自分の実行名のシャードのフォルダに書く", async () => {
  const t0 = Date.now();
  const { result, files, manifest, requests } = await run({ site: { pages: { sitemap: "/sitemap.xml" }, kind: "wordpress", viewports: ["desktop", "mobile"] } });
  assert.deepEqual(result, Result.succeed("ok"));
  const a = fx.baseUrl + "a";
  assert.ok(manifest?.status === "ok");
  assert.deepEqual([...manifest.urls].sort(), [a, fx.baseUrl + "a~", fx.baseUrl + "b", fx.baseUrl + "missing"].sort());
  assert.equal(manifest.urlCount, 4);
  assert.equal(manifest.skippedUrlCount, 0);
  assert.ok(manifest.shootSeconds > 0 && manifest.shootSeconds < (Date.now() - t0) / 1000, "撮影の間だけを数える");
  const images = ["a", "a~", "b"].flatMap((p) => ["desktop", "mobile"].map((v) => `${pageKey(fx.baseUrl + p)}_anon_${v}.png`));
  assert.deepEqual(files, [...images, "manifest.json", "requests.ndjson"].sort(), "404 のページは画像を出さず、安定化の途中の画像も出さない");
  const missing = manifest.pages.filter((p) => p.url === fx.baseUrl + "missing");
  assert.deepEqual(missing.map((p) => [p.viewport, p.unconfirmedReason, p.httpStatus]), [["desktop", "http_4xx", 404], ["mobile", "http_4xx", 404]]);
  assert.ok(requests.some((r) => r.method === "GET" && r.url === a && r.decision === "allowed"));
});

test("撮る対象の URL × 画面幅を全て書き、maxPages で省いた件数を数える", async () => {
  const { manifest } = await run({ site: { pages: { sitemap: "/sitemap.xml", maxPages: 2 }, kind: "wordpress", viewports: ["desktop", "mobile"] } });
  assert.ok(manifest?.status === "ok");
  assert.equal(manifest.skippedUrlCount, 2);
  for (const v of ["desktop", "mobile"]) assert.equal(manifest.pages.filter((p) => p.viewport === v).length, manifest.urlCount - manifest.skippedUrlCount, v);
});

test("403 は denied、時間切れは timeout、それ以外の例外は page_error で、どれも画像を出さず例外の 1 行目を残す", async () => {
  const { manifest, files, events } = await run({ site: { pages: { include: ["/forbidden", "/stuck", "/broken"] } } }, { limits: { settleMs: 500 } });
  const pages = okPages(manifest);
  const by = Object.fromEntries(pages.map((p) => [new URL(p.url).pathname, p]));
  assert.equal(by["/forbidden"].unconfirmedReason, "denied");
  assert.equal(by["/stuck"].unconfirmedReason, "timeout");
  assert.match(by["/stuck"].error ?? "", /500ms/);
  assert.equal(by["/broken"].unconfirmedReason, "page_error");
  assert.ok(by["/broken"].error);
  assert.deepEqual(files, ["manifest.json", "requests.ndjson"]);
  assert.deepEqual(events.filter((e) => e.event === "page_failed").map((e) => e.fields?.reason).sort(), ["page_error", "timeout"]);
});

test("撮影中に task の締め切りが来たら、撮影中と残りの URL を全ての画面幅で timeout にして、manifest.json を書く", async () => {
  const t0 = Date.now();
  const { manifest, events } = await run({ site: { pages: { include: ["/a", "/stuck", "/b"] }, viewports: ["desktop", "mobile"] } }, { deadline: Date.now() + 8_000, limits: { settleMs: 60_000 } });
  assert.ok(Date.now() - t0 < 40_000);
  const pages = okPages(manifest);
  assert.deepEqual(pages.map((p) => [new URL(p.url).pathname, p.viewport, p.unconfirmedReason]), [
    ["/a", "desktop", undefined], ["/a", "mobile", undefined],
    ["/stuck", "desktop", "timeout"], ["/stuck", "mobile", "timeout"], ["/b", "desktop", "timeout"], ["/b", "mobile", "timeout"],
  ]);
  assert.deepEqual(events.filter((e) => e.event === "task_deadline").map((e) => e.fields), [{ timedOutUrls: 2 }]);
});

test("再試行で撮れたページは画像を 1 枚だけ書き、5xx が続くページは http_5xx、別の origin へ移るページは off_origin にする", async () => {
  const { files, manifest } = await run({ site: { pages: { include: ["/flaky", "/always-500", "/away"] } } });
  const by = Object.fromEntries(okPages(manifest).map((p) => [new URL(p.url).pathname, p]));
  assert.equal(by["/flaky"].unconfirmedReason, undefined);
  assert.equal(by["/always-500"].unconfirmedReason, "http_5xx");
  assert.equal(by["/always-500"].httpStatus, 500);
  assert.equal(by["/away"].unconfirmedReason, "off_origin");
  assert.deepEqual(files, [`${pageKey(fx.baseUrl + "flaky")}_anon_desktop.png`, "manifest.json", "requests.ndjson"]);
});

test("一覧は止めた書き込みと注意ありの原因をクエリ無しの URL で入れ、合計の予算を使い切ると後のページは件数だけ残す", async () => {
  const { manifest, requests } = await run({ site: { pages: { include: ["/noisy", "/b", "/noisy?x=1"] } } }, { listsMaxBytes: 20_000 });
  const [first, , third] = okPages(manifest);
  assert.deepEqual(first.healthIssues.items[0], { cause: "http_status", method: "GET", url: fx.baseUrl + "api500", resourceType: "fetch", status: 500 }, "API の失敗を止めた書き込みより先に置く");
  assert.equal(first.blockedRequests.total, 60);
  assert.ok(first.blockedRequests.items.length > 0 && first.blockedRequests.items.every((b) => b.url === fx.baseUrl + "write"));
  assert.ok(first.healthIssues.total >= 61, "止めた書き込みも原因になる");
  const used = okPages(manifest).flatMap((p) => LIST_KEYS.flatMap((k) => p[k].items as unknown[])).reduce<number>((n, i) => n + listItemBytes(i), 0);
  assert.ok(used <= 20_000, `合計の予算の内: ${used}`);
  assert.ok(third.healthIssues.items.length < third.healthIssues.total, "予算を使い切った後のページは一覧を切る");
  assert.ok(third.healthIssues.total >= 61, "件数は残る");
  assert.ok(third.console.total >= 60);
  assert.ok(requests.every((r) => typeof r.url === "string" && r.url.length <= 2_048), "通信の一覧の URL も 2,048 文字で切る");
  const text = JSON.stringify({ manifest, requests });
  assert.ok(!text.includes("secret-q") && !text.includes("secret-body"));
});

test("通信の一覧は上限のバイト数を超えた行から書かず、そのことをログに出す", async () => {
  const { requests, events } = await run({ site: { pages: { include: ["/noisy"] } } }, { requestLogMaxBytes: 2_000 });
  assert.ok(requests.length > 0);
  assert.ok(JSON.stringify(requests).length < 2_000);
  assert.ok(events.some((e) => e.event === "request_log_truncated"));
});

test("サイトマップを取得できなければ、撮らずに sitemap_failed の manifest.json だけを書く", async () => {
  const { result, files, manifest } = await run({ site: { kind: "wordpress", pages: { sitemap: "/nothing.xml" } } });
  assert.deepEqual(result, Result.succeed("sitemap_failed"));
  assert.deepEqual(files, ["manifest.json"]);
  assert.deepEqual(manifest, { runId: "daily-20260101-1", shardId: "t_prod", imageDigest: DIGEST, status: "sitemap_failed", error: "fetch_failed" });
});

test("集めた URL が 5,000 件を超えたら、撮らずに too_many_urls と件数を書く", async () => {
  const { manifest } = await run({ site: { kind: "wordpress", pages: { sitemap: "/big-sitemap.xml" } } });
  assert.deepEqual(manifest, { runId: "daily-20260101-1", shardId: "t_prod", imageDigest: DIGEST, status: "sitemap_failed", error: "too_many_urls", urlCount: 5_003 });
});

// versionHeader は kind: app の stg にだけ書ける（設定のスキーマ）
const stg = (env: Record<string, unknown>): Overrides => ({
  config: { env: "stg", kind: "update-before", site: { id: "t", slot: "s01", name: "t", kind: "app", dataClass: "public", environments: { stg: { baseUrl: fx.baseUrl, versionUrl: "/v", ...env } }, pages: { include: ["/a"] }, viewports: ["desktop"] } },
});

test("撮らずに終える条件では、何も書かずに理由を返す", async (t) => {
  const cases: [string, Overrides, Partial<CaptureJobArgs>, string][] = [
    ["VG_IMAGE_DIGEST が違う", {}, { imageDigest: "sha256:other" }, "digest_mismatch"],
    ["VG_IMAGE_DIGEST が無い", {}, { imageDigest: undefined }, "digest_mismatch"],
    ["fixedTime が違う", { config: { fixedTime: "2026-01-02T12:00:00+09:00" } }, {}, "fixed_time_mismatch"],
    ["runId が引数と違う", { config: { runId: "daily-20260101-2" } }, {}, "run_mismatch"],
    ["実行名にパスの区切り", {}, { execution: "../x" }, "run_mismatch"],
    ["別の枠のサイトの config.json", { site: { slot: "s02" } }, {}, "slot_mismatch"],
    ["versionUrl の無い環境のリリース前チェック", { config: { kind: "release-before" } }, {}, "unsupported"],
    ["config.json の環境がサイトに無い", { config: { env: "stg" } }, {}, "unknown_env"],
    ["読めない config.json", { config: { site: { id: "t" } } }, {}, "invalid_config"],
  ];
  for (const [name, o, extra, kind] of cases) {
    await t.test(name, async () => {
      const { result, files } = await run(o, extra);
      assert.ok(Result.isFailure(result));
      assert.equal(result.error.kind, kind);
      assert.deepEqual(files, []);
    });
  }
});

/** 偽のシークレットの口。読んだ名前と送り先を記録する */
function fakeSecrets(result: Awaited<ReturnType<SecretSource["read"]>>) {
  const calls: { name: string; origins: readonly string[]; pin: string | undefined }[] = [];
  const secrets: SecretSource = { read: async (name, origins, pin) => { calls.push({ name, origins, pin }); return result; } };
  return { secrets, calls };
}

test("Basic 認証の環境では、シークレットを baseUrl の origin で読み、サイトマップ・ページ・許した POST に認証を付けて撮り、別の origin には送らない", async () => {
  basicSeen.length = 0;
  const { secrets, calls } = fakeSecrets(Result.succeed(BASIC_CREDS));
  const { result, manifest } = await run({
    env: { basicAuthSecret: "vg-s01-prod-basic" },
    site: { kind: "wordpress", pages: { sitemap: "/basic-sitemap.xml" }, allowPost: [{ path: "/basic-post", form: { field: "action", values: ["search"] } }] },
  }, { secrets });
  assert.deepEqual(result, Result.succeed("ok"));
  assert.deepEqual(calls, [{ name: "vg-s01-prod-basic", origins: [new URL(fx.baseUrl).origin], pin: undefined }]);
  assert.deepEqual(okPages(manifest).map((p) => [new URL(p.url).pathname, p.httpStatus, p.unconfirmedReason]), [["/basic", 200, undefined]]);
  const basic = `Basic ${Buffer.from("shooter:pw-basic").toString("base64")}`;
  assert.ok(basicSeen.some((s) => s.path === "/basic-sitemap.xml" && s.authorization === basic), "サイトマップに認証が付く");
  // 安定を確かめるためにページを開き直すので、POST はページを開いた回数だけ届く。401 を受けて送り直した認証の無い要求は無い
  const posts = basicSeen.filter((s) => s.path === "/basic-post").map((s) => s.authorization);
  assert.ok(posts.length > 0 && posts.every((a) => a === basic), `許した POST は 401 を待たずに認証を付けて届く: ${JSON.stringify(posts)}`);
  const other = basicSeen.filter((s) => s.path === "/basic-other.png");
  assert.ok(other.length > 0 && other.every((s) => s.authorization === null), `別の origin には送らない: ${JSON.stringify(other)}`);
});

test("本番以外の Basic 認証は、設定から作った使い道のハッシュを渡して読み、確かめられていなければ何も書かずに basic_auth_failed を返す", async () => {
  const { secrets, calls } = fakeSecrets(Result.fail({ kind: "pin_mismatch", name: "vg-s01-stg-basic" }));
  const o = stg({ basicAuthSecret: "vg-s01-stg-basic" });
  const { result, files, events } = await run(o, { secrets });
  assert.ok(Result.isFailure(result));
  assert.equal(result.error.kind, "basic_auth_failed");
  assert.deepEqual(files, []);
  assert.deepEqual(events.map((e) => [e.event, e.fields?.kind]), [["basic_auth_failed", "pin_mismatch"]]);
  assert.deepEqual(calls.map((c) => c.pin), [credentialUseHash(Result.unwrap(parseSite(o.config?.site)), "stg")]);
});

test("Basic 認証のシークレットが読めない・vg-origin が合わない・口が無いときは、何も書かずに basic_auth_failed を返し、値をログに出さない", async (t) => {
  const cases: [string, Partial<CaptureJobArgs>][] = [
    ["vg-origin が合わない", { secrets: fakeSecrets(Result.fail({ kind: "origin_mismatch", name: "vg-s01-prod-basic" })).secrets }],
    ["読めない", { secrets: fakeSecrets(Result.fail({ kind: "unreadable", name: "vg-s01-prod-basic" })).secrets }],
    ["値の形が違う", { secrets: fakeSecrets(Result.fail({ kind: "invalid_value", name: "vg-s01-prod-basic" })).secrets }],
    ["口が無い", {}],
  ];
  for (const [name, extra] of cases) {
    await t.test(name, async () => {
      const { result, files, events } = await run({ env: { basicAuthSecret: "vg-s01-prod-basic" } }, extra);
      assert.ok(Result.isFailure(result));
      assert.equal(result.error.kind, "basic_auth_failed");
      assert.deepEqual(files, []);
      assert.deepEqual(events.map((e) => e.event), ["basic_auth_failed"]);
      assert.doesNotMatch(JSON.stringify(events), /pw-basic/);
    });
  }
});

test("Basic 認証の値は通るが、アプリ自身が Basic 以外の 401 を返す baseUrl なら、止めずに撮る", async () => {
  appUnauthorized = true;
  try {
    const { result } = await run({ env: { basicAuthSecret: "vg-s01-prod-basic" } }, { secrets: fakeSecrets(Result.succeed(BASIC_CREDS)).secrets });
    assert.deepEqual(result, Result.succeed("ok"));
  } finally {
    appUnauthorized = false;
  }
});

test("Basic 認証の値が通らない（401）なら、サイトの種類によらず、サイトマップを取る前に何も書かずに basic_auth_failed を返す", async (t) => {
  const wrong = fakeSecrets(Result.succeed({ username: "shooter", password: "expired" })).secrets;
  const cases: [string, Overrides][] = [
    ["kind: app", { env: { basicAuthSecret: "vg-s01-prod-basic" } }],
    ["kind: wordpress", { env: { basicAuthSecret: "vg-s01-prod-basic" }, site: { kind: "wordpress", pages: { sitemap: "/basic-sitemap.xml" } } }],
  ];
  for (const [name, o] of cases) {
    await t.test(name, async () => {
      basicSeen.length = 0;
      const { result, files, events } = await run(o, { secrets: wrong });
      assert.ok(Result.isFailure(result));
      assert.equal(result.error.kind, "basic_auth_failed");
      assert.deepEqual(files, []);
      assert.deepEqual(events.map((e) => [e.event, e.fields?.kind]), [["basic_auth_failed", "rejected"]]);
      assert.deepEqual(basicSeen.map((s) => [s.path, s.method]), [["/", "GET"]], "確かめるのは baseUrl の 1 回だけ");
    });
  }
});

test("fixedTime は時刻として比べ、表記が違っても同じ時刻なら撮る", async () => {
  const { result } = await run({ config: { fixedTime: "2026-01-01T03:00:00.000Z" } });
  assert.deepEqual(result, Result.succeed("ok"));
});

test("task の締め切りは、task が始まった時刻から timeout の 10 分前", () => {
  assert.equal(TASK_TIMEOUT_MS, 3 * 60 * 60_000, "infra/run.tf の vg-cap-* の timeout（10800s）と同じ");
  assert.equal(taskDeadline(1_000_000_000, 5_000), 1_000_000_000 - 5_000 + TASK_TIMEOUT_MS - TASK_MARGIN_MS);
  assert.equal(TASK_MARGIN_MS, 10 * 60_000);
});

test("撮影中にブラウザが落ちたら、manifest.json を書かずに例外にする", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vg-job-crash-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = await launch();
  // /stuck を開いた時点でブラウザを落とす（時刻で落とすと、撮り始める前に当たりうる）
  crashOnStuck = () => { void browser.close(); };
  t.after(() => { crashOnStuck = undefined; });
  await assert.rejects(runCaptureJob({
    runId: "daily-20260101-1", slot: "s01", execution: EXEC, imageDigest: DIGEST, config: config({ site: { pages: { include: ["/a", "/stuck"] } } }),
    openSink: (outDir) => blobSink(localBlobStore(dir), outDir, 60_000), deadline: Date.now() + 10 * 60_000, writeLimitMs: 0, log: () => {},
    limits: { settleMs: 60_000 }, launchBrowser: async () => browser,
  }), /ブラウザが落ちました/);
  const out = join(dir, "s01/out/runs/daily-20260101-1", EXEC, "t_prod");
  assert.ok(!(await readdir(out).catch(() => [] as string[])).includes("manifest.json"));
});

test("画像を 1 枚書けなかったページは、画像の無い page_error にして、残りのページを撮り続ける", async () => {
  const failing = (inner: Sink): Sink => ({
    put: (name, data, type) => (name.startsWith(pageKey(fx.baseUrl + "a")) ? Promise.reject(new Error("503 backend")) : inner.put(name, data, type)),
  });
  const { manifest, files } = await run({ site: { pages: { include: ["/a", "/b"] } } }, {}, failing);
  assert.deepEqual(files, [`${pageKey(fx.baseUrl + "b")}_anon_desktop.png`, "manifest.json", "requests.ndjson"]);
  const [a, b] = okPages(manifest);
  assert.equal(a.unconfirmedReason, "page_error");
  assert.match(a.error ?? "", /画像を書けませんでした: 503 backend/);
  assert.equal(b.unconfirmedReason, undefined);
});

test("画像を書いている途中で締め切りを過ぎたら、残りの画面幅の画像は書かずに timeout にし、残りの URL も timeout にする", { timeout: 60_000 }, async () => {
  const deadline = Date.now() + 20_000;
  // 最初の画像を書き終えたところで、締め切りを過ぎるまで待たせる（GCS が詰まった状態）
  let first = true;
  const stallAfterFirst = (inner: Sink): Sink => ({
    put: async (name, data, type) => {
      await inner.put(name, data, type);
      if (name.endsWith(".png") && first) {
        first = false;
        await new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now() + 10)));
      }
    },
  });
  const { manifest, files, events } = await run({ site: { pages: { include: ["/a", "/b"] }, viewports: ["desktop", "mobile"] } }, { deadline }, stallAfterFirst);
  assert.deepEqual(events.filter((e) => e.event === "task_deadline").map((e) => e.fields), [{ timedOutUrls: 2 }]);
  const pages = okPages(manifest);
  assert.deepEqual(pages.map((p) => [new URL(p.url).pathname, p.viewport, p.unconfirmedReason]), [
    ["/a", "desktop", undefined], ["/a", "mobile", "timeout"], ["/b", "desktop", "timeout"], ["/b", "mobile", "timeout"],
  ]);
  assert.deepEqual(files, [`${pageKey(fx.baseUrl + "a")}_anon_desktop.png`, "manifest.json", "requests.ndjson"]);
});

test("締め切りまでの残りが書き込み 1 回の最長の時間より短ければ、画像を書き始めずに timeout にする", { timeout: 60_000 }, async () => {
  const { manifest, files, events } = await run({ site: { pages: { include: ["/a", "/b"] } } }, { deadline: Date.now() + 30_000, writeLimitMs: 60_000 });
  assert.deepEqual(okPages(manifest).map((p) => [new URL(p.url).pathname, p.unconfirmedReason]), [["/a", "timeout"], ["/b", "timeout"]]);
  assert.deepEqual(files, ["manifest.json", "requests.ndjson"]);
  assert.deepEqual(events.filter((e) => e.event === "task_deadline").map((e) => e.fields), [{ timedOutUrls: 2 }], "/a（画像を書かなかった）と /b");
});

test("締め切りが近くても、撮れた書き込みの要らない結果（404 など）は timeout にせずに残し、その後の URL は撮らずに timeout にする", { timeout: 60_000 }, async () => {
  const { manifest, events } = await run({ site: { pages: { include: ["/missing", "/forbidden"] }, viewports: ["desktop", "mobile"] } }, { deadline: Date.now() + 30_000, writeLimitMs: 60_000 });
  // 撮れた URL の結果は残し、その後の URL は画像を書けないので撮らずに timeout にする
  assert.deepEqual(okPages(manifest).map((p) => [new URL(p.url).pathname, p.viewport, p.unconfirmedReason]), [
    ["/missing", "desktop", "http_4xx"], ["/missing", "mobile", "http_4xx"], ["/forbidden", "desktop", "timeout"], ["/forbidden", "mobile", "timeout"],
  ]);
  assert.deepEqual(events.filter((e) => e.event === "task_deadline").map((e) => e.fields), [{ timedOutUrls: 1 }]);
});

test("最後の URL で書き込みの期限を過ぎたら、その画面幅から後の画像を書かずに timeout にし、件数をログに出す", { timeout: 60_000 }, async () => {
  const deadline = Date.now() + 20_000;
  let first = true;
  const stallAfterFirst = (inner: Sink): Sink => ({
    put: async (name, data, type) => {
      await inner.put(name, data, type);
      if (name.endsWith(".png") && first) {
        first = false;
        await new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now() + 10)));
      }
    },
  });
  const { manifest, events } = await run({ site: { pages: { include: ["/a"] }, viewports: ["desktop", "mobile"] } }, { deadline }, stallAfterFirst);
  assert.deepEqual(okPages(manifest).map((p) => [p.viewport, p.unconfirmedReason]), [["desktop", undefined], ["mobile", "timeout"]]);
  assert.deepEqual(events.filter((e) => e.event === "task_deadline").map((e) => e.fields), [{ timedOutUrls: 1 }]);
});

// ---- リリース前チェックの版の確認（spec §5.1） ----

const releaseRun = (kind: "release-before" | "release-after" | "update-before", env: Record<string, unknown> = {}, include = ["/a"]): Overrides => ({
  config: {
    env: "stg", kind, ...(kind === "release-after" ? { releaseId: P, stgVersionBefore: Q } : {}),
    site: { id: "t", slot: "s01", name: "t", kind: "app", dataClass: "public", environments: { stg: { baseUrl: fx.baseUrl, versionUrl: "/v", ...env } }, pages: { include }, viewports: ["desktop"] },
  },
});
const fastWait = { versionWait: { intervalMs: 10, holdMs: 500, timeoutMs: 5_000 } };
const versionCase = (of: (n: number) => { status: number; body: string }, headers: Record<string, string | undefined> = {}) => {
  versionOf = of;
  versionReads.length = 0;
  versionHeaders = headers;
};

test("「前」は撮影を始めたときに versionUrl の版を読み（前後の空白は除く）、閉じる直前も同じなら stgVersionBefore 付きの ok で書く", async () => {
  versionCase(() => ({ status: 200, body: ` ${P}\n` }));
  const { result, manifest, files } = await run(releaseRun("release-before"));
  assert.deepEqual(result, Result.succeed("ok"));
  assert.ok(manifest?.status === "ok");
  assert.equal(manifest.stgVersionBefore, P);
  assert.deepEqual(manifest.pages.map((p) => p.unconfirmedReason), [undefined]);
  assert.ok(files.some((f) => f.endsWith(".png")));
  assert.equal(versionReads.length, 2, "撮影の前と閉じる直前の 2 回");
});

test("「前」で版が読めなければ（40 桁でない・5xx・3xx）、撮らずに bad_version の prereject だけを書き、リダイレクトは追わない", async (t) => {
  const cases: [string, (n: number) => { status: number; body: string }, Record<string, unknown>][] = [
    ["短い SHA", () => ({ status: 200, body: "abc1234" }), {}],
    ["HTML のエラーページ", () => ({ status: 200, body: "<html>error</html>" }), {}],
    ["5xx", () => ({ status: 503, body: P }), {}],
    ["別の origin への 3xx", () => ({ status: 200, body: P }), { versionUrl: "/v-away" }],
  ];
  for (const [name, of, env] of cases) {
    await t.test(name, async () => {
      versionCase(of);
      const before = fx.hits.length;
      const { result, manifest, files } = await run(releaseRun("release-before", env));
      assert.deepEqual(result, Result.succeed("prereject"));
      assert.deepEqual(manifest, { runId: "daily-20260101-1", shardId: "t_stg", imageDigest: DIGEST, status: "prereject", error: "bad_version" });
      assert.deepEqual(files, ["manifest.json"]);
      assert.ok(!fx.hits.slice(before).some((h) => h.path === "/a" || h.path === "/v-target"), "ページを撮らず、転送先も取らない");
    });
  }
});

test("「後」は入力した版が続けて返るまで待ち、違う版を挟むと数え直してから撮る", async () => {
  versionCase((n) => ({ status: 200, body: n === 8 ? Q : P }));
  const { result, manifest } = await run(releaseRun("release-after"), fastWait);
  assert.deepEqual(result, Result.succeed("ok"));
  assert.ok(manifest?.status === "ok");
  assert.equal(manifest.stgVersionBefore, undefined, "「後」は持たない");
  const restart = versionReads[8]!.at;
  const go = versionReads.at(-2)!.at;
  // サーバーが受けた時刻は、撮影ジョブが読み始めた時刻より通信の分だけ遅れるので、その分を見込む
  assert.ok(go - restart >= 480, `違う版の後の最初の一致から 500ms 続いてから撮る: ${go - restart}`);
  assert.ok(versionReads.slice(8, -1).length >= 5, "数え直した後も間隔をおいて読み続ける");
  assert.ok(versionReads.slice(8).every((r) => r.body === P));
});

test("「後」は、一致が続く途中で版を読めない（取得の失敗）と数え直す", async () => {
  versionCase((n) => ({ status: n === 8 ? 503 : 200, body: P }));
  const { result } = await run(releaseRun("release-after"), fastWait);
  assert.deepEqual(result, Result.succeed("ok"));
  const restart = versionReads[8]!.at;
  const go = versionReads.at(-2)!.at;
  assert.ok(go - restart >= 480, `取得の失敗の後の最初の一致から 500ms 続いてから撮る: ${go - restart}`);
});

test("「後」は上限まで入力した版が続かなければ、撮らずに version_mismatch の prereject を書き、最後に読んだ値を残す", async (t) => {
  const cases: [string, (n: number) => { status: number; body: string }, string | undefined][] = [
    ["別の版", () => ({ status: 200, body: Q }), Q],
    ["読めない値は前後の空白を除いて残す", () => ({ status: 200, body: " not-a-sha \n" }), "not-a-sha"],
    ["最後の取得が失敗", () => ({ status: 500, body: "" }), undefined],
    ["一致が続く途中で上限に達したら、その前の一致しなかった値", (n) => ({ status: 200, body: n === 1 ? Q : P }), Q],
  ];
  for (const [name, of, observed] of cases) {
    await t.test(name, async () => {
      versionCase(of);
      const { result, manifest, files } = await run(releaseRun("release-after"), { versionWait: { intervalMs: 10, holdMs: 1_000, timeoutMs: 150 } });
      assert.deepEqual(result, Result.succeed("prereject"));
      assert.deepEqual(manifest, {
        runId: "daily-20260101-1", shardId: "t_stg", imageDigest: DIGEST, status: "prereject", error: "version_mismatch", ...(observed === undefined ? {} : { observedVersion: observed }),
      });
      assert.deepEqual(files, ["manifest.json"]);
    });
  }
});

test("閉じる直前に版が変わっていたら、撮った分のページを持つ version_changed で書き、閉じる直前の値を残す", async (t) => {
  await t.test("「前」", async () => {
    versionCase((n) => ({ status: 200, body: n === 1 ? P : Q }));
    const { result, manifest } = await run(releaseRun("release-before"));
    assert.deepEqual(result, Result.succeed("version_changed"));
    assert.ok(manifest?.status === "version_changed");
    assert.equal(manifest.stgVersionBefore, P);
    assert.equal(manifest.versionAtClose, Q);
    assert.equal(manifest.pages.length, 1);
  });
  await t.test("「後」で閉じる直前の取得が失敗", async () => {
    let failing = false;
    versionCase(() => ({ status: failing ? 500 : 200, body: P }));
    const { manifest } = await run(releaseRun("release-after"), fastWait, (sink) => ({
      put: async (name, data, type) => {
        if (name.endsWith(".png")) failing = true;
        await sink.put(name, data, type);
      },
    }));
    assert.ok(manifest?.status === "version_changed");
    assert.equal(manifest.versionAtClose, undefined);
  });
});

test("versionHeader のある「前」は、本文・API・EventSource の応答の版のヘッダーを確かめ、無いか違えばそのページを version_changed にして画像を書かない", async (t) => {
  const ok = { "/vh": P, "/vh-api": P, "/vh-sse": P, "/vh.png": Q, "/vh.woff": Q };
  const cases: [string, Record<string, string | undefined>, string | undefined][] = [
    ["全て正しい版（画像・フォントと、ヘッダーの無い 401 は見ない）", ok, undefined],
    ["同じヘッダーが 2 つ付いて同じ版", { ...ok, "/vh-api": `${P}, ${P}` }, undefined],
    ["API のヘッダーが無い", { ...ok, "/vh-api": undefined }, "version_changed"],
    ["EventSource の版が違う", { ...ok, "/vh-sse": Q }, "version_changed"],
    ["本文の版が違う", { ...ok, "/vh": Q }, "version_changed"],
  ];
  for (const [name, headers, reason] of cases) {
    await t.test(name, async () => {
      versionCase(() => ({ status: 200, body: P }), headers);
      const before = fx.hits.length;
      const { manifest, files } = await run(releaseRun("release-before", { versionHeader: "X-V" }, ["/vh"]));
      const fetched = new Set(fx.hits.slice(before).map((h) => h.path));
      for (const path of ["/vh-api", "/vh-sse", "/vh.png", "/vh.woff", "/vh-401"]) assert.ok(fetched.has(path), `${path} を読み込んだ`);
      assert.ok(manifest?.status === "ok");
      assert.deepEqual(manifest.pages.map((p) => p.unconfirmedReason), [reason]);
      assert.equal(files.some((f) => f.endsWith(".png")), reason === undefined);
    });
  }
});

test("版の違う応答を受けたページは、撮らなかったページ（4xx）でも全ての試行が失敗したページ（5xx）でも version_changed にする", async () => {
  versionCase(() => ({ status: 200, body: P }), { "/vh.js": Q });
  const { manifest } = await run(releaseRun("release-before", { versionHeader: "X-V" }, ["/vh-404", "/vh-500"]));
  assert.ok(manifest?.status === "ok");
  assert.deepEqual(manifest.pages.map((p) => [new URL(p.url).pathname, p.unconfirmedReason]), [["/vh-404", "version_changed"], ["/vh-500", "version_changed"]]);
});

test("versionHeader のある「後」は、入力したリリース ID と版のヘッダーを比べる", async (t) => {
  for (const [name, version, reason] of [["リリース ID と同じ", P, undefined], ["「前」の版のまま", Q, "version_changed"]] as const) {
    await t.test(name, async () => {
      versionCase(() => ({ status: 200, body: P }), { "/vh": version, "/vh-api": version, "/vh-sse": version });
      const { manifest } = await run(releaseRun("release-after", { versionHeader: "X-V" }, ["/vh"]), fastWait);
      assert.ok(manifest?.status === "ok");
      assert.deepEqual(manifest.pages.map((p) => p.unconfirmedReason), [reason]);
    });
  }
});

test("更新前後チェックは、versionUrl・versionHeader のある環境でも版を確かめずに撮る（#70）", async () => {
  versionCase(() => ({ status: 200, body: Q }), { "/vh": Q });
  const { result, manifest } = await run(releaseRun("update-before", { versionHeader: "X-V" }, ["/vh"]));
  assert.deepEqual(result, Result.succeed("ok"));
  assert.ok(manifest?.status === "ok");
  assert.deepEqual(manifest.pages.map((p) => p.unconfirmedReason), [undefined]);
  assert.equal(manifest.stgVersionBefore, undefined);
  assert.equal(versionReads.length, 0);
});

test("固定の IP から出すサイトは、baseUrl につながるのを待ってから最初の要求を送り、つながらなくても記録して撮影に進む", async () => {
  const order: string[] = [];
  const { result, events } = await run(
    { site: { kind: "wordpress", pages: { sitemap: "/sitemap.xml" } } },
    {
      egressWait: async (url) => { order.push(`wait ${url}`); return false; },
      fetcher: async (url, init) => { order.push(`fetch ${url}`); return fetch(url, init); },
    },
  );
  assert.deepEqual(result, Result.succeed("ok"));
  assert.deepEqual(order.slice(0, 2), [`wait ${fx.baseUrl}`, `fetch ${fx.baseUrl}sitemap.xml`]);
  assert.deepEqual(events.filter((e) => e.event === "egress_wait_timeout").map((e) => e.fields), [{ severity: "WARNING", target: "site" }]);
});

test("固定の IP から出すサイトは、Basic 認証の情報を読む前に待つ", async () => {
  const order: string[] = [];
  await run(
    { env: { basicAuthSecret: "vg-s01-prod-basic" } },
    {
      egressWait: async () => { order.push("wait"); return true; },
      secrets: { read: async (name) => { order.push("secret"); return Result.fail({ kind: "unreadable", name }); } },
    },
  );
  assert.deepEqual(order, ["wait", "secret"]);
});

test("固定の IP から出す枠は、許した origin でなければ、待ちもサイトへの要求もせず、何も書かずに失敗する", async () => {
  const touched: string[] = [];
  const spy: Partial<CaptureJobArgs> = {
    egressWait: async () => { touched.push("wait"); return true; },
    fetcher: async (url, init) => { touched.push("fetch"); return fetch(url, init); },
    secrets: { read: async (name) => { touched.push("secret"); return Result.fail({ kind: "unreadable", name }); } },
  };
  const site = { kind: "wordpress" as const, pages: { sitemap: "/sitemap.xml" } };
  for (const egressOrigins of [["https://www.example.com"], [""]]) {
    const { result, files } = await run({ site, env: { basicAuthSecret: "vg-s01-prod-basic" } }, { ...spy, egressOrigins });
    assert.ok(Result.isFailure(result) && result.error.kind === "egress_origin_mismatch", egressOrigins.join());
    assert.deepEqual([files, touched], [[], []]);
  }
  const allowed = await run({ site }, { ...spy, egressOrigins: ["https://www.example.com", new URL(fx.baseUrl).origin] });
  assert.deepEqual(allowed.result, Result.succeed("ok"));
});
