import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { launch, newContext, type RequestLogEntry } from "../src/browser.ts";
import { startFixture } from "./fixture/server.ts";
import { testSite, type TestSiteInput } from "./site.ts";

type Received = { method: string; path: string; body: string };
const received: Received[] = [];
const record = (req: IncomingMessage, res: ServerResponse) => {
  let body = "";
  req.on("data", (c: Buffer) => { body += c.toString("utf8"); });
  req.on("end", () => {
    received.push({ method: req.method ?? "", path: (req.url ?? "").split("?")[0], body });
    res.writeHead(200, { "content-type": "application/json", "set-cookie": "sid=secret-cookie; Path=/" });
    res.end("{}");
  });
};
const PAGES = {
  "/": (_q: IncomingMessage, r: ServerResponse) => { r.writeHead(200, { "content-type": "text/html" }); r.end("<h1>top</h1>"); },
  "/graphql": record,
  "/ajax": record,
  "/session": record,
  "/wp-json/analytics/hit": record,
  "/api": record,
};

let fx: Awaited<ReturnType<typeof startFixture>>;
let browser: Browser;
before(async () => { fx = await startFixture(PAGES); browser = await launch(); });
after(async () => { await browser?.close(); await fx?.close(); });

const site = (extra: Partial<TestSiteInput> = {}) => testSite({
  id: "t", name: "t", kind: "app", baseUrl: fx.baseUrl, pages: { include: ["/"] },
  allowPost: [{ path: "/graphql", graphql: { operations: ["Search"] } }, { path: "/ajax", form: { field: "action", values: ["search"] } }],
  block: { paths: ["/wp-json/analytics/"] },
  ...extra,
});

/** トップを開き、ページの中で send を実行して、その間にサーバーが受けた要求と通信の一覧を返す。 */
async function during(send: string, opts: { login?: string; extra?: Partial<TestSiteInput> } = {}) {
  const entries: RequestLogEntry[] = [];
  const { context, log, gate } = await newContext(browser, site(opts.extra), "desktop", { onRequest: (e) => entries.push(e) });
  if (opts.login) gate.openLogin(opts.login);
  const from = received.length;
  try {
    const page = await context.newPage();
    await page.goto(fx.baseUrl);
    await page.evaluate(`(async () => { ${send} })()`);
    return { got: received.slice(from), entries, blocked: log.blocked, gate, page };
  } finally {
    await context.close();
  }
}
const post = (path: string, type: string, body: string, headers = "{}") =>
  `await fetch(${JSON.stringify(path)}, { method: "POST", headers: { "content-type": ${JSON.stringify(type)}, ...${headers} }, body: ${JSON.stringify(body)} }).catch(() => {});`;

test("同じ /graphql への POST のうち、許可した operation の query だけがサーバーに届く", async () => {
  const send = [
    { operationName: "Search", query: "query Search { a }" },
    { operationName: "Delete", query: "query Delete { a }" },
    { operationName: "Search", query: "mutation Search { a }" },
  ].map((b) => post("/graphql", "application/json", JSON.stringify(b))).join("\n");
  const { got, entries } = await during(send);
  assert.deepEqual(got.map((g) => JSON.parse(g.body).query), ["query Search { a }"]);
  assert.deepEqual(entries.filter((e) => e.method === "POST").map((e) => [e.decision, e.reason, e.matchedBy]), [
    ["allowed", "allow_post", "Search"], ["blocked", "write", undefined], ["blocked", "write", undefined],
  ]);
});

test("フォームは許可した値の 1 回だけが届き、同じフィールドの重複や読み替えで同じ名前になるキーは届かない", async () => {
  const bodies = ["action=search", "action=delete", "action=search&action=delete", "action=search&%20action=delete", "action=search&action[]=delete", "action=search&_method=DELETE"];
  const send = [...bodies.map((b) => post("/ajax", "application/x-www-form-urlencoded", b)), post("/ajax?action=delete", "application/x-www-form-urlencoded", "action=search")].join("\n");
  const { got } = await during(send);
  assert.deepEqual(got.map((g) => g.body), ["action=search"]);
});

test("ログインの送信先への POST は、フラグを開いている間だけ届く", async () => {
  const send = post("/session", "application/x-www-form-urlencoded", "user=a&password=p");
  assert.equal((await during(send)).got.length, 0, "閉じているときは止まる");
  const opened = await during(send, { login: "/session?next=/" });
  assert.equal(opened.got.length, 1);
  assert.deepEqual(opened.entries.find((e) => e.method === "POST"), { method: "POST", url: `${fx.baseUrl}session`, decision: "allowed", reason: "login" });
});

test("ログインの送信先は、閉じた後の POST を止める", async () => {
  const entries: RequestLogEntry[] = [];
  const { context, gate } = await newContext(browser, site(), "desktop", { onRequest: (e) => entries.push(e) });
  const from = received.length;
  try {
    const page = await context.newPage();
    await page.goto(fx.baseUrl);
    gate.openLogin("/session");
    await page.evaluate(`(async () => { ${post("/session", "text/plain", "login")} })()`);
    gate.closeLogin();
    await page.evaluate(`(async () => { ${post("/session", "text/plain", "logout")} })()`);
  } finally {
    await context.close();
  }
  assert.deepEqual(received.slice(from).map((g) => g.body), ["login"]);
});

test("ログインの送信先に baseUrl と別の origin を渡すと例外にする", async () => {
  const { context, gate } = await newContext(browser, site(), "desktop");
  try {
    assert.throws(() => gate.openLogin("http://127.0.0.1:1/session"), /別の origin/);
  } finally {
    await context.close();
  }
});

test("block に当たる POST と GET は届かず、write ではなく tracker として止める", async () => {
  const send = `${post("/wp-json/analytics/hit", "text/plain", "x")}\nawait fetch("/wp-json/analytics/hit").catch(() => {});`;
  const { got, blocked } = await during(send);
  assert.equal(got.length, 0);
  assert.deepEqual(blocked.map((b) => [b.method, b.kind]), [["POST", "tracker"], ["GET", "tracker"]]);
});

test("通信の一覧は決めた項目だけを持ち、クエリ・本文・Cookie・Authorization を含まない", async () => {
  const send = `await fetch("/api?token=secret-query", { headers: { authorization: "Bearer secret-auth" } });
${post("/api?token=secret-query", "application/json", '{"password":"secret-body"}', '{ authorization: "Bearer secret-auth" }')}
try { new WebSocket("ws://" + location.host + "/ws?token=secret-query"); } catch (e) {}
await new Promise((r) => setTimeout(r, 300));`;
  const { entries } = await during(send);
  const text = JSON.stringify(entries);
  for (const secret of ["secret-query", "secret-body", "secret-auth", "secret-cookie"]) assert.ok(!text.includes(secret), secret);
  for (const e of entries) assert.ok(Object.keys(e).every((k) => ["method", "url", "decision", "reason", "matchedBy"].includes(k)), JSON.stringify(e));
  assert.ok(entries.some((e) => e.method === "GET" && e.url === `${fx.baseUrl}api` && e.decision === "allowed"));
  assert.ok(entries.some((e) => e.method === "POST" && e.reason === "write"));
  assert.ok(entries.some((e) => e.method === "WEBSOCKET" && e.reason === "websocket"));
});
