import assert from "node:assert/strict";
import { test } from "node:test";
import { Result } from "@praha/byethrow";
import { entryFromEnv } from "../src/login-env.ts";

const AUDIENCE = "/projects/123/locations/asia-northeast1/services/vg-web";
const ID = "abcdefghijklmnopqrstuvwxyz";
const LOGIN = {
  VG_LOGIN_MATTERMOST_URL: "https://mattermost.example.com", VG_LOGIN_CLIENT_ID: ID, VG_LOGIN_CLIENT_SECRET: "s".repeat(26), VG_LOGIN_TEAM_ID: "t".repeat(26),
  VG_LOGIN_ORIGIN: "https://vg.example.com", VG_LOGIN_SESSION_KEY: "K".repeat(43),
};
const errorOf = (env: Readonly<Record<string, string | undefined>>): string => {
  const r = entryFromEnv(env);
  assert.ok(Result.isFailure(r), "通ってしまった");
  return r.error;
};

test("VG_IAP_AUDIENCE だけなら IAP、VG_LOGIN_* だけなら Mattermost の方法になる", () => {
  assert.deepEqual(Result.unwrap(entryFromEnv({ VG_IAP_AUDIENCE: AUDIENCE })), { kind: "iap", audience: AUDIENCE });
  assert.deepEqual(Result.unwrap(entryFromEnv(LOGIN)), {
    kind: "mattermost",
    config: { mattermostUrl: "https://mattermost.example.com", clientId: ID, clientSecret: "s".repeat(26), teamId: "t".repeat(26), origin: "https://vg.example.com", sessionKey: "K".repeat(43) },
  });
});

test("Mattermost の URL の末尾の / を落とし、サブパスは残す", () => {
  for (const [given, expected] of [["https://mattermost.example.com/", "https://mattermost.example.com"], ["https://example.com/chat//", "https://example.com/chat"]] as const) {
    const entry = Result.unwrap(entryFromEnv({ ...LOGIN, VG_LOGIN_MATTERMOST_URL: given }));
    assert.equal(entry.kind === "mattermost" ? entry.config.mattermostUrl : undefined, expected);
  }
});

test("どちらも無い・両方ある・一部だけなら、方法を決めずに理由を返す", () => {
  assert.match(errorOf({}), /^VG_IAP_AUDIENCE は/);
  assert.match(errorOf({ VG_IAP_AUDIENCE: "" }), /^VG_IAP_AUDIENCE は/);
  assert.match(errorOf({ ...LOGIN, VG_IAP_AUDIENCE: AUDIENCE }), /両方/);
  for (const name of Object.keys(LOGIN)) {
    assert.match(errorOf({ ...LOGIN, [name]: undefined }), new RegExp(name));
    assert.match(errorOf({ ...LOGIN, [name]: "" }), new RegExp(name));
    // 1 つだけ渡し忘れて IAP に見えることがないように、1 つでもあれば両方の指定とみなす
    assert.match(errorOf({ VG_IAP_AUDIENCE: AUDIENCE, [name]: "x" }), /両方/);
  }
});

test("形の違う値を拒み、文に出すのは名前だけで、値は出さない", () => {
  const bad: readonly (readonly [keyof typeof LOGIN, string])[] = [
    ["VG_LOGIN_MATTERMOST_URL", "http://mattermost.example.com"], ["VG_LOGIN_MATTERMOST_URL", "https://u:hidden@mattermost.example.com"], ["VG_LOGIN_MATTERMOST_URL", "https://mattermost.example.com/?hidden=1"],
    ["VG_LOGIN_MATTERMOST_URL", "https://mattermost.example.com?"], ["VG_LOGIN_MATTERMOST_URL", "https://mattermost.example.com#"], ["VG_LOGIN_MATTERMOST_URL", "https://mattermost.example.com "], ["VG_LOGIN_MATTERMOST_URL", "https://mattermost.example.com\n"],
    ["VG_LOGIN_CLIENT_ID", "hidden"], ["VG_LOGIN_CLIENT_SECRET", `${"s".repeat(26)}\n`], ["VG_LOGIN_CLIENT_SECRET", "hidden"], ["VG_LOGIN_TEAM_ID", "Hidden-Team"],
    ["VG_LOGIN_ORIGIN", "http://vg.example.com"], ["VG_LOGIN_ORIGIN", "https://vg.example.com/"], ["VG_LOGIN_ORIGIN", "https://vg.example.com/hidden"], ["VG_LOGIN_ORIGIN", "https://VG.example.com"],
    ["VG_LOGIN_SESSION_KEY", "hidden".padEnd(42, "x")], ["VG_LOGIN_SESSION_KEY", `${"K".repeat(43)}\n`], ["VG_LOGIN_SESSION_KEY", `${"K".repeat(43)} hidden`],
  ];
  for (const [name, value] of bad) {
    const message = errorOf({ ...LOGIN, [name]: value });
    assert.match(message, new RegExp(name), `${name}: ${value}`);
    assert.doesNotMatch(message, /hidden|sssss|KKKKK/i, `${name}: ${value}`);
  }
});
