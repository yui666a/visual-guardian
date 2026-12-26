import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { Result } from "@praha/byethrow";
import { challengeOf } from "../src/login-token.ts";
import { mattermostIdentity, REQUEST_TIMEOUT_MS, type LoginFailure, type Verdict } from "../src/mattermost-login.ts";
import { CLIENT_ID, CLIENT_SECRET, fakeMattermost, TEAM_ID, USER_ID, type Call, type FakeMattermost, type Override } from "./fake-mattermost.ts";

const ORIGIN = "https://vg.example.com";
const VERIFIER = "v".repeat(43);
type Line = Readonly<{ event: string; fields: Readonly<Record<string, unknown>> }>;

async function setup(t: TestContext, over: Readonly<{ timeoutMs?: number; recordFails?: "later" | "at_once"; clientSecret?: string; clientId?: string }> = {}) {
  const mm = await fakeMattermost(t, `${ORIGIN}/auth/callback`);
  const lines: Line[] = [];
  const recorded: string[] = [];
  const identity = mattermostIdentity(
    { mattermostUrl: mm.url, clientId: over.clientId ?? CLIENT_ID, clientSecret: over.clientSecret ?? CLIENT_SECRET, teamId: TEAM_ID, origin: ORIGIN, sessionKey: "k".repeat(43) },
    {
      warn: (event, fields) => lines.push({ event, fields }),
      onAllowed: (user, userId) => {
        recorded.push(`${user.email} ${userId} ${mm.state.token === undefined ? "失効の後" : "失効の前"}`);
        if (over.recordFails === "at_once") throw new Error("書けない");
        return over.recordFails === "later" ? Promise.reject(new Error("書けない")) : Promise.resolve();
      },
      timeoutMs: over.timeoutMs ?? 2_000,
    },
  );
  return { mm, lines, recorded, login: (code = mm.authorize(challengeOf(VERIFIER))) => identity(code, VERIFIER) };
}
const verdict = async (r: Result.ResultAsync<Verdict, LoginFailure>): Promise<Verdict> => Result.unwrap(await r);
const failure = async (r: Result.ResultAsync<Verdict, LoginFailure>): Promise<LoginFailure> => {
  const x = await r;
  assert.ok(Result.isFailure(x), "入れてしまった");
  return x.error;
};
const revoked = (mm: FakeMattermost) => mm.state.token === undefined && mm.calls.includes("POST /api/v4/users/logout");

describe("入れる人", () => {
  test("チームのメンバーを mattermost: の sub とメールで返し、記録してから token を失効させる", async (t) => {
    const s = await setup(t);
    assert.deepEqual(await verdict(s.login()), { kind: "allowed", user: { sub: `mattermost:${USER_ID}`, email: "dev@example.com" } });
    assert.deepEqual(s.recorded, [`dev@example.com ${USER_ID} 失効の前`]);
    assert.deepEqual(s.mm.calls, ["POST /oauth/access_token", "GET /api/v4/users/me", `GET /api/v4/teams/${TEAM_ID}/members/me`, "POST /api/v4/users/logout"]);
    assert.ok(revoked(s.mm));
    assert.deepEqual(s.lines, []);
  });

  const rejections: readonly (readonly [string, string, (mm: FakeMattermost) => void])[] = [
    ["チームに入ったことが無い人", "not_member", (mm) => { mm.state.member = undefined; }],
    ["見えないチームが 404 で返った人", "not_member", (mm) => { mm.overrides.member.push({ status: 404, body: JSON.stringify({ id: "app.team.get_member.missing.app_error" }) }); }],
    // 本人への応答は、ふつうは 403 になる。行が返るのは、全てのチームを見られるシステム管理者
    ["チームを抜けた人（行が delete_at 付きで残る）", "not_member", (mm) => { mm.state.member!.delete_at = 1; }],
    ["別のチームの行が返った人", "not_member", (mm) => { mm.state.member!.team_id = "x".repeat(26); }],
    ["別の人の行が返った人", "not_member", (mm) => { mm.state.member!.user_id = "x".repeat(26); }],
    ["サーバーのゲスト", "guest", (mm) => { mm.state.user.roles = "system_guest"; }],
    ["ほかのロールと並んだゲスト", "guest", (mm) => { mm.state.user.roles = "system_custom system_guest"; }],
    ["チームのゲスト", "guest", (mm) => { mm.state.member!.scheme_guest = true; }],
    ["ボット", "bot", (mm) => { mm.state.user.is_bot = true; }],
    ["メールの無い人", "email", (mm) => { mm.state.user.email = ""; }],
    ["空白の入ったメールの人", "email", (mm) => { mm.state.user.email = "a\u3000b@example.com"; }],
  ];
  for (const [name, reason, change] of rejections) {
    test(`${name}を ${reason} で拒み、記録せず、token は失効させる`, async (t) => {
      const s = await setup(t);
      change(s.mm);
      assert.deepEqual(await verdict(s.login()), { kind: "rejected", reason, user: { sub: `mattermost:${USER_ID}`, email: s.mm.state.user.email } });
      assert.deepEqual(s.recorded, []);
      assert.ok(revoked(s.mm));
    });
  }

  test("交換の後に無効にされた人を deactivated で拒む", async (t) => {
    const s = await setup(t);
    s.mm.overrides.me.push({ status: 200, body: JSON.stringify({ id: USER_ID, email: "dev@example.com", roles: "system_user", delete_at: 5 }) });
    const v = await verdict(s.login());
    assert.equal(v.kind === "rejected" ? v.reason : v.kind, "deactivated");
    assert.ok(revoked(s.mm));
  });

  test("記録に失敗しても入れ、token も失効させる", async (t) => {
    for (const recordFails of ["later", "at_once"] as const) {
      const s = await setup(t, { recordFails });
      assert.equal((await verdict(s.login())).kind, "allowed");
      assert.deepEqual(s.lines.map((l) => l.event), ["web_login_record_failed"]);
      assert.ok(revoked(s.mm), recordFails);
    }
  });

  test("失効に失敗しても、応答が無くても入れ、警告だけを出す", async (t) => {
    for (const o of [{ status: 500 }, "hang"] as const) {
      const s = await setup(t, { timeoutMs: 200 });
      s.mm.overrides.logout.push(o);
      assert.equal((await verdict(s.login())).kind, "allowed");
      assert.deepEqual(s.lines.map((l) => l.event), ["web_login_revoke_failed"]);
    }
  });
});

describe("失敗の分け方", () => {
  const error = (status: number, id: string): Override => ({ status, body: JSON.stringify({ id, message: "secret-message", status_code: status }) });
  const cases: readonly (readonly [string, Call, Override, Pick<LoginFailure, "outcome" | "retry">])[] = [
    ["交換の 500", "token", error(500, "api.oauth.get_access_token.internal_saving.app_error"), { outcome: "failed", retry: true }],
    ["交換の 503（HTML）", "token", { status: 503, body: "<html>" }, { outcome: "failed", retry: true }],
    ["交換の 429", "token", { status: 429, body: "limit exceeded" }, { outcome: "unconfirmed", retry: false }],
    ["交換の 400（使用済みの code）", "token", error(400, "api.oauth.get_access_token.expired_code.app_error"), { outcome: "stale", retry: false }],
    ["交換の 403（期限切れの code）", "token", error(403, "api.oauth.get_access_token.expired_code.app_error"), { outcome: "stale", retry: false }],
    ["交換の 400（Mattermost の中の読み取りの失敗）", "token", error(400, "api.oauth.get_access_token.internal.app_error"), { outcome: "failed", retry: false }],
    ["交換の 403（HTML）", "token", { status: 403, body: "<html>blocked</html>" }, { outcome: "failed", retry: false }],
    ["交換の 400（id が無い）", "token", { status: 400, body: "{}" }, { outcome: "failed", retry: false }],
    ["交換の 400（id が空）", "token", error(400, ""), { outcome: "failed", retry: false }],
    ["交換の 200 で形が違う", "token", { status: 200, body: "{}" }, { outcome: "failed", retry: false }],
    ["交換の 418（表に無い status）", "token", error(418, "x"), { outcome: "failed", retry: false }],
    ["users/me の 401", "me", error(401, "api.context.session_expired.app_error"), { outcome: "unconfirmed", retry: true }],
    ["members/me の 401", "member", error(401, "api.context.session_expired.app_error"), { outcome: "unconfirmed", retry: true }],
    ["users/me の 429", "me", { status: 429 }, { outcome: "unconfirmed", retry: false }],
    ["users/me の 500", "me", error(500, "x"), { outcome: "failed", retry: false }],
    ["users/me の 403", "me", error(403, "x"), { outcome: "failed", retry: false }],
    ["users/me の形が違う", "me", { status: 200, body: "{}" }, { outcome: "failed", retry: false }],
    ["members/me の 429", "member", { status: 429 }, { outcome: "unconfirmed", retry: false }],
    ["members/me の 500", "member", error(500, "x"), { outcome: "failed", retry: false }],
    ["members/me の 403（HTML）", "member", { status: 403, body: "<html>blocked</html>" }, { outcome: "failed", retry: false }],
    ["members/me の 404（id が無い）", "member", { status: 404, body: "{}" }, { outcome: "failed", retry: false }],
    ["members/me の形が違う", "member", { status: 200, body: "[]" }, { outcome: "failed", retry: false }],
  ];
  for (const [name, call, override, expected] of cases) {
    test(`${name}は ${expected.outcome}${expected.retry ? "（やり直す）" : ""}`, async (t) => {
      const s = await setup(t);
      s.mm.overrides[call].push(override);
      const f = await failure(s.login());
      assert.deepEqual({ outcome: f.outcome, retry: f.retry }, expected);
      assert.match(f.reason, /^[a-z0-9_]+$/);
      // token を得た後の失敗では、必ず失効させる
      if (call !== "token") assert.ok(revoked(s.mm));
      else assert.ok(!s.mm.calls.includes("POST /api/v4/users/logout"));
    });
  }

  test("client secret の誤り・client が無い・public にした client は、設定の誤り", async (t) => {
    for (const s of [await setup(t, { clientSecret: "x".repeat(26) }), await setup(t, { clientId: "x".repeat(26) })]) assert.equal((await failure(s.login())).outcome, "misconfigured");
    const s = await setup(t);
    s.mm.state.publicClient = true;
    assert.equal((await failure(s.login())).outcome, "misconfigured");
  });

  test("でたらめな code と、別の verifier は、古い code として扱い、設定の誤りにしない", async (t) => {
    const s = await setup(t);
    assert.equal((await failure(s.login("a".repeat(52)))).outcome, "stale");
    assert.equal((await failure(s.login(s.mm.authorize(challengeOf("w".repeat(43)))))).outcome, "stale");
  });

  test("届かない・応答が無いなら、やり直さずに失敗にする", async (t) => {
    assert.equal(REQUEST_TIMEOUT_MS, 10_000);
    const slow = await setup(t, { timeoutMs: 200 });
    slow.mm.overrides.token.push("hang");
    assert.deepEqual(await failure(slow.login()), { outcome: "failed", retry: false, reason: "token_unreachable" });
    for (const call of ["me", "member"] as const) {
      const s = await setup(t, { timeoutMs: 200 });
      s.mm.overrides[call].push("hang");
      assert.deepEqual(await failure(s.login()), { outcome: "failed", retry: false, reason: `${call}_unreachable` });
      assert.ok(revoked(s.mm), call);
    }
  });

  test("リダイレクトに従わない（token を別の宛先へ送らない）", async (t) => {
    for (const call of ["token", "me", "member"] as const) {
      const s = await setup(t);
      const other = await fakeMattermost(t, `${ORIGIN}/auth/callback`);
      s.mm.overrides[call].push({ status: 307, headers: { location: `${other.url}/api/v4/users/me` } });
      assert.equal((await failure(s.login())).outcome, "failed", call);
      assert.deepEqual(other.calls, [], call);
    }
  });
});

test("code・token・refresh_token・client secret・Mattermost の文を、ログにも失敗の中身にも出さない", async (t) => {
  const s = await setup(t, { timeoutMs: 200, recordFails: "later" });
  const outputs: unknown[] = [];
  s.mm.overrides.logout.push({ status: 500, body: "message from mattermost" });
  outputs.push(await s.login());
  s.mm.overrides.me.push("hang");
  outputs.push(await s.login());
  s.mm.overrides.token.push({ status: 400, body: JSON.stringify({ id: "api.custom.id", message: "message from mattermost" }) });
  outputs.push(await s.login());
  const text = JSON.stringify([outputs, s.lines]);
  assert.ok(s.mm.issued.length > 3);
  for (const secret of [...s.mm.issued, CLIENT_SECRET, VERIFIER, "message from mattermost", "api.custom.id", s.mm.url]) assert.ok(!text.includes(secret), secret);
});
