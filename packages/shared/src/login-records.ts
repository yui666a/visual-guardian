import { setTimeout } from "node:timers/promises";
import type { Firestore } from "@google-cloud/firestore";
import { z } from "zod";
import { MATTERMOST_ID } from "./mattermost.ts";
import { timestampSchema } from "./models.ts";

/**
 * Mattermost でログインした人の、メールと利用者 ID の組。本人あての DM の宛先に使う。
 * 古い記録を使わないのは、メールの持ち主が替わった後や、ログインの方法を Google に戻した後に、対応表の直しより勝ち続けないようにするため。
 * DM を送るのは起動から長くても 48 時間のうち（使えなくなった「前」の知らせ）で、起動の前 4 時間以内にログインしているので、7 日あれば足りる
 */
export const LOGIN_RECORD_VALID_MS = 7 * 24 * 60 * 60 * 1000;
export const LOGIN_RECORD_TIMEOUT_MS = 3_000;

const recordSchema = z.object({ userId: z.string().regex(MATTERMOST_ID), at: timestampSchema });

// 接頭辞を付けるのは、__ で始まり __ で終わる ID を Firestore が拒むため
const refOf = (db: Firestore, email: string) => db.collection("mattermostLogins").doc(`m:${encodeURIComponent(email.toLowerCase())}`);

/** 打ち切るのは、応答の無い読み書きで、ログインと投稿を止めないため（どちらも、失敗すれば記録なしで続けられる） */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([work, setTimeout(ms, undefined, { signal: timer.signal }).then(() => { throw new Error("Firestore の応答がありません"); })]);
  } finally {
    timer.abort();
  }
}

export async function recordLogin(db: Firestore, email: string, userId: string, at: Date, timeoutMs = LOGIN_RECORD_TIMEOUT_MS): Promise<void> {
  await within(timeoutMs, refOf(db, email).set({ userId, at }));
}

export async function recordedUserId(db: Firestore, email: string, now: Date, timeoutMs = LOGIN_RECORD_TIMEOUT_MS): Promise<string | undefined> {
  const record = recordSchema.safeParse((await within(timeoutMs, refOf(db, email).get())).data());
  if (!record.success) return undefined;
  const age = now.getTime() - record.data.at.toMillis();
  return age >= 0 && age < LOGIN_RECORD_VALID_MS ? record.data.userId : undefined;
}
