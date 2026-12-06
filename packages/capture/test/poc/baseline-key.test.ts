import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { BaselineKey } from "../../src/poc/baseline-key.ts";
import { viewportSchema } from "@vg/shared/config";

const URL_A = "https://www.example.co.jp/a";

test("基準画像の鍵は、URL の SHA-256 の先頭 32 桁と画面幅の名前をつなぐ", () => {
  const digest = createHash("sha256").update(URL_A).digest("hex").slice(0, 32);
  assert.equal(BaselineKey.of(URL_A, "desktop"), `${digest}_desktop`);
});

test("URL か画面幅が違えば、鍵も違う", () => {
  assert.notEqual(BaselineKey.of(URL_A, "desktop"), BaselineKey.of(URL_A, "mobile"));
  assert.notEqual(BaselineKey.of(URL_A, "desktop"), BaselineKey.of("https://www.example.co.jp/b", "desktop"));
});

test("どの画面幅の鍵もスキーマを通り、形の違う文字列は弾く", () => {
  for (const v of viewportSchema.options) assert.equal(BaselineKey.schema.safeParse(`${"a".repeat(32)}_${v}`).success, true, v);
  for (const raw of ["", "a_desktop", `${"a".repeat(32)}_Desktop`, `${"a".repeat(32)}_watch`, `${"A".repeat(32)}_desktop`, `../${"a".repeat(32)}_desktop`, `${"a".repeat(32)}_desktop.png`]) {
    assert.equal(BaselineKey.schema.safeParse(raw).success, false, JSON.stringify(raw));
  }
});
