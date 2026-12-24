import assert from "node:assert/strict";
import { PassThrough, Readable } from "node:stream";
import { describe, test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { Bucket } from "@google-cloud/storage";
import { readRequired } from "../src/blob.ts";
import { gcsBlobStore, gcsBlobStores, gcsCopyOnce, type GcsBucketLike } from "../src/blob-gcs.ts";
import { FakeBucket, gcsError } from "./gcs-fake.ts";

// 本物の Bucket が、差し替えの型にそのまま渡せることを型検査で確かめる
export const realBucketFits = (b: Bucket): GcsBucketLike => b;

describe("createOnce", () => {
  test("既にあれば作らない条件と型を付けて書き、作った世代を版として返す", async () => {
    const b = new FakeBucket();
    const made = await gcsBlobStore(b).createOnce("a.json", Buffer.from("x"), "application/json");
    assert.deepEqual(made, { kind: "created", version: String(b.objects.get("a.json")?.generation) });
    assert.deepEqual(b.calls, [{ op: "save", name: "a.json", options: { resumable: false, contentType: "application/json", preconditionOpts: { ifGenerationMatch: 0 } } }]);
  });

  test("既にあれば上書きせず、世代を固定して展開せずに読んだ中身と版を返す", async () => {
    const b = new FakeBucket();
    const { generation } = b.put("a.json", "x");
    assert.deepEqual(await gcsBlobStore(b).createOnce("a.json", Buffer.from("y"), "application/json"), { kind: "exists", version: String(generation), bytes: Buffer.from("x") });
    assert.deepEqual(b.opsOf("download"), [`a.json@${generation}`]);
    assert.deepEqual(b.calls.find((c) => c.op === "download")?.options, { decompress: false });
    assert.equal(b.objects.get("a.json")?.bytes.toString(), "x");
  });

  test("大きな領域の一部を指す bytes は、その部分だけを書く", async () => {
    const b = new FakeBucket();
    await gcsBlobStore(b).createOnce("a", new Uint8Array(Buffer.from("abcdef")).subarray(2, 4), "text/plain");
    assert.equal(b.objects.get("a")?.bytes.toString(), "cd");
  });

  test("世代が取れなければ例外にし、412 以外の失敗はそのまま投げる", async () => {
    const b = new FakeBucket();
    const noGeneration: GcsBucketLike = { file: (name) => Object.assign(b.file(name), { save: async () => {} }) };
    await assert.rejects(gcsBlobStore(noGeneration).createOnce("a", Buffer.from("x"), "text/plain"), /generation/);
    b.before = () => { throw gcsError(403); };
    await assert.rejects(gcsBlobStore(b).createOnce("a", Buffer.from("x"), "text/plain"), { code: 403 });
  });
});

describe("read", () => {
  test("大きさを確かめた世代を、展開せずに読む", async () => {
    const b = new FakeBucket();
    const { generation } = b.put("a", "abc");
    assert.partialDeepStrictEqual(await gcsBlobStore(b).read("a", 3), { kind: "found", bytes: Buffer.from("abc") });
    assert.deepEqual(b.calls, [{ op: "getMetadata", name: "a" }, { op: "download", name: "a", generation, options: { decompress: false } }]);
  });

  test("上限より大きいか Content-Encoding が付いていれば中身を読まずに too_large、読んだ大きさも確かめる", async () => {
    const b = new FakeBucket();
    b.put("big", "abcdef");
    b.put("gzip", "a", { contentEncoding: "gzip" });
    assert.deepEqual(await gcsBlobStore(b).read("big", 5), { kind: "too_large" });
    assert.deepEqual(await gcsBlobStore(b).read("gzip", 5), { kind: "too_large" });
    assert.deepEqual(b.opsOf("download"), []);
    b.put("lying", "abcdef", { size: 1 });
    assert.deepEqual(await gcsBlobStore(b).read("lying", 5), { kind: "too_large" });
  });

  test("無ければ、やり直さずに not_found。404 以外の失敗は投げる", async () => {
    const b = new FakeBucket();
    assert.deepEqual(await gcsBlobStore(b).read("a", 5), { kind: "not_found" });
    assert.deepEqual(b.opsOf("getMetadata"), ["a"]);
    b.before = () => { throw gcsError(503); };
    await assert.rejects(gcsBlobStore(b).read("a", 5), { code: 503 });
  });

  test("版を渡すと、大きさも中身もその世代で確かめて読み、今の世代が違えば not_found", async () => {
    const b = new FakeBucket();
    const old = String(b.put("a", "old").generation);
    assert.deepEqual(await gcsBlobStore(b).read("a", 5, old), { kind: "found", bytes: Buffer.from("old"), version: old });
    assert.deepEqual([b.opsOf("getMetadata"), b.opsOf("download")], [[`a@${old}`], [`a@${old}`]]);
    b.put("a", "new");
    assert.deepEqual(await gcsBlobStore(b).read("a", 5, old), { kind: "not_found" });
  });

  test("世代でない版（最新を読んでしまう値）は、要求を送らずに例外にする", async () => {
    const b = new FakeBucket();
    b.put("a", "x");
    for (const bad of ["", "0", "abc", "-1", "1.5", "99999999999999999999"]) await assert.rejects(gcsBlobStore(b).read("a", 5, bad), /世代が不正/, bad);
    assert.deepEqual(b.calls, []);
  });

  /** 中身を読む直前に、times 回だけ別のものに置き換える */
  const replacing = (times: number) => {
    const b = new FakeBucket();
    b.put("sites/active", "g-0");
    let n = 0;
    b.before = (op, name) => {
      if (op === "download" && n < times) b.put(name, `g-${++n}`);
    };
    return b;
  };

  test("大きさを確かめてから読むまでに上書きされたら、1 回だけ読み直して新しい中身を返す", async () => {
    const b = replacing(1);
    assert.deepEqual(await gcsBlobStore(b).read("sites/active", 100), { kind: "found", bytes: Buffer.from("g-1"), version: String(b.objects.get("sites/active")?.generation) });
    assert.equal(b.opsOf("getMetadata").length, 2);
  });

  test("読み直しの間にも上書きされたら、続けずに not_found", async () => {
    const b = replacing(9);
    assert.deepEqual(await gcsBlobStore(b).read("sites/active", 100), { kind: "not_found" });
    assert.equal(b.opsOf("download").length, 2);
  });

  test("版を渡した読み取りは、途中で上書きされても別の世代を読まずに not_found", async () => {
    const b = replacing(1);
    const version = String(b.objects.get("sites/active")?.generation);
    assert.deepEqual(await gcsBlobStore(b).read("sites/active", 100, version), { kind: "not_found" });
    assert.equal(b.opsOf("getMetadata").length, 1);
  });

  test("replaceIf は、書けた後の応答が途切れて再試行が 412 になっても、今の中身が自分の書いたものなら replaced", async () => {
    const b = new FakeBucket();
    const read = String(b.put("sites/active", "g-1").generation);
    b.before = (op, name) => {
      if (op === "save") b.put(name, "g-2");
    };
    assert.equal(await gcsBlobStore(b).replaceIf("sites/active", Buffer.from("g-2"), "text/plain", read), "replaced");
  });

  test("replaceIf は、412 のほかの失敗を例外にする", async () => {
    const b = new FakeBucket();
    const read = String(b.put("sites/active", "g-1").generation);
    b.before = (op) => {
      if (op === "save") throw gcsError(403);
    };
    await assert.rejects(gcsBlobStore(b).replaceIf("sites/active", Buffer.from("g-2"), "text/plain", read), /403/);
  });

  test("readRequired は、読めた中身を返し、無いか大きすぎれば場所と理由を付けて例外にする", async () => {
    const b = new FakeBucket();
    b.put("a", "abc");
    const store = gcsBlobStore(b);
    assert.equal((await readRequired(store, "a", 3)).bytes.toString(), "abc");
    await assert.rejects(readRequired(store, "a", 2), /a を読めません（2 バイトを超えているか、Content-Encoding が付いています）/);
    await assert.rejects(readRequired(store, "b", 2), /b がありません/);
  });
});

describe("write", () => {
  test("型を付け、上書きを妨げる条件を付けずに書く", async () => {
    const b = new FakeBucket();
    await gcsBlobStore(b).write("public/x/shot.png", new Uint8Array([1, 2]), "image/png");
    assert.deepEqual(b.calls, [{ op: "save", name: "public/x/shot.png", options: { resumable: false, contentType: "image/png" } }]);
  });

  test("一時的な失敗は、待ちを伸ばしながら 3 回まで試し、直らない失敗はやり直さない", async () => {
    const b = new FakeBucket();
    const waits: number[] = [];
    const store = gcsBlobStore(b, async (ms) => void waits.push(ms));
    const failing = (times: number, error: () => Error) => {
      b.calls.length = 0;
      b.before = () => { if (b.calls.length <= times) throw error(); };
    };
    const write = () => store.write("p", new Uint8Array([1]), "image/png");
    failing(2, () => new Error("通信の切断"));
    await write();
    assert.equal(b.calls.length, 3);
    assert.deepEqual(waits, [1_000, 2_000]);
    failing(3, () => gcsError(503));
    await assert.rejects(write(), { code: 503 });
    assert.equal(b.calls.length, 3);
    failing(3, () => gcsError(403));
    await assert.rejects(write(), { code: 403 });
    assert.equal(b.calls.length, 1);
  });
});

describe("写し", () => {
  const DST = "s1/prod/anon/desktop/k/v1.png";
  const pair = () => ({ from: new FakeBucket(), to: new FakeBucket() });

  test("既にあれば作らない条件で写し、写しの世代と、写しの作成時刻を返す", async () => {
    const { from, to } = pair();
    from.put("a.png", "png", { timeCreated: "2025-01-01T00:00:00.000Z" });
    const copied = await gcsCopyOnce(from, to)("a.png", DST);
    assert.deepEqual(copied, { kind: "created", version: String(to.objects.get(DST)?.generation), createdAt: new Date("2026-01-10T00:00:00.000Z") });
    assert.deepEqual(from.calls, [{ op: "copy", name: "a.png", options: { preconditionOpts: { ifGenerationMatch: 0 } } }]);
    assert.equal(to.objects.get(DST)?.bytes.toString(), "png");
  });

  test("写し先が既にあれば、上書きせずにその作成時刻を返す。確かめる前に消えていれば時刻を付けない", async () => {
    const { from, to } = pair();
    from.put("a.png", "new");
    to.put(DST, "old", { timeCreated: "2026-01-01T00:00:00.000Z" });
    assert.deepEqual(await gcsCopyOnce(from, to)("a.png", DST), { kind: "exists", createdAt: new Date("2026-01-01T00:00:00.000Z") });
    assert.equal(to.objects.get(DST)?.bytes.toString(), "old");
    to.before = (op) => void (op === "getMetadata" && to.objects.clear());
    assert.deepEqual(await gcsCopyOnce(from, to)("a.png", DST), { kind: "exists" });
  });

  test("404 は、写し元が無いときだけ source_missing にし、写し元があるなら（写し先の誤り）投げる。ほかの失敗も投げる", async () => {
    const { from, to } = pair();
    assert.deepEqual(await gcsCopyOnce(from, to)("a.png", DST), { kind: "source_missing" });
    from.put("a.png", "png");
    const failCopy = (code: number) => (from.before = (op) => { if (op === "copy") throw gcsError(code); });
    failCopy(404);
    await assert.rejects(gcsCopyOnce(from, to)("a.png", DST), { code: 404 });
    failCopy(503);
    await assert.rejects(gcsCopyOnce(from, to)("a.png", DST), { code: 503 });
  });

  test("写しの作成時刻か世代が取れなければ例外にする（承認の古さの判定が黙って効かなくならないため）", async () => {
    const { from, to } = pair();
    from.put("a.png", "png");
    const withMeta = (meta: object): GcsBucketLike => ({ file: (name) => Object.assign(to.file(name), { getMetadata: async () => [meta] as const }) });
    await assert.rejects(gcsCopyOnce(from, withMeta({ generation: 1, timeCreated: "壊れた値" }))("a.png", "v6.png"), /作成時刻/);
    await assert.rejects(gcsCopyOnce(from, withMeta({ generation: null, timeCreated: "2026-01-10T00:00:00.000Z" }))("a.png", "v7.png"), /generation/);
  });
});

test("用途ごとのバケットに対応させ、写しは artifacts から baselines へだけ行う", async () => {
  const buckets = { capture: new FakeBucket(), artifacts: new FakeBucket(), baselines: new FakeBucket(), config: new FakeBucket() };
  const stores = gcsBlobStores((purpose) => buckets[purpose]);
  for (const purpose of ["capture", "artifacts", "baselines", "config"] as const) {
    await stores[purpose].write("who", Buffer.from(purpose), "text/plain");
    assert.equal(buckets[purpose].objects.get("who")?.bytes.toString(), purpose);
  }
  await stores.copyToBaselines("who", "copied");
  assert.equal(buckets.baselines.objects.get("copied")?.bytes.toString(), "artifacts");
  assert.deepEqual([...buckets.artifacts.objects.keys()], ["who"]);
});

/** 読まれるまで response も error も出さない、GCS の createReadStream と同じ順のストリーム */
function lazySource(outcome: Readonly<{ kind: "ok"; body: string } | { kind: "error"; code: number }>) {
  const state = { requested: false, destroyed: false };
  const src = new Readable({
    read() {
      if (state.requested) return;
      state.requested = true;
      setImmediate(() => {
        if (outcome.kind === "error") {
          this.destroy(Object.assign(new Error(`status ${outcome.code}`), { code: outcome.code }));
          return;
        }
        this.emit("response", {});
        this.push(outcome.body);
      });
    },
    destroy(err, cb) {
      state.destroyed = true;
      cb(err);
    },
  });
  return { src, state };
}

const readAll = async (r: Readable) => {
  let s = "";
  for await (const chunk of r) s += String(chunk);
  return s;
};

/** createReadStream がこのストリームを返すバケット */
const opening = (src: Readable) => {
  const b = new FakeBucket();
  return gcsBlobStore({ file: (name) => Object.assign(b.file(name), { createReadStream: () => src }) });
};

describe("open", () => {
  test("読み出しを始めてから response を待ち、本文を流すストリームで解決する", async () => {
    const { src, state } = lazySource({ kind: "ok", body: "png-bytes" });
    const opened = opening(src).open("a.png");
    const out = await opened;
    assert.ok(state.requested, "要求を送っている");
    assert.ok(out !== undefined);
    src.push(null);
    assert.equal(await readAll(out), "png-bytes");
  });

  test("オブジェクトが無い（code 404）なら undefined で解決する", async () => {
    const { src } = lazySource({ kind: "error", code: 404 });
    assert.equal(await opening(src).open("x.png"), undefined);
  });

  test("404 以外の失敗は reject する", async () => {
    const { src } = lazySource({ kind: "error", code: 403 });
    await assert.rejects(opening(src).open("x.png"), /403/);
  });

  test("解決した後に元のストリームが失敗しても、プロセスは落ちず、返したストリームがエラーで壊れる", async () => {
    const { src } = lazySource({ kind: "ok", body: "partial" });
    const out = await opening(src).open("a.png");
    assert.ok(out instanceof PassThrough);
    const errored = new Promise<unknown>((resolve) => out.once("error", resolve));
    src.destroy(new Error("reset"));
    assert.match(String(await errored), /reset/);
  });

  test("response を出さずに正常に終わったストリームも、その本文で解決する", async () => {
    const out = await opening(Readable.from(["x"])).open("a.png");
    assert.ok(out !== undefined);
    assert.equal(await readAll(out), "x");
  });

  test("返したストリームを壊すと、元のストリーム（GCS への要求）も壊れる", async () => {
    const { src, state } = lazySource({ kind: "ok", body: "x" });
    const out = await opening(src).open("a.png");
    out?.destroy();
    await tick();
    assert.ok(state.destroyed);
  });
});
