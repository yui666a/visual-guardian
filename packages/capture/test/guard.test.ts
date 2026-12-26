import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { after, before, test } from "node:test";
import { chromium, type Browser } from "playwright";
import { LAUNCH_ARGS, launch, newContext, type RequestLogEntry, type ShootSite } from "../src/browser.ts";
import { healthIssues, shootPage } from "../src/shoot.ts";
import { startFixture } from "./fixture/server.ts";
import { testSite, type TestSiteInput } from "./site.ts";

type Received = { method: string; path: string; body: string; cookie?: string };
const received: Received[] = [];
const record = (req: IncomingMessage, res: ServerResponse) => {
  let body = "";
  req.on("data", (c: Buffer) => { body += c.toString("utf8"); });
  req.on("end", () => {
    received.push({ method: req.method ?? "", path: (req.url ?? "").split("?")[0], body, ...(req.headers.cookie === undefined ? {} : { cookie: req.headers.cookie }) });
    res.writeHead(200, { "content-type": "application/json", "set-cookie": "sid=secret-cookie; Path=/" });
    res.end("{}");
  });
};
const PAGES = {
  "/": (_q: IncomingMessage, r: ServerResponse) => { r.writeHead(200, { "content-type": "text/html" }); r.end("<h1>top</h1>"); },
  "/graphql": record,
  "/ajax": record,
  "/session": record,
  "/sink": record,
  // 許した POST に、同じ本文を別のパスへ送り直させる転送を返す
  "/r307": (q: IncomingMessage, r: ServerResponse) => { q.resume(); r.writeHead(307, { location: "/sink" }); r.end(); },
  "/r308": (q: IncomingMessage, r: ServerResponse) => { q.resume(); r.writeHead(308, { location: "/sink" }); r.end(); },
  // ログインの送信先の典型（302 でセッションの Cookie を置き、トップへ戻す）
  "/login302": (q: IncomingMessage, r: ServerResponse) => {
    q.resume();
    r.writeHead(302, { location: "/whoami", "set-cookie": "sid=login-session; Path=/; HttpOnly" });
    r.end();
  },
  "/whoami": record,
  "/set-session": (_q: IncomingMessage, r: ServerResponse) => { r.writeHead(200, { "content-type": "text/html", "set-cookie": "sess=http-only; Path=/; HttpOnly" }); r.end("<p>set</p>"); },
  // 応答の前に接続を切る
  "/reset": (q: IncomingMessage) => { q.socket.destroy(); },
  "/wp-json/analytics/hit": record,
  "/api": record,
  // 別の origin から呼ばれたときも、CORS で止まらずに 500 として届くようにする
  "/api500": (_q: IncomingMessage, r: ServerResponse) => { r.writeHead(500, { "access-control-allow-origin": "*" }); r.end(); },
  "/expected": (_q: IncomingMessage, r: ServerResponse) => { r.writeHead(404); r.end(); },
  // 応答しない。打ち切られるまで開いたままにする
  "/hang": () => {},
  "/health.html": (_q: IncomingMessage, r: ServerResponse) => html(r, `<h1>health</h1><script>
    fetch("/api500"); fetch("/expected");
    fetch("/wp-json/analytics/hit", { method: "POST", body: "x" }).catch(() => {}); fetch("/wp-json/analytics/hit").catch(() => {});
  </script>`),
  // 開くたびに色を変えて開き直させ、そのたびに応答しない fetch を残す
  "/reopen.html": (_q: IncomingMessage, r: ServerResponse, n: number) => html(r, `<div style="width:300px;height:300px;background:${["#f00", "#00f", "#0a0", "#000"][n % 4]}"></div>
    <script>fetch("/hang").catch(() => {})</script>`),
  // 2 回目からは文書の応答を遅らせる。その間も前の文書が短い間隔でポーリングを送り続ける。
  // ポーリングの応答も遅らせ、遷移のときに必ず読み込み中のものが残るようにする（応答しないままにすると、1 つのホストへの接続の上限を埋めて遷移が進まない）
  "/poll.html": (_q: IncomingMessage, r: ServerResponse, n: number) => setTimeout(() => html(r, `<div style="width:300px;height:300px;background:${["#f00", "#00f", "#0a0", "#000"][n % 4]}"></div>
    <script>setInterval(() => fetch("/slow-api").catch(() => {}), 50)</script>`), n === 1 ? 0 : 500),
  "/slow-api": (_q: IncomingMessage, r: ServerResponse) => setTimeout(() => { r.writeHead(200, { "content-type": "application/json" }); r.end("{}"); }, 300),
  "/cross.html": (_q: IncomingMessage, r: ServerResponse) => html(r, `<h1>cross</h1><script>fetch(location.href.replace("localhost", "127.0.0.1").replace("/cross.html", "/api500")).catch(() => {})</script>`),
  "/odd.png": (_q: IncomingMessage, r: ServerResponse) => { r.writeHead(999); r.end(); },
  "/e599": (_q: IncomingMessage, r: ServerResponse) => { r.writeHead(599); r.end(); },
  "/e600": (_q: IncomingMessage, r: ServerResponse) => { r.writeHead(600); r.end(); },
  "/odd-status.html": (_q: IncomingMessage, r: ServerResponse) => html(r, `<img src="/odd.png"><script>fetch("/e599"); fetch("/e600")</script>`),
  // 別の origin から埋め込まれ、クエリの to に、許したパスへの POST とログインの送信先への POST を送る
  "/xorigin-post.html": (q: IncomingMessage, r: ServerResponse) => {
    const to = new URL(q.url ?? "/", "http://x").searchParams.get("to") ?? "";
    html(r, `<script>
      Promise.all([
        fetch(${JSON.stringify(to)} + "ajax", { method: "POST", mode: "no-cors", credentials: "omit", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "action=search" }).catch(() => {}),
        fetch(${JSON.stringify(to)} + "session", { method: "POST", mode: "no-cors", body: "user=a&password=p" }).catch(() => {}),
      ]).then(() => parent.postMessage("sent", "*"));
    </script>`);
  },
  // 読み込みの後に、ページの JS がトップレベルを別の origin（127.0.0.1）へ移そうとする
  "/jump.html": (_q: IncomingMessage, r: ServerResponse) => html(r, `<h1>jump</h1><script>
    addEventListener("load", () => { location.href = location.href.replace("localhost", "127.0.0.1").replace("/jump.html", "/jumped"); });
  </script>`),
  "/jumped": (_q: IncomingMessage, r: ServerResponse) => html(r, "<h1>移った先</h1>"),
  // ログインの送信先が 200 の文書を返し、その文書が内部の宛先（クエリの inner のポート）へ要求を送る
  "/login-doc": (q: IncomingMessage, r: ServerResponse) => {
    q.resume();
    const inner = new URL(q.url ?? "/", "http://x").searchParams.get("inner");
    html(r, `<h1>logged in</h1><script>fetch("http://127.0.0.1:${inner}/from-fulfilled").catch(() => {});</script>`);
  },
  // 別の origin（127.0.0.1）から開かれ、自分の大域を親に知らせる
  "/report-globals.html": (_q: IncomingMessage, r: ServerResponse) => html(r, `<script>
    parent.postMessage(["WebTransport", "WebSocketStream", "Worker", "SharedWorker", "IdentityCredential"].map((k) => k + ":" + typeof window[k]).join(" "), "*");
  </script>`),
  "/self-abort.html": (_q: IncomingMessage, r: ServerResponse) => html(r, `<h1>abort</h1><script>
    const c = new AbortController(); fetch("/hang", { signal: c.signal }).catch(() => {}); setTimeout(() => c.abort(), 100);
  </script>`),
};
function html(r: ServerResponse, body: string) {
  r.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  r.end(`<!doctype html><html><body style="margin:0">${body}</body></html>`);
}

let fx: Awaited<ReturnType<typeof startFixture>>;
let browser: Browser;
before(async () => { fx = await startFixture(PAGES); browser = await launch(); });
after(async () => { await browser?.close(); await fx?.close(); });

const site = (extra: Partial<TestSiteInput> = {}) => testSite({
  id: "t", name: "t", kind: "app", baseUrl: fx.baseUrl, pages: { include: ["/"] },
  allowPost: [
    { path: "/graphql", graphql: { operations: ["Search"] } }, { path: "/ajax", form: { field: "action", values: ["search"] } },
    { path: "/r307", form: { field: "action", values: ["search"] } }, { path: "/r308", form: { field: "action", values: ["search"] } },
    { path: "/reset", form: { field: "action", values: ["search"] } },
  ],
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
  const { got, entries } = await during(send);
  assert.deepEqual(got.map((g) => g.body), ["action=search"]);
  assert.deepEqual(entries.filter((e) => e.decision === "allowed" && e.method === "POST").map((e) => [e.reason, e.matchedBy]), [["allow_post", "search"]]);
});

test("ページの JS が同じ名前の Cookie を置いてから送ったフォームは届かない", async () => {
  const { got } = await during(`document.cookie = "action=delete; path=/";\n${post("/ajax", "application/x-www-form-urlencoded", "action=search")}`);
  assert.deepEqual(got, []);
});

test("名前の空の Cookie（値だけで送られ、PHP が名前として読む）で同じ名前を置いたフォームも届かない", async () => {
  const { got } = await during(`document.cookie = "action; path=/";\n${post("/ajax", "application/x-www-form-urlencoded", "action=search")}`);
  assert.deepEqual(got, []);
});

test("ログインの送信先への POST は、フラグを開いている間だけ届く", async () => {
  const send = post("/session", "application/x-www-form-urlencoded", "user=a&password=p");
  assert.equal((await during(send)).got.length, 0, "閉じているときは止まる");
  const opened = await during(send, { login: "/session?next=/" });
  assert.equal(opened.got.length, 1);
  assert.deepEqual(opened.entries.find((e) => e.method === "POST"), { method: "POST", url: `${fx.baseUrl}session`, decision: "allowed", reason: "login" });
});

test("許した POST とログインの送信に 307・308 が返ると、転送先に本文を送らずに止め、止めた書き込みとして記録する", async () => {
  const form = (path: string) => post(path, "application/x-www-form-urlencoded", "action=search");
  const { got, entries, blocked } = await during(`${form("/r307")}\n${form("/r308")}`);
  assert.deepEqual(got.map((g) => g.path), [], "転送先の /sink に届かない");
  assert.deepEqual(entries.filter((e) => e.method === "POST").map((e) => [e.url.replace(fx.baseUrl, "/"), e.decision, e.reason]), [
    ["/r307", "blocked", "redirect"], ["/r308", "blocked", "redirect"],
  ]);
  assert.deepEqual(blocked.map((b) => [new URL(b.url).pathname, b.kind]), [["/r307", "write"], ["/r308", "write"]]);
  const login = await during(post("/r307", "application/x-www-form-urlencoded", "user=a&password=p"), { login: "/r307" });
  assert.deepEqual(login.got, []);
  assert.deepEqual(login.entries.find((e) => e.method === "POST")?.reason, "redirect");
});

test("ログインの送信先が 302 で置いたセッションの Cookie は保存され、転送先を GET で開く", async () => {
  const { got } = await during(`await fetch("/login302", { method: "POST", body: "user=a&password=p" }).catch(() => {});`, { login: "/login302" });
  assert.deepEqual(got.map((g) => [g.method, g.path, g.cookie]), [["GET", "/whoami", "sid=login-session"]]);
});

test("許した POST には、ブラウザが付けた Cookie（HttpOnly のセッションを含む）がそのまま届く", async () => {
  const { got } = await during(`await fetch("/set-session"); document.cookie = "pref=1; path=/";\n${post("/ajax", "application/x-www-form-urlencoded", "action=search")}`);
  assert.deepEqual(got.map((g) => [g.path, g.cookie]), [["/ajax", "sess=http-only; pref=1"]]);
});

test("判定の後にページの JS が同じ名前の Cookie を置いても、その Cookie を付けたフォームはサーバーに届かない", async () => {
  const sends = [0, 1, 5].map((ms) => `{ const p = fetch("/ajax", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "action=search" }).catch(() => {});
setTimeout(() => { document.cookie = "action=delete; path=/"; }, ${ms}); await p; document.cookie = "action=; path=/; max-age=0"; }`).join("\n");
  const { got, entries } = await during(sends);
  assert.ok(got.every((g) => !(g.cookie ?? "").includes("action=delete")), JSON.stringify(got));
  // 止めた要求でも上の確かめは通るので、許したものがサーバーに届いていることも確かめる
  assert.equal(got.length, entries.filter((e) => e.decision === "allowed" && e.reason === "allow_post").length);
});

test("許した POST の送信が接続の失敗で終わると、ページには失敗として返し、処理を落とさない", async () => {
  const { got, entries } = await during(`const r = await fetch("/reset", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "action=search" }).then(() => "ok", () => "failed");
await fetch(r === "failed" ? "/whoami" : "/sink");`);
  assert.deepEqual(got.map((g) => g.path), ["/whoami"], "ページの fetch は失敗で返る");
  assert.deepEqual(entries.filter((e) => e.method === "POST").map((e) => [e.decision, e.reason]), [["allowed", "allow_post"]]);
});

test("別の origin から埋め込まれたフレームが出した POST は、許したパスとログインの送信先でも通さない", async () => {
  const cross = new URL(`/xorigin-post.html?to=${encodeURIComponent(fx.baseUrl)}`, fx.baseUrl.replace("localhost", "127.0.0.1")).href;
  const { got, entries } = await during(`await new Promise((r) => {
    addEventListener("message", r, { once: true });
    const f = document.createElement("iframe"); f.src = ${JSON.stringify(cross)}; document.body.append(f);
  });`, { login: "/session" });
  assert.deepEqual(got, []);
  assert.deepEqual(entries.filter((e) => e.method === "POST").map((e) => [new URL(e.url).pathname, e.decision, e.reason]).sort(), [
    ["/ajax", "blocked", "write"], ["/session", "blocked", "write"],
  ]);
});

test("許可したパスやログインの送信先でも、POST 以外の書き込みと、UTF-8 として読めない本文は届かない", async () => {
  const send = `${["PUT", "DELETE", "PATCH"].map((m) => `await fetch("/ajax", { method: "${m}", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "action=search" }).catch(() => {});
await fetch("/session", { method: "${m}", body: "x" }).catch(() => {});`).join("\n")}
await fetch("/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: new Uint8Array([...new TextEncoder().encode('{"operationName":"Search","query":"query Search { a }","que'), 0xff, ...new TextEncoder().encode('ry":"mutation { a }"}')]) }).catch(() => {});`;
  const { got } = await during(send, { login: "/session" });
  assert.deepEqual(got, []);
});

test("ログインの送信先のゲートは 1 回使い切りで、開いているあいだの 2 回目の POST は、続けて送っても同時に送っても止める", async () => {
  const one = (body: string) => `fetch("/session", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "${body}" }).catch(() => {})`;
  for (const send of [`await ${one("first=1")}; await ${one("second=1")};`, `await Promise.all([${one("first=1")}, ${one("second=1")}]);`]) {
    const { got, entries } = await during(send, { login: "/session" });
    assert.equal(got.length, 1, send);
    assert.deepEqual(entries.filter((e) => e.method === "POST").map((e) => [e.decision, e.reason]).sort(), [["allowed", "login"], ["blocked", "write"]], send);
  }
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
  const send = `${post("/wp-json/analytics/hit", "text/plain", "x")}\nawait fetch("/wp-json/analytics/hit").catch(() => {});
try { new WebSocket("ws://" + location.host + "/wp-json/analytics/ws"); } catch (e) {}
await new Promise((r) => setTimeout(r, 300));`;
  const { got, blocked } = await during(send);
  assert.equal(got.length, 0);
  assert.deepEqual(blocked.map((b) => [b.method, b.kind]), [["POST", "tracker"], ["GET", "tracker"], ["WEBSOCKET", "tracker"]]);
  assert.deepEqual(healthIssues({ failed: [], blocked }, site()), [], "block で止めたものは注意ありにしない");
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

async function shoot(path: string, s: ShootSite) {
  const { context, log } = await newContext(browser, s, "desktop");
  try {
    return await shootPage(context, log, s, "desktop", new URL(path, fx.baseUrl).href);
  } finally {
    await context.close();
  }
}

test("同じ origin の fetch の 500 は、画像が安定していても注意ありの原因になり、expectedErrors に書いた組と block は原因にならない", async () => {
  const s = { ...site(), expectedErrors: [{ path: "/expected", status: 404 }] };
  const shot = await shoot("/health.html", s);
  assert.equal(shot.kind, "ok");
  assert.ok(shot.net);
  assert.deepEqual(healthIssues(shot.net, s).map((i) => `${i.cause} ${new URL(i.url).pathname}`), ["http_status /api500"]);
  assert.ok(!shot.net.failed.some((f) => f.url.includes("/wp-json/")), "block で止めたものは読み込めなかったにも数えない");
  assert.deepEqual(shot.net.blocked.map((b) => [b.method, b.kind]), [["POST", "tracker"], ["GET", "tracker"]]);
});

test("開き直しで打ち切られた前の読み込みの fetch は記録せず、アプリが自分で打ち切った fetch は記録する", async () => {
  const reopened = await shoot("/reopen.html", site());
  assert.equal(reopened.shots, 4, "開き直している");
  assert.deepEqual(reopened.net?.failed, []);
  const aborted = await shoot("/self-abort.html", site());
  assert.deepEqual(aborted.net?.failed.map((f) => [f.cause, new URL(f.url).pathname, f.resourceType]), [["request_failed", "/hang", "fetch"]]);
  assert.equal(healthIssues(aborted.net!, site()).length, 1);
});

test("遷移の応答を待つ間に前の文書が始めたポーリングも、開き直しの打ち切りとして記録しない", async () => {
  const shot = await shoot("/poll.html", site());
  assert.equal(shot.shots, 4, "開き直している");
  assert.deepEqual(shot.net?.failed.filter((f) => f.cause === "request_failed"), []);
});

test("apiOrigins に書いた別の origin の fetch の 500 は注意ありの原因になり、書かなければならない", async () => {
  const other = fx.baseUrl.replace("localhost", "127.0.0.1").replace(/\/$/, "");
  const withApi = { ...site(), apiOrigins: [other] };
  const shot = await shoot("/cross.html", withApi);
  assert.ok(shot.net);
  assert.deepEqual(healthIssues(shot.net, withApi).map((i) => `${i.cause} ${new URL(i.url).origin}`), [`http_status ${other}`]);
  assert.deepEqual(healthIssues(shot.net, site()), []);
});

test("400〜999 のステータスを読み込めなかったに記録し、注意ありの原因にするのは 599 までにする", async () => {
  const shot = await shoot("/odd-status.html", site());
  assert.ok(shot.net);
  const failed = shot.net.failed.map((f) => `${new URL(f.url).pathname} ${f.cause === "http_status" && f.status}`).sort();
  assert.deepEqual(failed, ["/e599 599", "/e600 600", "/odd.png 999"]);
  assert.deepEqual(healthIssues(shot.net, site()).map((i) => new URL(i.url).pathname), ["/e599"]);
});

test("WebTransport・WebSocketStream・Worker・SharedWorker は、ページの本体、作った直後の iframe、JS で作った iframe（about:blank・srcdoc・blob:）のどれからも作れず、window.open はウィンドウを返さない", async () => {
  const { context } = await newContext(browser, site(), "desktop");
  try {
    const page = await context.newPage();
    await page.goto(fx.baseUrl);
    const found = await page.evaluate(async () => {
      const kinds = (w: Window) => ["WebTransport", "WebSocketStream", "Worker", "SharedWorker"].map((k) => `${k}:${typeof (w as unknown as Record<string, unknown>)[k]}`).join(" ");
      const frame = async (setup: (f: HTMLIFrameElement) => void) => {
        const f = document.createElement("iframe");
        setup(f);
        const loaded = new Promise((r) => { f.onload = r; });
        document.body.append(f);
        await loaded;
        return kinds(f.contentWindow!);
      };
      // 初期化スクリプトが間に合う前に読む攻撃を見込み、作った直後に同期で読む
      const syncFrame = document.createElement("iframe");
      document.body.append(syncFrame);
      const popup = window.open("about:blank");
      return {
        secure: isSecureContext,
        top: kinds(window),
        syncIframe: kinds(syncFrame.contentWindow!),
        syncPopup: popup ? kinds(popup) : "null",
        blank: await frame(() => {}),
        srcdoc: await frame((f) => { f.srcdoc = "<p>x</p>"; }),
        blob: await frame((f) => { f.src = URL.createObjectURL(new Blob(["<p>b</p>"], { type: "text/html" })); }),
      };
    });
    assert.equal(found.secure, true, "WebTransport が使える安全な文脈で確かめる");
    const none = "WebTransport:undefined WebSocketStream:undefined Worker:undefined SharedWorker:undefined";
    assert.deepEqual(found, { secure: true, top: none, syncIframe: none, syncPopup: "null", blank: none, srcdoc: none, blob: none });
  } finally {
    await context.close();
  }
});

test("FedCM の IdentityCredential・IdentityProvider は無く、navigator.credentials.get は identity の有無によらず拒否される（作った直後の iframe も）", async () => {
  const { context } = await newContext(browser, site(), "desktop");
  try {
    const page = await context.newPage();
    await page.goto(fx.baseUrl);
    const found = await page.evaluate(async () => {
      const globals = (w: Window) => ["IdentityCredential", "IdentityProvider"].map((k) => `${k}:${k in w}`).join(" ");
      const gets = async (w: Window) => {
        const get = (options: CredentialRequestOptions) => w.navigator.credentials.get(options).then(() => "resolved", (e: unknown) => (e as { name?: string }).name ?? String(e));
        return `identity:${await get({ identity: { providers: [{ configURL: "https://idp.example.com/config.json", clientId: "x" }] } } as CredentialRequestOptions)} password:${await get({ password: true } as CredentialRequestOptions)}`;
      };
      // 初期化スクリプトが間に合う前に読む攻撃を見込み、作った直後に同期で読む
      const f = document.createElement("iframe");
      document.body.append(f);
      const iframeGlobals = globals(f.contentWindow!);
      return { secure: isSecureContext, top: `${globals(window)} ${await gets(window)}`, iframe: `${iframeGlobals} ${await gets(f.contentWindow!)}` };
    });
    const none = "IdentityCredential:false IdentityProvider:false identity:NotAllowedError password:NotAllowedError";
    assert.deepEqual(found, { secure: true, top: none, iframe: none });
  } finally {
    await context.close();
  }
});

test("navigator.credentials の無い安全でない文脈（http の localhost 以外）でも、初期化スクリプトの固定（keepalive の書き込みと Worker）は効く", async () => {
  // 名前の解決をフィクスチャに向け、http の localhost 以外の名前で開く
  const insecure = await chromium.launch({ args: ["--host-resolver-rules=MAP insecure.test 127.0.0.1"] });
  const base = `http://insecure.test:${new URL(fx.baseUrl).port}/`;
  try {
    const { context } = await newContext(insecure, { ...site(), baseUrl: base }, "desktop");
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(base);
    const found = await page.evaluate(async () => ({
      secure: isSecureContext,
      credentials: typeof navigator.credentials,
      fedcm: "IdentityCredential" in window,
      worker: typeof Worker,
      keepalive: await fetch("/session", { method: "POST", body: "x", keepalive: true }).then(() => "sent", (e: unknown) => String(e)),
    }));
    assert.equal(found.secure, false);
    assert.equal(found.credentials, "undefined");
    assert.equal(found.fedcm, false, "安全でない文脈に無い FedCM を、有るように見せない");
    assert.equal(found.worker, "undefined");
    assert.match(found.keepalive, /visual-guardian/);
    assert.deepEqual(errors, [], "初期化スクリプトが例外を投げない");
  } finally {
    await insecure.close();
  }
});

test("route の無いコンテキストでも、起動引数だけで、window.open・target=_blank のリンクとフォーム・rel=opener の javascript: URL からウィンドウができない", async () => {
  const from = fx.hits.length;
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(fx.baseUrl);
    const opened = await page.evaluate(async () => {
      const w = [window.open("/popup-open"), window.open()];
      const click = (href: string, rel: string) => {
        const a = document.createElement("a");
        a.href = href;
        a.target = "_blank";
        a.rel = rel;
        document.body.append(a);
        a.click();
      };
      click("/popup-link", "");
      click("/popup-opener", "opener");
      click("javascript:opener.document.body.append('opener-reached')", "opener");
      const f = document.createElement("form");
      f.action = "/popup-form";
      f.target = "_blank";
      document.body.append(f);
      f.submit();
      await new Promise((r) => setTimeout(r, 500));
      return { open: w.map(String), body: document.body.textContent };
    });
    assert.deepEqual(opened.open, ["null", "null"]);
    assert.ok(!opened.body?.includes("opener-reached"), "javascript: URL のウィンドウのスクリプトが開いた側に届かない");
    assert.equal(context.pages().length, 1);
    assert.deepEqual(fx.hits.slice(from).filter((h) => h.path.startsWith("/popup")), []);
  } finally {
    await context.close();
  }
});

test("読み込みの後にページの JS が別の origin へ移そうとすると、移り先に要求を送らずに止め、そのページを off_origin にする", async () => {
  const from = fx.hits.length;
  const entries: RequestLogEntry[] = [];
  const s = site();
  const { context, log } = await newContext(browser, s, "desktop", { onRequest: (e) => entries.push(e) });
  try {
    const shot = await shootPage(context, log, s, "desktop", new URL("/jump.html", fx.baseUrl).href);
    assert.equal(shot.kind === "unconfirmed" && shot.reason, "off_origin");
    assert.ok(!("image" in shot), "止めた後の画面の画像を出さない");
    assert.match(shot.finalUrl ?? "", /^http:\/\/127\.0\.0\.1:\d+\/jumped$/, "移ろうとした先を残す");
  } finally {
    await context.close();
  }
  assert.deepEqual(fx.hits.slice(from).filter((h) => h.path === "/jumped"), []);
  assert.ok(entries.some((e) => e.decision === "blocked" && e.reason === "navigation" && e.url.endsWith("/jumped")));
});

// 空白の写真そのもので確かめないのは、CPU に余裕のある端末では、引数が無くても展開が間に合って写るため
test("撮影ブラウザは、画像の展開を待たずに空白で描く動作を止めて起動する", async () => {
  const b = await chromium.launch({ args: [...LAUNCH_ARGS, "--enable-automation"] });
  try {
    const cdp = await b.newBrowserCDPSession();
    const { arguments: args } = await cdp.send("Browser.getBrowserCommandLine");
    assert.ok(args.includes("--disable-checker-imaging"));
  } finally {
    await b.close();
  }
});

test("起動引数の --disable-features は、Playwright が既定で無効にする機能の全てと RenderDocument だけを無効にする", async () => {
  // --enable-automation が無いと Browser.getBrowserCommandLine は起動引数を返さない
  const b = await chromium.launch({ args: [...LAUNCH_ARGS, "--enable-automation"] });
  try {
    const cdp = await b.newBrowserCDPSession();
    const { arguments: args } = await cdp.send("Browser.getBrowserCommandLine");
    const features = (arg: string) => new Set(arg.slice("--disable-features=".length).split(","));
    const ours = LAUNCH_ARGS.find((a) => a.startsWith("--disable-features="));
    assert.ok(ours);
    const defaults = args.filter((a) => a.startsWith("--disable-features=") && a !== ours);
    assert.equal(defaults.length, 1, "Playwright の既定の --disable-features が 1 つ別に渡っている");
    assert.deepEqual(features(ours), new Set([...features(defaults[0]), "RenderDocument"]));
  } finally {
    await b.close();
  }
});

test("Local Network Access: 公開のアドレスから読んだ文書と、ログインの送信先が返した文書から、ループバックの別のサーバーへの fetch と iframe（IP の直書きとホスト名）が届かない", async () => {
  const innerHits: string[] = [];
  const inner = createServer((q, r) => { innerHits.push(q.url ?? ""); r.writeHead(200, { "access-control-allow-origin": "*" }); r.end("inner"); });
  await new Promise<void>((ok) => inner.listen(0, "127.0.0.1", ok));
  const innerPort = (inner.address() as { port: number }).port;
  const port = new URL(fx.baseUrl).port;
  // フィクスチャのポートだけを公開のアドレスとして扱わせる。ページは 127.0.0.1 の直書きで開く（安全な文脈になり、LNA の許可を求める側の判定を通る）
  // 撮影ジョブと同じ起動引数に、上書きだけを足す（launch() の引数が LNA を弱める形に変わったら、ここで気づく）
  const lna = await chromium.launch({ args: [...LAUNCH_ARGS, `--ip-address-space-overrides=127.0.0.1:${port}=public`, "--host-resolver-rules=MAP *.test 127.0.0.1"] });
  const base = `http://127.0.0.1:${port}/`;
  const s = { ...site(), baseUrl: base };
  const { context, gate } = await newContext(lna, s, "desktop");
  try {
    const page = await context.newPage();
    await page.goto(base);
    await page.evaluate(async (ip) => {
      const targets = [`http://127.0.0.1:${ip}/fetch-ip`, `http://inner.test:${ip}/fetch-name`];
      await Promise.all(targets.map((t) => fetch(t, { headers: { "Metadata-Flavor": "Google" } }).catch(() => {})));
      for (const t of [`http://127.0.0.1:${ip}/frame-ip`, `http://inner.test:${ip}/frame-name`]) {
        const f = document.createElement("iframe");
        f.src = t;
        document.body.append(f);
      }
      await new Promise((r) => setTimeout(r, 500));
    }, innerPort);
    gate.openLogin("/login-doc");
    await page.evaluate((ip) => {
      const f = document.createElement("form");
      f.method = "post";
      f.action = `/login-doc?inner=${ip}`;
      document.body.append(f);
      f.submit();
    }, innerPort);
    await page.waitForURL("**/login-doc**");
    await page.waitForTimeout(500);
    gate.closeLogin();
    // http の公開サイト（安全でない文脈）から開いた文書も、内部の宛先へ送れない
    const insecureBase = `http://pub.test:${port}/`;
    const insecure = await newContext(lna, { ...site(), baseUrl: insecureBase }, "desktop");
    const insecurePage = await insecure.context.newPage();
    await insecurePage.goto(insecureBase);
    const insecureSecure = await insecurePage.evaluate(async (ip) => {
      await Promise.all([`http://127.0.0.1:${ip}/insecure-ip`, `http://inner.test:${ip}/insecure-name`].map((t) => fetch(t).catch(() => {})));
      const f = document.createElement("iframe");
      f.src = `http://inner.test:${ip}/insecure-frame`;
      document.body.append(f);
      await new Promise((r) => setTimeout(r, 500));
      return isSecureContext;
    }, innerPort);
    assert.equal(insecureSecure, false, "安全でない文脈の経路を確かめている");
  } finally {
    await context.close();
    await lna.close();
    await new Promise<void>((ok) => inner.close(() => ok()));
  }
  assert.deepEqual(innerHits, []);
});

test("ページの JS が WebSocketStream で接続しようとしても、サーバーに接続が届かない", async () => {
  const from = fx.hits.length;
  const { context } = await newContext(browser, site(), "desktop");
  try {
    const page = await context.newPage();
    await page.goto(fx.baseUrl);
    const thrown = await page.evaluate(async () => {
      try {
        const Ctor = (window as unknown as { WebSocketStream: new (url: string) => { opened: Promise<{ writable: WritableStream }> } }).WebSocketStream;
        const s = new Ctor("ws://" + location.host + "/ws-stream");
        const { writable } = await s.opened;
        await writable.getWriter().write("DELETE all");
        return "opened";
      } catch (e) {
        return e instanceof Error ? e.name : String(e);
      }
    });
    assert.equal(thrown, "TypeError", "WebSocketStream が無いので作れない");
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    await context.close();
  }
  assert.deepEqual(fx.hits.slice(from).filter((h) => h.method === "UPGRADE"), []);
});

test("スクリプトを許さない sandbox の iframe と、別の origin の iframe でも、WebTransport・WebSocketStream・Worker・SharedWorker・IdentityCredential は使えない", async () => {
  const { context } = await newContext(browser, site(), "desktop");
  try {
    const page = await context.newPage();
    await page.goto(fx.baseUrl);
    const crossUrl = new URL("/report-globals.html", fx.baseUrl.replace("localhost", "127.0.0.1")).href;
    const found = await page.evaluate(async (cross) => {
      const kinds = (w: Window) => ["WebTransport", "WebSocketStream", "Worker", "SharedWorker", "IdentityCredential"].map((k) => `${k}:${typeof (w as unknown as Record<string, unknown>)[k]}`).join(" ");
      // 親から中の大域を取り出す攻撃を見込み、スクリプトの動かない iframe も作った直後に読む
      const sandboxed = document.createElement("iframe");
      sandboxed.setAttribute("sandbox", "allow-same-origin");
      document.body.append(sandboxed);
      const sandboxSync = kinds(sandboxed.contentWindow!);
      // 読み込んだ後の文書は realm が作り直されるので、sandbox と srcdoc を合わせた iframe も、読み込んだ後に読む
      const sandboxedDoc = document.createElement("iframe");
      sandboxedDoc.setAttribute("sandbox", "allow-same-origin");
      sandboxedDoc.srcdoc = "<p>x</p>";
      const loaded = new Promise((r) => { sandboxedDoc.onload = r; });
      document.body.append(sandboxedDoc);
      await loaded;
      const sandboxSrcdoc = kinds(sandboxedDoc.contentWindow!);
      const fromCross = new Promise<string>((r) => addEventListener("message", (e) => r(String(e.data)), { once: true }));
      const other = document.createElement("iframe");
      other.src = cross;
      document.body.append(other);
      return { sandboxSync, sandboxSrcdoc, cross: await fromCross };
    }, crossUrl);
    const none = "WebTransport:undefined WebSocketStream:undefined Worker:undefined SharedWorker:undefined IdentityCredential:undefined";
    assert.deepEqual(found, { sandboxSync: none, sandboxSrcdoc: none, cross: none });
  } finally {
    await context.close();
  }
});
