import assert from "node:assert/strict";
import { test } from "node:test";
import type { Blocked } from "../src/browser.ts";
import type { FailedResource } from "@vg/shared/manifest";
import { countsAsFailed, healthIssues } from "../src/shoot.ts";

const BASE = "https://www.example.com/";
const API = "https://api.example.com";
const site = {
  baseUrl: BASE,
  apiOrigins: [API, { origin: "https://v.example.com", versionHeader: "X-V" }],
  expectedErrors: [
    { path: "/api/notifications", status: 404 },
    { origin: API, method: "GET" as const, path: "/me", status: 401 },
  ],
};
const http = (url: string, resourceType: string, status: number, method = "GET"): FailedResource => ({ cause: "http_status", method, url, resourceType, status });
const failed = (url: string, resourceType: string, errorText = "net::ERR_CONNECTION_REFUSED"): FailedResource => ({ cause: "request_failed", method: "GET", url, resourceType, errorText });
const issuesOf = (failedList: FailedResource[], blocked: Blocked[] = []) => healthIssues({ failed: failedList, blocked }, site);

test("止めた書き込み・WebSocket・内部の宛先・別のサイトへの移動は原因になり、解析タグ・block で止めたものはならない", () => {
  const blocked: Blocked[] = [
    { url: `${BASE}form`, method: "POST", kind: "write" },
    { url: "wss://www.example.com/ws", method: "WEBSOCKET", kind: "websocket" },
    { url: "https://www.google-analytics.com/g/collect", method: "POST", kind: "tracker" },
    { url: "http://169.254.169.254/computeMetadata/v1/", method: "GET", kind: "internal" },
    { url: "https://other.example.net/", method: "GET", kind: "navigation" },
  ];
  assert.deepEqual(issuesOf([], blocked), [
    { cause: "blocked", reason: "write", method: "POST", url: `${BASE}form` },
    { cause: "blocked", reason: "websocket", method: "WEBSOCKET", url: "wss://www.example.com/ws" },
    { cause: "blocked", reason: "internal", method: "GET", url: "http://169.254.169.254/computeMetadata/v1/" },
    { cause: "blocked", reason: "navigation", method: "GET", url: "https://other.example.net/" },
  ]);
});

test("画像・CSS・スクリプトの 4xx/5xx は、どの origin でも原因になる", () => {
  const list = [http("https://cdn.example.net/a.png", "image", 404), http("https://cdn.example.net/a.css", "stylesheet", 500), http("https://cdn.example.net/a.js", "script", 403)];
  assert.deepEqual(issuesOf(list), list);
});

test("フォントや別の origin の fetch の 4xx/5xx は原因にならない", () => {
  assert.deepEqual(issuesOf([http("https://cdn.example.net/a.woff2", "font", 404), http("https://other.example.net/api", "fetch", 500)]), []);
});

test("baseUrl と apiOrigins の origin の fetch・XHR の 4xx/5xx と失敗は原因になる", () => {
  const list = [
    http(`${BASE}api/list`, "fetch", 500),
    http(`${API}/orders`, "xhr", 502, "POST"),
    http("https://v.example.com/x", "fetch", 400),
    failed(`${API}/orders`, "fetch"),
  ];
  assert.deepEqual(issuesOf(list), list);
});

test("expectedErrors の origin（省略時は baseUrl の origin）・メソッド・パス・ステータスが全て合う応答だけを除く", () => {
  const list = [
    http(`${BASE}api/notifications`, "fetch", 404),
    http(`${BASE}api/notifications?page=2`, "fetch", 404),
    http(`${API}/me`, "fetch", 401),
    http(`${BASE}api/notifications`, "fetch", 500),
    http(`${API}/api/notifications`, "fetch", 404),
    http(`${API}/me`, "fetch", 401, "POST"),
  ];
  assert.deepEqual(issuesOf(list), list.slice(3));
});

test("読み込めなかった画像・CSS は原因になり、スクリプト・フォントの失敗はならない", () => {
  const list = [failed("https://cdn.example.net/a.png", "image"), failed("https://cdn.example.net/a.css", "stylesheet"), failed("https://cdn.example.net/a.js", "script"), failed("https://cdn.example.net/a.woff2", "font")];
  assert.deepEqual(issuesOf(list), list.slice(0, 2));
});

test("別の origin の fetch の失敗と、読めない URL は原因にならず、失敗には expectedErrors を当てない", () => {
  assert.deepEqual(issuesOf([failed("https://other.example.net/api", "fetch"), http("not a url", "fetch", 500)]), []);
  const notFoundFailed = failed(`${BASE}api/notifications`, "fetch");
  assert.deepEqual(issuesOf([notFoundFailed]), [notFoundFailed]);
});

test("apiOrigins と expectedErrors を省略すると、baseUrl の origin だけを見て、何も除かない", () => {
  const list = [http(`${BASE}api`, "fetch", 404), http(`${API}/orders`, "fetch", 500)];
  assert.deepEqual(healthIssues({ failed: list, blocked: [] }, { baseUrl: BASE }), list.slice(0, 1));
});

test("requestfailed を読み込めなかったに数えるか", async (t) => {
  const base = { errorText: "net::ERR_ABORTED", resourceType: "fetch", abortedByUs: false, responded: false, startedBeforeNavigation: false };
  const cases: [string, Partial<typeof base>, boolean][] = [
    ["アプリ自身が打ち切った fetch", {}, true],
    ["自分で止めたもの", { abortedByUs: true, errorText: "net::ERR_BLOCKED_BY_CLIENT" }, false],
    ["画像の打ち切り", { resourceType: "image" }, false],
    ["動画の打ち切り", { resourceType: "media" }, false],
    ["前の遷移で始まった fetch の打ち切り", { startedBeforeNavigation: true }, false],
    ["前の遷移で始まった CSS の打ち切り", { resourceType: "stylesheet", startedBeforeNavigation: true }, false],
    ["応答を受けた後の打ち切り", { responded: true }, false],
    ["前の遷移で始まった接続の失敗", { errorText: "net::ERR_CONNECTION_REFUSED", startedBeforeNavigation: true }, true],
    ["画像の名前解決の失敗", { errorText: "net::ERR_NAME_NOT_RESOLVED", resourceType: "image" }, true],
  ];
  for (const [name, diff, want] of cases) await t.test(name, () => assert.equal(countsAsFailed({ ...base, ...diff }), want));
});

test("expectedErrors に日本語のパスを書いても、要求の %xx の形にそろえて比べて除く", () => {
  const s = { baseUrl: BASE, expectedErrors: [{ path: "/お知らせ", status: 404 }] };
  assert.deepEqual(healthIssues({ failed: [http(`${BASE}%E3%81%8A%E7%9F%A5%E3%82%89%E3%81%9B`, "fetch", 404)], blocked: [] }, s), []);
});
