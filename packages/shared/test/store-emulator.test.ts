import assert from "node:assert/strict";
import { Firestore } from "@google-cloud/firestore";
import { emulatorTest } from "./emulator.ts";

emulatorTest("emulator に書いた文書を読み戻せ、別のテストのデータベースからは見えない", async (db) => {
  await db.doc("probe/a").set({ v: 1 });
  assert.deepEqual((await db.doc("probe/a").get()).data(), { v: 1 });
  const other = new Firestore({ projectId: "demo-vg-test", databaseId: "tother0000000000" });
  try {
    assert.equal((await other.doc("probe/a").get()).exists, false);
  } finally {
    await other.terminate();
  }
});
