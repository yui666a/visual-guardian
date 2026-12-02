import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { isMissingFile } from "../src/missing-file.ts";

test("無いファイルを読んだときの例外だけを、ファイルが無いものとして扱う", async () => {
  await assert.rejects(readFile("/nonexistent-vg/file"), isMissingFile);
  await assert.rejects(readFile("/"), (e) => !isMissingFile(e));
});

test("Error でない値と code の無い例外は、ファイルが無いものとして扱わない", () => {
  for (const e of [undefined, null, "ENOENT", { code: "ENOENT" }, new Error("ENOENT")]) assert.equal(isMissingFile(e), false);
});
