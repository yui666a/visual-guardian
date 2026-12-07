import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, test } from "node:test";
import { Result } from "@praha/byethrow";
import {
  cachedKeys, fetchIapKeys, fixedKeys, IAP_ISSUER, IAP_KEYS_URL, keyStoreFromEnv, verifyIap, type KeyStore, type PublicKeys,
} from "../src/iap.ts";

const AUDIENCE = "/projects/123456/locations/asia-northeast1/services/vg-web";

const newKey = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { privateKey, pem: publicKey.export({ type: "spki", format: "pem" }).toString() };
};
const signing = newKey();
const other = newKey();
const KID = "k1";
const keys: PublicKeys = { [KID]: signing.pem };

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const nowSec = () => Math.floor(Date.now() / 1000);

function jwt(opts: Readonly<{ header?: Record<string, unknown>; payload?: Record<string, unknown>; key?: KeyObject }> = {}): string {
  const header = { alg: "ES256", kid: KID, typ: "JWT", ...opts.header };
  const iat = nowSec();
  const payload = { iss: IAP_ISSUER, aud: AUDIENCE, iat, exp: iat + 600, sub: "accounts.google.com:1234567890", email: "dev@example.com", ...opts.payload };
  const input = `${b64(header)}.${b64(payload)}`;
  const sig = sign("sha256", Buffer.from(input), { key: opts.key ?? signing.privateKey, dsaEncoding: "ieee-p1363" });
  return `${input}.${sig.toString("base64url")}`;
}

const verify = (token: string | undefined, store: KeyStore = fixedKeys(keys), now?: () => number) => verifyIap(token, { audience: AUDIENCE, keys: store, ...(now === undefined ? {} : { now }) });
const noWarn = () => {};

const causeOf = async (token: string | undefined, store?: KeyStore) => {
  const r = await verify(token, store);
  assert.ok(Result.isFailure(r), "拒否されるはず");
  return r.error;
};

describe("verifyIap", () => {
  test("IAP の鍵で署名した正しい JWT は、利用者の sub とメールを返す", async () => {
    const r = await verify(jwt());
    assert.deepEqual(r, Result.succeed({ sub: "accounts.google.com:1234567890", email: "dev@example.com" }));
  });

  test("メールに accounts.google.com: の接頭辞が付いていれば外す", async () => {
    const r = await verify(jwt({ payload: { email: "accounts.google.com:dev@example.com" } }));
    assert.ok(Result.isSuccess(r));
    assert.equal(r.value.email, "dev@example.com");
  });

  test("別の鍵の署名は signature で拒否する", async () => {
    assert.deepEqual(await causeOf(jwt({ key: other.privateKey })), { kind: "unauthorized", cause: "signature" });
  });

  test("署名を書き換えた JWT は signature で拒否する", async () => {
    const t = jwt();
    const tampered = `${t.slice(0, t.lastIndexOf(".") + 1)}${Buffer.alloc(64, 1).toString("base64url")}`;
    assert.deepEqual(await causeOf(tampered), { kind: "unauthorized", cause: "signature" });
  });

  test("alg が ES256 でない、kid が無い・空のヘッダーは shape で拒否する", async () => {
    for (const header of [{ alg: "HS256" }, { alg: "none" }, { kid: undefined }, { kid: "" }, { kid: 1 }]) {
      assert.deepEqual(await causeOf(jwt({ header })), { kind: "unauthorized", cause: "shape" }, JSON.stringify(header));
    }
  });

  test("JWT が無い、3 つの区切りでない、JSON でない部分がある、必要なクレームが無いときは shape で拒否する", async () => {
    const valid = jwt();
    const [h, p, s] = valid.split(".");
    const tokens = [undefined, "", "a.b", `${valid}.x`, `x.${p}.${s}`, `${h}.x.${s}`, jwt({ payload: { sub: undefined } }), jwt({ payload: { email: 1 } })];
    for (const t of tokens) assert.deepEqual(await causeOf(t), { kind: "unauthorized", cause: "shape" }, String(t));
  });

  test("iss が IAP でなければ iss、aud が設定と違えば aud で拒否する", async () => {
    assert.deepEqual(await causeOf(jwt({ payload: { iss: "https://accounts.google.com" } })), { kind: "unauthorized", cause: "iss" });
    assert.deepEqual(await causeOf(jwt({ payload: { aud: "/projects/9/locations/asia-northeast1/services/vg-web" } })), { kind: "unauthorized", cause: "aud" });
    assert.deepEqual(await causeOf(jwt({ payload: { aud: [AUDIENCE] } })), { kind: "unauthorized", cause: "aud" });
    assert.deepEqual(await causeOf(jwt({ payload: { aud: undefined } })), { kind: "unauthorized", cause: "aud" });
  });

  test("期限と発行の時刻は 30 秒のずれまで許し（ちょうど 30 秒は通す）、寿命は 0〜660 秒だけ受け付ける", async () => {
    const t = nowSec();
    const at = (sec: number) => () => sec * 1000;
    const ok = async (payload: Record<string, number>, now: number, label: string) =>
      assert.ok(Result.isSuccess(await verify(jwt({ payload }), fixedKeys(keys), at(now))), label);
    const ng = async (payload: Record<string, number>, now: number, label: string) =>
      assert.deepEqual(await (async () => {
        const r = await verify(jwt({ payload }), fixedKeys(keys), at(now));
        assert.ok(Result.isFailure(r), label);
        return r.error;
      })(), { kind: "unauthorized", cause: "time" }, label);
    const window = { iat: t - 300, exp: t + 300 };
    await ok(window, t + 330, "期限のちょうど 30 秒後");
    await ng(window, t + 331, "期限の 31 秒後");
    await ok(window, t - 330, "発行のちょうど 30 秒前");
    await ng(window, t - 331, "発行の 31 秒前");
    await ok({ iat: t - 10, exp: t + 650 }, t, "寿命 660 秒");
    await ng({ iat: t - 10, exp: t + 651 }, t, "寿命 661 秒");
    await ng({ iat: t + 20, exp: t - 20 }, t, "期限が発行より前");
  });

  test("メールが ^[^@\\s]+@[^@\\s]+$ の形でなければ email で拒否する", async () => {
    for (const email of ["", "dev", "dev@", "a@b@c", "dev @example.com", "accounts.google.com:"]) {
      assert.deepEqual(await causeOf(jwt({ payload: { email } })), { kind: "unauthorized", cause: "email" }, email);
    }
  });

  test("手元の鍵に無い kid は kid で拒否する", async () => {
    assert.deepEqual(await causeOf(jwt({ header: { kid: "unknown" } })), { kind: "unauthorized", cause: "kid" });
    assert.deepEqual(await causeOf(jwt({ header: { kid: "__proto__" } })), { kind: "unauthorized", cause: "kid" });
  });

  test("鍵を得られなければ keys_unavailable を返す", async () => {
    assert.deepEqual(await causeOf(jwt(), { forKid: async () => undefined }), { kind: "keys_unavailable" });
  });

  test("形の崩れた JWT・alg の違う JWT では鍵を引かない", async () => {
    let calls = 0;
    const store: KeyStore = { forKid: async () => (calls++, keys) };
    await verify("x.y", store);
    await verify(jwt({ header: { alg: "RS256" } }), store);
    await verify(jwt({ payload: { aud: "x" } }), store);
    assert.equal(calls, 0);
  });

  test("audience が空・未定義なら例外を投げる", async () => {
    await assert.rejects(verifyIap(jwt(), { audience: "", keys: fixedKeys(keys) }), /audience/);
    // 型をすり抜けた呼び出し（環境変数の取り違えなど）を表す
    const missing = { audience: undefined, keys: fixedKeys(keys) } as unknown as Parameters<typeof verifyIap>[1];
    await assert.rejects(verifyIap(jwt({ payload: { aud: undefined } }), missing), /audience/);
  });
});

/** 解決を手で決める取得と、手で進める時計 */
function harness() {
  let t = 1_000_000;
  const calls: { resolve: (k: PublicKeys) => void; reject: (e: Error) => void }[] = [];
  const fetchKeys = () => new Promise<PublicKeys>((resolve, reject) => calls.push({ resolve, reject }));
  const warned: string[] = [];
  const store = cachedKeys(fetchKeys, (event) => void warned.push(event), () => t);
  return { store, calls, warned, advance: (ms: number) => (t += ms) };
}
const flush = () => new Promise((r) => setImmediate(r));

describe("cachedKeys", () => {
  test("同時に来た要求では取得を 1 回にまとめる", async () => {
    const h = harness();
    const a = h.store.forKid(KID);
    const b = h.store.forKid(KID);
    await flush();
    assert.equal(h.calls.length, 1);
    h.calls[0]?.resolve(keys);
    assert.deepEqual(await a, keys);
    assert.deepEqual(await b, keys);
  });

  test("取得に失敗して鍵が 1 つも無ければ undefined を返し、取り直しは最後の試みから 60 秒あける", async () => {
    const h = harness();
    const first = h.store.forKid(KID);
    await flush();
    h.calls[0]?.reject(new Error("down"));
    assert.equal(await first, undefined);
    assert.deepEqual(h.warned, ["iap_keys_fetch_failed"]);
    h.advance(30_000);
    assert.equal(await h.store.forKid(KID), undefined, "最後の試みから 60 秒たつまでは取り直さない");
    assert.equal(h.calls.length, 1);
    h.advance(31_000);
    const again = h.store.forKid(KID);
    await flush();
    h.calls[1]?.resolve(keys);
    assert.deepEqual(await again, keys);
  });

  test("1 時間を過ぎたら裏で取り直し、そのあいだも古い鍵で待たずに返す", async () => {
    const h = harness();
    const p = h.store.forKid(KID);
    await flush();
    h.calls[0]?.resolve(keys);
    await p;
    h.advance(60 * 60 * 1000);
    assert.deepEqual(await h.store.forKid(KID), keys, "取得の完了を待たずに返す");
    assert.equal(h.calls.length, 2);
    const next = { [KID]: other.pem };
    h.calls[1]?.resolve(next);
    await flush();
    assert.deepEqual(await h.store.forKid(KID), next);
  });

  test("裏の取り直しが失敗しても古い鍵で続け、取り直しは最後の試みから 60 秒あけ、24 時間を過ぎたら undefined を返す", async () => {
    const h = harness();
    const p = h.store.forKid(KID);
    await flush();
    h.calls[0]?.resolve(keys);
    await p;
    h.advance(2 * 60 * 60 * 1000);
    assert.deepEqual(await h.store.forKid(KID), keys);
    assert.equal(h.calls.length, 2);
    h.calls[1]?.reject(new Error("down"));
    await flush();
    assert.deepEqual(await h.store.forKid(KID), keys, "失敗しても古い鍵で続ける");
    h.advance(30_000);
    assert.deepEqual(await h.store.forKid(KID), keys);
    assert.equal(h.calls.length, 2, "最後の試みから 60 秒たつまでは取り直さない");
    h.advance(30_000);
    assert.deepEqual(await h.store.forKid(KID), keys);
    assert.equal(h.calls.length, 3, "60 秒たったら裏で取り直す");
    h.calls[2]?.reject(new Error("down"));
    await flush();
    h.advance(22 * 60 * 60 * 1000 - 60_000 - 1);
    assert.deepEqual(await h.store.forKid(KID), keys, "最後の成功から 24 時間の 1 ミリ秒前までは古い鍵を返す");
    assert.equal(h.calls.length, 4);
    h.calls[3]?.reject(new Error("down"));
    await flush();
    h.advance(1);
    assert.equal(await h.store.forKid(KID), undefined, "最後の成功からちょうど 24 時間で古い鍵を使わない");
    assert.equal(h.calls.length, 4, "最後の試みから 60 秒たつまでは取り直さない");
    h.advance(60_000);
    const stale = h.store.forKid(KID);
    await flush();
    assert.equal(h.calls.length, 5, "24 時間を過ぎたら取り直しを待つ");
    h.calls[4]?.reject(new Error("down"));
    assert.equal(await stale, undefined);
  });

  test("警告の出力が例外を投げても、裏の取り直しの失敗でプロセスが落ちず、古い鍵で続ける", async () => {
    let t = 0;
    let n = 0;
    const store = cachedKeys(async () => {
      n++;
      if (n > 1) throw new Error("down");
      return keys;
    }, () => {
      throw new Error("log down");
    }, () => t);
    assert.deepEqual(await store.forKid(KID), keys);
    t = 2 * 60 * 60 * 1000;
    assert.deepEqual(await store.forKid(KID), keys);
    await flush();
    assert.deepEqual(await store.forKid(KID), keys);
    assert.equal(n, 2);
  });

  test("取得が同期で例外を投げても、次の取り直しが止まらない", async () => {
    let t = 0;
    let n = 0;
    const store = cachedKeys(() => {
      n++;
      if (n === 1) throw new Error("sync");
      return Promise.resolve(keys);
    }, noWarn, () => t);
    assert.equal(await store.forKid(KID), undefined);
    t = 60_000;
    assert.deepEqual(await store.forKid(KID), keys);
  });

  test("手元に無い kid では、最後の試みから 60 秒あけてから取り直す", async () => {
    const h = harness();
    const p = h.store.forKid(KID);
    await flush();
    h.calls[0]?.resolve(keys);
    await p;
    h.advance(10_000);
    assert.deepEqual(await h.store.forKid("k2"), keys, "60 秒たつまでは取り直さず、手元の鍵を返す");
    assert.equal(h.calls.length, 1);
    h.advance(50_000);
    const q = h.store.forKid("k2");
    await flush();
    assert.equal(h.calls.length, 2);
    const rotated = { ...keys, k2: other.pem };
    h.calls[1]?.resolve(rotated);
    assert.deepEqual(await q, rotated);
  });
});

describe("fetchIapKeys", () => {
  test("IAP の鍵の URL を期限付きで取り、kid → PEM の形を確かめる", async () => {
    const seen: { url: string; signal: unknown }[] = [];
    const ok: typeof fetch = async (url, init) => (seen.push({ url: String(url), signal: init?.signal }), Response.json(keys));
    assert.deepEqual(await fetchIapKeys(ok)(), keys);
    assert.equal(seen[0]?.url, IAP_KEYS_URL);
    assert.ok(seen[0]?.signal instanceof AbortSignal);
  });

  test("PEM でない値はその鍵だけを捨て、残りの鍵を使う", async () => {
    const mixed: typeof fetch = async () => Response.json({ ...keys, k9: "not a pem", k8: 1 });
    assert.deepEqual(await fetchIapKeys(mixed)(), keys);
  });

  test("形の違う応答は例外にする（覚えさせない）", async () => {
    for (const body of [{}, [], { k: 1 }, "x", { k: "not a pem" }]) {
      const bad: typeof fetch = async () => Response.json(body);
      await assert.rejects(fetchIapKeys(bad)(), /形が違います/, JSON.stringify(body));
    }
    await assert.rejects(fetchIapKeys(async () => new Response("<html>", { status: 500 }))());
    await assert.rejects(fetchIapKeys(async () => Response.json(keys, { status: 503 }))(), /503/, "鍵の形の本文でも 2xx でなければ使わない");
  });
});

describe("keyStoreFromEnv", () => {
  test("VG_IAP_PUBLIC_KEYS があれば、取得せずにその鍵で検証する", async () => {
    const store = keyStoreFromEnv({ VG_IAP_PUBLIC_KEYS: JSON.stringify(keys) }, noWarn, () => assert.fail("取得しない"));
    assert.ok(Result.isSuccess(store));
    assert.ok(Result.isSuccess(await verify(jwt(), store.value)));
  });

  test("Cloud Run（K_SERVICE がある）では VG_IAP_PUBLIC_KEYS を受け付けない", () => {
    assert.ok(Result.isFailure(keyStoreFromEnv({ VG_IAP_PUBLIC_KEYS: JSON.stringify(keys), K_SERVICE: "vg-web" }, noWarn)));
  });

  test("VG_IAP_PUBLIC_KEYS が kid → PEM の JSON でなければ受け付けない", () => {
    for (const v of ["", "x", "{}", "[]", '{"k":1}']) assert.ok(Result.isFailure(keyStoreFromEnv({ VG_IAP_PUBLIC_KEYS: v }, noWarn)), v);
  });
});
