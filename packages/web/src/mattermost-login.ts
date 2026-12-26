import { Result } from "@praha/byethrow";
import { MATTERMOST_ID } from "@vg/shared/mattermost";
import { z } from "zod";
import { EMAIL_PATTERN, type WebUser } from "./auth.ts";
import type { Warn } from "./data.ts";
import type { MattermostLoginConfig } from "./login-env.ts";

export type RejectReason = "not_member" | "guest" | "bot" | "deactivated" | "email";
export type Verdict = Readonly<{ kind: "allowed"; user: WebUser } | { kind: "rejected"; reason: RejectReason; user: WebUser }>;
type Api = "me" | "member";
export type FailureReason =
  | "token_unreachable" | "token_5xx" | "token_rate_limited" | "token_unexpected_status" | "token_unreadable_error" | "token_internal_error" | "token_unexpected_body"
  | "client_refused" | "code_refused"
  | `${Api}_${"unreachable" | "unauthorized" | "rate_limited" | "unexpected_status" | "unexpected_body"}`;
/**
 * outcome は、やり直さない（やり直した後の）ときの行き先（仕様の結果の表の行）。reason は決めた名前だけ。
 * Mattermost の応答の文字列を入れないのは、運用チームの読むログに、外から届いた文字列を書かせないため
 */
export type LoginFailure = Readonly<{ outcome: "stale" | "unconfirmed" | "failed" | "misconfigured"; retry: boolean; reason: FailureReason }>;
export type Identify = (code: string, verifier: string) => Result.ResultAsync<Verdict, LoginFailure>;

export const REQUEST_TIMEOUT_MS = 10_000;
export const callbackUrl = (origin: string): string => `${origin}/auth/callback`;

const userIdSchema = z.string().regex(MATTERMOST_ID);
const tokenSchema = z.object({ access_token: z.string().regex(/^[A-Za-z0-9]+$/) });
const errorSchema = z.object({ id: z.string().min(1) });
// is_bot を省けるようにするのは、Mattermost が人の応答ではこの欄を出さないため
const meSchema = z.object({ id: userIdSchema, email: z.string(), roles: z.string(), delete_at: z.number(), is_bot: z.boolean().optional() });
const memberSchema = z.object({ team_id: z.string(), user_id: z.string(), delete_at: z.number(), scheme_guest: z.boolean() });

type Answer = Readonly<{ status: number; json: unknown }>;
const failure = (outcome: LoginFailure["outcome"], reason: FailureReason, retry = false) => Result.fail({ outcome, retry, reason } as const);

/** 交換の失敗。400 と 403 を status だけで分けないのは、使用済みの code と設定の誤りが同じ 400 で返り、でたらめな code を送る人がアラートを出せるため */
function exchangeFailure({ status, json }: Answer) {
  if (status >= 500) return failure("failed", "token_5xx", true);
  if (status === 429) return failure("unconfirmed", "token_rate_limited");
  if (status === 401 || status === 404) return failure("misconfigured", "client_refused");
  if (status !== 400 && status !== 403) return failure("failed", "token_unexpected_status");
  const id = errorSchema.safeParse(json).data?.id;
  if (id === undefined) return failure("failed", "token_unreadable_error");
  if (id.startsWith("model.oauth.validate_grant.")) return failure("misconfigured", "client_refused");
  if (id === "api.oauth.get_access_token.internal.app_error") return failure("failed", "token_internal_error");
  return failure("stale", "code_refused");
}

function apiFailure(what: Api, status: number) {
  // 同じ人の別のタブが、使い回された token を先に失効させると 401 になる
  if (status === 401) return failure("unconfirmed", `${what}_unauthorized`, true);
  if (status === 429) return failure("unconfirmed", `${what}_rate_limited`);
  return failure("failed", `${what}_unexpected_status`);
}

export function mattermostIdentity(
  config: MattermostLoginConfig,
  deps: Readonly<{
    warn: Warn;
    /** 入れると決めた後、token を失効させる前に呼ぶ。例外を投げてもログインは続ける */
    onAllowed: (user: WebUser, userId: string) => Promise<void>;
    timeoutMs?: number;
  }>,
): Identify {
  /** 届かない・時間切れ・リダイレクトは undefined。例外を外に出さないのは、文に URL などが入るため */
  const call = async (path: string, init: RequestInit): Promise<Answer | undefined> => {
    try {
      // リダイレクトに従わないのは、token や client secret を別の宛先へ送らないため
      const res = await fetch(`${config.mattermostUrl}${path}`, { ...init, redirect: "error", signal: AbortSignal.timeout(deps.timeoutMs ?? REQUEST_TIMEOUT_MS) });
      const text = await res.text();
      return { status: res.status, json: parseJson(text) };
    } catch {
      return undefined;
    }
  };
  const authorized = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

  const exchange = async (code: string, verifier: string): Result.ResultAsync<string, LoginFailure> => {
    const answer = await call("/oauth/access_token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code", client_id: config.clientId, client_secret: config.clientSecret, code, redirect_uri: callbackUrl(config.origin), code_verifier: verifier,
      }),
    });
    if (answer === undefined) return failure("failed", "token_unreachable");
    if (answer.status !== 200) return exchangeFailure(answer);
    const token = tokenSchema.safeParse(answer.json);
    return token.success ? Result.succeed(token.data.access_token) : failure("failed", "token_unexpected_body");
  };

  const judge = async (token: string): Result.ResultAsync<Verdict & Readonly<{ userId: string }>, LoginFailure> => {
    const me = await call("/api/v4/users/me", authorized(token));
    if (me === undefined) return failure("failed", "me_unreachable");
    if (me.status !== 200) return apiFailure("me", me.status);
    const u = meSchema.safeParse(me.json).data;
    if (u === undefined) return failure("failed", "me_unexpected_body");
    const member = await call(`/api/v4/teams/${config.teamId}/members/me`, authorized(token));
    if (member === undefined) return failure("failed", "member_unreachable");
    // 入っていないチームは、見る権限が無いので 403 になる
    const outside = member.status === 403 || member.status === 404;
    if (member.status !== 200 && !outside) return apiFailure("member", member.status);
    // 手前のプロキシや WAF の拒否まで「メンバーでない」にすると、全員が拒まれてもアラートが出ない
    if (outside && !errorSchema.safeParse(member.json).success) return failure("failed", "member_unexpected_body");
    const m = outside ? undefined : memberSchema.safeParse(member.json).data;
    if (!outside && m === undefined) return failure("failed", "member_unexpected_body");

    const user = { sub: `mattermost:${u.id}`, email: u.email };
    const reason: RejectReason | undefined =
      u.delete_at !== 0 ? "deactivated"
      : u.is_bot === true ? "bot"
      : u.roles.split(/\s+/).includes("system_guest") || m?.scheme_guest === true ? "guest"
      // 抜けた人は、行が delete_at 付きで残る
      : m === undefined || m.team_id !== config.teamId || m.user_id !== u.id || m.delete_at !== 0 ? "not_member"
      : !EMAIL_PATTERN.test(u.email) ? "email"
      : undefined;
    return Result.succeed(reason === undefined ? { kind: "allowed", user, userId: u.id } : { kind: "rejected", reason, user, userId: u.id });
  };

  /** users/logout は、渡した token のセッションと OAuth の記録（refresh_token を含む）だけを消す。本人の普段のセッションには触らない */
  const revoke = async (token: string): Promise<void> => {
    const answer = await call("/api/v4/users/logout", { method: "POST", ...authorized(token) });
    if (answer?.status !== 200) deps.warn("web_login_revoke_failed", { severity: "WARNING", reason: answer === undefined ? "unreachable" : "unexpected_status" });
  };

  return async (code, verifier) => {
    const token = await exchange(code, verifier);
    if (Result.isFailure(token)) return token;
    const judged = await judge(token.value);
    if (Result.isSuccess(judged) && judged.value.kind === "allowed") {
      // 記録を失効より前に終えるのは、失効から応答までを短くし、同時にログインしたほかのタブのやり直しに、このセッションを間に合わせるため
      try {
        await deps.onAllowed(judged.value.user, judged.value.userId);
      } catch {
        deps.warn("web_login_record_failed", { severity: "WARNING" });
      }
    }
    await revoke(token.value);
    if (Result.isFailure(judged)) return judged;
    const { userId: _, ...verdict } = judged.value;
    return Result.succeed(verdict);
  };
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
