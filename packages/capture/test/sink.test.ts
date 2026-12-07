import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Bucket } from "@google-cloud/storage";
import { gcsSink, localSink, readGcsConfig, type GcsBucket } from "../src/sink.ts";

// 本物の Bucket が、差し替えの型にそのまま渡せることを型検査で確かめる
export const realBucketFits = (b: Bucket): GcsBucket => b;

test("手元のフォルダには、下のフォルダを作って書き、同じ名前を 2 回書くと失敗する", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vg-sink-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sink = localSink(join(dir, "out", "a"));
  await sink.put("manifest.json", "{}", "application/json");
  assert.equal(await readFile(join(dir, "out", "a", "manifest.json"), "utf8"), "{}");
  await assert.rejects(sink.put("manifest.json", "{\"x\":1}", "application/json"), { code: "EEXIST" });
  assert.equal(await readFile(join(dir, "out", "a", "manifest.json"), "utf8"), "{}", "上書きしない");
});

function fakeBucket(onSave: (name: string, options: unknown) => Promise<void> = async () => {}, existingMd5?: string) {
  const calls: { name: string; options?: unknown; data?: unknown }[] = [];
  const bucket: GcsBucket = {
    file: (name, options) => ({
      save: async (data, saveOptions) => {
        calls.push({ name, data, options: saveOptions });
        await onSave(name, saveOptions);
      },
      getMetadata: async () => [{ md5Hash: existingMd5 }, undefined],
      download: async () => {
        calls.push({ name, options });
        return [Buffer.from("config")];
      },
    }),
  };
  return { bucket, calls };
}

test("GCS には prefix の下に、型を付けて、既にあれば作らない条件で書く", async () => {
  const { bucket, calls } = fakeBucket();
  await gcsSink(bucket, "s/out/runs/r/e/s_prod/").put("a.png", Buffer.from("png"), "image/png");
  assert.deepEqual(calls, [{
    name: "s/out/runs/r/e/s_prod/a.png",
    data: Buffer.from("png"),
    options: { contentType: "image/png", resumable: false, preconditionOpts: { ifGenerationMatch: 0 } },
  }]);
});

test("GCS の 412 は、既にあるものが同じ中身なら成功にし、違う中身なら失敗にする。ほかの失敗は投げる", async () => {
  const exists = async () => { throw Object.assign(new Error("precondition"), { code: 412 }); };
  const md5 = (s: string) => createHash("md5").update(s).digest("base64");
  await gcsSink(fakeBucket(exists, md5("x")).bucket, "p/").put("a", "x", "text/plain");
  await assert.rejects(gcsSink(fakeBucket(exists, md5("y")).bucket, "p/").put("a", "x", "text/plain"), /別の中身/);
  await assert.rejects(gcsSink(fakeBucket(exists).bucket, "p/").put("a", "x", "text/plain"), /別の中身/);
  await assert.rejects(
    gcsSink(fakeBucket(async () => { throw Object.assign(new Error("forbidden"), { code: 403 }); }).bucket, "p/").put("a", "x", "text/plain"),
    /forbidden/,
  );
});

test("GCS の prefix が / で終わらなければ例外にする", () => {
  assert.throws(() => gcsSink(fakeBucket().bucket, "p"), /\/ で終えて/);
});

test("config.json は指定した世代だけを読み、世代でない値（最新を読んでしまう値）は読まずに例外にする", async () => {
  const { bucket, calls } = fakeBucket();
  assert.equal((await readGcsConfig(bucket, "s/in/runs/r/config.json", "1712345678901234")).toString(), "config");
  assert.deepEqual(calls, [{ name: "s/in/runs/r/config.json", options: { generation: "1712345678901234" } }]);
  for (const bad of ["", "0", "abc", "-1", "1.5", "99999999999999999999"]) {
    await assert.rejects(readGcsConfig(bucket, "s/in/runs/r/config.json", bad), /世代が不正/, bad);
  }
  assert.equal(calls.length, 1);
});

test("GCS の put は、ライブラリの再試行や 412 の後の確認が長引いても、上限の時間で失敗にする", async () => {
  const hang = fakeBucket(() => new Promise(() => {}));
  const t0 = Date.now();
  await assert.rejects(gcsSink(hang.bucket, "p/", 200).put("a.png", "x", "image/png"), /200ms で終わりませんでした/);
  assert.ok(Date.now() - t0 < 2_000);
});

test("GCS の put は、412 の後の確認が返らなくても、上限の時間で失敗にする", async () => {
  const bucket: GcsBucket = {
    file: () => ({
      save: async () => { throw Object.assign(new Error("precondition"), { code: 412 }); },
      getMetadata: () => new Promise(() => {}),
      download: async () => [Buffer.from("")],
    }),
  };
  await assert.rejects(gcsSink(bucket, "p/", 200).put("a.png", "x", "image/png"), /200ms で終わりませんでした/);
});
