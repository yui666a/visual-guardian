import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { notifierFromEnv } from "../src/notifier.ts";

const MATTERMOST = { VG_MATTERMOST_URL: "https://mm.example.com", VG_MATTERMOST_CHANNEL_ID: "c", VG_MATTERMOST_TOKEN: "t" };

function local(env: Readonly<Record<string, string>> = {}) {
  const logs: unknown[] = [];
  const n = notifierFromEnv({ VG_PLATFORM: "local", ...env }, {
    log: (event, fields) => logs.push({ event, ...fields }),
    loadUsers: async () => assert.fail("対応表は読まない"),
    recordedUser: async () => assert.fail("記録は読まない"),
    fetch: async () => assert.fail("通信しない"),
  });
  return { n, logs };
}

describe("VG_PLATFORM=local の通知", () => {
  test("チャンネルあては、本文の全文と画像の枚数をログに 1 行出す", async () => {
    const { n, logs } = local();
    await n.postChannel("1 行目\n2 行目", { event: "summary", runId: "r1", url: "http://localhost:8080/runs/r1" }, [new Uint8Array([1]), new Uint8Array([2])]);
    assert.deepEqual(logs, [{ event: "notify_local", severity: "INFO", post: "summary", runId: "r1", url: "http://localhost:8080/runs/r1", text: "1 行目\n2 行目", images: 2 }]);
  });

  test("本人あては、宛先を付けて 1 行だけ出し、チャンネルに重ねない（通知を切ったサイトだけのときも）", async () => {
    const { n, logs } = local();
    await n.postTo("ops:dev@example.com", "本文", { event: "deploy_recorded", deploymentId: "d1" }, false);
    assert.deepEqual(logs, [{ event: "notify_local", severity: "INFO", post: "deploy_recorded", deploymentId: "d1", to: "dev@example.com", text: "本文", images: 0 }]);
  });

  test("人でない宛先は、チャンネルあてとして宛先を付けずに出す", async () => {
    const { n, logs } = local();
    await n.postTo("system:scheduler", "本文", { event: "stopped" }, true);
    assert.deepEqual(logs, [{ event: "notify_local", severity: "INFO", post: "stopped", text: "本文", images: 0 }]);
  });

  test("設定から来た断片は、Mattermost と同じく改行とメンションを効かなくする", () => {
    const real = notifierFromEnv(MATTERMOST, { log: () => {}, loadUsers: async () => ({}), recordedUser: async () => undefined });
    assert.equal(local().n.escape("a\n@all <b>"), real.escape("a\n@all <b>"));
  });

  for (const [name, env] of [
    ["Mattermost の設定がそろっている", MATTERMOST],
    ["webhook の設定がそろっている", { VG_NOTIFY_KIND: "webhook", VG_NOTIFY_WEBHOOK_URL: "https://hooks.example.com/x" }],
    ["VG_NOTIFY_KIND が知らない値の", { VG_NOTIFY_KIND: "unknown" }],
  ] as const) {
    test(`${name}ときも、投稿せずにログに出す`, async () => {
      const { n, logs } = local(env);
      await n.postChannel("本文", { event: "summary" });
      assert.equal(logs.length, 1);
    });
  }

  for (const platform of [{}, { VG_PLATFORM: "gcp" }]) {
    test(`VG_PLATFORM が ${platform.VG_PLATFORM ?? "無い"} なら、設定した通知先に投稿する`, async () => {
      let posts = 0;
      const fetch = async () => (posts++, Response.json({ id: "p" }, { status: 201 }));
      await notifierFromEnv({ ...platform, ...MATTERMOST }, { log: () => assert.fail("ログに出さない"), loadUsers: async () => ({}), recordedUser: async () => undefined, fetch }).postChannel("本文", { event: "summary" });
      assert.equal(posts, 1);
    });
  }
});
