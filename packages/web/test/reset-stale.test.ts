import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Result } from "@praha/byethrow";
import { localPlatform } from "@vg/shared/platform";
import { emulatorTest } from "../../shared/test/emulator.ts";
import { resetStale } from "../local/reset-stale.ts";

const ENTRY = fileURLToPath(new URL("../local/reset-stale.ts", import.meta.url));
const ALL = ["artifacts", "baselines", "capture", "config", "secrets"];

/** 5 つのフォルダに 1 つずつファイルがある、手元のフォルダ */
function seeded(): string {
  const dir = mkdtempSync(join(tmpdir(), "vg-reset-stale-"));
  for (const name of ALL) {
    mkdirSync(join(dir, name, "sub"), { recursive: true });
    writeFileSync(join(dir, name, "sub", "f"), "x");
  }
  return dir;
}

// 入口を起動して確かめないのは、入口が既定のデータベースを使い、同じエミュレーターにほかのテストの run が残って「空」を作れないため
emulatorTest("エミュレーターに run が無ければ、run のファイル（capture・artifacts・baselines）だけを消し、設定とログイン情報は残す", async (db) => {
  const dir = seeded();
  try {
    assert.deepEqual(await resetStale(db, dir), Result.succeed(true));
    assert.deepEqual(readdirSync(dir).sort(), ["config", "secrets"]);
    assert.ok(existsSync(join(dir, "config", "sub", "f")) && existsSync(join(dir, "secrets", "sub", "f")));
    assert.deepEqual(await resetStale(db, dir), Result.succeed(true), "消すものが無くても失敗しない");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// フォルダの名前を別に持つので、ストレージの用途が増えたり名前が変わったりしたときに、消し漏れに気づけるようにする
emulatorTest("手元のストレージが書いたファイルは、設定のほかは全て消える", async (db) => {
  const dir = mkdtempSync(join(tmpdir(), "vg-reset-stale-"));
  try {
    const { copyToBaselines: _c, ...stores } = localPlatform(dir).blobs();
    for (const store of Object.values(stores)) await store.write("a/b", Buffer.from("x"), "text/plain");
    assert.deepEqual(readdirSync(dir).sort(), Object.keys(stores).sort());
    assert.deepEqual(await resetStale(db, dir), Result.succeed(true));
    assert.deepEqual(readdirSync(dir), ["config"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

emulatorTest("run が 1 件でもあれば、何も消さない", async (db) => {
  const dir = seeded();
  try {
    await db.collection("runs").doc("r1").set({ state: "done" });
    assert.deepEqual(await resetStale(db, dir), Result.succeed(false));
    assert.deepEqual(readdirSync(dir).sort(), ALL);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const { VG_PLATFORM: _p, VG_LOCAL_DIR: _d, VG_CAPTURE_DIR: _c, FIRESTORE_EMULATOR_HOST: _f, ...rest } = process.env;
const run = (t: TestContext, env: Readonly<Record<string, string | undefined>>) => {
  const dir = seeded();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = spawnSync(process.execPath, [ENTRY], { encoding: "utf8", timeout: 30_000, env: { ...rest, ...env, ...(env["VG_PLATFORM"] === "local" ? { VG_LOCAL_DIR: dir } : {}) } });
  return { ...r, left: readdirSync(dir).sort() };
};

const skip = process.env["FIRESTORE_EMULATOR_HOST"] === undefined && process.env["CI"] === undefined ? "FIRESTORE_EMULATOR_HOST が無い（packages/shared/scripts/firestore-emulator.sh で流す）" : false;
test("入口は、run があれば、何も消さずに 0 で終わる（次の画面の起動に進める）", { skip, timeout: 40_000 }, async (t) => {
  // 入口と同じ既定のデータベースに run を置く。ほかのテストの run が残っていても、結果は同じ
  const db = localPlatform("/unused").db();
  const run1 = db.collection("runs").doc(`reset-stale-${Date.now()}`);
  t.after(async () => {
    await run1.delete();
    await db.terminate();
  });
  await run1.set({ state: "done" });
  const r = run(t, { VG_PLATFORM: "local", FIRESTORE_EMULATOR_HOST: process.env["FIRESTORE_EMULATOR_HOST"] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
  assert.deepEqual(r.left, ALL);
});

test("入口は、エミュレーターに届かなければ、何も消さずに理由を出して 1 で終わる", { timeout: 40_000 }, (t) => {
  const r = run(t, { VG_PLATFORM: "local", FIRESTORE_EMULATOR_HOST: "127.0.0.1:1" });
  assert.match(r.stderr, /runs を読めないので、何も消さずに終わります/);
  assert.equal(r.status, 1);
  assert.deepEqual(r.left, ALL);
});

test("入口は、エミュレーターの指定が無ければ、本物の Firestore を読まずに 1 で終わる", (t) => {
  const r = run(t, { VG_PLATFORM: "local" });
  assert.match(r.stderr, /FIRESTORE_EMULATOR_HOST/);
  assert.equal(r.status, 1);
  assert.deepEqual(r.left, ALL);
});

// 手元用の変数を外すのは、残っていると loadPlatformConfig が先に失敗し、入口の検査が無くても通るため
test("入口は、VG_PLATFORM=local でなければ、何も消さずに 1 で終わる", (t) => {
  for (const platform of [{}, { VG_PLATFORM: "gcp" }]) {
    const r = run(t, { ...platform, GOOGLE_CLOUD_PROJECT: "demo-vg-test" });
    assert.match(r.stderr, /^片付けは VG_PLATFORM=local のときだけ動きます/);
    assert.equal(r.status, 1);
  }
});
