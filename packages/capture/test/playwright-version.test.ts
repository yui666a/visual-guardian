import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const dockerfile = () => readFile(new URL("../Dockerfile", import.meta.url), "utf8");

// ベースイメージのブラウザは、その版の Playwright のものしか入っていない。package.json だけを上げると、イメージの中で Chromium が起動しなくなる
test("ベースイメージの Playwright の版は、capture の playwright の版と同じ", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const base = await readFile(new URL("../Dockerfile.base", import.meta.url), "utf8");
  const tag = /^FROM mcr\.microsoft\.com\/playwright:v(\d+\.\d+\.\d+)-/m.exec(base)?.[1];
  assert.equal(tag, pkg.dependencies.playwright);
});

// deploy.sh は BASE_REPO だけを渡し、ダイジェストは Dockerfile の BASE_DIGEST を PR で書き換えて固定する。既定値が変わると、本番が別のベースで撮る
test("撮影のイメージのベースは BASE_IMAGE で差し替えられ、既定では BASE_REPO のリポジトリの BASE_DIGEST を指す", async () => {
  const lines = (await dockerfile()).split("\n").filter((l) => /^(ARG|FROM) /.test(l));
  const firstFrom = lines.findIndex((l) => l.startsWith("FROM "));
  assert.deepEqual(lines.slice(0, firstFrom).map((l) => l.replace(/(BASE_DIGEST=sha256:)[0-9a-f]{64}$/, "$1<digest>")), [
    "ARG BASE_REPO",
    "ARG BASE_DIGEST=sha256:<digest>",
    "ARG BASE_IMAGE=${BASE_REPO}/vg-capture-base@${BASE_DIGEST}",
  ]);
  assert.deepEqual(lines.filter((l) => l.startsWith("FROM ")).slice(1), ["FROM ${BASE_IMAGE}"]);
});
