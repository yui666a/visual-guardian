import assert from "node:assert/strict";
import { DocumentReference, Timestamp } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { ownedShards, readPrepareOutcome, recordIngestExecution, recordJobExecution, setIngestShards } from "../src/store.ts";
import { emulatorTest } from "./emulator.ts";
import { seedLock, seedRun } from "./store-fakes.ts";

const RUN = "r";
const EXEC = "exec-run";
// vg-run.yaml の ownLock と owner の条件に入る値の組
const locks = [
  { name: "自分のロック", lock: [RUN, EXEC], own: true },
  { name: "別の run のロック", lock: ["other", EXEC], own: false },
  { name: "同じ run の、別の実行のロック", lock: [RUN, "exec-other"], own: false },
  { name: "ロックが無い", lock: undefined, own: false },
] as const;
const states = ["active", "finalized", "notified", "failed", "rejected", undefined] as const;

emulatorTest("撮るシャードは、runId と実行 ID の両方が自分のロックがあるものだけを、run の順で返す", async (db) => {
  const shards = [...locks, ...locks].map((_, i) => `s${i}_prod`).reverse();
  await Promise.all(shards.map(async (shard, i) => {
    const l = locks[i % locks.length]?.lock;
    if (l !== undefined) await seedLock(db, shard, l[0], l[1]);
  }));
  assert.deepEqual(await ownedShards(db, RUN, EXEC, shards), [shards[0], shards[4]]);
  assert.deepEqual(await ownedShards(db, RUN, EXEC, []), []);
});

for (const { name, lock, own } of locks) {
  for (const state of states) {
    const writes = own && state === "active";
    emulatorTest(`撮影の実行名は、${name}で run が${state ?? "無い"}なら${writes ? "書く" : "書かずに lock_lost にする"}`, async (db) => {
      if (lock !== undefined) await seedLock(db, "s1_prod", lock[0], lock[1]);
      if (state !== undefined) await seedRun(db, RUN, { state, jobExecutions: { s2: "vg-cap-s2-a" } });
      const docs = async () => (await Promise.all([db.doc("locks/s1_prod").get(), db.doc(`runs/${RUN}`).get()])).map((d) => d.data());
      const [lockBefore, runBefore] = await docs();
      const got = await recordJobExecution(db, { runId: RUN, execId: EXEC, shard: "s1_prod", siteId: "s1", execution: "vg-cap-s1-a" });
      assert.deepEqual(got, writes ? Result.succeed(undefined) : Result.fail({ kind: "lock_lost" }));
      const written = [{ ...lockBefore, jobExecution: "vg-cap-s1-a" }, { ...runBefore, jobExecutions: { s1: "vg-cap-s1-a", s2: "vg-cap-s2-a" } }];
      assert.deepEqual(await docs(), writes ? written : [lockBefore, runBefore]);
    });
  }
}

emulatorTest("撮影の実行名は、判定に使わない欄が崩れた run にも書く", async (db) => {
  await seedLock(db, "s1_prod", RUN, EXEC);
  await db.doc(`runs/${RUN}`).set({ state: "active", startedAt: "昨日" });
  assert.ok(Result.isSuccess(await recordJobExecution(db, { runId: RUN, execId: EXEC, shard: "s1_prod", siteId: "s1", execution: "vg-cap-s1-a" })));
});

emulatorTest("撮影の実行名は、後始末と重なっても終わった run に書かないよう、ロックと run をトランザクションの中で読む", async (db) => {
  await seedLock(db, "s1_prod", RUN, EXEC);
  await seedRun(db, RUN);
  const get = DocumentReference.prototype.get;
  DocumentReference.prototype.get = () => Promise.reject(new Error("トランザクションの外で読みました"));
  try {
    assert.ok(Result.isSuccess(await recordJobExecution(db, { runId: RUN, execId: EXEC, shard: "s1_prod", siteId: "s1", execution: "x" })));
  } finally {
    DocumentReference.prototype.get = get;
  }
});

emulatorTest("取り込む一覧と取り込みの実行名は、run のほかの欄を変えずに書き、run が無ければ作らずに例外にする", async (db) => {
  await seedRun(db, RUN);
  const before = (await db.doc(`runs/${RUN}`).get()).data();
  await setIngestShards(db, RUN, ["s2_prod", "s1_prod"]);
  await recordIngestExecution(db, RUN, "vg-ingest-a");
  assert.deepEqual((await db.doc(`runs/${RUN}`).get()).data(), { ...before, ingestShards: ["s2_prod", "s1_prod"], ingestExecution: "vg-ingest-a" });
  await assert.rejects(setIngestShards(db, "missing", []), /NOT_FOUND/);
  await assert.rejects(recordIngestExecution(db, "missing", "x"), /NOT_FOUND/);
  assert.equal((await db.doc("runs/missing").get()).exists, false);
});

emulatorTest("prepare の結果は、無ければ undefined にする", async (db) => {
  assert.equal(await readPrepareOutcome(db, EXEC), undefined);
  const rejected = { runId: RUN, outcome: "rejected", rejectReason: "deploying", createdAt: Timestamp.now() };
  await db.doc(`prepareOutcomes/${EXEC}`).set(rejected);
  assert.deepEqual(await readPrepareOutcome(db, EXEC), rejected);
});
