import assert from "node:assert/strict";
import { test } from "node:test";
import type { Firestore } from "@google-cloud/firestore";
import { LOGIN_RECORD_TIMEOUT_MS, LOGIN_RECORD_VALID_MS, recordedUserId, recordLogin } from "../src/login-records.ts";
import { emulatorTest } from "./emulator.ts";

const NOW = new Date("2026-12-26T03:00:00Z");
const [A, B] = ["a".repeat(26), "b".repeat(26)] as const;
const later = (ms: number) => new Date(NOW.getTime() + ms);

emulatorTest("ログインの記録を、メールの大文字と小文字を区別せずに引き、7 日ちょうどで使わなくする。先の時刻の記録も使わない", async (db) => {
  await recordLogin(db, "Dev@Example.com", A, NOW);
  assert.equal(LOGIN_RECORD_VALID_MS, 7 * 24 * 60 * 60 * 1000);
  assert.equal(await recordedUserId(db, "dev@example.com", NOW), A);
  assert.equal(await recordedUserId(db, "DEV@example.com", later(LOGIN_RECORD_VALID_MS - 1)), A);
  assert.equal(await recordedUserId(db, "dev@example.com", later(LOGIN_RECORD_VALID_MS)), undefined);
  assert.equal(await recordedUserId(db, "dev@example.com", later(-1)), undefined);
  assert.equal(await recordedUserId(db, "other@example.com", NOW), undefined);
});

emulatorTest("同じメールで後からログインした人に替わる", async (db) => {
  await recordLogin(db, "dev@example.com", A, NOW);
  await recordLogin(db, "dev@example.com", B, later(1));
  assert.equal(await recordedUserId(db, "dev@example.com", later(2)), B);
});

emulatorTest("文書のパスや予約された名前になる文字を含むメールも、別の文書に書かずに引ける", async (db) => {
  const emails = ["a/b@example.com", "a%2Fb@example.com", "__x@example.com__", "../x@example.com", "日本@example.com"];
  for (const [i, email] of emails.entries()) await recordLogin(db, email, String(i).repeat(26), NOW);
  for (const [i, email] of emails.entries()) assert.equal(await recordedUserId(db, email, NOW), String(i).repeat(26), email);
  assert.equal((await db.collection("mattermostLogins").get()).size, emails.length);
});

emulatorTest("形の崩れた記録は、無いものとして扱う", async (db) => {
  await recordLogin(db, "dev@example.com", A, NOW);
  const [doc] = (await db.collection("mattermostLogins").get()).docs;
  for (const broken of [{ userId: "x" }, { userId: 1 }, { at: "2026" }]) {
    await doc!.ref.set({ ...doc!.data(), ...broken });
    assert.equal(await recordedUserId(db, "dev@example.com", NOW), undefined, JSON.stringify(broken));
  }
});

test("Firestore が応答しないときは、打ち切って例外にする", async () => {
  assert.equal(LOGIN_RECORD_TIMEOUT_MS, 3_000);
  const never = () => new Promise<never>(() => {});
  const db = { collection: () => ({ doc: () => ({ get: never, set: never }) }) } as unknown as Firestore;
  await assert.rejects(recordLogin(db, "dev@example.com", A, NOW, 20), /応答がありません/);
  await assert.rejects(recordedUserId(db, "dev@example.com", NOW, 20), /応答がありません/);
});
