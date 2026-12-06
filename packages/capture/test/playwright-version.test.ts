import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

// ベースイメージのブラウザは、その版の Playwright のものしか入っていない。package.json だけを上げると、イメージの中で Chromium が起動しなくなる
test("ベースイメージの Playwright の版は、capture の playwright の版と同じ", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const base = await readFile(new URL("../Dockerfile.base", import.meta.url), "utf8");
  const tag = /^FROM mcr\.microsoft\.com\/playwright:v(\d+\.\d+\.\d+)-/m.exec(base)?.[1];
  assert.equal(tag, pkg.dependencies.playwright);
});
