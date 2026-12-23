import assert from "node:assert/strict";
import { readRun, readRunChecked, readDeployLock, readNotifyShards, readNotifySummary, readObservedVersion } from "../src/store.ts";
import { emulatorTest } from "./emulator.ts";
import { seedRun } from "./store-fakes.ts";

emulatorTest("run は、無ければ undefined にし、形が崩れていれば readRun は例外、readRunChecked は検証の失敗を返す", async (db) => {
  await seedRun(db, "ok");
  await db.doc("runs/broken").set({ kind: "daily" });
  assert.equal((await readRun(db, "ok"))?.state, "active");
  assert.equal((await readRunChecked(db, "ok"))?.data?.state, "active");
  for (const read of [readRun, readRunChecked]) assert.equal(await read(db, "missing"), undefined);
  await assert.rejects(readRun(db, "broken"), /workflowExecution/);
  assert.equal((await readRunChecked(db, "broken"))?.success, false);
});

emulatorTest("通知のシャードは、無ければ undefined、形が崩れていれば例外にする。撮影が読んだ版だけを読むときは、崩れも undefined にする", async (db) => {
  await db.doc("runs/r/shards/a_stg").set({ status: "prereject", observedVersion: "v1", later: 1 });
  await db.doc("runs/r/shards/b_stg").set({ status: 1, observedVersion: "v2" });
  assert.deepEqual(await readNotifyShards(db, "r", ["a_stg", "c_stg"]), { a_stg: { status: "prereject", observedVersion: "v1" }, c_stg: undefined });
  await assert.rejects(readNotifyShards(db, "r", ["a_stg", "b_stg"]), /status/);
  assert.deepEqual(await Promise.all(["a_stg", "b_stg", "c_stg"].map((s) => readObservedVersion(db, "r", s))), ["v1", undefined, undefined]);
});

emulatorTest("デプロイのロックは、無いときも形が崩れているときも undefined にする", async (db) => {
  assert.equal(await readDeployLock(db), undefined);
  await db.doc("systemLocks/deploy").set({ holder: "dev@example.com", acquiredAt: "昨日" });
  assert.equal(await readDeployLock(db), undefined);
});

emulatorTest("通知の集計は、無いときも形が崩れているときも例外にする", async (db) => {
  await db.doc("runSummaries/broken").set({ perSite: {} });
  for (const id of ["missing", "broken"]) await assert.rejects(readNotifySummary(db, id), id);
});
