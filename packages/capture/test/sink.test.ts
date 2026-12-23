import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gcsBlobStore } from "@vg/shared/blob-gcs";
import { FakeBucket, gcsError } from "../../shared/test/gcs-fake.ts";
import { blobSink, localSink } from "../src/sink.ts";

test("手元のフォルダには、下のフォルダを作って書き、同じ名前を 2 回書くと失敗する", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vg-sink-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sink = localSink(join(dir, "out", "a"));
  await sink.put("manifest.json", "{}", "application/json");
  assert.equal(await readFile(join(dir, "out", "a", "manifest.json"), "utf8"), "{}");
  await assert.rejects(sink.put("manifest.json", "{\"x\":1}", "application/json"), { code: "EEXIST" });
  assert.equal(await readFile(join(dir, "out", "a", "manifest.json"), "utf8"), "{}", "上書きしない");
});

test("prefix の下に、型を付けて書く。文字列は UTF-8 のバイト列にする", async () => {
  const b = new FakeBucket();
  const sink = blobSink(gcsBlobStore(b), "s/out/runs/r/e/s_prod/", 1_000);
  await sink.put("a.png", Buffer.from("png"), "image/png");
  await sink.put("manifest.json", "あ", "application/json");
  assert.deepEqual([...b.objects].map(([name, o]) => [name, o.bytes.toString(), o.contentType]), [
    ["s/out/runs/r/e/s_prod/a.png", "png", "image/png"],
    ["s/out/runs/r/e/s_prod/manifest.json", "あ", "application/json"],
  ]);
});

test("既にあるものが同じ中身なら成功にし、違う中身なら上書きせずに失敗にする。ほかの失敗は投げる", async () => {
  const b = new FakeBucket();
  const sink = blobSink(gcsBlobStore(b), "p/", 1_000);
  await sink.put("a", "x", "text/plain");
  await sink.put("a", "x", "text/plain");
  await assert.rejects(sink.put("a", "y", "text/plain"), /別の中身/);
  assert.equal(b.objects.get("p/a")?.bytes.toString(), "x");
  b.before = () => { throw gcsError(403); };
  await assert.rejects(sink.put("b", "x", "text/plain"), { code: 403 });
});

test("prefix が / で終わらなければ例外にする", () => {
  assert.throws(() => blobSink(gcsBlobStore(new FakeBucket()), "p", 1_000), /\/ で終えて/);
});

test("put は、書き込みの再試行が長引いても、上限の時間で失敗にする", async () => {
  const t0 = Date.now();
  await assert.rejects(blobSink({ createOnce: () => new Promise(() => {}) }, "p/", 200).put("a.png", "x", "image/png"), /200ms で終わりませんでした/);
  assert.ok(Date.now() - t0 < 2_000);
});

test("put は、既にあるものの確認が返らなくても、上限の時間で失敗にする", async () => {
  const b = new FakeBucket();
  b.put("p/a.png", "x");
  const stuck = gcsBlobStore({ file: (name, options) => Object.assign(b.file(name, options), { getMetadata: () => new Promise<never>(() => {}) }) });
  await assert.rejects(blobSink(stuck, "p/", 200).put("a.png", "x", "image/png"), /200ms で終わりませんでした/);
});
