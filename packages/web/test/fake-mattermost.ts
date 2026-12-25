import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { TestContext } from "node:test";

/** 応答の形と順は、Mattermost v11.7.15 のソース（channels/web/oauth.go、channels/app/oauth.go、public/model/oauth.go）に合わせる */
export const CLIENT_ID = "c".repeat(26);
export const CLIENT_SECRET = "s".repeat(26);
export const TEAM_ID = "t".repeat(26);
export const USER_ID = "u".repeat(26);

export type FakeUser = { id: string; email: string; roles: string; delete_at: number; is_bot?: true };
export type FakeMember = { team_id: string; user_id: string; delete_at: number; scheme_guest: boolean };
export type Call = "token" | "me" | "member" | "logout";
/** 次の呼び出しへの応答の差し替え。hang は応答を返さない */
export type Override = Readonly<{ status: number; body?: string; headers?: Readonly<Record<string, string>> }> | "hang";

const newId = (): string => randomBytes(32).toString("hex").slice(0, 26);
const PATHS: Readonly<Record<Call, string>> = { token: "POST /oauth/access_token", me: "GET /api/v4/users/me", member: `GET /api/v4/teams/${TEAM_ID}/members/me`, logout: "POST /api/v4/users/logout" };

export type FakeMattermost = Readonly<{
  url: string;
  state: {
    user: FakeUser;
    /** undefined は、チームに入ったことが無い人 */
    member: FakeMember | undefined;
    redirectUri: string;
    /** 未失効の token。同じ人・同じアプリでは使い回す */
    token: string | undefined;
    publicClient: boolean;
    /** 許可の画面を出すか。false なら、許可済みとしてすぐ戻す */
    consent: boolean;
  };
  /** 届いた要求（方法とパス） */
  calls: string[];
  /** 出した code と token の全て。ログに出ていないことを確かめるのに使う */
  issued: string[];
  /** 呼び出しごとに、先頭から 1 つずつ使う */
  overrides: Record<Call, Override[]>;
  /** ブラウザを通さずに、許可した後の code を作る */
  authorize(challenge: string): string;
}>;

export async function fakeMattermost(t: TestContext, redirectUri: string, host = "127.0.0.1"): Promise<FakeMattermost> {
  const state: FakeMattermost["state"] = {
    user: { id: USER_ID, email: "dev@example.com", roles: "system_user", delete_at: 0 },
    member: { team_id: TEAM_ID, user_id: USER_ID, delete_at: 0, scheme_guest: false },
    redirectUri, token: undefined, publicClient: false, consent: false,
  };
  const calls: string[] = [];
  const issued: string[] = [];
  const overrides: Record<Call, Override[]> = { token: [], me: [], member: [], logout: [] };
  const codes = new Map<string, string>();
  const authorize = (challenge: string): string => {
    const code = newId() + newId();
    codes.set(code, challenge);
    issued.push(code);
    return code;
  };

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const fail = (res: ServerResponse, status: number, id: string) => json(res, status, { id, message: "message from mattermost", detailed_error: "", status_code: status });
  const bearer = (req: IncomingMessage): boolean => state.token !== undefined && req.headers.authorization === `Bearer ${state.token}`;

  const token = (res: ServerResponse, form: URLSearchParams) => {
    if (form.get("client_id") !== CLIENT_ID) return fail(res, 404, "api.oauth.get_access_token.credentials.app_error");
    if (state.publicClient) return fail(res, 400, "model.oauth.validate_grant.public_client_secret.app_error");
    if (form.get("client_secret") !== CLIENT_SECRET) return fail(res, 401, "model.oauth.validate_grant.credentials.app_error");
    const code = form.get("code") ?? "";
    const challenge = codes.get(code);
    if (challenge === undefined) return fail(res, 400, "api.oauth.get_access_token.expired_code.app_error");
    if (form.get("redirect_uri") !== state.redirectUri) return fail(res, 400, "api.oauth.get_access_token.redirect_uri.app_error");
    if (createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== challenge) return fail(res, 400, "model.authorize.validate_pkce.verification_failed.app_error");
    if (state.user.delete_at !== 0) return fail(res, 403, "api.oauth.get_access_token.expired_code.app_error");
    codes.delete(code);
    if (state.token === undefined) issued.push((state.token = newId()));
    const refresh = newId();
    issued.push(refresh);
    json(res, 200, { access_token: state.token, token_type: "bearer", expires_in: 2_592_000, scope: "", refresh_token: refresh, id_token: "" });
  };

  const authorizePage = (res: ServerResponse, url: URL) => {
    const q = url.searchParams;
    // 本物は、合わない設定を Mattermost の画面で止め、戻り先には送らない
    if (q.get("client_id") !== CLIENT_ID || q.get("redirect_uri") !== state.redirectUri || q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || (q.get("state") ?? "").length > 1024) {
      res.writeHead(400, { "content-type": "text/html" });
      return void res.end("<h1>Mattermost error</h1>");
    }
    const back = new URL(state.redirectUri);
    back.search = new URLSearchParams({ code: authorize(q.get("code_challenge") ?? ""), state: q.get("state") ?? "" }).toString();
    if (!state.consent) return void res.writeHead(302, { location: back.href }).end();
    // 許可しないと、state を付けずに戻る（webapp の authorize.tsx）
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<a id="allow" href="${back.href.replaceAll("&", "&amp;")}">Allow</a><a id="deny" href="${state.redirectUri}?error=access_denied">Deny</a>`);
  };

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://fake");
      const route = `${req.method} ${url.pathname}`;
      calls.push(route);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      const call = (Object.keys(PATHS) as Call[]).find((k) => PATHS[k] === route);
      const override = call === undefined ? undefined : overrides[call].shift();
      if (override === "hang") return;
      if (override !== undefined) return void res.writeHead(override.status, { "content-type": "application/json", ...override.headers }).end(override.body ?? "{}");
      if (route === "GET /oauth/authorize") return authorizePage(res, url);
      if (call === "token") return token(res, new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
      if (call === undefined) return fail(res, 404, "api.context.404.app_error");
      // logout は、無効な token でも 200 を返す
      if (call === "logout") {
        if (bearer(req)) state.token = undefined;
        return json(res, 200, { status: "OK" });
      }
      if (!bearer(req)) return fail(res, 401, "api.context.session_expired.app_error");
      if (call === "me") return json(res, 200, { ...state.user, username: "dev", create_at: 1, auth_service: "" });
      return state.member === undefined ? fail(res, 403, "api.context.permissions.app_error") : json(res, 200, { ...state.member, roles: "", scheme_user: true, scheme_admin: false, explicit_roles: "" });
    })();
  });
  server.listen(0, host);
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("待ち受けのポートが分からない");
  return { url: `http://${host}:${address.port}`, state, calls, issued, overrides, authorize };
}
