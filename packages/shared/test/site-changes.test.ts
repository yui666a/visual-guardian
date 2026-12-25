import assert from "node:assert/strict";
import { Timestamp, type Firestore } from "@google-cloud/firestore";
import { resendAuditLogs } from "../src/approvals.ts";
import { firestoreSiteChanges } from "../src/site-changes.ts";
import { emulatorTest } from "./emulator.ts";

type Line = Readonly<{ event: string; fields: Readonly<Record<string, unknown>> }>;
const BY = { sub: "accounts.google.com:1", email: "dev@example.com" };
const KEY = "ui-0123abcd-0000-4000-8000-0123456789ab";

const recorder = (db: Firestore) => {
  const lines: Line[] = [];
  const log = (event: string, fields: Readonly<Record<string, unknown>>) => void lines.push({ event, fields });
  return { lines, log, changes: firestoreSiteChanges({ db, log, newAuditId: () => "audit-1" }) };
};

emulatorTest("変更の前に不明として記録し、結果を書くと、誰が・何を・どの世代に変えたかを 1 行出す", async (db) => {
  const { lines, changes } = recorder(db);
  assert.equal(await changes.find(KEY), undefined);
  assert.equal(await changes.begin(KEY, "add", BY, { siteId: "shop", after: { id: "shop", slot: "s03" } }), "created");
  assert.deepEqual([await changes.find(KEY), lines], [{ siteId: "shop", outcome: "unknown" }, []]);

  await changes.revise(KEY, { siteId: "shop2", after: { id: "shop2", slot: "s04" } });
  await changes.finish(KEY, "applied", "g-1");
  assert.deepEqual(await changes.find(KEY), { siteId: "shop2", outcome: "applied" });
  const [line, ...rest] = lines;
  assert.deepEqual(rest, []);
  assert.equal(line?.event, "site_config_changed");
  const { at, ...fields } = line?.fields ?? {};
  assert.equal(typeof at, "string");
  assert.deepEqual(fields, {
    severity: "NOTICE", auditId: "audit-1", siteChangeId: KEY, siteId: "shop2", action: "add", outcome: "applied", by: BY, after: '{"id":"shop2","slot":"s04"}', generation: "g-1",
  });
  assert.deepEqual(await resendAuditLogs({ db, log: () => assert.fail("出し終えた記録は出し直さない") }), []);
});

emulatorTest("同じキーの 2 回目は作らず、先の記録を変えない", async (db) => {
  const { changes } = recorder(db);
  await changes.begin(KEY, "add", BY, { siteId: "shop" });
  assert.equal(await changes.begin(KEY, "remove", BY, { siteId: "other" }), "exists");
  assert.deepEqual(await changes.find(KEY), { siteId: "shop", outcome: "unknown" });
});

emulatorTest("途中で落ちた変更の記録を、不明のまま 1 回だけ出し直す", async (db) => {
  const { lines, log, changes } = recorder(db);
  await changes.begin(KEY, "edit", BY, { siteId: "shop", before: { name: "a" }, after: { name: "b" } });
  assert.deepEqual(await resendAuditLogs({ db, log }), [], "まだ処理の途中かもしれない");
  await db.doc(`siteChanges/${KEY}`).update({ at: Timestamp.fromMillis(Date.now() - 6 * 60_000) });
  assert.deepEqual(await resendAuditLogs({ db, log }), [{ collection: "siteChanges", docId: KEY, result: "emitted" }]);
  assert.deepEqual(lines.map((l) => [l.event, l.fields["outcome"], l.fields["reemitted"]]), [["site_config_changed", "unknown", true]]);
  assert.deepEqual(await resendAuditLogs({ db, log }), []);
});

emulatorTest("結果の記録に失敗しても例外にせず、印を残して出し直しに任せる", async (db) => {
  const { lines, changes } = recorder(db);
  await changes.finish(KEY, "applied", "g-1");
  assert.deepEqual(lines.map((l) => l.event), ["audit_emit_failed"]);
});

emulatorTest("形の崩れた記録は、中身を出さずに ID と理由だけを出す", async (db) => {
  const { lines, log } = recorder(db);
  await db.doc(`siteChanges/${KEY}`).set({ auditPending: true, siteId: "shop", secret: "hunter2" });
  assert.deepEqual(await resendAuditLogs({ db, log }), [{ collection: "siteChanges", docId: KEY, result: "failed", reason: "schema_mismatch" }]);
  assert.deepEqual(lines[0]?.fields, { severity: "NOTICE", siteChangeId: KEY, reemitted: true, unreadable: true, reason: "schema_mismatch" });
});

emulatorTest("大きすぎて 1 行に収まらない設定は中身を省き、誰が・どの世代に変えたかだけを出す", async (db) => {
  const { lines, changes } = recorder(db);
  await changes.begin(KEY, "edit", BY, { siteId: "shop", before: { note: "あ".repeat(30_000) }, after: { note: "い".repeat(30_000) } });
  await changes.finish(KEY, "applied", "g-1");
  const { before, after, contentOmitted, generation } = lines[0]?.fields ?? {};
  assert.deepEqual([before, after, contentOmitted, generation], [undefined, undefined, true, "g-1"]);
});
