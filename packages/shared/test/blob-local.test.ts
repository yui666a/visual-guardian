import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { localBlobStores } from "../src/blob-local.ts";

async function folder(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "vg-local-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("<フォルダ>/<用途>/<パス> に置く", async (t) => {
  const dir = await folder(t);
  await localBlobStores(dir).config.write("sites/active", Buffer.from("g-1"), "text/plain");
  assert.equal(await readFile(join(dir, "config/sites/active"), "utf8"), "g-1");
});

test("写しの作成時刻は、写し元が古くても、写した時刻", async (t) => {
  const dir = await folder(t);
  const stores = localBlobStores(dir);
  await stores.artifacts.write("a.png", Buffer.from("x"), "image/png");
  const old = new Date("2020-01-01T00:00:00Z");
  await utimes(join(dir, "artifacts/a.png"), old, old);
  const before = Date.now();
  const copied = await stores.copyToBaselines("a.png", "v1.png");
  assert.ok(copied.kind === "created");
  // ファイルの時刻の細かさの分だけ、時計より前になりうる
  assert.ok(copied.createdAt.getTime() >= before - 2_000, copied.createdAt.toISOString());
});

test("用途のフォルダの外を指すパスは、どの操作でも例外にする（名前の前方が同じ隣のフォルダも）", async (t) => {
  const { capture, artifacts, copyToBaselines } = localBlobStores(await folder(t));
  for (const path of ["../artifacts/a", "../capture-x/a", "a/../../config/b", "/etc/hosts", "", "."]) {
    await assert.rejects(capture.read(path, 1), /外を指して/, path);
    await assert.rejects(capture.createOnce(path, Buffer.from("x"), "text/plain"), /外を指して/, path);
    await assert.rejects(capture.write(path, Buffer.from("x"), "text/plain"), /外を指して/, path);
    await assert.rejects(capture.exists(path), /外を指して/, path);
    await assert.rejects(capture.open(path), /外を指して/, path);
  }
  await artifacts.write("a", Buffer.from("x"), "text/plain");
  await assert.rejects(copyToBaselines("../capture/a", "b"), /外を指して/);
  await assert.rejects(copyToBaselines("a", "../baselines-x/b"), /外を指して/);
});
