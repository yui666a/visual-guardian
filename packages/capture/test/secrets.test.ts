import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Result } from "@praha/byethrow";
import { fileSource, secretManagerSource, type SecretManagerApi, type SecretSource } from "../src/secrets.ts";

const ORIGIN = "https://stg.biz.example.com";
const PIN = "a".repeat(64);
const PINNED = { "vg-origin": ORIGIN, "vg-pin": PIN };
const VALUE = { username: "shooter", password: "pw-secret-1" };

type Stored = { annotations?: Record<string, string> | null; data?: Uint8Array | string | null; getFails?: boolean; accessFails?: boolean };

/** 偽の Secret Manager。値を読む呼び出し（accessSecretVersion）の回数を数える */
function fakeApi(stored: Stored) {
  const calls = { get: [] as string[], access: [] as string[] };
  const api: SecretManagerApi = {
    async getSecret({ name }) {
      calls.get.push(name);
      if (stored.getFails) throw new Error(`NOT_FOUND ${JSON.stringify(VALUE)}`);
      return [{ annotations: stored.annotations }];
    },
    async accessSecretVersion({ name }) {
      calls.access.push(name);
      if (stored.accessFails) throw new Error(`PERMISSION_DENIED ${JSON.stringify(VALUE)}`);
      return [{ payload: { data: stored.data } }];
    },
  };
  return { api, calls };
}

const json = (v: unknown) => Buffer.from(JSON.stringify(v), "utf8");

let dir: string;
before(async () => { dir = await mkdtemp(join(tmpdir(), "vg-secrets-")); });
after(async () => { await rm(dir, { recursive: true, force: true }); });

/** 同じ表を、Secret Manager と手元のファイルの両方で確かめる */
async function sources(name: string, stored: Stored): Promise<{ label: string; source: SecretSource; accessed: () => number }[]> {
  const sm = fakeApi(stored);
  const file: Record<string, unknown> = {};
  if (stored.annotations?.["vg-origin"] !== undefined) file["vg-origin"] = stored.annotations["vg-origin"];
  if (stored.data !== undefined && stored.data !== null) file.value = JSON.parse(Buffer.from(stored.data).toString("utf8"));
  if (!stored.getFails) await writeFile(join(dir, `${name}.json`), JSON.stringify(file));
  return [
    { label: "secretManager", source: secretManagerSource(sm.api, "p"), accessed: () => sm.calls.access.length },
    { label: "file", source: fileSource(dir), accessed: () => 0 },
  ];
}

test("vg-origin が送り先の全ての origin に一致すれば、最新の版の値を username と password で返す", async () => {
  for (const { label, source } of await sources("vg-biz-stg-admin", { annotations: PINNED, data: json(VALUE) })) {
    const got = await source.read("vg-biz-stg-admin", [ORIGIN, `${ORIGIN}/login`, `${ORIGIN}/`], PIN);
    assert.deepEqual(got, Result.succeed(VALUE), label);
  }
});

const BASIC = "vg-s03-prod-basic";

test("枠の本番の Basic 認証は、値と一緒に置いた origin も送り先の全てに一致するときだけ、username と password を返す", async () => {
  const annotations = { "vg-origin": ORIGIN };
  const cases: readonly (readonly [string, unknown, Awaited<ReturnType<SecretSource["read"]>>])[] = [
    ["一致", { ...VALUE, origin: ORIGIN }, Result.succeed(VALUE)],
    ["書き方だけが違う", { ...VALUE, origin: "https://STG.biz.example.com:443/" }, Result.succeed(VALUE)],
    ["違う origin", { ...VALUE, origin: "https://other.example.com" }, Result.fail({ kind: "origin_mismatch", name: BASIC })],
    ["読めない origin", { ...VALUE, origin: "x" }, Result.fail({ kind: "origin_mismatch", name: BASIC })],
    ["origin が無い", VALUE, Result.fail({ kind: "invalid_value", name: BASIC })],
  ];
  for (const [what, value, expected] of cases) {
    for (const { label, source } of await sources(BASIC, { annotations, data: json(value) })) assert.deepEqual(await source.read(BASIC, [ORIGIN], undefined), expected, `${label} ${what}`);
  }
});

test("ロールと STG のシークレットは、値に origin が無くてもよく、あれば確かめる", async () => {
  for (const name of ["vg-s03-prod-admin", "vg-s03-stg-basic"]) {
    for (const { label, source } of await sources(name, { annotations: PINNED, data: json(VALUE) })) assert.deepEqual(await source.read(name, [ORIGIN], PIN), Result.succeed(VALUE), `${label} ${name}`);
    const { api } = fakeApi({ annotations: PINNED, data: json({ ...VALUE, origin: "https://other.example.com" }) });
    assert.deepEqual(await secretManagerSource(api, "p").read(name, [ORIGIN], PIN), Result.fail({ kind: "origin_mismatch", name }), name);
  }
});

test("vg-origin の書き方（ホストの大文字、既定のポート、末尾の /）が違っても、同じ origin なら値を返す", async () => {
  const { api } = fakeApi({ annotations: { ...PINNED, "vg-origin": "https://STG.biz.example.com:443/" }, data: json(VALUE) });
  assert.deepEqual(await secretManagerSource(api, "p").read("vg-biz-stg-admin", [ORIGIN], PIN), Result.succeed(VALUE));
});

test("読めなかったときは、gRPC の数値のコードがあれば失敗に残す（例外の文は残さない）", async () => {
  const api: SecretManagerApi = {
    getSecret: async () => { throw Object.assign(new Error(`PERMISSION_DENIED ${JSON.stringify(VALUE)}`), { code: 7 }); },
    accessSecretVersion: async () => [{}],
  };
  assert.deepEqual(await secretManagerSource(api, "p").read("vg-biz-stg-admin", [ORIGIN], PIN), Result.fail({ kind: "unreadable", name: "vg-biz-stg-admin", code: 7 }));
});

test("Secret Manager では、annotation を読んでから、最新の版の値を読む", async () => {
  const { api, calls } = fakeApi({ annotations: PINNED, data: json(VALUE) });
  await secretManagerSource(api, "p").read("vg-biz-stg-admin", [ORIGIN], PIN);
  assert.deepEqual(calls, { get: ["projects/p/secrets/vg-biz-stg-admin"], access: ["projects/p/secrets/vg-biz-stg-admin/versions/latest"] });
});

test("vg-origin が送り先のどれかと違う・無い・origin として読めない・送り先が空なら、値を読む API を呼ばずに origin_mismatch", async () => {
  const cases: [string, Record<string, string> | null, string[]][] = [
    ["別の origin", { "vg-origin": "https://evil.example.com" }, [ORIGIN]],
    ["送り先の 1 つだけ違う", { "vg-origin": ORIGIN }, [ORIGIN, "https://evil.example.com/session"]],
    ["スキームが違う", { "vg-origin": ORIGIN }, ["http://stg.biz.example.com"]],
    ["ポートが違う", { "vg-origin": ORIGIN }, ["https://stg.biz.example.com:8443"]],
    ["annotation が無い", {}, [ORIGIN]],
    ["origin として読めない", { "vg-origin": "stg.biz.example.com" }, [ORIGIN]],
    ["送り先が空", { "vg-origin": ORIGIN }, []],
  ];
  for (const [what, annotations, origins] of cases) {
    for (const { label, source, accessed } of await sources("vg-biz-stg-admin", { annotations: annotations && { ...annotations, "vg-pin": PIN }, data: json(VALUE) })) {
      const got = await source.read("vg-biz-stg-admin", origins, PIN);
      assert.deepEqual(got, Result.fail({ kind: "origin_mismatch", name: "vg-biz-stg-admin" }), `${label} ${what}`);
      assert.equal(accessed(), 0, `${label} ${what}`);
    }
  }
});

test("値が {username, password} の JSON でなければ invalid_value で、失敗に値が載らない", async () => {
  const cases: [string, Uint8Array | string | null][] = [
    ["JSON でない", Buffer.from("pw-secret-1", "utf8")],
    ["password が無い", json({ username: "shooter" })],
    ["空の password", json({ username: "shooter", password: "" })],
    ["知らない欄", json({ ...VALUE, extra: 1 })],
    ["文字列", json("pw-secret-1")],
    ["値が空", null],
  ];
  for (const [what, data] of cases) {
    const { api } = fakeApi({ annotations: PINNED, data });
    const got = await secretManagerSource(api, "p").read("vg-biz-stg-admin", [ORIGIN], PIN);
    assert.deepEqual(got, Result.fail({ kind: "invalid_value", name: "vg-biz-stg-admin" }), what);
  }
});

test("手元のファイルでも、値が {username, password} でなければ invalid_value", async () => {
  for (const [what, value] of [["password が無い", { username: "shooter" }], ["文字列", "pw-secret-1"], ["値が無い", undefined]] as const) {
    await writeFile(join(dir, "vg-biz-stg-bad.json"), JSON.stringify({ "vg-origin": ORIGIN, value }));
    assert.deepEqual(await fileSource(dir).read("vg-biz-stg-bad", [ORIGIN], PIN), Result.fail({ kind: "invalid_value", name: "vg-biz-stg-bad" }), what);
  }
});

test("値の JSON は文字列で返ってきても読む", async () => {
  const { api } = fakeApi({ annotations: PINNED, data: JSON.stringify(VALUE) });
  assert.deepEqual(await secretManagerSource(api, "p").read("vg-biz-stg-admin", [ORIGIN], PIN), Result.succeed(VALUE));
});

test("annotation・値を読む呼び出しの失敗とファイルが無いときは unreadable で、例外の文が失敗に載らない", async () => {
  for (const stored of [{ getFails: true }, { annotations: PINNED, accessFails: true }] as Stored[]) {
    const { api } = fakeApi(stored);
    const got = await secretManagerSource(api, "p").read("vg-biz-stg-admin", [ORIGIN], PIN);
    assert.deepEqual(got, Result.fail({ kind: "unreadable", name: "vg-biz-stg-admin" }));
  }
  assert.deepEqual(await fileSource(dir).read("vg-biz-stg-none", [ORIGIN], PIN), Result.fail({ kind: "unreadable", name: "vg-biz-stg-none" }));
});

test("シークレット名にパスを組み立てる文字（/ や ..）があれば、何も読まずに unreadable", async () => {
  for (const name of ["../vg-biz-stg-admin", "vg-biz/stg", "VG-BIZ", ""]) {
    const { api, calls } = fakeApi({ annotations: PINNED, data: json(VALUE) });
    assert.deepEqual(await secretManagerSource(api, "p").read(name, [ORIGIN], PIN), Result.fail({ kind: "unreadable", name }), name);
    assert.deepEqual(calls, { get: [], access: [] }, name);
    assert.deepEqual(await fileSource(dir).read(name, [ORIGIN], PIN), Result.fail({ kind: "unreadable", name }), name);
  }
});

test("vg-pin が使い道のハッシュと違う・無いなら、vg-origin より先に、値を読む API を呼ばずに pin_mismatch", async () => {
  const cases: [string, Record<string, string> | null][] = [
    ["違う", { "vg-origin": ORIGIN, "vg-pin": "b".repeat(64) }],
    ["無い", { "vg-origin": ORIGIN }],
    ["annotations 自体が無い", null],
    ["vg-origin も違う", { "vg-origin": "https://other.example.com", "vg-pin": "b".repeat(64) }],
  ];
  for (const [what, annotations] of cases) {
    const { api, calls } = fakeApi({ annotations, data: json(VALUE) });
    assert.deepEqual(await secretManagerSource(api, "p").read("vg-s03-stg-admin", [ORIGIN], PIN), Result.fail({ kind: "pin_mismatch", name: "vg-s03-stg-admin" }), what);
    assert.deepEqual(calls.access, [], what);
  }
});

test("本番の Basic 認証のシークレットをロールに使うときと、ほかのシークレットを使い道のハッシュ無しで読むときは、何も読まずに wrong_use", async () => {
  for (const [name, pin] of [[BASIC, PIN], ["vg-s03-prod-admin", undefined], ["vg-s03-stg-basic", undefined]] as const) {
    const { api, calls } = fakeApi({ annotations: PINNED, data: json({ ...VALUE, origin: ORIGIN }) });
    assert.deepEqual(await secretManagerSource(api, "p").read(name, [ORIGIN], pin), Result.fail({ kind: "wrong_use", name }), name);
    assert.deepEqual(calls, { get: [], access: [] }, name);
    assert.deepEqual(await fileSource(dir).read(name, [ORIGIN], pin), Result.fail({ kind: "wrong_use", name }), `file ${name}`);
  }
});

test("手元のファイルは、vg-pin が無くても読む", async () => {
  await writeFile(join(dir, "vg-s03-stg-nopin.json"), JSON.stringify({ "vg-origin": ORIGIN, value: VALUE }));
  assert.deepEqual(await fileSource(dir).read("vg-s03-stg-nopin", [ORIGIN], PIN), Result.succeed(VALUE));
});
