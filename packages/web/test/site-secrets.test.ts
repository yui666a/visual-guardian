import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Result } from "@praha/byethrow";
import { fileSource } from "../../capture/src/secrets.ts";
import { emulatorTest } from "../../shared/test/emulator.ts";
import { fileWriter, firestorePreparations, secretManagerWriter, type SecretWriterApi } from "../src/site-secrets.ts";

const NAME = "vg-s01-prod-basic";
const PATH = `projects/p/secrets/${NAME}`;

/** Secret Manager の偽物。conflicts は、etag の食い違いで断る回数 */
function fakeApi(init: { annotations?: Record<string, string>; versions?: string[]; conflicts?: number } = {}) {
  const state = { annotations: init.annotations ?? {}, versions: init.versions ?? [], etag: 1, conflicts: init.conflicts ?? 0, updates: 0 };
  const api: SecretWriterApi = {
    getSecret: async () => [{ annotations: state.annotations, etag: String(state.etag) }],
    updateSecret: async ({ secret, updateMask }) => {
      state.updates++;
      assert.deepEqual([secret.name, updateMask.paths, secret.etag], [PATH, ["annotations"], String(state.etag)]);
      if (state.conflicts-- > 0) {
        state.etag++;
        state.annotations = { ...state.annotations, "added-by-other": "1" };
        throw Object.assign(new Error("etag"), { code: 9 });
      }
      state.annotations = { ...secret.annotations };
    },
    addSecretVersion: async () => [{ name: `${PATH}/versions/${state.versions.push("ENABLED")}` }],
    listSecretVersions: async () => [state.versions.map((s, i) => ({ name: `projects/1/secrets/${NAME}/versions/${i + 1}`, state: s }))],
    disableSecretVersion: async ({ name }) => {
      const i = Number(name.split("/").at(-1)) - 1;
      assert.equal(state.versions[i], "ENABLED", "無効・破棄済みの版に触らない");
      state.versions[i] = "DISABLED";
    },
  };
  return { api, state };
}

test("送り先を書いても、ほかの annotation を消さず、間に変わっていれば読み直して書く", async () => {
  const { api, state } = fakeApi({ annotations: { "vg-origin": "https://old.example.com", keep: "1" }, conflicts: 1 });
  await secretManagerWriter(api, "p").setOrigin(NAME, "https://www.example.com");
  assert.deepEqual(state.annotations, { keep: "1", "added-by-other": "1", "vg-origin": "https://www.example.com" });
  await secretManagerWriter(api, "p").setOrigin(NAME, null);
  assert.deepEqual(state.annotations, { keep: "1", "added-by-other": "1" });
});

test("送り先の書き込みは、2 回続けて食い違ったら諦める", async () => {
  const { api, state } = fakeApi({ conflicts: 5 });
  await assert.rejects(secretManagerWriter(api, "p").setOrigin(NAME, "https://www.example.com"));
  assert.equal(state.updates, 2);
});

test("値を入れると、それより前の有効な版だけを無効にする", async () => {
  const { api, state } = fakeApi({ versions: ["DESTROYED", "DISABLED", "ENABLED"] });
  await secretManagerWriter(api, "p").replaceValue(NAME, "{}");
  assert.deepEqual(state.versions, ["DESTROYED", "DISABLED", "DISABLED", "ENABLED"]);
});

test("全て使えなくすると、有効な版が 1 つも残らない", async () => {
  const { api, state } = fakeApi({ versions: ["ENABLED", "DESTROYED", "ENABLED"] });
  await secretManagerWriter(api, "p").disableAll(NAME);
  assert.deepEqual(state.versions, ["DISABLED", "DESTROYED", "DISABLED"]);
});

test("2 人が同時に入れ直しても、後から足した版は有効なまま残る", async () => {
  const { api, state } = fakeApi({ versions: ["ENABLED"] });
  // 1 人目が一覧を取る前に、2 人目が足し終える
  let second = true;
  const slow: SecretWriterApi = { ...api, listSecretVersions: async (r) => {
    if (second) {
      second = false;
      await secretManagerWriter(api, "p").replaceValue(NAME, "{}");
    }
    return api.listSecretVersions(r);
  } };
  await secretManagerWriter(slow, "p").replaceValue(NAME, "{}");
  assert.deepEqual(state.versions, ["DISABLED", "DISABLED", "ENABLED"]);
});

test("手元で書いた値を、撮影の読み取りがそのまま読め、無効にすると読めず、ほかの人は読めない", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vg-secrets-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const origin = "http://site";
  const writer = fileWriter(join(dir, "secrets"));
  const read = () => fileSource(join(dir, "secrets")).read(NAME, [origin], undefined);
  await writer.setOrigin(NAME, origin);
  await writer.replaceValue(NAME, JSON.stringify({ username: "u", password: "p", origin }));
  assert.deepEqual(await read(), Result.succeed({ username: "u", password: "p" }));
  assert.equal((await stat(join(dir, "secrets", `${NAME}.json`))).mode & 0o077, 0);
  await writer.disableAll(NAME);
  await writer.setOrigin(NAME, null);
  assert.ok(Result.isFailure(await read()));
  assert.equal(await readFile(join(dir, "secrets", `${NAME}.json`), "utf8"), "{}");
});

emulatorTest("準備の記録は、書いたとおりに読め、途中の印で置き換わり、無いか形が崩れていれば無いとみなす", async (db) => {
  const p = firestorePreparations(db);
  await p.finish("s01", { siteId: "corp", origin: "https://www.example.com", by: "a@example.com" });
  const ready = await p.read("s01");
  assert.ok(ready?.state === "ready");
  const { preparedAt, ...rest } = ready;
  assert.deepEqual([rest, preparedAt instanceof Date], [{ state: "ready", siteId: "corp", origin: "https://www.example.com", by: "a@example.com" }, true]);
  await p.begin("s01", "next");
  assert.deepEqual(await p.read("s01"), { state: "pending", siteId: "next" }, "前の記録の欄を残さない");
  assert.equal(await p.read("s03"), undefined);
  await db.doc("slotPreparations/s02").set({ siteId: 1 });
  assert.equal(await p.read("s02"), undefined);
});
