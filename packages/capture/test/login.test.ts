import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Result } from "@praha/byethrow";
import { credentialUseHash, parseSite, type SiteInput } from "@vg/shared/config";
import { FIXED_TIME } from "@vg/shared/capture-input";
import { parseManifest, type Manifest, type ManifestPage } from "@vg/shared/manifest";
import { runCaptureJob, type CaptureJobArgs } from "../src/shoot.ts";
import { localBlobStore } from "@vg/shared/blob-local";
import { blobSink, type Sink } from "../src/sink.ts";
import { launch } from "../src/browser.ts";
import type { SecretFailure, SecretSource } from "../src/secrets.ts";
import { startFixture } from "./fixture/server.ts";

// ---- フィクスチャの業務システム（ログインのフォーム、Cookie のセッション、ログイン切れの再現）

const USER = "shooter@example.com";
const PASS = "pw-login-secret-1";
const sessions = new Set<string>();
let passwordOk = true;
/** ログインの送信先が受けた POST（host は別の origin から送られていないかを見るため） */
const logins: { path: string; host: string; body: string }[] = [];
/** 1 回目だけ、ログインを切ってからページを返すパス */
const expireOnce = new Set<string>();

const sid = (q: IncomingMessage) => /(?:^|;\s*)sid=([^;]+)/.exec(q.headers.cookie ?? "")?.[1];
const signedIn = (q: IncomingMessage) => { const s = sid(q); return s !== undefined && sessions.has(s); };
const html = (r: ServerResponse, body: string, status = 200) => {
  r.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  r.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>
    body{margin:0;font-family:sans-serif} @media (max-width: 500px) { .user-menu { display: none } }</style></head><body>${body}</body></html>`);
};
// 入力があったことを /typed への GET でサーバーに知らせる（別のサイトの文書に入力していないかを数えるため）
const loginForm = (action: string, hiddenPassword = false) => `<form method="post" action="${action}"><input id="email" name="email">
  <input id="password" name="password" type="password"${hiddenPassword ? ' style="display:none"' : ""}><button type="submit">ログイン</button></form>
  <script>document.addEventListener("input", () => fetch("/typed").catch(() => {}), { once: true });</script>`;
// スマホ幅ではユーザーメニューが display:none で隠れる（成功の要素は DOM にあるかで見る）
const signedInPage = (title: string) => `<nav><a class="user-menu">利用者</a></nav><h1>${title}</h1>`;
const toLogin = (q: IncomingMessage, r: ServerResponse) => { r.writeHead(302, { location: `/login?return_to=${encodeURIComponent(q.url ?? "/")}` }); r.end(); };
const readBody = (q: IncomingMessage) => new Promise<string>((ok) => { let b = ""; q.on("data", (c: Buffer) => { b += c.toString("utf8"); }); q.on("end", () => ok(b)); });
const protectedPage = (title: string) => (q: IncomingMessage, r: ServerResponse) => {
  if (!signedIn(q)) return toLogin(q, r);
  const path = (q.url ?? "").split("?")[0]!;
  if (expireOnce.delete(path)) {
    sessions.clear();
    return toLogin(q, r);
  }
  html(r, signedInPage(title));
};

/** ログインの画面が開かれたら呼ぶ（ログインの途中でブラウザを落とすテストのため） */
let onLoginPage: (() => void) | undefined;
const PAGES = {
  // Devise・Laravel などと同じく、ログイン済みの利用者はログインのページから追い出す
  "/login": (q: IncomingMessage, r: ServerResponse) => {
    onLoginPage?.();
    if (signedIn(q)) { r.writeHead(302, { location: "/dashboard" }); r.end(); return; }
    html(r, loginForm("/session"));
  },
  "/session": async (q: IncomingMessage, r: ServerResponse) => {
    const body = await readBody(q);
    logins.push({ path: "/session", host: q.headers.host ?? "", body });
    const form = new URLSearchParams(body);
    if (passwordOk && form.get("email") === USER && form.get("password") === PASS) {
      const token = randomUUID();
      sessions.add(token);
      r.writeHead(302, { location: "/dashboard", "set-cookie": `sid=${token}; Path=/; HttpOnly` });
      r.end();
      return;
    }
    html(r, `<p>パスワードが違います</p>${loginForm("/session")}`);
  },
  "/dashboard": protectedPage("ダッシュボード"),
  "/orders": protectedPage("注文"),
  "/expire": protectedPage("切れる"),
  // ログインが切れたら、リダイレクトせずに 401 でログインのフォームを返す
  "/expire401": (q: IncomingMessage, r: ServerResponse) => {
    if (signedIn(q) && !expireOnce.delete("/expire401")) return html(r, signedInPage("401 で切れる"));
    if (signedIn(q)) sessions.clear();
    html(r, loginForm("/session"), 401);
  },
  // ログインしている画面から、ページの JS がログインの送信先へ POST する（ログアウトなど）
  "/post-session": (q: IncomingMessage, r: ServerResponse) => {
    if (!signedIn(q)) return toLogin(q, r);
    html(r, `${signedInPage("送信")}<script>fetch("/session", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "logout=1" }).catch(() => {});</script>`);
  },
  // ログインしていても、権限が無いと 403 でナビの無いエラーの画面を返す
  "/forbidden": (q: IncomingMessage, r: ServerResponse) => (signedIn(q) ? html(r, "<h1>権限がありません</h1>", 403) : toLogin(q, r)),
  // ログインのフォームの中に、別の origin（127.0.0.1）の iframe の入力欄がある
  "/login-framed": (_q: IncomingMessage, r: ServerResponse) => html(r, `${loginForm("/session")}<iframe src="${fx.baseUrl.replace("localhost", "127.0.0.1")}evil-input"></iframe>`),
  // パスワードの欄の形にして、欄の種類ではなくフレームの確かめだけで止まることを確かめる
  "/evil-input": (_q: IncomingMessage, r: ServerResponse) => html(r, `<input id="evil" type="password"><script>document.addEventListener("input", () => fetch("/evil-typed").catch(() => {}), { once: true });</script>`),
  // パスワードの欄が、ログインの送信先ではないフォーム（書き込みの画面）にある
  "/login-comment": (_q: IncomingMessage, r: ServerResponse) => html(r, loginForm("/comment")),
  // ナビを遅れて描き、読み込みの後に別の origin（127.0.0.1）へ移ろうとする
  "/jump-late": (q: IncomingMessage, r: ServerResponse) => {
    if (!signedIn(q)) return toLogin(q, r);
    html(r, `<h1>移る</h1><script>setTimeout(() => document.body.insertAdjacentHTML("afterbegin", '<nav><a class="user-menu">利用者</a></nav>'), 3000);
      addEventListener("load", () => { location.href = location.href.replace("localhost", "127.0.0.1"); });</script>`);
  },
  // 1 回目は、ナビを描いた後にセッションが切れ、ページの JS がログインのページへ移す（API の 401 を受けた SPA など）
  "/late-logout": (q: IncomingMessage, r: ServerResponse) => {
    if (!signedIn(q)) return toLogin(q, r);
    if (!expireOnce.delete("/late-logout")) return html(r, signedInPage("あとで切れる"));
    sessions.clear();
    html(r, `${signedInPage("あとで切れる")}<script>setTimeout(() => { location.href = "/login?return_to=/late-logout"; }, 300);</script>`);
  },
  // SPA の外枠。セッションによらず 200 で返し、手元の利用者情報でナビを先に描いてから（開いた直後のログイン切れの判定の後に）API を呼び、
  // 401 ならログインのフォームへ差し替える。
  // 1 回目の外枠の要求でセッションを切る（絶対期限で切れた状態）
  "/spa-shell": (_q: IncomingMessage, r: ServerResponse) => {
    if (expireOnce.delete("/spa-shell")) sessions.clear();
    html(r, `${signedInPage("SPA の外枠")}<script>addEventListener("load", () => setTimeout(() => fetch("/api/me").then((res) => { if (res.status === 401) document.body.innerHTML = ${JSON.stringify(loginForm("/session")).replaceAll("</", "<\\/")}; }), 150));</script>`);
  },
  // ログインしていて、パスワードの欄もある画面（パスワードの変更）
  "/password-change": (q: IncomingMessage, r: ServerResponse) => (signedIn(q) ? html(r, `${signedInPage("パスワードの変更")}<input id="password" type="password">`) : toLogin(q, r)),
  "/api/me": (q: IncomingMessage, r: ServerResponse) => { r.writeHead(signedIn(q) ? 200 : 401, { "content-type": "application/json" }); r.end("{}"); },
  // 入力欄の無いログインのページ（設定のセレクタの書き誤り）
  "/login-noform": (_q: IncomingMessage, r: ServerResponse) => html(r, "<p>メンテナンス中</p>"),
  // ログインが切れたら、URL を変えずにログインのフォームを出す
  "/spa": (q: IncomingMessage, r: ServerResponse) => {
    if (signedIn(q) && !expireOnce.delete("/spa")) return html(r, signedInPage("SPA"));
    if (signedIn(q)) sessions.clear();
    html(r, loginForm("/session"));
  },
  // ログインを切り、パスワードも変える（ログインし直しが失敗する）
  "/expire-break": (q: IncomingMessage, r: ServerResponse) => {
    sessions.clear();
    passwordOk = false;
    toLogin(q, r);
  },
  // ログインしていても、成功の要素（ナビ）を持たないページ
  "/nonav1": (q: IncomingMessage, r: ServerResponse) => (signedIn(q) ? html(r, "<h1>ナビなし 1</h1>") : toLogin(q, r)),
  "/nonav2": (q: IncomingMessage, r: ServerResponse) => (signedIn(q) ? html(r, "<h1>ナビなし 2</h1>") : toLogin(q, r)),
  "/nonav3": (q: IncomingMessage, r: ServerResponse) => (signedIn(q) ? html(r, "<h1>ナビなし 3</h1>") : toLogin(q, r)),
  // ログインの送信先が 307 で、同じ本文を別のパスへ送らせようとする
  "/login307": (_q: IncomingMessage, r: ServerResponse) => html(r, loginForm("/session307")),
  "/session307": async (q: IncomingMessage, r: ServerResponse) => {
    logins.push({ path: "/session307", host: q.headers.host ?? "", body: await readBody(q) });
    r.writeHead(307, { location: "/session-sink" });
    r.end();
  },
  "/session-sink": async (q: IncomingMessage, r: ServerResponse) => {
    logins.push({ path: "/session-sink", host: q.headers.host ?? "", body: await readBody(q) });
    html(r, "<p>sink</p>");
  },
  // パスワードの欄が隠れていて、入力が時間切れになる
  "/login-hidden": (_q: IncomingMessage, r: ServerResponse) => html(r, loginForm("/session", true)),
  // ログインのページが、同じ origin のリダイレクトで別の origin（127.0.0.1）のフォームへ移る
  "/login-moved": (_q: IncomingMessage, r: ServerResponse) => { r.writeHead(302, { location: `${fx.baseUrl.replace("localhost", "127.0.0.1")}login` }); r.end(); },
};

let fx: Awaited<ReturnType<typeof startFixture>>;
before(async () => { fx = await startFixture(PAGES); });
after(async () => { await fx?.close(); });
beforeEach(() => { sessions.clear(); passwordOk = true; logins.length = 0; expireOnce.clear(); onLoginPage = undefined; });

// ---- 撮影ジョブを流す

const DIGEST = "sha256:0123";
const EXEC = "vg-cap-t-abc12";
type Role = NonNullable<SiteInput["roles"]>[number];
const role = (id: string, login: Partial<Role["login"]> = {}): Role => ({
  id, label: id, secret: `vg-s01-{env}-${id}`,
  login: { url: "/login", postUrl: "/session", username: "#email", password: "#password", submit: "button[type=submit]", success: ".user-menu", ...login },
});

/** 偽のシークレットの口。名前ごとに結果を決め、読んだ名前と送り先を記録する */
function fakeSecrets(failures: Record<string, SecretFailure["kind"]> = {}) {
  const calls: { name: string; origins: readonly string[]; pin: string | undefined }[] = [];
  const secrets: SecretSource = {
    read: async (name, origins, pin) => {
      calls.push({ name, origins, pin });
      const kind = failures[name];
      return kind ? Result.fail({ kind, name }) : Result.succeed({ username: USER, password: PASS });
    },
  };
  return { secrets, calls };
}

type Run = Readonly<{ include: string[]; roles: Role[]; viewports?: ("desktop" | "mobile")[]; secrets?: SecretSource; extra?: Partial<CaptureJobArgs>; wrapSink?: (s: Sink) => Sink }>;

async function run(o: Run) {
  const dir = await mkdtemp(join(tmpdir(), "vg-login-"));
  const events: { event: string; fields?: Readonly<Record<string, unknown>> }[] = [];
  const viewports = o.viewports ?? ["desktop"];
  const config = Buffer.from(JSON.stringify({
    runId: "daily-20260101-1", kind: "daily", env: "prod", imageDigest: DIGEST, fixedTime: FIXED_TIME, baselineUrls: [],
    site: { id: "t", slot: "s01", name: "t", kind: "app", dataClass: "confidential", environments: { prod: { baseUrl: fx.baseUrl } }, pages: { include: o.include }, viewports, roles: o.roles },
  }));
  const result = await runCaptureJob({
    runId: "daily-20260101-1", slot: "s01", execution: EXEC, imageDigest: DIGEST, config,
    openSink: (outDir) => (o.wrapSink ?? ((s) => s))(blobSink(localBlobStore(dir), outDir, 60_000)), deadline: Date.now() + 10 * 60_000, writeLimitMs: 0,
    log: (event, fields) => events.push({ event, fields }), secrets: o.secrets ?? fakeSecrets().secrets,
    loginTimeouts: { pageMs: 10_000, stepMs: 3_000 }, limits: { loginCheckMs: 1_000 }, ...o.extra,
  });
  const out = join(dir, "s01/out/runs/daily-20260101-1", EXEC, "t_prod");
  const files = (await readdir(out).catch(() => [] as string[])).sort();
  const manifest = files.includes("manifest.json") ? JSON.parse(await readFile(join(out, "manifest.json"), "utf8")) as Manifest : undefined;
  const requestsText = files.includes("requests.ndjson") ? await readFile(join(out, "requests.ndjson"), "utf8") : "";
  // 取り込み（ingest）と同じ検査に通す。ロールごとの数がそろわない manifest はシャードごと取り込まれないため
  if (manifest) {
    const checked = parseManifest(manifest, {
      runId: "daily-20260101-1", shardId: "t_prod", imageDigest: DIGEST, baseUrl: fx.baseUrl, roles: o.roles.map((r) => r.id),
      viewports, kind: "daily", shardCount: 1, maxPages: 100,
    });
    assert.ok(Result.isSuccess(checked), JSON.stringify(Result.isFailure(checked) && checked.error.issues));
  }
  await rm(dir, { recursive: true, force: true });
  return { result, files, manifest, requestsText, events };
}

const pagesOf = (m: Manifest | undefined): readonly ManifestPage[] => {
  assert.ok(m && m.status === "ok", JSON.stringify(m));
  return m.pages;
};
const outcome = (m: Manifest | undefined) => pagesOf(m).map((p) => [new URL(p.url).pathname, p.role, p.viewport, p.unconfirmedReason ?? "ok"]);
const sessionPosts = () => logins.filter((l) => l.path === "/session").length;

// ---- 確かめること

test("ロールでログインしてから撮り、ログインのページは撮らず、画像と manifest をロール id で書く（スマホ幅でメニューが隠れていてもログイン中とみなす）", async () => {
  const { result, files, manifest } = await run({ include: ["/dashboard", "/orders"], roles: [role("admin")], viewports: ["desktop", "mobile"] });
  assert.deepEqual(result, Result.succeed("ok"));
  assert.deepEqual(outcome(manifest), [
    ["/dashboard", "admin", "desktop", "ok"], ["/orders", "admin", "desktop", "ok"],
    ["/dashboard", "admin", "mobile", "ok"], ["/orders", "admin", "mobile", "ok"],
  ]);
  const images = files.filter((f) => f.endsWith(".png"));
  assert.equal(images.length, 4);
  assert.ok(images.every((f) => f.includes("_admin_")), JSON.stringify(images));
  assert.equal(sessionPosts(), 2, "画面幅ごとに 1 回ずつログインする");
});

test("最初のログインに失敗したら、そのロールは他の画面幅で試さず、全てのページを画像の無い login_failed にする", async () => {
  passwordOk = false;
  const { manifest, files } = await run({ include: ["/dashboard", "/orders"], roles: [role("admin")], viewports: ["desktop", "mobile"] });
  assert.ok(outcome(manifest).every(([, , , r]) => r === "login_failed"), JSON.stringify(outcome(manifest)));
  assert.equal(pagesOf(manifest).length, 4);
  assert.deepEqual(files.filter((f) => f.endsWith(".png")), []);
  assert.equal(sessionPosts(), 1, "撮影用アカウントをロックさせないため、ログインの送信は 1 回だけ");
});

test("vg-origin が合わないロールは、ログインを送らずに login_failed にし、他のロールは撮る。送り先は baseUrl・ログイン URL・送信先の origin", async () => {
  const { secrets, calls } = fakeSecrets({ "vg-s01-prod-admin": "origin_mismatch" });
  const { manifest, events } = await run({ include: ["/dashboard"], roles: [role("admin"), role("viewer")], secrets });
  assert.deepEqual(outcome(manifest), [["/dashboard", "admin", "desktop", "login_failed"], ["/dashboard", "viewer", "desktop", "ok"]]);
  const origin = new URL(fx.baseUrl).origin;
  assert.deepEqual(calls.map(({ name, origins }) => ({ name, origins })), [{ name: "vg-s01-prod-admin", origins: [origin, origin, origin] }, { name: "vg-s01-prod-viewer", origins: [origin, origin, origin] }]);
  assert.equal(sessionPosts(), 1, "viewer の 1 回だけ");
  assert.ok(events.some((e) => e.event === "login_failed" && e.fields?.role === "admin" && e.fields?.kind === "origin_mismatch"));
});

test("使い道の設定が確かめられていないロールは、どの画面幅でもページを開かずに pin_mismatch にし、他のロールは撮る。シークレットには設定から作ったハッシュを渡す", async () => {
  const { secrets, calls } = fakeSecrets({ "vg-s01-prod-admin": "pin_mismatch" });
  const roles = [role("admin"), role("viewer")];
  const { manifest, events } = await run({ include: ["/dashboard"], roles, viewports: ["desktop", "mobile"], secrets });
  assert.deepEqual(outcome(manifest), [
    ["/dashboard", "admin", "desktop", "pin_mismatch"], ["/dashboard", "admin", "mobile", "pin_mismatch"],
    ["/dashboard", "viewer", "desktop", "ok"], ["/dashboard", "viewer", "mobile", "ok"],
  ]);
  const site = Result.unwrap(parseSite({ id: "t", slot: "s01", name: "t", kind: "app", dataClass: "confidential", environments: { prod: { baseUrl: fx.baseUrl } }, pages: { include: ["/dashboard"] }, viewports: ["desktop", "mobile"], roles }));
  assert.deepEqual(calls.map((c) => c.pin), [credentialUseHash(site, "prod"), credentialUseHash(site, "prod")]);
  assert.equal(sessionPosts(), 2, "viewer の画面幅ごとの 2 回だけ");
  assert.ok(events.some((e) => e.event === "login_failed" && e.fields?.role === "admin" && e.fields?.kind === "pin_mismatch"));
  const alone = await run({ include: ["/dashboard"], roles: [role("admin")], secrets });
  assert.deepEqual(outcome(alone.manifest).map(([, , , r]) => r), ["pin_mismatch"]);
  assert.equal(alone.requestsText, "", "確かめられていないロールだけなら、ブラウザは何も要求しない");
});

test("撮影の途中で /login?return_to=… へ戻されたら、1 回だけログインし直してそのページを撮り直す", async () => {
  expireOnce.add("/expire");
  const { manifest } = await run({ include: ["/dashboard", "/expire", "/orders"], roles: [role("admin")] });
  assert.deepEqual(outcome(manifest).map(([p, , , r]) => [p, r]), [["/dashboard", "ok"], ["/expire", "ok"], ["/orders", "ok"]]);
  assert.equal(sessionPosts(), 2);
});

test("URL を変えずにログインのフォームを出す画面（SPA）でも、ログイン切れとみなしてログインし直して撮り直す", async () => {
  expireOnce.add("/spa");
  const { manifest } = await run({ include: ["/dashboard", "/spa"], roles: [role("admin")] });
  assert.deepEqual(outcome(manifest).map(([p, , , r]) => [p, r]), [["/dashboard", "ok"], ["/spa", "ok"]]);
  assert.equal(sessionPosts(), 2);
});

test("ログインし直しが失敗したら、そのページとロールの残りのページを login_failed にし、ログインの画面の画像を残さない", async () => {
  const { manifest, files } = await run({ include: ["/dashboard", "/expire-break", "/orders"], roles: [role("admin")] });
  assert.deepEqual(outcome(manifest).map(([p, , , r]) => [p, r]), [["/dashboard", "ok"], ["/expire-break", "login_failed"], ["/orders", "login_failed"]]);
  assert.equal(files.filter((f) => f.endsWith(".png")).length, 1, "撮れたのは /dashboard だけ");
  assert.equal(sessionPosts(), 2);
});

test("ログインし直した後も成功の要素が無いページは、そのページだけ logged_out にし、残りのページは撮る", async () => {
  const { manifest } = await run({ include: ["/nonav1", "/dashboard"], roles: [role("admin")] });
  assert.deepEqual(outcome(manifest).map(([p, , , r]) => [p, r]), [["/nonav1", "logged_out"], ["/dashboard", "ok"]]);
});

test("logged_out が 3 件続いたら、そのロールの残りのページを login_failed にして打ち切る", async () => {
  const { manifest } = await run({ include: ["/nonav1", "/nonav2", "/nonav3", "/dashboard", "/orders"], roles: [role("admin")] });
  assert.deepEqual(outcome(manifest).map(([p, , , r]) => [p, r]), [
    ["/nonav1", "logged_out"], ["/nonav2", "logged_out"], ["/nonav3", "logged_out"], ["/dashboard", "login_failed"], ["/orders", "login_failed"],
  ]);
  assert.equal(sessionPosts(), 4, "最初のログインと、ページごとのログインし直し 3 回");
});

test("ログインの送信先が 307 を返すと、本文を転送先に送らずに止め、そのロールを login_failed にする", async () => {
  const { manifest, requestsText } = await run({ include: ["/dashboard"], roles: [role("admin", { url: "/login307", postUrl: "/session307" })] });
  assert.deepEqual(outcome(manifest).map(([, , , r]) => r), ["login_failed"]);
  assert.deepEqual(logins.filter((l) => l.path === "/session-sink"), []);
  assert.match(requestsText, /"reason":"redirect"/);
});

test("ログインの手順の例外（隠れたパスワードの欄で入力が時間切れ）は決まった種類だけを残し、ログ・manifest・通信の一覧にユーザー名とパスワードを出さない", async () => {
  const { manifest, events, requestsText } = await run({ include: ["/dashboard"], roles: [role("admin", { url: "/login-hidden" })] });
  assert.deepEqual(outcome(manifest).map(([, , , r]) => r), ["login_failed"]);
  assert.ok(events.some((e) => e.event === "login_failed" && e.fields?.kind === "login_timeout"), JSON.stringify(events));
  const everything = JSON.stringify(events) + JSON.stringify(manifest) + requestsText;
  assert.ok(!everything.includes(PASS) && !everything.includes(USER), "ユーザー名とパスワードが残らない");
});

test("ログインのページが同じ origin のリダイレクトで別の origin へ移ると、入力も送信もせずに login_failed にする", async () => {
  const from = fx.hits.length;
  const { manifest, events } = await run({ include: ["/dashboard"], roles: [role("admin", { url: "/login-moved" })] });
  assert.deepEqual(outcome(manifest).map(([, , , r]) => r), ["login_failed"]);
  assert.ok(events.some((e) => e.event === "login_failed" && e.fields?.kind === "login_page_moved"));
  assert.deepEqual(logins, [], "どの origin にも送信しない");
  assert.deepEqual(fx.hits.slice(from).filter((h) => h.path === "/typed"), [], "移った先の文書に入力しない");
});

test("設定のセレクタで、パスワードを別の origin の iframe の欄やログインの送信先でないフォームへ向けると、入力も送信もせずに login_form_rejected にする", async (t) => {
  const cases: [string, Partial<Role["login"]>][] = [
    ["別の origin の iframe の欄", { url: "/login-framed", password: "iframe >> internal:control=enter-frame >> #evil" }],
    ["ログインの送信先でないフォーム", { url: "/login-comment" }],
  ];
  for (const [name, login] of cases) {
    await t.test(name, async () => {
      logins.length = 0;
      const from = fx.hits.length;
      const { manifest, events } = await run({ include: ["/dashboard"], roles: [role("admin", login)] });
      assert.deepEqual(outcome(manifest).map(([, , , r]) => r), ["login_failed"]);
      assert.ok(events.some((e) => e.event === "login_failed" && e.fields?.kind === "login_form_rejected"), JSON.stringify(events));
      assert.deepEqual(fx.hits.slice(from).filter((h) => h.path === "/typed" || h.path === "/evil-typed" || h.method === "POST"), []);
    });
  }
});

test("ログインのページに入力欄が無ければ、入力の時間切れと分けて login_form_missing を残す", async () => {
  const { manifest, events } = await run({ include: ["/dashboard"], roles: [role("admin", { url: "/login-noform" })] });
  assert.deepEqual(outcome(manifest).map(([, , , r]) => r), ["login_failed"]);
  assert.ok(events.some((e) => e.event === "login_failed" && e.fields?.kind === "login_form_missing"), JSON.stringify(events));
});

test("セッションが切れると 401 でログインのフォームを返すページも、ログイン切れとみなしてログインし直して撮り直す", async () => {
  expireOnce.add("/expire401");
  const { manifest } = await run({ include: ["/dashboard", "/expire401"], roles: [role("admin")] });
  assert.deepEqual(outcome(manifest).map(([p, , , r]) => [p, r]), [["/dashboard", "ok"], ["/expire401", "ok"]]);
  assert.equal(sessionPosts(), 2);
});

test("読み込みの後に別の origin へ移ろうとしたページは、ロールでも、ログインし直さずに off_origin にする", async () => {
  const { manifest } = await run({ include: ["/jump-late", "/dashboard"], roles: [role("admin")] });
  assert.deepEqual(outcome(manifest).map(([p, , , r]) => [p, r]), [["/jump-late", "off_origin"], ["/dashboard", "ok"]]);
  assert.equal(sessionPosts(), 1, "ログインし直さない");
});

test("撮っているあいだにセッションが切れ、ページの JS がログインのページへ移したら、ログインの画面を結果にせず、ログインし直して撮り直す", async () => {
  expireOnce.add("/late-logout");
  const { manifest } = await run({ include: ["/late-logout"], roles: [role("admin")] });
  assert.deepEqual(outcome(manifest).map(([, , , r]) => r), ["ok"]);
  assert.equal(sessionPosts(), 2);
});

test("撮っているあいだに URL を変えずにログインのフォームへ差し替わったページは、その画像を使わずにログインし直して撮り直す", async () => {
  expireOnce.add("/spa-shell");
  const { manifest } = await run({ include: ["/spa-shell"], roles: [role("admin")] });
  assert.deepEqual(outcome(manifest).map(([, , , r]) => r), ["ok"]);
  assert.equal(sessionPosts(), 2, "差し替わりに気づいてログインし直す");
});

test("ログインしていてパスワードの欄もある画面（パスワードの変更）は、ログイン切れとみなさずに撮る", async () => {
  const { manifest } = await run({ include: ["/password-change"], roles: [role("admin")] });
  assert.deepEqual(outcome(manifest).map(([, , , r]) => r), ["ok"]);
  assert.equal(sessionPosts(), 1);
});

test("成功の要素がログインのページにもある設定は、送信の前から成功と判定せず、ログインを送らずに login_failed にする", async () => {
  const { manifest, events } = await run({ include: ["/dashboard"], roles: [role("admin", { success: "form" })] });
  assert.deepEqual(outcome(manifest).map(([, , , r]) => r), ["login_failed"]);
  assert.ok(events.some((e) => e.event === "login_failed" && e.fields?.kind === "login_success_on_login_page"), JSON.stringify(events));
  assert.equal(sessionPosts(), 0);
});

test("成功の要素を画面幅ごとに書いた設定では、その画面幅のセレクタでログインを確かめる", async () => {
  const { manifest } = await run({ include: ["/dashboard"], roles: [role("admin", { success: { desktop: ".user-menu", mobile: "nav" } })], viewports: ["desktop", "mobile"] });
  assert.deepEqual(outcome(manifest).map(([, , v, r]) => [v, r]), [["desktop", "ok"], ["mobile", "ok"]]);
});

test("ログインしたまま開いたページが、ログインのフォームの無い 403 を返したら、ログインし直さずに denied にする", async () => {
  const { manifest } = await run({ include: ["/forbidden", "/dashboard"], roles: [role("admin")] });
  assert.deepEqual(outcome(manifest).map(([p, , , r]) => [p, r]), [["/forbidden", "denied"], ["/dashboard", "ok"]]);
  assert.equal(sessionPosts(), 1, "ログインし直さない");
});

test("ログインの手順が終わった後は、撮るページの JS がログインの送信先へ送る POST を止める", async () => {
  const { manifest, requestsText } = await run({ include: ["/post-session"], roles: [role("admin")] });
  assert.deepEqual(outcome(manifest).map(([, , , r]) => r), ["ok"]);
  assert.deepEqual(logins.map((l) => l.body.includes("logout")), [false], "届いたのはログインの 1 回だけ");
  assert.match(requestsText, /"method":"POST","url":"[^"]*\/session","decision":"blocked","reason":"write"/);
});

test("logged_out の連続は、撮れたページで数え直す", async () => {
  const { manifest } = await run({ include: ["/nonav1", "/nonav2", "/dashboard", "/nonav3", "/orders"], roles: [role("admin")] });
  assert.deepEqual(outcome(manifest).map(([p, , , r]) => [p, r]), [
    ["/nonav1", "logged_out"], ["/nonav2", "logged_out"], ["/dashboard", "ok"], ["/nonav3", "logged_out"], ["/orders", "ok"],
  ]);
});

test("ログインの途中でブラウザが落ちたら、manifest.json を書かずに例外にする", async () => {
  const browser = await launch();
  onLoginPage = () => { void browser.close(); };
  await assert.rejects(run({ include: ["/dashboard"], roles: [role("admin")], extra: { launchBrowser: async () => browser } }), /ブラウザが落ちました/);
});

test("撮影の途中で締め切りに当たったら、そのロールの残りと後のロールのページを timeout にし、manifest は取り込みの検査を通る", { timeout: 90_000 }, async () => {
  const deadline = Date.now() + 20_000;
  let written = 0;
  // 2 つ目のロールの最初の画像を書いた後、締め切りを過ぎるまで待つ
  const stall = (inner: Sink): Sink => ({
    put: async (name, data, type) => {
      await inner.put(name, data, type);
      if (name.endsWith(".png") && ++written === 3) await new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now() + 10)));
    },
  });
  const { manifest, events } = await run({ include: ["/dashboard", "/orders"], roles: [role("admin"), role("viewer")], extra: { deadline }, wrapSink: stall });
  assert.deepEqual(outcome(manifest).map(([p, r, , o]) => [p, r, o]), [
    ["/dashboard", "admin", "ok"], ["/orders", "admin", "ok"], ["/dashboard", "viewer", "ok"], ["/orders", "viewer", "timeout"],
  ]);
  assert.ok(events.some((e) => e.event === "task_deadline" && e.fields?.timedOutUrls === 1));
});

test("書き込みに間に合わない時刻にログイン切れを見つけたら、ログインし直さずにそのページをタイムアウトにして締め切りの件数に数える", async () => {
  expireOnce.add("/spa");
  // URL を変えないフォームなので、ログイン切れの判定は成功の要素を loginCheckMs まで待つ。その間に書き込みに間に合わない時刻を過ぎる
  const { manifest, events } = await run({
    include: ["/spa", "/dashboard"], roles: [role("admin")],
    extra: { deadline: Date.now() + 10 * 60_000, writeLimitMs: 10 * 60_000 - 2_000, limits: { loginCheckMs: 5_000 } },
  });
  assert.deepEqual(outcome(manifest).map(([p, , , r]) => [p, r]), [["/spa", "timeout"], ["/dashboard", "timeout"]]);
  assert.equal(sessionPosts(), 1, "ログインし直さない");
  assert.ok(events.some((e) => e.event === "task_deadline" && e.fields?.timedOutUrls === 2), JSON.stringify(events));
});

test("締め切りの後は、ログインに失敗すると分かっているロールを login_failed にし、まだシークレットを読んでいないロールは読まずに timeout にする", async () => {
  const deadline = Date.now() + 1_000;
  const calls: string[] = [];
  // 読み取りが締め切りをまたぐ（admin の画面幅の 2 つ目の単位は、締め切りの後に始まる）
  const slow: SecretSource = {
    read: async (name) => {
      calls.push(name);
      await new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now() + 10)));
      return Result.fail({ kind: "origin_mismatch", name });
    },
  };
  const { manifest } = await run({ include: ["/dashboard"], roles: [role("admin"), role("viewer")], viewports: ["desktop", "mobile"], secrets: slow, extra: { deadline } });
  assert.deepEqual(outcome(manifest).map(([, r, v, o]) => [r, v, o]), [
    ["admin", "desktop", "login_failed"], ["admin", "mobile", "login_failed"], ["viewer", "desktop", "timeout"], ["viewer", "mobile", "timeout"],
  ]);
  assert.deepEqual(calls, ["vg-s01-prod-admin"], "締め切りの後に viewer のシークレットを読まない");
});

test("締め切りを過ぎてから始まった撮影は、全てのロールと画面幅のページを timeout にし、manifest は取り込みの検査を通る", async () => {
  const { manifest, events } = await run({
    include: ["/dashboard", "/orders"], roles: [role("admin"), role("viewer")], viewports: ["desktop", "mobile"], extra: { deadline: Date.now() - 1 },
  });
  assert.equal(pagesOf(manifest).length, 8);
  assert.ok(outcome(manifest).every(([, , , r]) => r === "timeout"));
  assert.deepEqual(logins, [], "ログインもしない");
  assert.ok(events.some((e) => e.event === "task_deadline" && e.fields?.timedOutUrls === 2));
});
