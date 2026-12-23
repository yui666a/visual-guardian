import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Timestamp, type Firestore } from "@google-cloud/firestore";
import { bypassMessage, normalizeSha, resendBypassPosts, type BypassToResend } from "../src/deployments.ts";
import { plainText } from "../src/mattermost.ts";
import { emulatorTest } from "./emulator.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("normalizeSha", () => {
  test("前後の空白を除いて小文字にした 40 桁の 16 進を返す", () => {
    assert.equal(normalizeSha(` ${SHA.toUpperCase()}\n`), SHA);
  });

  test("40 桁の 16 進でなければ undefined", () => {
    for (const raw of [SHA.slice(1), `${SHA}0`, `${SHA.slice(1)}g`, "", "abc"]) assert.equal(normalizeSha(raw), undefined, raw);
  });
});

describe("bypassMessage", () => {
  test("サイト名・SHA・理由を 1 行で出し、理由とサイト名のメンション・コードの書式・改行を効かせない", () => {
    assert.equal(bypassMessage(plainText, "業務@all", SHA, "障害の修正\n@here `x`"), `判定を見ずに本番に出しました：業務＠all ${SHA}（理由: 障害の修正 ＠here ｀x｀）`);
    assert.equal(bypassMessage((s) => `<${s}>`, "業務", SHA, "理由"), `判定を見ずに本番に出しました：<業務> ${SHA}（理由: <理由>）`);
  });
});

// ---- 送り直し（Firestore emulator） ----

const NOW = new Date("2026-12-09T06:00:00Z");
const HOUR = 60 * 60 * 1000;
const doc = (over: Readonly<Record<string, unknown>> = {}) => ({
  auditId: "d1", auditPending: true, notifyPending: true, siteId: "biz", sha: SHA,
  recordedAt: Timestamp.fromMillis(NOW.getTime() - HOUR), recordedBy: { sub: "u", email: "dev@example.com" }, bypassReason: "障害の修正", ...over,
});
const seed = (db: Firestore, id: string, over: Readonly<Record<string, unknown>> = {}) => db.doc(`deployments/${id}`).set(doc(over));
const field = async (db: Firestore, id: string, name: string): Promise<unknown> => (await db.doc(`deployments/${id}`).get()).get(name);
const resend = (db: Firestore, send: (id: string, d: BypassToResend) => Promise<void>) => resendBypassPosts({ db, now: () => NOW }, send);
const fail = async () => {
  throw new Error("Mattermost が 503 を返しました");
};

emulatorTest("記録から 1 時間たった迂回の投稿を送り、notifyPending だけを外す（auditPending は残す）", async (db) => {
  await seed(db, "biz_due");
  await seed(db, "biz_fresh", { recordedAt: Timestamp.fromMillis(NOW.getTime() - HOUR + 1) });
  const sent: string[] = [];
  const reports = await resend(db, async (id, d) => void sent.push(`${id}:${d.bypassReason}`));
  assert.deepEqual(sent, ["biz_due:障害の修正"]);
  assert.deepEqual(reports, [{ deploymentId: "biz_due", result: "notified" }]);
  assert.equal(await field(db, "biz_due", "notifyPending"), false);
  assert.equal(await field(db, "biz_due", "auditPending"), true);
  assert.equal(await field(db, "biz_fresh", "notifyPending"), true);
});

emulatorTest("送れなければ notifyAttempts を 1 増やし、3 回目で gave_up にして notifyFailed を付け、それ以後は送らない", async (db) => {
  await seed(db, "biz_x");
  const results: string[] = [];
  for (let i = 0; i < 3; i++) results.push(...(await resend(db, fail)).map((r) => r.result));
  assert.deepEqual(results, ["failed", "failed", "gave_up"]);
  assert.equal(await field(db, "biz_x", "notifyAttempts"), 3);
  assert.equal(await field(db, "biz_x", "notifyFailed"), true);
  let calls = 0;
  assert.deepEqual(await resend(db, async () => void calls++), []);
  assert.equal(calls, 0);
});

emulatorTest("送っている間に notifyPending が外れていれば、失敗しても回数を増やさない", async (db) => {
  await seed(db, "biz_x");
  const reports = await resend(db, async () => {
    await db.doc("deployments/biz_x").update({ notifyPending: false });
    throw new Error("Mattermost が 503 を返しました");
  });
  assert.deepEqual(reports.map((r) => r.result), ["skipped"]);
  assert.equal(await field(db, "biz_x", "notifyAttempts"), undefined);
});

emulatorTest("送っている間に記録が消えていれば、失敗しても回数を書かない", async (db) => {
  await seed(db, "biz_x");
  const reports = await resend(db, async () => {
    await db.doc("deployments/biz_x").delete();
    throw new Error("Mattermost が 503 を返しました");
  });
  assert.deepEqual(reports.map((r) => r.result), ["skipped"]);
  assert.equal((await db.doc("deployments/biz_x").get()).exists, false);
});

emulatorTest("読めない記録と理由の無い迂回は error として返し、残りの記録は送る", async (db) => {
  await seed(db, "biz_broken", { recordedAt: "昨日" });
  const { bypassReason: _, ...noReason } = doc();
  await db.doc("deployments/biz_noreason").set(noReason);
  await seed(db, "biz_ok");
  const reports = await resend(db, async () => {});
  assert.deepEqual(
    reports.map((r) => [r.deploymentId, r.result]).sort(),
    [["biz_broken", "error"], ["biz_noreason", "error"], ["biz_ok", "notified"]],
  );
});

test("問い合わせが失敗すれば、deploymentId を * にした 1 件の error を返す", async () => {
  const failing = { collection: () => ({ where: () => ({ get: async () => { throw new Error("7 PERMISSION_DENIED"); } }) }) } as unknown as Firestore;
  assert.deepEqual(await resend(failing, async () => {}), [{ deploymentId: "*", result: "error", error: "7 PERMISSION_DENIED" }]);
});
