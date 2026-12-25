import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { Result } from "@praha/byethrow";
import { notifierFromEnv, type PostMeta } from "../src/notifier.ts";
import { parseWebhookEnv, sendWebhook, webhookTransport } from "../src/webhook.ts";

type Received = { method: string | undefined; url: string | undefined; type: string | undefined; body: string };

async function receiver(t: TestContext, respond: (res: ServerResponse, req: IncomingMessage) => void): Promise<Readonly<{ url: string; received: Received[] }>> {
  const received: Received[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    received.push({ method: req.method, url: req.url, type: req.headers["content-type"], body: Buffer.concat(chunks).toString("utf8") });
    respond(res, req);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return { url: `http://127.0.0.1:${address.port}/hooks/secret`, received };
}

const META: PostMeta = { event: "summary", runId: "daily-20261207-1", deploymentId: "d", url: "https://vg.example.com/runs/daily-20261207-1" };

describe("webhook の配送", () => {
  test("text・event・runId・url を JSON で POST し、画像と deploymentId は送らない", async (t) => {
    const r = await receiver(t, (res) => res.end("ok"));
    await webhookTransport(r.url, {}).post("本文", META, [new Uint8Array([1])]);
    assert.deepEqual(r.received.map(({ body, ...rest }) => ({ ...rest, body: JSON.parse(body) })), [{
      method: "POST", url: "/hooks/secret", type: "application/json",
      body: { text: "本文", event: "summary", runId: "daily-20261207-1", url: "https://vg.example.com/runs/daily-20261207-1" },
    }]);
  });

  test("runId と url が無い投稿では、その欄を出さない", async (t) => {
    const r = await receiver(t, (res) => res.end("ok"));
    await webhookTransport(r.url, {}).post("本文", { event: "overdue" }, []);
    assert.deepEqual(JSON.parse(r.received[0]?.body ?? ""), { text: "本文", event: "overdue" });
  });

  for (const status of [400, 404, 429, 500]) {
    test(`${status} は、番号だけを書いた例外にし、送り直さない`, async (t) => {
      const r = await receiver(t, (res) => res.writeHead(status).end("invalid_token secret"));
      await assert.rejects(webhookTransport(r.url, {}).post("本文", META, []), { message: `webhook への投稿に失敗しました: HTTP ${status}` });
      assert.equal(r.received.length, 1);
    });
  }

  for (const status of [301, 302, 307]) {
    test(`${status} の転送は追わず、失敗にする`, async (t) => {
      const r = await receiver(t, (res) => res.writeHead(status, { location: "/moved" }).end());
      assert.deepEqual(await sendWebhook(r.url, { text: "本文" }), Result.fail(`HTTP ${status}`));
      assert.deepEqual(r.received.map((x) => x.url), ["/hooks/secret"]);
    });
  }

  test("通信できない・時間切れの失敗は、種類とコードだけを返し、URL を含めない", async (t) => {
    const slow = await receiver(t, () => {});
    assert.deepEqual(await sendWebhook(slow.url, { text: "本文" }, { timeoutMs: 50 }), Result.fail("TimeoutError"));
    const closed = await receiver(t, (_res, req) => req.socket.destroy());
    const cut = await sendWebhook(closed.url, { text: "本文" });
    assert.ok(Result.isFailure(cut));
    assert.match(cut.error, /^TypeError [A-Z_]+$/);
    const credentials = await sendWebhook("https://user:secret@hooks.example.com/x", { text: "本文" });
    assert.deepEqual(credentials, Result.fail("TypeError"));
  });

  test("2xx を受けた後に本文を捨てられなくても、投稿できたものとして扱う", async () => {
    const body = new ReadableStream({ cancel: () => Promise.reject(new Error("切断")) });
    assert.deepEqual(await sendWebhook("https://hooks.example.com/x", { text: "本文" }, { fetch: async () => new Response(body) }), Result.succeed());
  });

  test("エスケープは、@・`・改行に加えて < > を全角にする（Slack のメンションとリンクの書式を成り立たせない）", () => {
    const { escape } = webhookTransport("https://hooks.example.com/x", {});
    assert.equal(escape("<!here> <https://evil.example.com|確認> @all `x`\nA&B"), "＜!here＞ ＜https://evil.example.com|確認＞ ＠all ｀x｀ A&B");
  });
});

describe("VG_NOTIFY_KIND=webhook", () => {
  const URL_ = "https://hooks.example.com/services/secret";
  const notifier = (env: Readonly<Record<string, string>>, log: (event: string, fields: Readonly<Record<string, unknown>>) => void = () => {}) => {
    const texts: string[] = [];
    const fake: typeof fetch = async (_url, init) => (texts.push(JSON.parse(String(init?.body)).text), new Response("ok"));
    return { texts, n: notifierFromEnv({ VG_NOTIFY_KIND: "webhook", ...env }, { log, loadUsers: async () => assert.fail("対応表は読まない"), recordedUser: async () => undefined, fetch: fake }) };
  };

  test("URL は https だけを通し、無い・形の違うときは、値を含めずに名前を返す", () => {
    assert.deepEqual(parseWebhookEnv({ VG_NOTIFY_WEBHOOK_URL: URL_ }), Result.succeed(URL_));
    for (const env of [{}, { VG_NOTIFY_WEBHOOK_URL: "" }]) assert.deepEqual(parseWebhookEnv(env), Result.fail({ kind: "missing_env", names: ["VG_NOTIFY_WEBHOOK_URL"] }));
    for (const url of ["http://hooks.example.com/x", "hooks.example.com/x", "https://user:pass@hooks.example.com/x"]) {
      assert.deepEqual(parseWebhookEnv({ VG_NOTIFY_WEBHOOK_URL: url }), Result.fail({ kind: "invalid_env", names: ["VG_NOTIFY_WEBHOOK_URL"] }));
    }
  });

  test("URL が無ければ、Mattermost の環境変数があっても、投稿のたびに例外になる", async () => {
    const { n, texts } = notifier({ VG_MATTERMOST_URL: "https://mm.example.com", VG_MATTERMOST_CHANNEL_ID: "c", VG_MATTERMOST_TOKEN: "t" });
    await assert.rejects(n.postChannel("本文", META), { message: "通知の環境変数がありません: VG_NOTIFY_WEBHOOK_URL" });
    assert.deepEqual(texts, []);
  });

  test("本人あては、通知を切っていないサイトなら宛先を付けて通知チャンネルに送り、dm_unresolved を出さない", async () => {
    const logs: unknown[] = [];
    const { n, texts } = notifier({ VG_NOTIFY_WEBHOOK_URL: URL_ }, (event, fields) => logs.push({ event, fields }));
    await n.postTo("ops:dev@example.com", "本文", META, true);
    await n.postTo("ops:<x>@example.com", "本文", META, true);
    assert.deepEqual([texts, logs], [["宛先: dev＠example.com\n本文", "宛先: 表示できない宛先\n本文"], []]);
  });

  test("本人あては、対象のサイトが全て通知を切っていれば送らず、宛先を書かない info のログだけを残して正常に終える", async () => {
    const logs: unknown[] = [];
    const { n, texts } = notifier({ VG_NOTIFY_WEBHOOK_URL: URL_ }, (event, fields) => logs.push({ event, fields }));
    await n.postTo("dev@example.com", "本文", { event: "rejected", runId: "ui-x" }, false);
    await n.postTo("dev@example.com", "本文", { event: "deploy_recorded", deploymentId: "d" }, false);
    assert.deepEqual([texts, logs], [[], [
      { event: "person_post_skipped", fields: { severity: "INFO", post: "rejected", runId: "ui-x" } },
      { event: "person_post_skipped", fields: { severity: "INFO", post: "deploy_recorded", deploymentId: "d" } },
    ]]);
  });

  test("人でない宛先は、通知を切ったサイトだけでも通知チャンネルに送る", async () => {
    const { n, texts } = notifier({ VG_NOTIFY_WEBHOOK_URL: URL_ });
    await n.postTo("system:scheduler", "本文", META, false);
    assert.deepEqual(texts, ["本文"]);
  });
});

// scripts/test/infra.test.ts に置かないのは、コードだけを前の版に戻す PR（docs/runbook.md 4 章）で、新しいまま残る infra と前の版のコードを照合して落ちるため
test("Terraform が渡す通知の環境変数の名前と種類の値は、コードが読むものと一致する", () => {
  const run = readFileSync(join(import.meta.dirname, "../../../infra/run.tf"), "utf8");
  const src = (f: string) => readFileSync(join(import.meta.dirname, "../src", f), "utf8");
  const kinds = /^\s*VG_NOTIFY_KIND\s*=.*\? "(\w+)" : "(\w+)"$/m.exec(run)?.slice(1);
  assert.deepEqual([...src("notifier.ts").matchAll(/^\s*case "(\w+)":$/gm)].map((m) => m[1]).sort(), kinds?.toSorted());
  const read = new Set([...(src("notifier.ts") + src("mattermost.ts") + src("webhook.ts")).matchAll(/"(VG_[A-Z_]+)"/g)].map((m) => m[1]));
  // 通知の変数の名前だけに絞らないのは、別の形の名前で足した変数の渡し忘れを見逃さないため（VG_PLATFORM は手元だけの変数で、Terraform は渡さない）
  assert.ok(read.delete("VG_PLATFORM"));
  const given = new Set([...run.matchAll(/\bVG_(?:NOTIFY|MATTERMOST)_[A-Z_]+\b/g)].map((m) => m[0]));
  assert.deepEqual([...given].sort(), [...read].sort());
});
