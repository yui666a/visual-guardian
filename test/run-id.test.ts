import assert from "node:assert/strict";
import { test } from "node:test";
import { RunId } from "../src/run-id.ts";

test("RunId は日本時間の YYYYMMDD-HHmmss にする（UTC の日付をまたぐ時刻も）", () => {
  assert.equal(RunId.fromDate(new Date("2026-11-03T00:00:05Z")), "20261103-090005");
  assert.equal(RunId.fromDate(new Date("2026-12-31T15:00:00Z")), "20270101-000000");
});

test("RunId のスキーマは形の違う文字列を弾く", () => {
  assert.equal(RunId.schema.safeParse("20261103-090005").success, true);
  for (const raw of ["", "20261103", "20261103-0900", "20261103-090005-1", "../20261103-090005", "20261103-090005\n"]) {
    assert.equal(RunId.schema.safeParse(raw).success, false, JSON.stringify(raw));
  }
});
