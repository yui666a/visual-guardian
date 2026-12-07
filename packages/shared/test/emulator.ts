import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { Firestore } from "@google-cloud/firestore";

const host = process.env["FIRESTORE_EMULATOR_HOST"];
// CI で skip にしないのは、emulator の設定が外れたまま全てのテストが通って見えないようにするため
const skip = host === undefined && process.env["CI"] === undefined ? "FIRESTORE_EMULATOR_HOST が無い（packages/shared/scripts/firestore-emulator.sh で流す）" : false;

export function emulatorTest(name: string, fn: (db: Firestore) => Promise<void>): void {
  test(name, { skip, timeout: 120_000 }, async () => {
    assert.ok(host !== undefined, "FIRESTORE_EMULATOR_HOST が無い。CI では Firestore emulator の services を設定する");
    // UUID の形にしないのは、本物の Firestore のデータベース ID の規則（英字で始まり、UUID の形でない）に合わせるため
    const db = new Firestore({ projectId: "demo-vg-test", databaseId: `t${randomBytes(8).toString("hex")}` });
    try {
      await fn(db);
    } finally {
      await db.terminate();
    }
  });
}
