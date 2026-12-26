import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { WebUser } from "./auth.ts";

export const SESSION_TTL_MS = 4 * 60 * 60 * 1000;
export const STATE_TTL_MS = 10 * 60 * 1000;
/** Mattermost が authorize で受ける state の上限（v11.7.15 の server/public/model/authorize.go） */
export const STATE_MAX_LENGTH = 1024;
/** 発行したインスタンスと読むインスタンスの時計のずれとして許す分 */
const SKEW_MS = 60_000;

type Label = "session" | "state" | "verifier";

/** 値を長さなしでつながないのは、区切りの位置をずらした別の組が同じ入力になるため。用途を入れるのは、state をセッションとして使わせないため */
export const mac = (key: string, label: Label, ...parts: readonly string[]): string =>
  createHmac("sha256", key).update([label, ...parts].map((p) => `${Buffer.byteLength(p)}:${p}`).join("")).digest("base64url");

const same = (a: string, b: string): boolean => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

const seal = (key: string, label: Label, payload: unknown, ...bound: readonly string[]): string => {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${mac(key, label, body, ...bound)}`;
};

/** 署名を確かめてから中身を読む */
function open<T>(schema: z.ZodType<T>, key: string, label: Label, value: string | undefined, ...bound: readonly string[]): T | undefined {
  const [body, signature, ...rest] = value?.split(".") ?? [];
  if (body === undefined || signature === undefined || rest.length > 0 || !same(signature, mac(key, label, body, ...bound))) return undefined;
  const parsed = schema.safeParse(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
  return parsed.success ? parsed.data : undefined;
}

// ---- セッション ----

const sessionSchema = z.object({ sub: z.string().min(1), email: z.string().min(1), iat: z.number() });

/** origin を署名に入れるのは、独自ドメインを付け外しした後に、前のドメインで届いた cookie を通さないため */
export const signSession = (key: string, origin: string, user: WebUser, nowMs: number): string => seal(key, "session", { sub: user.sub, email: user.email, iat: nowMs }, origin);

export function readSession(key: string, origin: string, value: string | undefined, nowMs: number): WebUser | undefined {
  const s = open(sessionSchema, key, "session", value, origin);
  if (s === undefined || nowMs >= s.iat + SESSION_TTL_MS || s.iat > nowMs + SKEW_MS) return undefined;
  return { sub: s.sub, email: s.email };
}

// ---- ログインの途中 ----

const BROWSER_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** ブラウザごとの乱数。state を、ログインを始めたブラウザに結び付ける */
export const newBrowser = (): string => randomBytes(32).toString("base64url");
export const readBrowser = (value: string | undefined): string | undefined => (value !== undefined && BROWSER_PATTERN.test(value) ? value : undefined);

/** path は正規の origin の中のパスとクエリ。retry は、自動のやり直しで始めたログインか */
export type LoginStart = Readonly<{ path: string; retry: boolean }>;
export type LoginState = LoginStart & Readonly<{ kind: "ok" | "expired" }>;

const stateSchema = z.object({ path: z.string().startsWith("/"), retry: z.boolean(), exp: z.number(), nonce: z.string() });

export function newState(key: string, browser: string, start: LoginStart, nowMs: number): string {
  const build = (path: string) => seal(key, "state", { path, retry: start.retry, exp: nowMs + STATE_TTL_MS, nonce: randomBytes(16).toString("base64url") }, browser);
  const state = build(start.path);
  return state.length <= STATE_MAX_LENGTH ? state : build("/");
}

/** 期限切れでも戻り先を返すのは、ログインし直すリンクの行き先に使うため */
export function readState(key: string, browser: string, value: string | undefined, nowMs: number): LoginState | undefined {
  const s = open(stateSchema, key, "state", value, browser);
  return s === undefined ? undefined : { kind: nowMs < s.exp ? "ok" : "expired", path: s.path, retry: s.retry };
}

/** 覚えずに導くのは、サーバーに状態を持たないため。鍵が要るので、URL に出る state からは作れない */
export const verifierOf = (key: string, browser: string, state: string): string => mac(key, "verifier", state, browser);
export const challengeOf = (verifier: string): string => createHash("sha256").update(verifier).digest("base64url");
