import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { recordedUserId } from "@vg/shared/login-records";
import { emulatorTest } from "../../shared/test/emulator.ts";
import { createApp, mattermostLogin, type AppDeps } from "../src/app.ts";
import type { MattermostLoginConfig } from "../src/login-env.ts";
import { challengeOf, SESSION_TTL_MS, signSession, STATE_TTL_MS } from "../src/login-token.ts";
import { deniedPage, expiredFormPage, loggedOutPage, misconfiguredPage, rejectedPage, stalePage, unconfirmedPage } from "../src/login-views.ts";
import { mattermostIdentity } from "../src/mattermost-login.ts";
import { CLIENT_ID, CLIENT_SECRET, fakeMattermost, TEAM_ID, USER_ID } from "./fake-mattermost.ts";

const ORIGIN = "https://vg.example.com";
const HOST = "vg.example.com";
const KEY = "k".repeat(43);
const T0 = Date.UTC(2026, 11, 26, 3, 0, 0);
const SUB = `mattermost:${USER_ID}`;
const PAGE = { "sec-fetch-dest": "document", accept: "text/html" };

/** 呼ばれたら落ちる口。ログインの前に、画面の処理まで届いていないことを確かめる */
const untouched = <T extends object>(name: string): T => new Proxy({} as T, { get: (_, key) => () => { throw new Error(`${name}.${String(key)} が呼ばれた`); } });

async function setup(t: TestContext, over: Readonly<{ recordFails?: boolean; mattermostUrl?: string }> = {}) {
  const mm = await fakeMattermost(t, `${ORIGIN}/auth/callback`);
  const logs: Readonly<Record<string, unknown>>[] = [];
  const clock = { now: T0 };
  const decided: unknown[] = [];
  const warn = (event: string, fields: Readonly<Record<string, unknown>>) => void logs.push({ event, ...fields });
  const config: MattermostLoginConfig = { mattermostUrl: over.mattermostUrl ?? mm.url, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, teamId: TEAM_ID, origin: ORIGIN, sessionKey: KEY };
  const identify = mattermostIdentity(config, { warn, timeoutMs: 1_000, onAllowed: async () => { if (over.recordFails) throw new Error("書けない"); } });
  const deps: AppDeps = {
    data: { ...untouched<AppDeps["data"]>("data"), sites: async () => [], recentRuns: async () => [] },
    blobs: untouched("blobs"), release: untouched("release"), sites: untouched("sites"),
    decide: async (by) => { decided.push(by); throw new Error("記録しない"); }, decideBatch: async (by) => { decided.push(by); return { recorded: 0, stale: 0, items: [] }; },
    launch: async () => { throw new Error("起動しない"); }, executionState: async () => { throw new Error("読まない"); },
    now: () => clock.now, warn, login: { config, identify },
  };
  const app = createApp(deps);
  const events = (name: string) => logs.filter((l) => l["event"] === name);
  return { mm, app, logs, events, clock, decided };
}
type World = Awaited<ReturnType<typeof setup>>;

/** cookie を持つブラウザの 1 つ。タブは同じ cookie を使う */
function browser(w: World) {
  const jar = new Map<string, string>();
  const send = async (path: string, init: Readonly<{ method?: string; headers?: Readonly<Record<string, string>>; body?: string }> = {}) => {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await w.app.request(path, { method: init.method ?? "GET", headers: { host: HOST, ...PAGE, ...(cookie === "" ? {} : { cookie }), ...init.headers }, ...(init.body === undefined ? {} : { body: init.body }) });
    for (const line of res.headers.getSetCookie()) {
      const [, name = "", value = ""] = /^([^=]+)=([^;]*)/.exec(line) ?? [];
      if (/max-age=0/i.test(line)) jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  };
  /** 移動の画面から Mattermost へ行き、戻りの callback のパスを返す */
  const visit = async (moving: Response): Promise<string> => {
    const back = await fetch(movesTo(moving), { redirect: "manual" });
    const url = new URL(back.headers.get("location") ?? assert.fail("戻らなかった"));
    return url.pathname + url.search;
  };
  const login = async (path = "/") => send(await visit(await send(path)));
  return { jar, send, visit, login };
}
/** 失敗の画面の「もう一度ログインする」の行き先 */
const retryHref = async (res: Response) => /<a class="button" href="([^"]*)">もう一度ログインする<\/a>/.exec(await res.text())?.[1];
/** 移動の画面の行き先 */
const movesTo = (res: Response): URL => {
  assert.equal(res.status, 200);
  const to = /^0; url=(.+)$/.exec(res.headers.get("refresh") ?? "")?.[1];
  assert.ok(to, "移動の画面ではない");
  return new URL(to);
};
const isMoving = (res: Response) => res.status === 200 && (res.headers.get("refresh") ?? "").startsWith("0; url=http://127.0.0.1:");
const location = (res: Response) => res.headers.get("location");

describe("ログイン", () => {
  test("ページを開くと Mattermost へ移り、戻ると開こうとしたページへ送り、個人のメールとログアウトを出す", async (t) => {
    const w = await setup(t);
    const b = browser(w);
    const moving = await b.send("/?a=1&b=%E3%81%82");
    const to = movesTo(moving);
    assert.equal(to.origin + to.pathname, `${w.mm.url}/oauth/authorize`);
    assert.deepEqual([...to.searchParams.keys()].sort(), ["client_id", "code_challenge", "code_challenge_method", "redirect_uri", "response_type", "scope", "state"]);
    assert.equal(to.searchParams.get("redirect_uri"), `${ORIGIN}/auth/callback`);
    assert.equal(to.searchParams.get("scope"), "user");
    assert.match(await moving.text(), /<a class="button" href="http:\/\/127\.0\.0\.1:\d+\/oauth\/authorize\?[^"]*">Mattermost でログインする<\/a>/);

    const back = await b.send(await b.visit(moving));
    assert.equal(back.status, 303);
    assert.equal(location(back), `${ORIGIN}/?a=1&b=%E3%81%82`);
    assert.deepEqual(w.events("web_login"), [{ event: "web_login", severity: "INFO", sub: SUB, email: "dev@example.com" }]);
    const top = await (await b.send("/")).text();
    assert.match(top, /<div class="account"><span>dev@example\.com<\/span><form method="post" action="\/auth\/logout" data-logout><button>ログアウト<\/button><\/form><\/div>/);
  });

  test("cookie の属性を固定する", async (t) => {
    const w = await setup(t);
    const b = browser(w);
    const moving = await b.send("/");
    assert.match(moving.headers.getSetCookie().join("\n"), /^__Host-vg_login=[A-Za-z0-9_-]{43}; Max-Age=2592000; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
    const back = await b.send(await b.visit(moving));
    assert.match(back.headers.getSetCookie().join("\n"), /^__Host-vg_session=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}; Max-Age=14400; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
  });

  test("セッションは 4 時間ちょうどで切れ、改ざんと別の鍵も通さない", async (t) => {
    const w = await setup(t);
    const b = browser(w);
    await b.login();
    w.clock.now = T0 + SESSION_TTL_MS - 1;
    const last = await b.send("/");
    assert.equal(last.status, 200);
    assert.match(await last.text(), /class="account"/);
    w.clock.now = T0 + SESSION_TTL_MS;
    assert.ok(isMoving(await b.send("/")));
    w.clock.now = T0;
    const user = { sub: SUB, email: "dev@example.com" };
    for (const value of [signSession("x".repeat(43), ORIGIN, user, T0), signSession(KEY, "https://old.example.com", user, T0), `${b.jar.get("__Host-vg_session")}x`]) {
      b.jar.set("__Host-vg_session", value);
      assert.ok(isMoving(await b.send("/")));
    }
  });

  test("戻り先は正規の origin の中だけ。外へ出る形のパスも、長すぎるパスも外へ出さない", async (t) => {
    const w = await setup(t);
    assert.equal(location(await browser(w).login("//evil.example/x")), `${ORIGIN}//evil.example/x`);
    assert.equal(location(await browser(w).login("/\\evil.example")), `${ORIGIN}//evil.example`);
    assert.equal(location(await browser(w).login(`/?q=${"a".repeat(2000)}`)), `${ORIGIN}/`);
  });

  test("条件を満たさない人は、拒んだメールと理由と次にすることを 403 で出し、セッションを渡さず、token を失効させる", async (t) => {
    const w = await setup(t);
    w.mm.state.member = undefined;
    w.mm.state.user.email = "<b>x</b>@example.com";
    const b = browser(w);
    const res = await b.login();
    assert.equal(res.status, 403);
    const text = await res.text();
    assert.match(text, /&lt;b&gt;x&lt;\/b&gt;@example\.com/);
    assert.match(text, /チームのメンバー/);
    assert.match(text, /運用チーム/);
    assert.match(text, /Mattermost からログアウト/);
    assert.ok(!b.jar.has("__Host-vg_session"));
    assert.equal(w.mm.state.token, undefined);
    assert.deepEqual(w.events("web_login_rejected"), [{ event: "web_login_rejected", severity: "WARNING", sub: SUB, reason: "not_member" }]);
  });

  test("Mattermost の URL に ASCII でない文字があっても、移動の画面を出す", async (t) => {
    const w = await setup(t, { mattermostUrl: "https://例え.example.com/チャット" });
    assert.equal(movesTo(await browser(w).send("/")).href.split("?")[0], "https://xn--r8jz45g.example.com/%E3%83%81%E3%83%A3%E3%83%83%E3%83%88/oauth/authorize");
    assert.deepEqual(w.logs, []);
  });

  test("失効と記録の失敗でも入れる", async (t) => {
    const w = await setup(t, { recordFails: true });
    w.mm.overrides.logout.push({ status: 500 });
    const b = browser(w);
    assert.equal((await b.login()).status, 303);
    assert.ok(b.jar.has("__Host-vg_session"));
    assert.equal(w.events("web_login_record_failed").length + w.events("web_login_revoke_failed").length, 2);
  });
});

emulatorTest("本番の組み立てで入った人だけを、DM の宛先の記録に書く", async (db) => {
  const closing: (() => void)[] = [];
  const t = { after: (fn: () => void) => void closing.push(fn) } as unknown as TestContext;
  try {
    const mm = await fakeMattermost(t, `${ORIGIN}/auth/callback`);
    const config = { mattermostUrl: mm.url, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, teamId: TEAM_ID, origin: ORIGIN, sessionKey: KEY };
    const { identify } = mattermostLogin(config, db, () => {});
    const verifier = "v".repeat(43);
    mm.state.member!.delete_at = 1;
    await identify(mm.authorize(challengeOf(verifier)), verifier);
    assert.equal(await recordedUserId(db, "dev@example.com", new Date()), undefined);
    mm.state.member!.delete_at = 0;
    await identify(mm.authorize(challengeOf(verifier)), verifier);
    assert.equal(await recordedUserId(db, "dev@example.com", new Date()), USER_ID);
  } finally {
    for (const close of closing) close();
  }
});

describe("callback", () => {
  type Query = Readonly<Record<string, string>>;
  const callback = (query: Query) => `/auth/callback?${new URLSearchParams(query)}`;
  const CODE = "a".repeat(52);

  test("許可しなかった人には、state が無くても、その文を出し、許可の画面へ送り返さない", async (t) => {
    const w = await setup(t);
    const res = await browser(w).send(callback({ error: "access_denied" }));
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("refresh"), null);
    assert.match(await res.text(), /許可しなかった/);
    assert.deepEqual(w.events("web_login_callback_invalid"), [{ event: "web_login_callback_invalid", severity: "INFO", reason: "denied" }]);
    assert.deepEqual(w.mm.calls, []);
  });

  test("別のブラウザで始めた state（login CSRF）を通さず、code を使わない", async (t) => {
    const w = await setup(t);
    const [attacker, victim] = [browser(w), browser(w)];
    const path = await attacker.visit(await attacker.send("/"));
    await victim.send("/");
    const calls = w.mm.calls.length;
    for (const b of [victim, browser(w)]) {
      const res = await b.send(path);
      assert.equal(res.status, 400);
      assert.ok(!b.jar.has("__Host-vg_session"));
    }
    assert.equal(w.mm.calls.length, calls);
  });

  test("期限切れの state は通さず、やり直すリンクを開こうとしたページに向ける", async (t) => {
    const w = await setup(t);
    const b = browser(w);
    const path = await b.visit(await b.send("/sites/corp/update?env=prod"));
    w.clock.now = T0 + STATE_TTL_MS;
    const res = await b.send(path);
    assert.equal(res.status, 400);
    assert.equal(await retryHref(res), `${ORIGIN}/sites/corp/update?env=prod`);
    assert.deepEqual(w.events("web_login_callback_invalid").map((l) => l["reason"]), ["state_expired"]);
  });

  test("失敗の理由を種類ごとの名前で出し、やり直すリンクは、state の署名が合えば開こうとしたページ、合わなければトップに向ける", async (t) => {
    const w = await setup(t);
    const b = browser(w);
    const state = movesTo(await b.send("/?from=dm")).searchParams.get("state") ?? "";
    const cases: readonly (readonly [Query, string, string])[] = [
      [{ state, error: "server_error" }, "server_error", "/?from=dm"],
      [{ state, error: "temporarily_unavailable" }, "other_error", "/?from=dm"],
      [{ state, code: "<" }, "code_shape", "/?from=dm"],
      [{ state, code: CODE }, "code_refused", "/?from=dm"],
      [{ error: "access_denied" }, "denied", "/"],
      [{ state: `${state}x`, code: CODE }, "state_mismatch", "/"],
      [{ code: CODE }, "state_mismatch", "/"],
    ];
    for (const [query, reason, path] of cases) {
      w.logs.length = 0;
      const res = await b.send(callback(query));
      assert.equal(await retryHref(res), `${ORIGIN}${path}`, reason);
      assert.deepEqual(w.logs.map((l) => [l["event"], l["reason"]]), [["web_login_callback_invalid", reason]]);
    }
    w.mm.state.member = undefined;
    assert.equal(await retryHref(await b.login("/?from=dm")), `${ORIGIN}/?from=dm`);
  });

  test("形の違う code は Mattermost に送らず、アラートの event も出さない", async (t) => {
    const w = await setup(t);
    const b = browser(w);
    const state = movesTo(await b.send("/")).searchParams.get("state") ?? "";
    const queries: readonly Query[] = [{ state }, { state, code: "" }, { state, code: "<script>" }, { state, code: "a".repeat(129) }];
    for (const query of queries) assert.equal((await b.send(callback(query))).status, 400);
    assert.ok(!w.mm.calls.includes("POST /oauth/access_token"));
    assert.deepEqual(w.events("web_login_failed"), []);
  });

  test("正しい state とでたらめな code では、アラートの event を出さない。設定の誤りでは出す", async (t) => {
    const w = await setup(t);
    const b = browser(w);
    const state = movesTo(await b.send("/")).searchParams.get("state") ?? "";
    assert.equal((await b.send(callback({ state, code: CODE }))).status, 400);
    assert.deepEqual(w.events("web_login_failed"), []);
    w.mm.state.publicClient = true;
    const res = await b.send(callback({ state, code: CODE }));
    assert.equal(res.status, 502);
    assert.match(await res.text(), /設定/);
    assert.deepEqual(w.events("web_login_failed"), [{ event: "web_login_failed", severity: "ERROR", reason: "client_refused" }]);
  });

  test("有効なセッションがあれば、token を取らずに戻り先かトップへ送る", async (t) => {
    const w = await setup(t);
    const b = browser(w);
    const path = await b.visit(await b.send("/?tab=2"));
    await b.login();
    const calls = w.mm.calls.length;
    assert.equal(location(await b.send(path)), `${ORIGIN}/?tab=2`);
    const others: readonly Query[] = [{ state: "x.y", code: CODE }, { error: "access_denied" }];
    for (const q of others) assert.equal(location(await b.send(callback(q))), `${ORIGIN}/`);
    assert.equal(w.mm.calls.length, calls);
  });

  test("交換の 500 と API の 401 は、1 回だけ自動でやり直して入れる", async (t) => {
    for (const [call, reason] of [["token", "token_5xx"], ["me", "me_unauthorized"]] as const) {
      const w = await setup(t);
      w.mm.overrides[call].push({ status: call === "token" ? 500 : 401 });
      const b = browser(w);
      const again = await b.login("/?x=1");
      assert.ok(isMoving(again), call);
      assert.deepEqual(w.events("web_login_retried"), [{ event: "web_login_retried", severity: "INFO", reason }]);
      assert.equal(location(await b.send(await b.visit(again))), `${ORIGIN}/?x=1`);
      assert.deepEqual([...w.events("web_login_failed"), ...w.events("web_login_callback_invalid")], []);
    }
  });

  test("やり直しは 1 回で止まり、500 はアラートの event、401 はアラートの無い event になる", async (t) => {
    for (const [call, status, event, severity] of [["token", 500, "web_login_failed", "ERROR"], ["me", 401, "web_login_callback_invalid", "INFO"]] as const) {
      const w = await setup(t);
      w.mm.overrides[call].push({ status }, { status });
      const b = browser(w);
      const res = await b.send(await b.visit(await b.login()));
      assert.equal(res.status, 502);
      assert.equal(res.headers.get("refresh"), null);
      assert.deepEqual(w.events(event).map((l) => l["severity"]), [severity]);
      assert.equal(w.events("web_login_failed").length + w.events("web_login_callback_invalid").length, 1);
    }
  });

  test("どの応答にも、code と state の入った URL を Referer に載せない指定と no-store を付ける", async (t) => {
    const w = await setup(t);
    const b = browser(w);
    const ok = await b.visit(await b.send("/"));
    const responses = [await b.send(callback({ error: "x" })), await b.send(callback({ state: "x", code: CODE })), await b.send(callback({}), { method: "HEAD" }), await b.send(ok), await b.send(ok)];
    for (const r of responses) {
      assert.equal(r.headers.get("referrer-policy"), "no-referrer", String(r.status));
      assert.equal(r.headers.get("cache-control"), "no-store", String(r.status));
    }
  });

  test("ログに、code・token・state・cookie・届いた文字列を出さない", async (t) => {
    const w = await setup(t);
    const b = browser(w);
    w.mm.overrides.me.push({ status: 401 });
    const again = await b.login();
    const state = movesTo(again).searchParams.get("state") ?? "";
    await b.send(await b.visit(again));
    const other = browser(w);
    await other.send(callback({ error: "injected-text", state }));
    await other.send(callback({ code: "injected<code>", state: "injected-state" }));
    await other.send("/auth/logout", { method: "POST", headers: { origin: "https://injected.example" } });
    await other.send("/", { method: "POST", headers: { host: "injected.example" } });
    const text = JSON.stringify(w.logs);
    assert.ok(w.logs.length >= 5);
    for (const secret of [...w.mm.issued, state, ...b.jar.values(), CLIENT_SECRET, KEY, "injected"]) assert.ok(!text.includes(secret), secret);
  });
});

describe("ログイン前に答える経路", () => {
  const OPEN = new Set(["GET /auth/callback", "GET /auth/logged-out", "POST /auth/logout", "GET /static/app.css"]);

  test("4 つだけで、ほかの全ての経路と方法は、移動の画面か 401 になる", async (t) => {
    const w = await setup(t);
    const paths = new Set(["/", "/nowhere", "/static/app.js", ...w.app.routes.map((r) => r.path.replace(/:[A-Za-z]+/g, "x").replaceAll("*", "x"))]);
    assert.ok(paths.size > 20, `${paths.size}`);
    let open = 0;
    for (const path of paths) {
      for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        if (OPEN.has(`${method} ${path}`)) {
          open++;
          continue;
        }
        const page = await browser(w).send(path, { method, headers: { origin: ORIGIN } });
        if (method === "GET") assert.ok(isMoving(page), `${method} ${path}`);
        else assert.equal(page.status, 401, `${method} ${path}`);
        const sub = await browser(w).send(path, { method, headers: { origin: ORIGIN, "sec-fetch-dest": "image", accept: "image/*" } });
        assert.equal(sub.status, 401, `${method} ${path}（画像）`);
        assert.deepEqual(sub.headers.getSetCookie(), []);
      }
    }
    assert.equal(open, 4);
    assert.deepEqual(w.events("web_error"), []);
  });

  test("CSS は、ログインの前でも返す", async (t) => {
    const res = await browser(await setup(t)).send("/static/app.css", { headers: { "sec-fetch-dest": "style", accept: "text/css" } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/css/);
  });

  test("Sec-Fetch-Dest の無いブラウザでは、Accept でページかを見分ける", async (t) => {
    const w = await setup(t);
    const get = (accept: string) => w.app.request("/", { headers: { host: HOST, accept } });
    assert.ok(isMoving(await get("text/html,application/xhtml+xml")));
    assert.equal((await get("*/*")).status, 401);
  });
});

describe("Host と Origin", () => {
  test("正規でない Host は、GET のページなら正規の origin の同じパスとクエリへ送り、ほかは 403 にする", async (t) => {
    const w = await setup(t);
    const b = browser(w);
    await b.login();
    const res = await b.send("/sites/corp/update?env=prod", { headers: { host: "vg-web-abc.a.run.app" } });
    assert.equal(res.status, 302);
    assert.equal(location(res), `${ORIGIN}/sites/corp/update?env=prod`);
    const refused: readonly (readonly [string, Readonly<Record<string, string>>])[] = [["POST", { origin: "https://evil.example" }], ["GET", { "sec-fetch-dest": "image" }], ["HEAD", {}]];
    for (const [method, headers] of refused) assert.equal((await b.send("/", { method, headers: { host: "evil.example", ...headers } })).status, 403);
  });

  test("状態を変える要求は、正規の Origin だけを受ける。Host と合うだけでは受けない", async (t) => {
    const w = await setup(t);
    const b = browser(w);
    await b.login();
    const post = (headers: Record<string, string>) => b.send("/runs/r1/decisions/batch", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ items: [{}] }) });
    for (const headers of [{}, { origin: "null" }, { origin: "https://evil.example" }, { origin: "http://vg.example.com" }]) assert.equal((await post(headers as Record<string, string>)).status, 403);
    assert.deepEqual(w.decided, []);
    assert.equal((await post({ origin: ORIGIN })).status, 200);
    assert.deepEqual(w.decided, [{ sub: SUB, email: "dev@example.com" }]);
  });
});

describe("切れた後の送信とログアウト", () => {
  test("フォームの送信には、記録していないことと送り直し方を 401 の画面で出し、fetch には文字だけの 401 を返す", async (t) => {
    const w = await setup(t);
    const form = await browser(w).send("/runs/r1/decisions", { method: "POST", headers: { origin: ORIGIN } });
    assert.equal(form.status, 401);
    const text = await form.text();
    assert.match(text, /記録していません/);
    assert.match(text, /<a [^>]*href="\/" target="_blank"/);
    assert.match(text, /再読み込み/);
    assert.match(text, /同じ人/);
    assert.match(text, /消えます/);
    assert.doesNotMatch(text, /app\.js/);
    const fetched = await browser(w).send("/runs/r1/decisions/batch", { method: "POST", headers: { origin: ORIGIN, "sec-fetch-dest": "empty", accept: "*/*" } });
    assert.equal(fetched.status, 401);
    assert.match(fetched.headers.get("content-type") ?? "", /^text\/plain/);
    assert.deepEqual(w.decided, []);
  });

  test("ログアウトは cookie と画像のキャッシュを消し、誰のものかを記録する", async (t) => {
    const w = await setup(t);
    const b = browser(w);
    await b.login();
    const res = await b.send("/auth/logout", { method: "POST", headers: { origin: ORIGIN } });
    assert.equal(res.status, 303);
    assert.equal(location(res), `${ORIGIN}/auth/logged-out`);
    assert.equal(res.headers.get("clear-site-data"), '"cache"');
    assert.match(res.headers.getSetCookie().join("\n"), /^__Host-vg_session=; Max-Age=0; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
    assert.deepEqual(w.events("web_logout"), [{ event: "web_logout", severity: "INFO", sub: SUB, email: "dev@example.com" }]);
    const page = await b.send("/auth/logged-out");
    assert.equal(page.status, 200);
    const text = await page.text();
    assert.match(text, /同じ人のまま入り直します/);
    assert.doesNotMatch(text, /class="account"/);
    assert.ok(isMoving(await b.send("/")));
  });

  test("ログインし直した後にログアウトの画面へ戻ると、トップへ送る", async (t) => {
    const b = browser(await setup(t));
    await b.login();
    const res = await b.send("/auth/logged-out");
    assert.equal(res.status, 303);
    assert.equal(location(res), `${ORIGIN}/`);
  });

  test("セッションが無くてもログアウトを受けるが、監査ログに送る event は出さない", async (t) => {
    const w = await setup(t);
    const res = await browser(w).send("/auth/logout", { method: "POST", headers: { origin: ORIGIN } });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("clear-site-data"), '"cache"');
    assert.deepEqual(w.logs, []);
  });

  test("別の origin からのログアウトは受けない", async (t) => {
    const w = await setup(t);
    const b = browser(w);
    await b.login();
    for (const [origin, kind] of [["https://evil.example", "other"], ["null", "null"], [undefined, "missing"]] as const) {
      assert.equal((await b.send("/auth/logout", { method: "POST", headers: origin === undefined ? {} : { origin } })).status, 403);
      assert.equal(w.events("origin_rejected").at(-1)?.["origin"], kind);
    }
    assert.ok(b.jar.has("__Host-vg_session"));
  });
});

test("ログインできなかった画面と、記録しなかった画面は失敗の枠で、許可しなかった・ログアウトした画面は案内の枠で出す", async () => {
  const failed = [expiredFormPage(), rejectedPage("guest", "dev@example.com", "/"), stalePage("/"), unconfirmedPage("/"), misconfiguredPage("/")];
  const guided = [deniedPage("/"), loggedOutPage()];
  for (const [pages, box] of [[failed, "box danger"], [guided, "box"]] as const) {
    for (const page of pages) assert.deepEqual([...String(await page).matchAll(/class="(box[^"]*)"/g)].map((m) => m[1]), [box]);
  }
});
