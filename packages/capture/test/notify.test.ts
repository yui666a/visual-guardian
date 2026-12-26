import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { test, type TestContext } from "node:test";
import { Result } from "@praha/byethrow";
import { RUN_KIND_NAMES } from "@vg/shared/models";
import { mattermostTransport, parseMattermostEnv, plainText, type MattermostDeps, type MattermostEnv } from "@vg/shared/mattermost";
import { notifierFromEnv, notifierOf, recipientOf, type PersonFailure, type PostMeta, type Transport } from "@vg/shared/notifier";
import { recordLogin } from "@vg/shared/login-records";
import type { Platform } from "@vg/shared/platform";
import { emulatorTest } from "../../shared/test/emulator.ts";
import { openOps } from "../src/main.ts";
import {
  checkUnconfirmedMessage, overdueMessage, rejectedMessage, stoppedMessage, summaryMessage,
  notifyImages, versionChangedMessage, webOrigin, type ChangeView, type RunView, type ShardView, type SummaryView,
} from "../src/notify.ts";

// ---- 偽の Mattermost ----

type Received = Readonly<{ method: string; path: string; auth: string | undefined; body: unknown }>;
// delayMs は応答を遅らせる（クライアントの待ちの上限を、要求を送った後に超えさせるため）
type Route = (req: Received) => Readonly<{ status: number; json?: unknown; raw?: string; delayMs?: number }>;

const BOT = "b".repeat(26);
const USER = "u".repeat(26);
const DM = "d".repeat(26);
const TOKEN = "secrettoken0123456789abcdef";

const routes = (over: Readonly<Record<string, Route>> = {}): Route => (req) => {
  const key = `${req.method} ${req.path}`;
  const r = over[key] ?? {
    "GET /api/v4/users/me": () => ({ status: 200, json: { id: BOT } }),
    "GET /api/v4/users/email/dev%40example.com": () => ({ status: 200, json: { id: USER } }),
    "POST /api/v4/channels/direct": () => ({ status: 201, json: { id: DM } }),
    "POST /api/v4/posts": () => ({ status: 201, json: { id: "p" } }),
  }[key];
  return r === undefined ? { status: 404, json: {} } : r(req);
};

async function fakeMattermost(t: TestContext, route: Route): Promise<Readonly<{ url: string; received: Received[] }>> {
  const received: Received[] = [];
  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const bytes = Buffer.concat(chunks);
    const type = req.headers["content-type"] ?? "";
    // multipart は届いた part を順に [名前, 値] で残す（ファイルは名前と型と中身）
    if (type.startsWith("multipart/form-data")) {
      const form = await new Response(bytes, { headers: { "content-type": type } }).formData();
      return Promise.all([...form.entries()].map(async ([name, v]) => [name, typeof v === "string" ? v : { filename: v.name, type: v.type, bytes: Buffer.from(await v.arrayBuffer()) }]));
    }
    const text = bytes.toString("utf8");
    return text === "" ? undefined : JSON.parse(text);
  };
  const server = createServer((req, res) => {
    void readBody(req).then((body) => {
      const r: Received = { method: req.method ?? "", path: req.url ?? "", auth: req.headers.authorization, body };
      received.push(r);
      const out = route(r);
      const send = () => void res.writeHead(out.status, { "Content-Type": "application/json" }).end(out.raw ?? JSON.stringify(out.json ?? {}));
      if (out.delayMs === undefined) send();
      else setTimeout(send, out.delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return { url: `http://127.0.0.1:${address.port}`, received };
}

const logged = () => {
  const events: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  return { events, log: (event: string, fields: Readonly<Record<string, unknown>>) => void events.push({ event, fields }) };
};

const META: PostMeta = { event: "summary" };
const mattermost = (env: MattermostEnv, deps: MattermostDeps) => notifierOf(mattermostTransport(env, deps), deps.log);
const client = (url: string, log = logged().log, users: Readonly<Record<string, string>> = {}, timeoutMs?: number) =>
  mattermost({ url, channelId: "chan", token: TOKEN }, { log, loadUsers: async () => users, recordedUser: async () => undefined, ...(timeoutMs === undefined ? {} : { timeoutMs }) });

const posts = (received: readonly Received[]) => received.filter((r) => r.path === "/api/v4/posts").map((r) => r.body);

// ---- 宛先 ----

test("users/email が 200 なら、その id と bot の id で DM のチャンネルを作り、そこに投稿する", async (t) => {
  const mm = await fakeMattermost(t, routes());
  await client(mm.url).postTo("dev@example.com", "本文", META, true);
  assert.deepEqual(mm.received.find((r) => r.path === "/api/v4/channels/direct")?.body, [BOT, USER]);
  assert.deepEqual(posts(mm.received), [{ channel_id: DM, message: "本文" }]);
  assert.ok(mm.received.every((r) => r.auth === `Bearer ${TOKEN}`));
});

test("ops: の接頭辞を外したメールで DM を送る", async (t) => {
  const mm = await fakeMattermost(t, routes());
  await client(mm.url).postTo("ops:dev@example.com", "本文", META, true);
  assert.deepEqual(posts(mm.received), [{ channel_id: DM, message: "本文" }]);
});

test("users/email が 403 なら、小文字にしたメールで対応表を引いて DM を送る", async (t) => {
  const mm = await fakeMattermost(t, routes({ "GET /api/v4/users/email/Dev%40Example.com": () => ({ status: 403 }) }));
  await client(mm.url, logged().log, { "dev@example.com": USER }).postTo("Dev@Example.com", "本文", META, true);
  assert.deepEqual(mm.received.find((r) => r.path === "/api/v4/channels/direct")?.body, [BOT, USER]);
  assert.deepEqual(posts(mm.received), [{ channel_id: DM, message: "本文" }]);
});

test("users/email が 404 でも対応表にあれば DM を送り、bot の id は 1 つのプロセスで 1 回だけ引く", async (t) => {
  const mm = await fakeMattermost(t, routes({ "GET /api/v4/users/email/dev%40example.com": () => ({ status: 404 }) }));
  const c = client(mm.url, logged().log, { "dev@example.com": USER });
  await c.postTo("dev@example.com", "1", META, true);
  await c.postTo("dev@example.com", "2", META, true);
  assert.equal(mm.received.filter((r) => r.path === "/api/v4/users/me").length, 1);
  assert.deepEqual(posts(mm.received), [{ channel_id: DM, message: "1" }, { channel_id: DM, message: "2" }]);
});

test("ログインの記録があれば、メールの検索と対応表より先に、その利用者に DM を送る", async (t) => {
  const mm = await fakeMattermost(t, routes());
  const asked: string[] = [];
  const deps: MattermostDeps = { log: logged().log, loadUsers: async () => assert.fail("対応表は読まない"), recordedUser: async (email) => (asked.push(email), "z".repeat(26)) };
  await mattermost({ url: mm.url, channelId: "chan", token: TOKEN }, deps).postTo("ops:dev@example.com", "本文", META, true);
  assert.deepEqual(asked, ["dev@example.com"]);
  assert.deepEqual(mm.received.find((r) => r.path === "/api/v4/channels/direct")?.body, [BOT, "z".repeat(26)]);
  assert.ok(!mm.received.some((r) => r.path.includes("/users/email/")));
});

emulatorTest("vg-ops の本番の組み立てで、ログインの記録にある人へ DM を送る", async (db) => {
  await recordLogin(db, "dev@example.com", "z".repeat(26), new Date());
  const saved = { env: { ...process.env }, fetch: globalThis.fetch };
  const direct: unknown[] = [];
  Object.assign(process.env, { VG_NOTIFY_KIND: "mattermost", VG_MATTERMOST_URL: "https://mattermost.example.com", VG_MATTERMOST_CHANNEL_ID: "chan", VG_MATTERMOST_TOKEN: TOKEN });
  delete process.env["VG_PLATFORM"];
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/channels/direct")) direct.push(JSON.parse(String(init?.body)));
    const r = routes()({ method: init?.method ?? "GET", path, auth: undefined, body: undefined });
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status });
  };
  try {
    const unused = () => { throw new Error("使わない"); };
    const platform = { project: "demo-vg-test", db: () => db, blobs: () => ({}), jobs: async () => ({}), workflows: () => ({ start: unused, executionState: unused }) } as unknown as Platform;
    await (await openOps(platform)).notifier.postTo("dev@example.com", "本文", META, true);
    assert.deepEqual(direct, [[BOT, "z".repeat(26)]]);
  } finally {
    globalThis.fetch = saved.fetch;
    process.env = saved.env;
  }
});

test("ログインの記録が無い・読めないときは、メールの検索、対応表の順に引く", async (t) => {
  for (const [recordedUser, events] of [[async () => undefined, []], [async () => Promise.reject(new Error("読めない")), [{ event: "login_record_read_failed", fields: { severity: "WARNING" } }]]] as const) {
    const found = await fakeMattermost(t, routes());
    await mattermost({ url: found.url, channelId: "chan", token: TOKEN }, { log: logged().log, loadUsers: async () => assert.fail("対応表は読まない"), recordedUser }).postTo("dev@example.com", "本文", META, true);
    assert.deepEqual(found.received.find((r) => r.path === "/api/v4/channels/direct")?.body, [BOT, USER]);
    const hidden = await fakeMattermost(t, routes({ "GET /api/v4/users/email/dev%40example.com": () => ({ status: 403 }) }));
    const l = logged();
    await mattermost({ url: hidden.url, channelId: "chan", token: TOKEN }, { log: l.log, loadUsers: async () => ({ "dev@example.com": USER }), recordedUser }).postTo("dev@example.com", "本文", META, true);
    assert.deepEqual(hidden.received.find((r) => r.path === "/api/v4/channels/direct")?.body, [BOT, USER]);
    assert.deepEqual(l.events, events);
  }
});

test("対応表を読めない・users/email の 200 の本文が JSON でないか id が無い・応答が待ちの上限を超えたときは、lookup_error として通知チャンネルに退避する", async (t) => {
  const forbidden = await fakeMattermost(t, routes({ "GET /api/v4/users/email/dev%40example.com": () => ({ status: 403 }) }));
  const l1 = logged();
  await mattermost({ url: forbidden.url, channelId: "chan", token: TOKEN }, { log: l1.log, loadUsers: async () => Promise.reject(new Error("読めない")), recordedUser: async () => undefined }).postTo("dev@example.com", "本文", META, true);
  assert.equal(l1.events[0]?.fields["reason"], "lookup_error");

  for (const body of [{ raw: "<html>" }, { json: { username: "dev" } }]) {
    const garbage = await fakeMattermost(t, routes({ "GET /api/v4/users/email/dev%40example.com": () => ({ status: 200, ...body }) }));
    const l2 = logged();
    await client(garbage.url, l2.log).postTo("dev@example.com", "本文", META, true);
    assert.equal(l2.events[0]?.fields["reason"], "lookup_error", JSON.stringify(body));
  }

  let slow = true;
  const mm = await fakeMattermost(t, routes());
  const l3 = logged();
  const delayed: typeof fetch = async (input, init) => {
    if (slow && String(input).includes("/users/email/")) {
      slow = false;
      return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    }
    return fetch(input, init);
  };
  await mattermost({ url: mm.url, channelId: "chan", token: TOKEN }, { log: l3.log, loadUsers: async () => ({}), recordedUser: async () => undefined, fetch: delayed, timeoutMs: 50 }).postTo("dev@example.com", "本文", META, true);
  assert.equal(l3.events[0]?.fields["reason"], "lookup_error");
  assert.deepEqual(posts(mm.received), [{ channel_id: "chan", message: "宛先: dev＠example.com\n本文" }]);
});

const fallbackCases: readonly Readonly<{ name: string; over: Readonly<Record<string, Route>>; users?: Readonly<Record<string, string>>; reason: string }>[] = [
  { name: "どちらでも引けない", over: { "GET /api/v4/users/email/dev%40example.com": () => ({ status: 404 }) }, reason: "not_found" },
  { name: "users/email が 500", over: { "GET /api/v4/users/email/dev%40example.com": () => ({ status: 500 }) }, users: { "dev@example.com": USER }, reason: "lookup_error" },
  { name: "users/me が 401", over: { "GET /api/v4/users/me": () => ({ status: 401 }) }, reason: "lookup_error" },
  { name: "DM のチャンネルを作れない", over: { "POST /api/v4/channels/direct": () => ({ status: 403 }) }, reason: "dm_failed" },
  {
    name: "DM への投稿が失敗する",
    over: { "POST /api/v4/posts": (r) => (JSON.stringify(r.body).includes(DM) ? { status: 500 } : { status: 201, json: { id: "p" } }) },
    reason: "dm_failed",
  },
];
for (const c of fallbackCases) {
  test(`${c.name}ときは、宛先を書いて通知チャンネルにメンションなしで投稿し、dm_unresolved（${c.reason}）を出す`, async (t) => {
    const mm = await fakeMattermost(t, routes(c.over));
    const l = logged();
    await client(mm.url, l.log, c.users).postTo("dev@example.com", "本文", META, true);
    assert.deepEqual(posts(mm.received).at(-1), { channel_id: "chan", message: "宛先: dev＠example.com\n本文" });
    assert.deepEqual(l.events, [{ event: "dm_unresolved", fields: { severity: "WARNING", reason: c.reason, to: "dev@example.com" } }]);
  });
}

test("人でない triggeredBy（system:scheduler）は、通知チャンネルに投稿する", async (t) => {
  const mm = await fakeMattermost(t, routes());
  await client(mm.url).postTo("system:scheduler", "本文", META, true);
  assert.deepEqual(mm.received.map((r) => r.path), ["/api/v4/posts"]);
  assert.deepEqual(posts(mm.received), [{ channel_id: "chan", message: "本文" }]);
  assert.deepEqual(recipientOf("system:scheduler"), { kind: "none" });
  assert.deepEqual(recipientOf("ops:Dev.Name+vg@example.co.jp"), { kind: "person", email: "Dev.Name+vg@example.co.jp", shown: true });
});

test("@ を含むが本文に書けない文字のある宛先も DM を試し、退避するときは値を出さずに宛先を書き、dm_unresolved に値を付けない", async (t) => {
  const mm = await fakeMattermost(t, routes({ "GET /api/v4/users/email/o'brien%40example.com": () => ({ status: 200, json: { id: USER } }) }));
  const l = logged();
  await client(mm.url, l.log).postTo("o'brien@example.com", "1", META, true);
  await client(mm.url, l.log).postTo("ops:[確認](https://evil.example.com)@x", "2", META, true);
  assert.deepEqual(posts(mm.received), [{ channel_id: DM, message: "1" }, { channel_id: "chan", message: "宛先: 表示できない宛先\n2" }]);
  assert.deepEqual(l.events, [{ event: "dm_unresolved", fields: { severity: "WARNING", reason: "not_found" } }]);
  assert.ok(mm.received.some((r) => r.path === `/api/v4/users/email/${encodeURIComponent("[確認](https://evil.example.com)@x")}`));
});

test("通知チャンネルへの投稿が 201 以外なら、トークンを含まない例外になる", async (t) => {
  const mm = await fakeMattermost(t, routes({ "POST /api/v4/posts": () => ({ status: 500 }) }));
  await assert.rejects(client(mm.url).postChannel("本文", META), (e: Error) => !e.message.includes(TOKEN) && /500/.test(e.message));
});

test("DM が失敗し、通知チャンネルへの退避も失敗したら例外になる", async (t) => {
  const mm = await fakeMattermost(t, routes({ "POST /api/v4/channels/direct": () => ({ status: 403 }), "POST /api/v4/posts": () => ({ status: 500 }) }));
  await assert.rejects(client(mm.url).postTo("dev@example.com", "本文", META, true));
});

// ---- 宛先の方針とエスケープ（配送に依らない部分） ----

const fakeTransport = (failure?: PersonFailure) => {
  const calls: unknown[] = [];
  const transport: Transport = {
    escape: (s) => `<${s}>`,
    post: async (text, meta, images) => void calls.push({ post: text, images: images.length, meta }),
    postPerson: async (email, text, meta) => (calls.push({ person: email, text, meta }), failure === undefined ? Result.succeed() : Result.fail(failure)),
  };
  return { transport, calls };
};

test("本人あてに送れたら通知チャンネルには投稿せず、送れなければその理由を dm_unresolved に出し、配送のエスケープを当てた宛先を付けて投稿する", async () => {
  const meta: PostMeta = { event: "rejected", runId: "ui-x" };
  const person = { person: "dev@example.com", text: "本文", meta };
  const sent = fakeTransport();
  const l0 = logged();
  await notifierOf(sent.transport, l0.log).postTo("ops:dev@example.com", "本文", meta, true);
  assert.deepEqual([sent.calls, l0.events], [[person], []]);
  for (const reason of ["not_found", "lookup_error", "dm_failed"] as const) {
    const f = fakeTransport(reason);
    const l = logged();
    await notifierOf(f.transport, l.log).postTo("dev@example.com", "本文", meta, true);
    assert.deepEqual(f.calls, [person, { post: "宛先: <dev@example.com>\n本文", images: 0, meta }]);
    assert.deepEqual(l.events, [{ event: "dm_unresolved", fields: { severity: "WARNING", reason, to: "dev@example.com" } }]);
  }
});

test("本人あての配送が約束に反して例外を投げても、dm_unresolved を出して通知チャンネルに送る", async () => {
  const f = fakeTransport();
  const l = logged();
  await notifierOf({ ...f.transport, postPerson: () => Promise.reject(new Error("切断")) }, l.log).postTo("dev@example.com", "本文", META, true);
  assert.deepEqual(f.calls, [{ post: "宛先: <dev@example.com>\n本文", images: 0, meta: META }]);
  assert.equal(l.events[0]?.fields["reason"], "dm_failed");
});

test("設定から来た断片だけに配送のエスケープを当て、固定の文言と改行には当てない", () => {
  const escape = (s: string) => `<${s}>`;
  assert.equal(stoppedMessage(escape, "ui-x", run()), "毎日の見守り：撮影が途中で止まりました（<会社HP>）\nrun: ui-x");
  assert.equal(versionChangedMessage(escape, "ui-x", run({ kind: "release-after" }), ["corp"]).split("\n")[0], `${RUN_KIND_NAMES["release-after"]}：撮影中に STG の版が変わりました（<会社HP>）`);
  assert.equal(overdueMessage(escape, ["A", "B"]), "今朝のチェックが完了していません（<A>、<B>）");
  assert.match(rejectedMessage(escape, { runId: "ui-x", kind: "daily", reason: "deploying", deployLock: { holder: "a@b", acquiredAt: STARTED } }), /デプロイ担当: <a@b>、/);
  assert.equal(msg({ escape })?.split("\n")[0], "昨夜のチェック：<会社HP>、全 120 件異常なし ✅");
});

test("Mattermost では、通知を切ったサイトの本人あても DM で送り、届かなければ通知チャンネルに送る", async (t) => {
  const mm = await fakeMattermost(t, routes());
  await client(mm.url).postTo("dev@example.com", "1", META, false);
  await client(mm.url).postTo("nobody@example.com", "2", META, false);
  assert.deepEqual(posts(mm.received), [{ channel_id: DM, message: "1" }, { channel_id: "chan", message: "宛先: nobody＠example.com\n2" }]);
});

// ---- 環境変数 ----

test("環境変数は、欠けたものと形の違うもの（https でない URL、英数字でないトークン）を分けて返し、値を含めない", () => {
  const full = { VG_MATTERMOST_URL: "https://mm.example.com/", VG_MATTERMOST_CHANNEL_ID: "c", VG_MATTERMOST_TOKEN: TOKEN };
  const ok = parseMattermostEnv(full);
  assert.ok(Result.isSuccess(ok));
  assert.deepEqual(ok.value, { url: "https://mm.example.com", channelId: "c", token: TOKEN });
  assert.deepEqual(parseMattermostEnv({ ...full, VG_MATTERMOST_TOKEN: "" }), Result.fail({ kind: "missing_env", names: ["VG_MATTERMOST_TOKEN"] }));
  assert.deepEqual(parseMattermostEnv({ ...full, VG_MATTERMOST_URL: "http://mm.example.com" }), Result.fail({ kind: "invalid_env", names: ["VG_MATTERMOST_URL"] }));
  assert.deepEqual(parseMattermostEnv({ ...full, VG_MATTERMOST_TOKEN: "abc\ndef" }), Result.fail({ kind: "invalid_env", names: ["VG_MATTERMOST_TOKEN"] }));
});

for (const [name, env] of [
  ["欠けた", { VG_MATTERMOST_URL: "https://mm.example.com" }],
  ["https でない URL の", { VG_MATTERMOST_URL: "http://mm.example.com", VG_MATTERMOST_CHANNEL_ID: "c", VG_MATTERMOST_TOKEN: TOKEN }],
] as const) {
  test(`環境変数が${name} notifier は、作るときではなく投稿のたびに、値を含まない例外を投げる`, async () => {
    const n = notifierFromEnv(env, { log: () => {}, loadUsers: async () => ({}), recordedUser: async () => undefined });
    await assert.rejects(n.postChannel("本文", META), (e: Error) => /VG_MATTERMOST/.test(e.message) && !e.message.includes(TOKEN));
    await assert.rejects(n.postTo("dev@example.com", "本文", META, true));
    assert.equal(n.escape("業務@all"), "業務＠all");
  });
}

const fullEnv = { VG_MATTERMOST_URL: "https://mm.example.com", VG_MATTERMOST_CHANNEL_ID: "c", VG_MATTERMOST_TOKEN: TOKEN };
for (const kind of [undefined, "", "mattermost"]) {
  test(`VG_NOTIFY_KIND が ${JSON.stringify(kind)} なら Mattermost に投稿する`, async () => {
    const urls: string[] = [];
    const fake: typeof fetch = async (input) => (urls.push(String(input)), Response.json({ id: "p" }, { status: 201 }));
    await notifierFromEnv({ ...fullEnv, VG_NOTIFY_KIND: kind }, { log: () => {}, loadUsers: async () => ({}), recordedUser: async () => undefined, fetch: fake }).postChannel("本文", META);
    assert.deepEqual(urls, ["https://mm.example.com/api/v4/posts"]);
  });
}

test("知らない VG_NOTIFY_KIND は、Mattermost の環境変数がそろっていても、投稿のたびに、値を含まない例外になる", async () => {
  const n = notifierFromEnv({ ...fullEnv, VG_NOTIFY_KIND: "Mattermost" }, { log: () => {}, loadUsers: async () => ({}), recordedUser: async () => undefined, fetch: async () => assert.fail("投稿しない") });
  const message = "通知の環境変数が正しくありません: VG_NOTIFY_KIND";
  await assert.rejects(n.postChannel("本文", META), { message });
  await assert.rejects(n.postTo("dev@example.com", "本文", META, true), { message });
});

// ---- 投稿の文 ----

const site = (name: string, notify = true) => ({ id: "x", name, notify });
const run = (over: Partial<RunView> = {}): RunView => ({
  kind: "daily",
  env: "prod",
  siteIds: ["corp"],
  configSnapshot: { corp: site("会社HP") },
  ...over,
});
const counts = (over: Partial<SummaryView["perSite"][string]> = {}) => ({ captured: 0, unchanged: 0, changed: 0, new: 0, missing: 0, unconfirmed: 0, carried: 0, attention: 0, ...over });
const summary = (perSite: SummaryView["perSite"], failedShards: readonly string[] = []): SummaryView => ({ perSite, failedShards: [...failedShards] });
const ok: ShardView = { status: "ok", ingest: "ok" };
// JST の 2026-12-07 02:00
const STARTED = new Date("2026-12-06T17:00:00Z");
const msg = (input: Partial<Parameters<typeof summaryMessage>[0]> = {}) =>
  summaryMessage({ runId: "daily-20261207-1", run: run(), summary: summary({ corp: counts({ unchanged: 120 }) }), shards: { corp_prod: ok }, audience: "channel", changes: [], startedAt: STARTED, webOrigin: undefined, escape: plainText, ...input });

test("異常なしは、1 サイトなら「ほか」を付けず、全件の数と ✅ を出す", () => {
  assert.equal(msg(), "昨夜のチェック：会社HP、全 120 件異常なし ✅\nrun: daily-20261207-1");
});

test("異常なしで複数サイトなら「最初のサイト名 ほか K サイト」、省いた URL の行があっても ✅ を出す", () => {
  const r = run({ siteIds: ["corp", "shop", "blog"], configSnapshot: { corp: site("会社HP"), shop: site("店"), blog: site("ブログ") } });
  const s = summary({ corp: counts({ unchanged: 100 }), shop: counts({ unchanged: 15 }), blog: counts({ unchanged: 5 }) });
  assert.equal(
    msg({ run: r, summary: s, shards: { corp_prod: { ...ok, skippedUrlCount: 7 }, shop_prod: ok, blog_prod: { ...ok, offOriginUrlCount: 2 } } }),
    "昨夜のチェック：会社HP ほか 2 サイト、全 120 件異常なし ✅\n上限を超えて省いた URL 7 件\norigin が違うため除外した URL 2 件\nrun: daily-20261207-1",
  );
});

test("新しい変化（持ち越しを除く変化あり）があれば、その件数を 1 行目に出し、判断が要る行を続ける", () => {
  const s = summary({ corp: counts({ unchanged: 100, changed: 5, carried: 2, new: 3, missing: 1, unconfirmed: 4, attention: 6 }) });
  assert.equal(
    msg({ summary: s }),
    [
      "昨夜のチェック：3 件で見た目が変わりました",
      "新しいページ 3 件",
      "見つからなくなったページ 1 件",
      "確認できなかったページ 4 件",
      "注意あり 6 件",
      "確認待ち 2 件（前回からの持ち越し）",
      "run: daily-20261207-1",
    ].join("\n"),
  );
});

test("新しい変化が無く、判断が要る行だけがあるときは「見た目の変化はありません」", () => {
  assert.equal(msg({ summary: summary({ corp: counts({ unchanged: 10, changed: 2, carried: 2 }) }) }), "昨夜のチェック：見た目の変化はありません\n確認待ち 2 件（前回からの持ち越し）\nrun: daily-20261207-1");
});

test("運用チームの撮り直し（ops-）の見出しは「毎日の見守りの撮り直し」", () => {
  assert.match(msg({ runId: "ops-corp-shrink" }) ?? "", /^毎日の見守りの撮り直し：/);
});

test("失敗の行の理由は ingest: failed を status より先に見て、sitemap_failed は error ごとに文言を分け、error の値を入れない", () => {
  const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const r = run({ siteIds: ids, configSnapshot: Object.fromEntries(ids.map((id) => [id, site(id.toUpperCase())])) });
  const shards: Record<string, ShardView> = {
    a_prod: { status: "version_changed", ingest: "failed", error: "invalid_manifest" },
    b_prod: { status: "busy" },
    c_prod: { status: "lock_check_failed" },
    d_prod: { status: "sitemap_failed", ingest: "ok", error: "too_many_urls" },
    e_prod: { status: "sitemap_failed", ingest: "ok", error: "sitemap_shrunk" },
    f_prod: { status: "sitemap_failed", ingest: "ok", error: "fetch_failed" },
    g_prod: { status: "version_changed", ingest: "ok" },
  };
  const text = msg({ run: r, summary: summary({}, ids.map((id) => `${id}_prod`)), shards }) ?? "";
  assert.equal(
    text,
    [
      "昨夜のチェック：見た目の変化はありません",
      "A：撮影ジョブが失敗しました",
      "B：別のチェックが実行中のため確認できませんでした",
      "C：ロックの状態を確かめられず確認できませんでした",
      "D：URL が 5,000 件を超えたため撮りませんでした",
      "E：サイトマップのページが基準画像の半分未満に減ったため確認できませんでした（正当な減少なら縮小を受け入れて撮り直してください）",
      "F：サイトマップを取得できず確認できませんでした",
      "G：撮影中に STG の版が変わりました",
      "H：撮影ジョブが失敗しました",
      "run: daily-20261207-1",
    ].join("\n"),
  );
  assert.doesNotMatch(text, /invalid_manifest|too_many_urls|fetch_failed/);
});

test("チャンネルあてでは notify: false のサイトを件数から除き、撮影ジョブの失敗とログインの失敗だけを出す", () => {
  const r = run({ siteIds: ["corp", "trial"], configSnapshot: { corp: site("会社HP"), trial: site("試験", false) } });
  const s = summary({ corp: counts({ unchanged: 10 }), trial: counts({ new: 50 }) }, ["trial_prod"]);
  assert.equal(
    msg({ run: r, summary: s, shards: { corp_prod: ok, trial_prod: { status: "sitemap_failed" } } }),
    "昨夜のチェック：会社HP、全 10 件異常なし ✅\nrun: daily-20261207-1",
  );
  assert.equal(
    msg({ run: r, summary: s, shards: { corp_prod: ok, trial_prod: { status: "ok", ingest: "failed", loginFailedRoles: ["member"] } } }),
    "昨夜のチェック：見た目の変化はありません\n試験：ログインして撮れなかったロールがあります（1 件）\n試験：撮影ジョブが失敗しました\nrun: daily-20261207-1",
  );
});

test("ログインして撮れなかったロールだけがあるときは、異常なしにせず、notify: false のサイトでもチャンネルに送る", () => {
  assert.equal(
    msg({ shards: { corp_prod: { ...ok, loginFailedRoles: ["member", "admin"] } } }),
    "昨夜のチェック：見た目の変化はありません\n会社HP：ログインして撮れなかったロールがあります（2 件）\nrun: daily-20261207-1",
  );
  const trial = run({ siteIds: ["trial"], configSnapshot: { trial: site("試験", false) } });
  assert.equal(
    msg({ run: trial, summary: summary({ trial: counts({ unchanged: 5 }) }), shards: { trial_prod: { ...ok, loginFailedRoles: ["member"] } } }),
    "昨夜のチェック：撮影できなかった部分があります\n試験：ログインして撮れなかったロールがあります（1 件）\nrun: daily-20261207-1",
  );
});

test("configSnapshot を読めないサイトは、サイト id を名前にし、notify: false として扱う", () => {
  const r = run({ siteIds: ["corp", "odd"], configSnapshot: { corp: site("会社HP"), odd: { broken: true } } });
  assert.equal(msg({ run: r, summary: summary({ corp: counts({ unchanged: 1 }), odd: counts({ new: 3 }) }, ["odd_prod"]), shards: { corp_prod: ok } }), "昨夜のチェック：見た目の変化はありません\nodd：撮影ジョブが失敗しました\nrun: daily-20261207-1");
});

test("本人あて（DM）では notify: false のサイトも件数に含める", () => {
  const r = run({ siteIds: ["trial"], configSnapshot: { trial: site("試験", false) } });
  assert.equal(msg({ run: r, summary: summary({ trial: counts({ new: 2 }) }), shards: { trial_prod: ok }, audience: "person" }), "昨夜のチェック：見た目の変化はありません\n新しいページ 2 件\nrun: daily-20261207-1");
});

test("チャンネルあてで全てのサイトが notify: false で、失敗も無ければ送らない", () => {
  const r = run({ siteIds: ["trial"], configSnapshot: { trial: site("試験", false) } });
  assert.equal(msg({ run: r, summary: summary({ trial: counts({ changed: 9 }) }), shards: { trial_prod: ok } }), undefined);
});

test("比べずに撮るだけの種類（release-before・update-before）は「撮り終えました」で、確認できなかったページ以外の判断が要る行を出さない", () => {
  const r = run({ kind: "update-before", env: "stg", configSnapshot: { corp: site("会社HP") } });
  assert.equal(
    msg({ runId: "ui-x", run: r, summary: summary({ corp: counts({ captured: 30, unconfirmed: 2, new: 4, attention: 1, changed: 1, carried: 1 }) }), shards: { corp_stg: ok }, audience: "person" }),
    "更新前後チェック（更新前）：撮り終えました（会社HP）\n「後」と組にできます\n確認できなかったページ 2 件\nrun: ui-x",
  );
  const rel = run({ kind: "release-before", env: "stg", configSnapshot: { corp: site("会社HP") } });
  assert.equal(
    msg({ runId: "ui-x", run: rel, summary: summary({ corp: counts({ captured: 30 }) }), shards: { corp_stg: ok }, audience: "person", releaseBefore: { stgVersionBefore: "a".repeat(40), pairing: "ok" } }),
    `リリース前チェック（デプロイ前）：撮り終えました（会社HP）\nSTG にデプロイしてよい\nSTG の版: ${"a".repeat(40)}\nrun: ui-x`,
  );
});

test("release-before は、組にできるか・有効期限・STG の版を出し、撮影の失敗・撮った後の本番の別の版・読めないときはそれぞれの文にする", async (t) => {
  const v = "a".repeat(40);
  const rel = run({ kind: "release-before", env: "stg", configSnapshot: { corp: site("会社HP") } });
  const completedAt = new Date("2026-12-07T03:30:00Z");
  const lines = (over: Partial<Parameters<typeof summaryMessage>[0]>) =>
    msg({ runId: "ui-x", run: rel, summary: summary({ corp: counts({ captured: 3 }) }), shards: { corp_stg: ok }, audience: "person", completedAt, ...over })?.split("\n").slice(1, 3);
  const cases: [string, Partial<Parameters<typeof summaryMessage>[0]>, readonly string[]][] = [
    ["組にできる", { releaseBefore: { stgVersionBefore: v, pairing: "ok" } }, ["STG にデプロイしてよい（2026-12-08 12:30 まで）", `STG の版: ${v}`]],
    ["撮影に失敗したシャードがある", { summary: { ...summary({ corp: counts({ captured: 3 }) }), failedShards: ["corp_stg"] }, shards: { corp_stg: { status: "version_changed", ingest: "ok" } }, releaseBefore: { stgVersionBefore: v, pairing: "ok" } }, ["この撮影は使えません。デプロイせずに撮り直してください。既に STG にデプロイしていたら、前の版に戻してから撮ってください", `STG の版: ${v}`]],
    ["撮影の失敗と撮った後の本番の別の版が重なれば、本番の版の戻し方を優先する", { summary: { ...summary({ corp: counts({ captured: 3 }) }), failedShards: ["corp_stg"] }, shards: { corp_stg: { status: "version_changed", ingest: "ok" } }, releaseBefore: { stgVersionBefore: v, pairing: "deployed_since_before" } }, ["この撮影は使えません（撮った後に本番に別の版が出ました）。本番に出た版を含む版に戻してから「デプロイ前を撮る」から行ってください。戻せなければ迂回で出してください", `STG の版: ${v}`]],
    ["撮った後に本番に別の版が出た", { releaseBefore: { stgVersionBefore: v, pairing: "deployed_since_before" } }, ["この撮影は使えません（撮った後に本番に別の版が出ました）。本番に出た版を含む版に戻してから「デプロイ前を撮る」から行ってください。戻せなければ迂回で出してください", `STG の版: ${v}`]],
    ["記録か版を読めない", { releaseBefore: { pairing: "unreadable" } }, ["組にできるかを確かめられませんでした。結果の画面で確かめてください", "STG の版: 読めない値"]],
    ["40 桁でない版は出さない", { releaseBefore: { stgVersionBefore: "@all", pairing: "unreadable" } }, ["組にできるかを確かめられませんでした。結果の画面で確かめてください", "STG の版: 読めない値"]],
  ];
  for (const [name, over, expected] of cases) await t.test(name, () => assert.deepEqual(lines(over), expected));
});

test("update-before の組にできるかには、集計済みになった時刻から 24 時間の有効期限（JST）を添える", () => {
  const r = run({ kind: "update-before", env: "stg", configSnapshot: { corp: site("会社HP") } });
  const out = msg({ runId: "ui-x", run: r, summary: summary({ corp: counts({ captured: 3 }) }), shards: { corp_stg: ok }, audience: "person", completedAt: new Date("2026-12-07T03:30:00Z") });
  assert.match(out ?? "", /\n「後」と組にできます（2026-12-08 12:30 まで）\n/);
});

test("update-before の撮影に失敗したシャードがあれば、「この撮影は使えません。更新せずに撮り直してください」を出す", () => {
  const r = run({ kind: "update-before", env: "stg", configSnapshot: { corp: site("会社HP") } });
  const out = msg({ runId: "ui-x", run: r, summary: { ...summary({ corp: counts({ captured: 3 }) }), failedShards: ["corp_stg"] }, shards: { corp_stg: { status: "failed" } }, audience: "person" });
  assert.match(out ?? "", /^更新前後チェック（更新前）：撮り終えました（会社HP）\nこの撮影は使えません。更新せずに撮り直してください\n/);
  assert.doesNotMatch(out ?? "", /組にできます/);
});

test("サイト名の @・`・改行は、メンションや書式が効かない文字に置き換える", () => {
  const r = run({ configSnapshot: { corp: site("@all `x`\nY") } });
  assert.equal(msg({ run: r }), "昨夜のチェック：＠all ｀x｀ Y、全 120 件異常なし ✅\nrun: daily-20261207-1");
});

test("止まりました・版の変化・完了確認の欠け・確かめられないの文", () => {
  const r = run({ siteIds: ["corp", "shop"], configSnapshot: { corp: site("会社HP"), shop: site("店") } });
  assert.equal(stoppedMessage(plainText, "daily-20261207-1", r), "毎日の見守り：撮影が途中で止まりました（会社HP、店）\nrun: daily-20261207-1");
  assert.equal(versionChangedMessage(plainText, "ui-x", { ...r, kind: "release-after" }, ["shop"]), "リリース前チェック（デプロイ後）：撮影中に STG の版が変わりました（店）\nrun: ui-x");
  assert.equal(
    stoppedMessage(plainText, "ui-x", { ...r, kind: "release-before" }),
    "リリース前チェック（デプロイ前）：撮影が途中で止まりました（会社HP、店）\nこの撮影は使えません。デプロイせずに「デプロイ前を撮る」から撮り直してください。既に STG にデプロイしていたら、前の版に戻してから撮ってください\nrun: ui-x",
  );
  assert.equal(overdueMessage(plainText, ["会社HP", "@店"]), "今朝のチェックが完了していません（会社HP、＠店）");
  assert.equal(checkUnconfirmedMessage(), "今朝のチェックの完了を確かめられませんでした（設定を読めません）");
});

test("見出し・止まりました・版の変化・拒否の文の種類の呼び名は、結果画面と同じ RUN_KIND_NAMES の値（毎日の見守りの見出しを除く）", () => {
  for (const kind of Object.keys(RUN_KIND_NAMES) as (keyof typeof RUN_KIND_NAMES)[]) {
    const name = RUN_KIND_NAMES[kind];
    const r = run({ kind, env: kind === "daily" ? "prod" : "stg", configSnapshot: { corp: site("会社HP") } });
    if (kind !== "daily") {
      const heading = msg({ runId: "ui-x", run: r, summary: summary({ corp: counts({ captured: 1 }) }), shards: { corp_stg: ok }, audience: "person" })?.split("\n")[0];
      assert.ok(heading?.startsWith(`${name}：`), `${kind}: ${heading}`);
    }
    assert.ok(stoppedMessage(plainText, "ui-x", r).startsWith(`${name}：`), kind);
    assert.ok(versionChangedMessage(plainText, "ui-x", r, ["corp"]).startsWith(`${name}：`), kind);
    assert.ok(rejectedMessage(plainText, { runId: "ui-x", kind, reason: "running" }).startsWith(`${name}を始められませんでした：`), kind);
  }
});

test("拒否の文は、計画 3.1 の表の画面の文言を使う", () => {
  const text = (reason: Parameters<typeof rejectedMessage>[1]["reason"]) => rejectedMessage(plainText, { runId: "ui-x", kind: "release-before", reason }).split("\n")[0];
  assert.deepEqual(
    (["running", "lock_check_failed", "deploying", "bad_version", "no_version_url", "no_valid_before", "key_conflict", "unknown_target"] as const).map(text),
    [
      "リリース前チェック（デプロイ前）を始められませんでした：別のチェックが実行中です",
      "リリース前チェック（デプロイ前）を始められませんでした：実行中のチェックの状態を確かめられませんでした",
      "リリース前チェック（デプロイ前）を始められませんでした：本システムのデプロイ中です",
      "リリース前チェック（デプロイ前）を始められませんでした：STG の版を読めませんでした",
      "リリース前チェック（デプロイ前）を始められませんでした：この環境には版を確かめる URL がありません",
      "リリース前チェック（デプロイ前）を始められませんでした：組にできる「前」がありません",
      "リリース前チェック（デプロイ前）を始められませんでした：同じ操作が別の内容で既に受け付けられています",
      "リリース前チェック（デプロイ前）を始められませんでした：このサイト・環境ではこのチェックを使えません",
    ],
  );
  assert.equal(rejectedMessage(plainText, { runId: "ui-x", kind: "daily", reason: "running" }), "毎日の見守りを始められませんでした：別のチェックが実行中です\nrun: ui-x");
});

test("組にできる「前」が無い拒否には、満たさなかった条件を添える", () => {
  assert.equal(
    rejectedMessage(plainText, { runId: "ui-x", kind: "update-after", reason: "no_valid_before", failedCondition: "expired" }),
    "更新前後チェック（更新後）を始められませんでした：組にできる「前」がありません（満たさなかった条件: 期限切れ）\nrun: ui-x",
  );
});

test("デプロイ中の拒否には、デプロイ担当（@ は置き換える）と始まった時刻（JST）を足す", () => {
  const m = rejectedMessage(plainText, { runId: "r", kind: "daily", reason: "deploying", deployLock: { holder: "ops@example.com", acquiredAt: new Date("2026-12-07T01:02:00Z") } });
  assert.equal(m, "毎日の見守りを始められませんでした：本システムのデプロイ中です（デプロイ担当: ops＠example.com、2026-12-07 10:02 から）\nrun: r");
});

test("版の不一致の拒否は、40 桁の 16 進の版だけを出し、それ以外は「読めない値」にする", () => {
  const v = "0123456789abcdef0123456789abcdef01234567";
  const m = (observedVersion?: string) => rejectedMessage(plainText, { runId: "r", kind: "release-after", reason: "version_mismatch", ...(observedVersion === undefined ? {} : { observedVersion }) });
  assert.match(m(v), new RegExp(`STG が返した版: ${v}）`));
  for (const bad of ["unreadable", "@all https://evil.example.com", `${v}0`, undefined]) assert.match(m(bad), /STG が返した版: 読めない値）/, String(bad));
  assert.match(m(v), /^リリース前チェック（デプロイ後）を始められませんでした：STG の版が入力した版になりませんでした（10 分待ちました。/);
});

// ---- 画像・持ち越しの日数・リンク ----

const change = (id: string, over: Partial<ChangeView> = {}): ChangeView => ({ id, siteId: "corp", env: "prod", firstSeenAt: STARTED, notifyImage: `public/runs/r/e/corp/prod/${id}/notify.png`, ...over });

test("取り込みの失敗は撮影ジョブの失敗と文言を分け、notify: false のサイトでもチャンネルに出す", () => {
  const r = run({ siteIds: ["corp", "trial"], configSnapshot: { corp: site("会社HP"), trial: site("試験", false) } });
  const shards: Record<string, ShardView> = {
    corp_prod: { status: "failed", ingest: "failed", error: "ingest_failed" },
    trial_prod: { status: "failed", ingest: "failed", error: "ingest_failed" },
  };
  assert.equal(
    msg({ run: r, summary: summary({}, ["corp_prod", "trial_prod"]), shards }),
    "昨夜のチェック：見た目の変化はありません\n会社HP：取り込みに失敗しました\n試験：取り込みに失敗しました\nrun: daily-20261207-1",
  );
  // 取り込みに回したのに文書が無いシャードは、取り込みが書かずに落ちたもの。回していないものは撮影ジョブの失敗
  const gone = { summary: summary({}, ["corp_prod"]), shards: {} };
  assert.match(msg({ ...gone, run: run({ ingestShards: ["corp_prod"] }) }) ?? "", /^会社HP：取り込みに失敗しました$/m);
  const trialOnly = run({ siteIds: ["trial"], configSnapshot: { trial: site("試験", false) }, ingestShards: ["trial_prod"] });
  assert.match(msg({ run: trialOnly, summary: summary({}, ["trial_prod"]), shards: {} }) ?? "", /^試験：取り込みに失敗しました$/m, "notify: false のサイトでもチャンネルに出す");
  // 文書はあっても ingest が無ければ同じ（finalize の集計と同じ条件）
  assert.match(msg({ ...gone, shards: { corp_prod: { status: "ok" } }, run: run({ ingestShards: ["corp_prod"] }) }) ?? "", /^会社HP：取り込みに失敗しました$/m);
  assert.match(msg({ ...gone, run: run({ ingestShards: [] }) }) ?? "", /会社HP：撮影ジョブが失敗しました/);
  for (const error of ["no_manifest", "invalid_manifest", undefined]) {
    const text = msg({ summary: summary({}, ["corp_prod"]), shards: { corp_prod: { status: "failed", ingest: "failed", ...(error === undefined ? {} : { error }) } } }) ?? "";
    assert.match(text, /会社HP：撮影ジョブが失敗しました/, String(error));
  }
});

test("持ち越しの行は、件数に数えた持ち越しの最も古い firstSeenAt と run の開始の JST の日付の差を出し、同じ日なら今日から、読めた持ち越しが無ければ前回からの持ち越しとする", () => {
  const s = summary({ corp: counts({ changed: 3, carried: 3 }) });
  const carried = (id: string, iso: string) => change(id, { carriedFrom: "daily-old", firstSeenAt: new Date(iso), notifyImage: undefined });
  // JST の 12-05 23:59 と 12-06 00:00。最も古い 12-05 から数えて 2 日
  const changes = [carried("a", "2026-12-05T14:59:00Z"), carried("b", "2026-12-05T15:00:00Z"), carried("c", "2026-12-06T15:30:00Z")];
  assert.match(msg({ summary: s, changes }) ?? "", /^確認待ち 3 件（2 日前から）$/m);
  // JST の 0:00 ちょうどは、その日に数える
  assert.match(msg({ summary: s, changes: [carried("b", "2026-12-05T15:00:00Z")] }) ?? "", /^確認待ち 3 件（1 日前から）$/m);
  // 同じ JST の日の撮り直しの持ち越しと、時計のずれで run の開始より後になったもの
  assert.match(msg({ summary: s, changes: [carried("late", "2026-12-07T00:00:00Z")] }) ?? "", /^確認待ち 3 件（今日から）$/m);
  assert.match(msg({ summary: s, changes: [carried("c", "2026-12-06T15:30:00Z")] }) ?? "", /^確認待ち 3 件（今日から）$/m);
  // 持ち越しの result を 1 件も読めなかったとき
  assert.match(msg({ summary: s, changes: [] }) ?? "", /^確認待ち 3 件（前回からの持ち越し）$/m);
});

test("notify: false のサイト・集計に数えないシャード・別の環境の持ち越しは、日数に使わない", () => {
  const r = run({ siteIds: ["corp", "trial", "half"], configSnapshot: { corp: site("会社HP"), trial: site("試験", false), half: site("半分") } });
  const s = summary({ corp: counts({ changed: 1, carried: 1 }) });
  const old = new Date("2026-11-01T00:00:00Z");
  const changes = [
    change("corp1", { carriedFrom: "d", firstSeenAt: new Date("2026-12-05T00:00:00Z") }),
    change("trial1", { siteId: "trial", carriedFrom: "d", firstSeenAt: old }),
    change("half1", { siteId: "half", carriedFrom: "d", firstSeenAt: old }),
    change("stg1", { env: "stg", carriedFrom: "d", firstSeenAt: old }),
  ];
  const shards = { corp_prod: ok, trial_prod: ok, half_prod: { status: "ok", ingest: "failed" } };
  assert.match(msg({ run: r, summary: s, shards, changes }) ?? "", /^確認待ち 1 件（2 日前から）$/m);
});

test("画像の候補は、件数に数えた持ち越しでない変化のうち notify の画像があるものを全て返し、1 サイトの中では id の昇順に並べる", () => {
  const r = run({ siteIds: ["corp", "trial", "half"], configSnapshot: { corp: site("会社HP"), trial: site("試験", false), half: site("半分") } });
  const shards = { corp_prod: ok, trial_prod: ok, half_prod: { status: "failed", ingest: "failed", error: "ingest_failed" } };
  const changes = [
    change("e"), change("b"), change("d"), change("a"),
    change("carried", { carriedFrom: "daily-old" }),
    change("noimage", { notifyImage: undefined }),
    change("trial", { siteId: "trial" }),
    change("half", { siteId: "half" }),
    change("stg", { env: "stg" }),
  ];
  assert.deepEqual(
    notifyImages({ run: r, shards, audience: "channel", changes }),
    ["a", "b", "d", "e"].map((id) => `public/runs/r/e/corp/prod/${id}/notify.png`),
  );
  // 本人あてでは notify: false のサイトも数える
  assert.ok(notifyImages({ run: r, shards, audience: "person", changes }).includes("public/runs/r/e/corp/prod/trial/notify.png"));
});

test("複数のサイトに新しい変化があれば、画像の候補はサイトごとの id の昇順から 1 枚ずつ順に取る", () => {
  const r = run({ siteIds: ["corp", "shop", "blog"], configSnapshot: { corp: site("会社HP"), shop: site("店"), blog: site("ブログ") } });
  const shards = { corp_prod: ok, shop_prod: ok, blog_prod: ok };
  const at = (siteId: string, id: string) => change(`${siteId}_prod_${id}`, { siteId, notifyImage: `${siteId}/${id}` });
  const changes = [at("corp", "c3"), at("shop", "s1"), at("corp", "c1"), at("blog", "b2"), at("corp", "c2"), at("blog", "b1")];
  assert.deepEqual(notifyImages({ run: r, shards, audience: "channel", changes }), ["blog/b1", "corp/c1", "shop/s1", "blog/b2", "corp/c2", "corp/c3"]);
});

test("結果画面の origin があれば run の行の前にリンクを足し、無ければ付けない。画像のパスは本文に入れない", () => {
  const changes = [change("a")];
  const s = summary({ corp: counts({ changed: 1 }) });
  assert.equal(msg({ summary: s, changes, webOrigin: "https://vg.example.com" }), "昨夜のチェック：1 件で見た目が変わりました\n結果: https://vg.example.com/runs/daily-20261207-1\nrun: daily-20261207-1");
  assert.equal(msg({ summary: s, changes }), "昨夜のチェック：1 件で見た目が変わりました\nrun: daily-20261207-1");
  const before = run({ kind: "release-before", env: "stg" });
  assert.match(msg({ runId: "ui-x", run: before, shards: { corp_stg: ok }, audience: "person", webOrigin: "https://vg.example.com" }) ?? "", /\n結果: https:\/\/vg\.example\.com\/runs\/ui-x\nrun: ui-x$/);
});

test("VG_PLATFORM が無ければ、VG_WEB_URL は https の URL のときだけ、末尾の / とパスを捨てた origin にする", () => {
  assert.equal(webOrigin({ VG_WEB_URL: "https://vg.example.com" }), "https://vg.example.com");
  assert.equal(webOrigin({ VG_WEB_URL: "https://vg.example.com/" }), "https://vg.example.com");
  assert.equal(webOrigin({ VG_WEB_URL: "https://vg.example.com/app/?q=1#x" }), "https://vg.example.com");
  for (const bad of [undefined, "", "http://vg.example.com", "vg.example.com", "javascript:alert(1)"]) assert.equal(webOrigin({ VG_WEB_URL: bad }), undefined, String(bad));
});

test("VG_WEB_URL の http は、VG_PLATFORM=local のときだけ受ける", () => {
  assert.equal(webOrigin({ VG_PLATFORM: "local", VG_WEB_URL: "http://localhost:8080/" }), "http://localhost:8080");
  assert.equal(webOrigin({ VG_PLATFORM: "local", VG_WEB_URL: "https://vg.example.com" }), "https://vg.example.com");
  assert.equal(webOrigin({ VG_PLATFORM: "gcp", VG_WEB_URL: "http://localhost:8080/" }), undefined);
  assert.equal(webOrigin({ VG_PLATFORM: "local", VG_WEB_URL: "javascript:alert(1)" }), undefined);
});

// ---- 画像の添付 ----

const PNG_A = Buffer.from("png-a");
const PNG_B = Buffer.from("png-b");
const FILE_A = "f".repeat(26);
const FILE_B = "g".repeat(26);
const uploaded = (ids: readonly string[]): Route => () => ({ status: 201, json: { file_infos: ids.map((id) => ({ id })), client_ids: [] } });
const files = (received: readonly Received[]) => received.filter((r) => r.path === "/api/v4/files").map((r) => r.body);

test("画像があれば、channel_id を先に置いた multipart で change-N.png を上げ、返った id を file_ids に付けて投稿する", async (t) => {
  const mm = await fakeMattermost(t, routes({ "POST /api/v4/files": uploaded([FILE_A, FILE_B]) }));
  const l = logged();
  await client(mm.url, l.log).postChannel("本文", META, [PNG_A, PNG_B]);
  assert.deepEqual(files(mm.received), [[
    ["channel_id", "chan"],
    ["files", { filename: "change-1.png", type: "image/png", bytes: PNG_A }],
    ["files", { filename: "change-2.png", type: "image/png", bytes: PNG_B }],
  ]]);
  assert.equal(mm.received.find((r) => r.path === "/api/v4/files")?.auth, `Bearer ${TOKEN}`);
  assert.deepEqual(posts(mm.received), [{ channel_id: "chan", message: "本文", file_ids: [FILE_A, FILE_B] }]);
  assert.deepEqual(l.events, []);
});

test("画像が無ければ /files を呼ばず、file_ids なしで投稿する", async (t) => {
  const mm = await fakeMattermost(t, routes());
  await client(mm.url).postChannel("本文", META, []);
  assert.deepEqual(files(mm.received), []);
  assert.deepEqual(posts(mm.received), [{ channel_id: "chan", message: "本文" }]);
});

for (const [name, route, reason, timeoutMs] of [
  ["413 を返す", () => ({ status: 413, json: { message: "too large" } }), "files_413", undefined],
  ["201 でも file_infos が読めない", () => ({ status: 201, raw: "not json" }), "files_invalid_response", undefined],
  ["201 でも file_infos の数が足りない", uploaded([FILE_A]), "files_invalid_response", undefined],
  ["応答の待ちの上限を超える", () => ({ status: 201, json: {}, delayMs: 200 }), "request_failed", 50],
] as const satisfies readonly (readonly [string, Route, string, number | undefined])[]) {
  test(`/files が${name}と、image_upload_failed を出し、file_ids なしのテキストだけで投稿する。ログにトークンと URL を出さない`, async (t) => {
    const mm = await fakeMattermost(t, routes({ "POST /api/v4/files": route }));
    const l = logged();
    await client(mm.url, l.log, {}, timeoutMs).postChannel("本文", META, [PNG_A, PNG_B]);
    assert.deepEqual(posts(mm.received), [{ channel_id: "chan", message: "本文" }]);
    assert.deepEqual(l.events, [{ event: "image_upload_failed", fields: { severity: "WARNING", reason, count: 2 } }]);
    assert.doesNotMatch(JSON.stringify(l.events), new RegExp(`${TOKEN}|127\\.0\\.0\\.1`));
  });
}

test("file_ids 付きの投稿が 4xx なら、file_ids を外して 1 回だけ投稿し直す", async (t) => {
  const mm = await fakeMattermost(t, routes({
    "POST /api/v4/files": uploaded([FILE_A]),
    "POST /api/v4/posts": (r) => ((r.body as { file_ids?: unknown }).file_ids === undefined ? { status: 201, json: { id: "p" } } : { status: 400, json: {} }),
  }));
  const l = logged();
  await client(mm.url, l.log).postChannel("本文", META, [PNG_A]);
  assert.deepEqual(posts(mm.received), [{ channel_id: "chan", message: "本文", file_ids: [FILE_A] }, { channel_id: "chan", message: "本文" }]);
  assert.deepEqual(l.events, [{ event: "image_upload_failed", fields: { severity: "WARNING", reason: "posts_400", count: 1 } }]);
});

test("file_ids 付きの投稿が 5xx なら、届いたかもしれないので投稿し直さず、image_upload_failed も出さずに例外になる", async (t) => {
  const mm = await fakeMattermost(t, routes({ "POST /api/v4/files": uploaded([FILE_A]), "POST /api/v4/posts": () => ({ status: 500 }) }));
  const l = logged();
  await assert.rejects(client(mm.url, l.log).postChannel("本文", META, [PNG_A]), (e: Error) => /500/.test(e.message) && !e.message.includes(TOKEN));
  assert.equal(posts(mm.received).length, 1);
  assert.deepEqual(l.events, []);
});

test("file_ids 付きの投稿が待ちの上限を超えたら、届いたかもしれないので投稿し直さず例外になる", async (t) => {
  const mm = await fakeMattermost(t, routes({ "POST /api/v4/files": uploaded([FILE_A]), "POST /api/v4/posts": () => ({ status: 201, json: { id: "p" }, delayMs: 200 }) }));
  await assert.rejects(client(mm.url, logged().log, {}, 50).postChannel("本文", META, [PNG_A]), (e: Error) => e.name === "TimeoutError");
  assert.equal(posts(mm.received).length, 1);
});

test("file_ids 付きの投稿が 4xx で、投稿し直したテキストだけの投稿も失敗すると例外になる", async (t) => {
  const mm = await fakeMattermost(t, routes({
    "POST /api/v4/files": uploaded([FILE_A]),
    "POST /api/v4/posts": (r) => ((r.body as { file_ids?: unknown }).file_ids === undefined ? { status: 503 } : { status: 400, json: {} }),
  }));
  await assert.rejects(client(mm.url).postChannel("本文", META, [PNG_A]), (e: Error) => /503/.test(e.message));
  assert.equal(posts(mm.received).length, 2);
});

test("/files も、テキストだけの投稿も失敗すると、テキストだけの投稿を試したうえで例外になる", async (t) => {
  const mm = await fakeMattermost(t, routes({ "POST /api/v4/files": () => ({ status: 503 }), "POST /api/v4/posts": () => ({ status: 503 }) }));
  const l = logged();
  await assert.rejects(client(mm.url, l.log).postChannel("本文", META, [PNG_A]));
  assert.deepEqual(posts(mm.received), [{ channel_id: "chan", message: "本文" }]);
  assert.deepEqual(l.events, [{ event: "image_upload_failed", fields: { severity: "WARNING", reason: "files_503", count: 1 } }]);
});

test("「後」の版の変化の投稿は、STG が今返している版（40 桁でなければ読めない値）と入れ直しの案内と結果の画面を出す", () => {
  const r = run({ kind: "release-after", env: "stg", configSnapshot: { corp: site("会社HP") } });
  const guide = "まず結果の画面で「同じ『前』で撮り直す」が出ていることを確かめてください（出ていなければ、画面の理由に従ってください）。出ていれば、自分の版を STG に入れ直してから（デプロイした人と調整して）、そこから同じ SHA を入れて押してください";
  assert.equal(
    versionChangedMessage(plainText, "ui-x", r, ["corp"], { releaseId: "a".repeat(40), versionAtClose: "b".repeat(40), webOrigin: "https://vg.example.com" }),
    `リリース前チェック（デプロイ後）：撮影中に STG の版が変わりました（会社HP）\n入力した SHA: ${"a".repeat(40)}\nSTG が今返している版: ${"b".repeat(40)}\n${guide}\n結果: https://vg.example.com/runs/ui-x\nrun: ui-x`,
  );
  assert.equal(versionChangedMessage(plainText, "ui-x", r, ["corp"], { versionAtClose: "unreadable" }), `リリース前チェック（デプロイ後）：撮影中に STG の版が変わりました（会社HP）\n入力した SHA: 読めない値\nSTG が今返している版: 読めない値\n${guide}\nrun: ui-x`);
});

test("撮影に失敗したシャードのある「後」は、変化が 0 件でも「見た目の変化はありません」と出さない（毎日の見守りは変えない）", () => {
  const r = run({ kind: "release-after", env: "stg", configSnapshot: { corp: site("会社HP") } });
  const out = msg({ runId: "ui-x", run: r, summary: { ...summary({ corp: counts() }), failedShards: ["corp_stg"] }, shards: { corp_stg: { status: "version_changed", ingest: "ok" } } });
  assert.match(out ?? "", /^リリース前チェック（デプロイ後）：撮影できなかった部分があります\n会社HP：撮影中に STG の版が変わりました\n/);
  const update = run({ kind: "update-after", env: "stg", configSnapshot: { corp: site("会社HP") } });
  assert.match(msg({ runId: "ui-x", run: update, summary: { ...summary({ corp: counts() }), failedShards: ["corp_stg"] }, shards: { corp_stg: { status: "failed" } } }) ?? "", /^更新前後チェック（更新後）：撮影できなかった部分があります\n/);
  const daily = msg({ summary: { ...summary({ corp: counts() }), failedShards: ["shop_prod"] } });
  assert.doesNotMatch(daily ?? "", /撮影できなかった部分があります/);
});
