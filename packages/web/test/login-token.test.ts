import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { challengeOf, mac, newBrowser, newState, readBrowser, readSession, readState, SESSION_TTL_MS, signSession, STATE_MAX_LENGTH, STATE_TTL_MS, verifierOf } from "../src/login-token.ts";

const KEY = "k".repeat(43);
const OTHER_KEY = "x".repeat(43);
const NOW = Date.UTC(2026, 11, 26, 3, 0, 0);
const USER = { sub: `mattermost:${"u".repeat(26)}`, email: "dev@example.com" };
const BROWSER = newBrowser();
const ORIGIN = "https://vg.example.com";

/** 中身を差し替え、元の署名を付けた値 */
const tampered = (value: string, change: (payload: Record<string, unknown>) => void): string => {
  const [body = "", signature = ""] = value.split(".");
  const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  change(payload);
  return `${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${signature}`;
};

describe("署名", () => {
  test("用途・鍵・値・値の区切りのどれが違っても、別の署名になる", () => {
    const base = mac(KEY, "session", "ab", "c");
    for (const other of [mac(KEY, "state", "ab", "c"), mac(OTHER_KEY, "session", "ab", "c"), mac(KEY, "session", "ab", "d"), mac(KEY, "session", "a", "bc"), mac(KEY, "session", "abc")]) assert.notEqual(other, base);
    assert.equal(mac(KEY, "session", "ab", "c"), base);
  });
});

describe("セッション", () => {
  test("発行した利用者を返し、4 時間ちょうどで無効になる", () => {
    const value = signSession(KEY, ORIGIN, USER, NOW);
    assert.equal(SESSION_TTL_MS, 4 * 60 * 60 * 1000);
    assert.deepEqual(readSession(KEY, ORIGIN, value, NOW), USER);
    assert.deepEqual(readSession(KEY, ORIGIN, value, NOW + SESSION_TTL_MS - 1), USER);
    assert.equal(readSession(KEY, ORIGIN, value, NOW + SESSION_TTL_MS), undefined);
  });

  test("発行の時刻が 60 秒を超えて先なら無効にする", () => {
    assert.deepEqual(readSession(KEY, ORIGIN, signSession(KEY, ORIGIN, USER, NOW + 60_000), NOW), USER);
    assert.equal(readSession(KEY, ORIGIN, signSession(KEY, ORIGIN, USER, NOW + 60_001), NOW), undefined);
  });

  test("別の鍵・別の origin・改ざん・壊れた値を通さない", () => {
    const value = signSession(KEY, ORIGIN, USER, NOW);
    assert.equal(readSession(OTHER_KEY, ORIGIN, value, NOW), undefined);
    assert.equal(readSession(KEY, "https://vg-web.example.com", value, NOW), undefined);
    assert.equal(readSession(KEY, ORIGIN, tampered(value, (p) => { p["sub"] = "mattermost:other"; }), NOW), undefined);
    assert.equal(readSession(KEY, ORIGIN, tampered(value, (p) => { p["iat"] = NOW + 1; }), NOW), undefined);
    for (const bad of [undefined, "", ".", "a", "a.b", `${value}.x`, value.slice(0, -1), `${value}x`]) assert.equal(readSession(KEY, ORIGIN, bad, NOW), undefined, String(bad));
  });

  test("state をセッションとして、セッションを state として通さない", () => {
    assert.equal(readSession(KEY, ORIGIN, newState(KEY, ORIGIN, { path: "/", retry: false }, NOW), NOW), undefined);
    assert.equal(readState(KEY, ORIGIN, signSession(KEY, ORIGIN, USER, NOW), NOW), undefined);
  });
});

describe("state", () => {
  test("戻り先とやり直しの印を返し、10 分ちょうどで期限切れになる（戻り先は残す）", () => {
    const value = newState(KEY, BROWSER, { path: "/sites/corp/update?env=prod", retry: true }, NOW);
    assert.equal(STATE_TTL_MS, 10 * 60 * 1000);
    assert.deepEqual(readState(KEY, BROWSER, value, NOW + STATE_TTL_MS - 1), { kind: "ok", path: "/sites/corp/update?env=prod", retry: true });
    assert.deepEqual(readState(KEY, BROWSER, value, NOW + STATE_TTL_MS), { kind: "expired", path: "/sites/corp/update?env=prod", retry: true });
  });

  test("別のブラウザ・別の鍵・改ざん・壊れた値を通さない", () => {
    const value = newState(KEY, BROWSER, { path: "/", retry: false }, NOW);
    assert.equal(readState(KEY, newBrowser(), value, NOW), undefined);
    assert.equal(readState(OTHER_KEY, BROWSER, value, NOW), undefined);
    assert.equal(readState(KEY, BROWSER, tampered(value, (p) => { p["path"] = "/other"; }), NOW), undefined);
    for (const bad of [undefined, "", ".", "a.b", `${value}x`]) assert.equal(readState(KEY, BROWSER, bad, NOW), undefined, String(bad));
  });

  test("同じ戻り先でも毎回違う値になる", () => {
    assert.notEqual(newState(KEY, BROWSER, { path: "/", retry: false }, NOW), newState(KEY, BROWSER, { path: "/", retry: false }, NOW));
  });

  test("Mattermost の上限の 1024 文字に収まるパスは残し、超えるパスはトップにする", () => {
    assert.equal(STATE_MAX_LENGTH, 1024);
    const pathOf = (path: string) => {
      const value = newState(KEY, BROWSER, { path, retry: false }, NOW);
      assert.ok(value.length <= 1024, `${value.length}`);
      return readState(KEY, BROWSER, value, NOW)?.path;
    };
    const lengths = Array.from({ length: 1024 }, (_, i) => i + 1).filter((n) => pathOf(`/${"a".repeat(n)}`) !== "/");
    const longest = lengths.at(-1) ?? 0;
    assert.ok(longest > 500, `${longest}`);
    assert.deepEqual(lengths, Array.from({ length: longest }, (_, i) => i + 1));
    assert.equal(newState(KEY, BROWSER, { path: `/${"a".repeat(longest)}`, retry: false }, NOW).length, 1024);
    // JSON で 2 文字に増える \ と、UTF-8 で 3 バイトになる文字
    for (const c of ["\\", "あ"]) {
      assert.equal(pathOf(`/?q=${c.repeat(100)}`), `/?q=${c.repeat(100)}`);
      assert.equal(pathOf(`/?q=${c.repeat(500)}`), "/");
    }
  });
});

describe("ブラウザの印と PKCE", () => {
  test("印は 32 バイトの乱数で、その形の値だけを読む", () => {
    assert.match(BROWSER, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(newBrowser(), BROWSER);
    assert.equal(readBrowser(BROWSER), BROWSER);
    for (const bad of [undefined, "", "short", `${BROWSER}x`, `${BROWSER.slice(1)}.`]) assert.equal(readBrowser(bad), undefined, String(bad));
  });

  test("verifier は 43 文字で、state かブラウザか鍵が違えば変わる。challenge はその SHA-256", () => {
    const state = newState(KEY, BROWSER, { path: "/", retry: false }, NOW);
    const verifier = verifierOf(KEY, BROWSER, state);
    assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(verifierOf(KEY, BROWSER, state), verifier);
    for (const other of [verifierOf(OTHER_KEY, BROWSER, state), verifierOf(KEY, newBrowser(), state), verifierOf(KEY, BROWSER, `${state}x`)]) assert.notEqual(other, verifier);
    assert.equal(challengeOf(verifier), createHash("sha256").update(verifier).digest("base64url"));
    // URL に出る state の署名から verifier を作れないこと
    assert.ok(!state.includes(verifier));
  });
});
