import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { test, type TestContext } from "node:test";
import { Result } from "@praha/byethrow";
import {
  checkUnconfirmedMessage, mattermost, notifierFromEnv, overdueMessage, parseMattermostEnv, recipientOf, rejectedMessage, stoppedMessage, summaryMessage,
  versionChangedMessage, type RunView, type ShardView, type SummaryView,
} from "../src/notify.ts";

// ---- 偽の Mattermost ----

type Received = Readonly<{ method: string; path: string; auth: string | undefined; body: unknown }>;
type Route = (req: Received) => Readonly<{ status: number; json?: unknown; raw?: string }>;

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
    const text = Buffer.concat(chunks).toString("utf8");
    return text === "" ? undefined : JSON.parse(text);
  };
  const server = createServer((req, res) => {
    void readBody(req).then((body) => {
      const r: Received = { method: req.method ?? "", path: req.url ?? "", auth: req.headers.authorization, body };
      received.push(r);
      const out = route(r);
      res.writeHead(out.status, { "Content-Type": "application/json" }).end(out.raw ?? JSON.stringify(out.json ?? {}));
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

const client = (url: string, log = logged().log, users: Readonly<Record<string, string>> = {}, timeoutMs?: number) =>
  mattermost({ url, channelId: "chan", token: TOKEN }, { log, loadUsers: async () => users, ...(timeoutMs === undefined ? {} : { timeoutMs }) });

const posts = (received: readonly Received[]) => received.filter((r) => r.path === "/api/v4/posts").map((r) => r.body);

// ---- 宛先 ----

test("users/email が 200 なら、その id と bot の id で DM のチャンネルを作り、そこに投稿する", async (t) => {
  const mm = await fakeMattermost(t, routes());
  await client(mm.url).postTo("dev@example.com", "本文");
  assert.deepEqual(mm.received.find((r) => r.path === "/api/v4/channels/direct")?.body, [BOT, USER]);
  assert.deepEqual(posts(mm.received), [{ channel_id: DM, message: "本文" }]);
  assert.ok(mm.received.every((r) => r.auth === `Bearer ${TOKEN}`));
});

test("ops: の接頭辞を外したメールで DM を送る", async (t) => {
  const mm = await fakeMattermost(t, routes());
  await client(mm.url).postTo("ops:dev@example.com", "本文");
  assert.deepEqual(posts(mm.received), [{ channel_id: DM, message: "本文" }]);
});

test("users/email が 403 なら、小文字にしたメールで対応表を引いて DM を送る", async (t) => {
  const mm = await fakeMattermost(t, routes({ "GET /api/v4/users/email/Dev%40Example.com": () => ({ status: 403 }) }));
  await client(mm.url, logged().log, { "dev@example.com": USER }).postTo("Dev@Example.com", "本文");
  assert.deepEqual(mm.received.find((r) => r.path === "/api/v4/channels/direct")?.body, [BOT, USER]);
  assert.deepEqual(posts(mm.received), [{ channel_id: DM, message: "本文" }]);
});

test("users/email が 404 でも対応表にあれば DM を送り、bot の id は 1 つのプロセスで 1 回だけ引く", async (t) => {
  const mm = await fakeMattermost(t, routes({ "GET /api/v4/users/email/dev%40example.com": () => ({ status: 404 }) }));
  const c = client(mm.url, logged().log, { "dev@example.com": USER });
  await c.postTo("dev@example.com", "1");
  await c.postTo("dev@example.com", "2");
  assert.equal(mm.received.filter((r) => r.path === "/api/v4/users/me").length, 1);
  assert.deepEqual(posts(mm.received), [{ channel_id: DM, message: "1" }, { channel_id: DM, message: "2" }]);
});

test("対応表を読めない・users/email の 200 の本文が JSON でないか id が無い・応答が待ちの上限を超えたときは、lookup_error として通知チャンネルに退避する", async (t) => {
  const forbidden = await fakeMattermost(t, routes({ "GET /api/v4/users/email/dev%40example.com": () => ({ status: 403 }) }));
  const l1 = logged();
  await mattermost({ url: forbidden.url, channelId: "chan", token: TOKEN }, { log: l1.log, loadUsers: async () => Promise.reject(new Error("読めない")) }).postTo("dev@example.com", "本文");
  assert.equal(l1.events[0]?.fields["reason"], "lookup_error");

  for (const body of [{ raw: "<html>" }, { json: { username: "dev" } }]) {
    const garbage = await fakeMattermost(t, routes({ "GET /api/v4/users/email/dev%40example.com": () => ({ status: 200, ...body }) }));
    const l2 = logged();
    await client(garbage.url, l2.log).postTo("dev@example.com", "本文");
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
  await mattermost({ url: mm.url, channelId: "chan", token: TOKEN }, { log: l3.log, loadUsers: async () => ({}), fetch: delayed, timeoutMs: 50 }).postTo("dev@example.com", "本文");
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
    await client(mm.url, l.log, c.users).postTo("dev@example.com", "本文");
    assert.deepEqual(posts(mm.received).at(-1), { channel_id: "chan", message: "宛先: dev＠example.com\n本文" });
    assert.deepEqual(l.events, [{ event: "dm_unresolved", fields: { severity: "WARNING", reason: c.reason, to: "dev@example.com" } }]);
  });
}

test("人でない triggeredBy（system:scheduler）は、通知チャンネルに投稿する", async (t) => {
  const mm = await fakeMattermost(t, routes());
  await client(mm.url).postTo("system:scheduler", "本文");
  assert.deepEqual(mm.received.map((r) => r.path), ["/api/v4/posts"]);
  assert.deepEqual(posts(mm.received), [{ channel_id: "chan", message: "本文" }]);
  assert.deepEqual(recipientOf("system:scheduler"), { kind: "none" });
  assert.deepEqual(recipientOf("ops:Dev.Name+vg@example.co.jp"), { kind: "person", email: "Dev.Name+vg@example.co.jp", shown: true });
});

test("@ を含むが本文に書けない文字のある宛先も DM を試し、退避するときは値を出さずに宛先を書き、dm_unresolved に値を付けない", async (t) => {
  const mm = await fakeMattermost(t, routes({ "GET /api/v4/users/email/o'brien%40example.com": () => ({ status: 200, json: { id: USER } }) }));
  const l = logged();
  await client(mm.url, l.log).postTo("o'brien@example.com", "1");
  await client(mm.url, l.log).postTo("ops:[確認](https://evil.example.com)@x", "2");
  assert.deepEqual(posts(mm.received), [{ channel_id: DM, message: "1" }, { channel_id: "chan", message: "宛先: 表示できない宛先\n2" }]);
  assert.deepEqual(l.events, [{ event: "dm_unresolved", fields: { severity: "WARNING", reason: "not_found" } }]);
  assert.ok(mm.received.some((r) => r.path === `/api/v4/users/email/${encodeURIComponent("[確認](https://evil.example.com)@x")}`));
});

test("通知チャンネルへの投稿が 201 以外なら、トークンを含まない例外になる", async (t) => {
  const mm = await fakeMattermost(t, routes({ "POST /api/v4/posts": () => ({ status: 500 }) }));
  await assert.rejects(client(mm.url).postChannel("本文"), (e: Error) => !e.message.includes(TOKEN) && /500/.test(e.message));
});

test("DM が失敗し、通知チャンネルへの退避も失敗したら例外になる", async (t) => {
  const mm = await fakeMattermost(t, routes({ "POST /api/v4/channels/direct": () => ({ status: 403 }), "POST /api/v4/posts": () => ({ status: 500 }) }));
  await assert.rejects(client(mm.url).postTo("dev@example.com", "本文"));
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
    const n = notifierFromEnv(env, { log: () => {}, loadUsers: async () => ({}) });
    await assert.rejects(n.postChannel("本文"), (e: Error) => /VG_MATTERMOST/.test(e.message) && !e.message.includes(TOKEN));
    await assert.rejects(n.postTo("dev@example.com", "本文"));
  });
}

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
const msg = (input: Partial<Parameters<typeof summaryMessage>[0]> = {}) =>
  summaryMessage({ runId: "daily-20261207-1", run: run(), summary: summary({ corp: counts({ unchanged: 120 }) }), shards: { corp_prod: ok }, audience: "channel", ...input });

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
    "昨夜のチェック：見た目の変化はありません\n試験：ログインできないロールがあります（1 件）\n試験：撮影ジョブが失敗しました\nrun: daily-20261207-1",
  );
});

test("ログインできないロールだけがあるときは、異常なしにせず、notify: false のサイトでもチャンネルに送る", () => {
  assert.equal(
    msg({ shards: { corp_prod: { ...ok, loginFailedRoles: ["member", "admin"] } } }),
    "昨夜のチェック：見た目の変化はありません\n会社HP：ログインできないロールがあります（2 件）\nrun: daily-20261207-1",
  );
  const trial = run({ siteIds: ["trial"], configSnapshot: { trial: site("試験", false) } });
  assert.equal(
    msg({ run: trial, summary: summary({ trial: counts({ unchanged: 5 }) }), shards: { trial_prod: { ...ok, loginFailedRoles: ["member"] } } }),
    "昨夜のチェック：見た目の変化はありません\n試験：ログインできないロールがあります（1 件）\nrun: daily-20261207-1",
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
    "更新前後チェック（更新前）：撮り終えました\n確認できなかったページ 2 件\nrun: ui-x",
  );
});

test("サイト名の @・`・改行は、メンションや書式が効かない文字に置き換える", () => {
  const r = run({ configSnapshot: { corp: site("@all `x`\nY") } });
  assert.equal(msg({ run: r }), "昨夜のチェック：＠all ｀x｀ Y、全 120 件異常なし ✅\nrun: daily-20261207-1");
});

test("止まりました・版の変化・完了確認の欠け・確かめられないの文", () => {
  const r = run({ siteIds: ["corp", "shop"], configSnapshot: { corp: site("会社HP"), shop: site("店") } });
  assert.equal(stoppedMessage("daily-20261207-1", r), "毎日の見守り：撮影が途中で止まりました（会社HP、店）\nrun: daily-20261207-1");
  assert.equal(versionChangedMessage("ui-x", { ...r, kind: "release-after" }, ["shop"]), "リリース前チェック（デプロイ後）：撮影中に STG の版が変わりました（店）\nrun: ui-x");
  assert.equal(overdueMessage(["会社HP", "@店"]), "今朝のチェックが完了していません（会社HP、＠店）");
  assert.equal(checkUnconfirmedMessage(), "今朝のチェックの完了を確かめられませんでした（設定を読めません）");
});

test("拒否の文は、計画 3.1 の表の画面の文言を使う", () => {
  const text = (reason: Parameters<typeof rejectedMessage>[0]["reason"]) => rejectedMessage({ runId: "ui-x", kind: "release-before", reason }).split("\n")[0];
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
  assert.equal(rejectedMessage({ runId: "ui-x", kind: "daily", reason: "running" }), "毎日の見守りを始められませんでした：別のチェックが実行中です\nrun: ui-x");
});

test("デプロイ中の拒否には、デプロイ担当（@ は置き換える）と始まった時刻（JST）を足す", () => {
  const m = rejectedMessage({ runId: "r", kind: "daily", reason: "deploying", deployLock: { holder: "ops@example.com", acquiredAt: new Date("2026-12-07T01:02:00Z") } });
  assert.equal(m, "毎日の見守りを始められませんでした：本システムのデプロイ中です（デプロイ担当: ops＠example.com、2026-12-07 10:02 から）\nrun: r");
});

test("版の不一致の拒否は、40 桁の 16 進の版だけを出し、それ以外は「読めない値」にする", () => {
  const v = "0123456789abcdef0123456789abcdef01234567";
  const m = (observedVersion?: string) => rejectedMessage({ runId: "r", kind: "release-after", reason: "version_mismatch", ...(observedVersion === undefined ? {} : { observedVersion }) });
  assert.match(m(v), new RegExp(`STG が返した版: ${v}）`));
  for (const bad of ["unreadable", "@all https://evil.example.com", `${v}0`, undefined]) assert.match(m(bad), /STG が返した版: 読めない値）/, String(bad));
  assert.match(m(v), /^リリース前チェック（デプロイ後）を始められませんでした：STG の版が入力した版になりませんでした（10 分待ちました。/);
});
