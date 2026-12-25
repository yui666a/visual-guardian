import type { Context } from "hono";
import type { WebUser } from "./auth.ts";

/** 画面の経路が共通に持つ値（利用者は、最初の middleware が確かめて入れる）。logout は、アプリがログアウトを受けるログインの方法のときだけある */
export type WebEnv = { Variables: { user: WebUser; logout?: true } };

/**
 * 画面の応答のヘッダー（spec §5.8）。スクリプトは同じ origin の /static/app.js だけで、通信（一括承認の fetch）も同じ origin だけ。
 * Referrer-Policy を no-referrer にしないのは、Fetch の仕様でフォームの送信の Origin が null になり、Origin の検査で自分の画面のフォームを拒むため
 */
export const PAGE_HEADERS = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "cache-control": "no-store",
} as const;

export const page = async (c: Context, view: unknown, status: 200 | 400 | 401 | 403 | 404 | 409 | 502 | 503 = 200) =>
  c.body(String(await view), status, { "content-type": "text/html; charset=utf-8", ...PAGE_HEADERS });

/** 文字だけの応答。中継の経路にも返すので、中継と同じく sandbox を付ける */
export const plain = (c: Context, status: 400 | 401 | 403 | 404 | 502 | 503 | 500, text: string) =>
  c.body(text, status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "sandbox" });
