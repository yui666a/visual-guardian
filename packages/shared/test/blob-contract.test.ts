import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { BlobStores } from "../src/blob.ts";
import { gcsBlobStores } from "../src/blob-gcs.ts";
import { localBlobStores } from "../src/blob-local.ts";
import { FakeBucket } from "./gcs-fake.ts";

const IMPLEMENTATIONS: Readonly<Record<string, (t: TestContext) => Promise<BlobStores>>> = {
  "Cloud Storage（偽のバケット）": async () => {
    const buckets = { capture: new FakeBucket(), artifacts: new FakeBucket(), baselines: new FakeBucket(), config: new FakeBucket() };
    return gcsBlobStores((purpose) => buckets[purpose]);
  },
  手元のフォルダ: async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "vg-blob-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return localBlobStores(dir);
  },
};
const PATH = "s1/in/runs/r1/config.json";
const b = (s: string) => Buffer.from(s);

for (const [name, make] of Object.entries(IMPLEMENTATIONS)) {
  describe(`ストレージの口の約束: ${name}`, () => {
    test("上書きしない作成は、作った版を返し、2 回目は上書きせずに、既にある中身と同じ版を返す", async (t) => {
      const { capture } = await make(t);
      const made = await capture.createOnce(PATH, b("first"), "application/json");
      assert.equal(made.kind, "created");
      assert.deepEqual(await capture.createOnce(PATH, b("second"), "application/json"), { kind: "exists", version: made.version, bytes: b("first") });
      assert.partialDeepStrictEqual(await capture.read(PATH, 100), { kind: "found", bytes: b("first") });
    });

    test("版を渡した読み取りは、その版だけを読み、上書きされた後は not_found", async (t) => {
      const { capture } = await make(t);
      const { version } = await capture.createOnce(PATH, b("first"), "application/json");
      assert.partialDeepStrictEqual(await capture.read(PATH, 100, version), { kind: "found", bytes: b("first") });
      await capture.write(PATH, b("second"), "application/json");
      assert.deepEqual(await capture.read(PATH, 100, version), { kind: "not_found" });
      assert.partialDeepStrictEqual(await capture.read(PATH, 100), { kind: "found", bytes: b("second") });
    });

    test("replaceIf は、読んだときの版のままなら書き換え、間に書き換えられていれば書かずに conflict", async (t) => {
      const { config } = await make(t);
      await config.write("sites/active", b("g-1"), "text/plain");
      const read = await config.read("sites/active", 100);
      assert.ok(read.kind === "found");
      assert.equal(await config.replaceIf("sites/active", b("g-2"), "text/plain", read.version), "replaced");
      assert.equal(await config.replaceIf("sites/active", b("g-3"), "text/plain", read.version), "conflict");
      assert.partialDeepStrictEqual(await config.read("sites/active", 100), { kind: "found", bytes: b("g-2") });
    });

    test("replaceIf は、無いものを作らずに conflict", async (t) => {
      const { config } = await make(t);
      const made = await config.createOnce("other", b("x"), "text/plain");
      assert.equal(await config.replaceIf("sites/active", b("g-1"), "text/plain", made.version), "conflict");
      assert.equal(await config.exists("sites/active"), false);
    });

    test("読み取りは、上限ちょうどまで読み、1 バイトでも超えれば too_large", async (t) => {
      const { capture } = await make(t);
      await capture.write("a", b("12345"), "text/plain");
      assert.partialDeepStrictEqual(await capture.read("a", 5), { kind: "found", bytes: b("12345") });
      assert.deepEqual(await capture.read("a", 4), { kind: "too_large" });
    });

    test("無いものは、read が not_found、exists が false、open が undefined", async (t) => {
      const { artifacts } = await make(t);
      assert.deepEqual(await artifacts.read("x/y.png", 5), { kind: "not_found" });
      assert.equal(await artifacts.exists("x/y.png"), false);
      assert.equal(await artifacts.open("x/y.png"), undefined);
    });

    test("途中までの名前と、ファイルの下を指すパスも、無いものとして扱う", async (t) => {
      const { artifacts, copyToBaselines } = await make(t);
      await artifacts.write("x/y.png", b("png"), "image/png");
      for (const path of ["x", "x/y.png/z"]) {
        assert.deepEqual(await artifacts.read(path, 1_000_000), { kind: "not_found" }, path);
        assert.equal(await artifacts.exists(path), false, path);
        assert.equal(await artifacts.open(path), undefined, path);
        assert.deepEqual(await copyToBaselines(path, "k"), { kind: "source_missing" }, path);
      }
    });

    test("書いたものは、exists が true になり、open で中身を流せる", async (t) => {
      const { artifacts } = await make(t);
      await artifacts.write("x/y.png", b("png"), "image/png");
      assert.equal(await artifacts.exists("x/y.png"), true);
      const stream = await artifacts.open("x/y.png");
      assert.ok(stream !== undefined);
      assert.equal(Buffer.concat(await stream.toArray()).toString(), "png");
    });

    test("写しは artifacts から baselines へ行い、版は写し先を読むのに使え、2 回目は上書きせず、写し元が無ければ何も作らない", async (t) => {
      const { artifacts, baselines, copyToBaselines } = await make(t);
      assert.deepEqual(await copyToBaselines("shot.png", "k/v1.png"), { kind: "source_missing" });
      assert.equal(await baselines.exists("k/v1.png"), false);
      await artifacts.write("shot.png", b("one"), "image/png");
      const copied = await copyToBaselines("shot.png", "k/v1.png");
      assert.ok(copied.kind === "created");
      assert.partialDeepStrictEqual(await baselines.read("k/v1.png", 100, copied.version), { kind: "found", bytes: b("one") });
      await artifacts.write("shot.png", b("two"), "image/png");
      assert.deepEqual(await copyToBaselines("shot.png", "k/v1.png"), { kind: "exists", createdAt: copied.createdAt });
      assert.partialDeepStrictEqual(await baselines.read("k/v1.png", 100), { kind: "found", bytes: b("one") });
    });

    test("用途ごとに置き場所が分かれている", async (t) => {
      const stores = await make(t);
      await stores.capture.write("a", b("x"), "text/plain");
      for (const p of ["artifacts", "baselines", "config"] as const) assert.equal(await stores[p].exists("a"), false, p);
    });
  });
}
