import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Firestore } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { baselineKey, pageKey } from "@vg/shared/models";
import { emulatorTest } from "../../shared/test/emulator.ts";
import { copyOnceWith, devAdopt, parseDevAdoptArgs, type CopyOnce } from "../src/ops.ts";

const URL_NEW = "https://corp.example.com/new";
const SHOT = `public/runs/daily-20261207-1/e/corp/prod/anon/desktop/${pageKey(URL_NEW)}/shot.png`;
const page = (url: string) => ({ siteId: "corp", env: "prod", role: "anon", viewport: "desktop", pageKey: pageKey(url) }) as const;

const seed = async (db: Firestore, over: Readonly<Record<string, unknown>> = {}) => {
  await db.doc("runs/daily-20261207-1").set({ kind: "daily", state: "notified", ...over });
  await db.doc("runs/daily-20261207-1/shards/corp_prod").set({ status: "ok", ingest: "ok" });
  const result = (url: string, status: string, shot?: string) => ({
    url, status, siteId: "corp", env: "prod", role: "anon", viewport: "desktop", baselineKey: baselineKey(page(url)), images: shot === undefined ? {} : { shot },
  });
  await db.doc("runs/daily-20261207-1/results/new1").set(result(URL_NEW, "new", SHOT));
  await db.doc("runs/daily-20261207-1/results/new2").set(result("https://corp.example.com/noshot", "new"));
  await db.doc("runs/daily-20261207-1/results/same").set(result("https://corp.example.com/same", "unchanged", "public/x/shot.png"));
};

const copies = () => {
  const done: [string, string][] = [];
  const copyOnce: CopyOnce = async (src, dst) => {
    done.push([src, dst]);
    return "42";
  };
  return { done, copyOnce };
};

emulatorTest("dev-adopt は、new の結果の画像を基準画像の 1 版目として写し、実行者を approvedBy に記録する", async (db) => {
  await seed(db);
  const c = copies();
  const out = await devAdopt({ db, copyOnce: c.copyOnce }, { runId: "daily-20261207-1", by: "deployer@example.com" });
  assert.deepEqual(out, Result.succeed({ adopted: 1, skipped: 0, noShot: 1, uncounted: 0 }));
  const key = baselineKey(page(URL_NEW));
  const object = `corp/prod/anon/desktop/${pageKey(URL_NEW)}/v1.png`;
  assert.deepEqual(c.done, [[SHOT, object]]);
  const baseline = (await db.doc(`baselines/${key}`).get()).data();
  assert.deepEqual({ ...baseline, updatedAt: undefined }, {
    url: URL_NEW, version: 1, object, generation: "42", sourceResultPath: "runs/daily-20261207-1/results/new1", approvedBy: "ops:deployer@example.com", updatedAt: undefined,
  });
});

emulatorTest("dev-adopt は finalized の毎日の見守りも採用する", async (db) => {
  await seed(db, { state: "finalized" });
  assert.deepEqual(await devAdopt({ db, copyOnce: copies().copyOnce }, { runId: "daily-20261207-1", by: "a@example.com" }), Result.succeed({ adopted: 1, skipped: 0, noShot: 1, uncounted: 0 }));
});

emulatorTest("取り込みに失敗したシャード（status か ingest が ok でない）の new は採用せず、数を分けて返す", async (db) => {
  await seed(db);
  await db.doc("runs/daily-20261207-1/shards/corp_prod").set({ status: "failed", ingest: "failed" });
  const c = copies();
  assert.deepEqual(await devAdopt({ db, copyOnce: c.copyOnce }, { runId: "daily-20261207-1", by: "a@example.com" }), Result.succeed({ adopted: 0, skipped: 0, noShot: 0, uncounted: 2 }));
  assert.deepEqual(c.done, []);
});

emulatorTest("採用するのは status と ingest がどちらも ok のシャードの new だけで、シャードごとに判定し、崩れた結果があっても数えないシャードなら止まらない", async (db) => {
  await db.doc("runs/daily-20261207-1").set({ kind: "daily", state: "notified" });
  const shard = (siteId: string, doc: Readonly<Record<string, unknown>> | undefined) => (doc === undefined ? Promise.resolve() : db.doc(`runs/daily-20261207-1/shards/${siteId}_prod`).set(doc));
  await shard("a", { status: "ok", ingest: "ok" });
  await shard("b", { status: "ok", ingest: "failed" });
  await shard("c", { status: "failed", ingest: "ok" });
  await shard("d", undefined);
  const newResult = (siteId: string, dataClass = "public") => {
    const url = `https://${siteId}.example.com/new`;
    const p = { siteId, env: "prod", role: "anon", viewport: "desktop", pageKey: pageKey(url) } as const;
    return { url, status: "new", ...p, baselineKey: baselineKey(p), images: { shot: `${dataClass}/runs/daily-20261207-1/e/${siteId}/prod/anon/desktop/${p.pageKey}/shot.png` } };
  };
  await db.doc("runs/daily-20261207-1/results/a").set(newResult("a", "confidential"));
  await db.doc("runs/daily-20261207-1/results/b").set({ ...newResult("b"), images: { shot: "not/a/valid/path.png" } });
  await db.doc("runs/daily-20261207-1/results/c").set(newResult("c"));
  await db.doc("runs/daily-20261207-1/results/d").set(newResult("d"));
  const c = copies();
  assert.deepEqual(await devAdopt({ db, copyOnce: c.copyOnce }, { runId: "daily-20261207-1", by: "a@example.com" }), Result.succeed({ adopted: 1, skipped: 0, noShot: 0, uncounted: 3 }));
  assert.deepEqual(c.done.map(([src]) => src.split("/")[0]), ["confidential"]);
});

emulatorTest("同時に動いた別の dev-adopt が先に基準画像の文書を作っていたら、それを使って飛ばす", async (db) => {
  await seed(db);
  const key = baselineKey(page(URL_NEW));
  const racing: CopyOnce = async () => {
    await db.doc(`baselines/${key}`).set({ approvedBy: "ops:other@example.com" });
    return "7";
  };
  assert.deepEqual(await devAdopt({ db, copyOnce: racing }, { runId: "daily-20261207-1", by: "a@example.com" }), Result.succeed({ adopted: 0, skipped: 1, noShot: 1, uncounted: 0 }));
  assert.equal((await db.doc(`baselines/${key}`).get()).get("approvedBy"), "ops:other@example.com");
});

emulatorTest("results の images.shot がこの run とページの画像のパスでなければ、基準画像を作らずに止まる", async (db) => {
  await seed(db);
  const c = copies();
  for (const shot of [
    "public/runs/daily-20261206-1/e/corp/prod/anon/desktop/k/shot.png",
    "public/runs/daily-20261207-1/e/other/prod/anon/desktop/k/shot.png",
    "public/runs/daily-20261207-1/corp/prod/anon/desktop/k/shot.png",
    "x/public/runs/daily-20261207-1/e/corp/prod/anon/desktop/k/shot.png",
  ]) {
    const key = pageKey(URL_NEW);
    await db.doc("runs/daily-20261207-1/results/new1").update({ "images.shot": shot.replace("/k/", `/${key}/`) });
    await assert.rejects(devAdopt({ db, copyOnce: c.copyOnce }, { runId: "daily-20261207-1", by: "a@example.com" }), /images\.shot/, shot);
  }
  assert.deepEqual(c.done, []);
  assert.equal((await db.collection("baselines").get()).size, 0);
});

emulatorTest("results の baselineKey が URL から組み立てた鍵と違えば、基準画像を作らずに止まる", async (db) => {
  await seed(db);
  await db.doc("runs/daily-20261207-1/results/new1").update({ baselineKey: "corp_prod_anon_desktop_other" });
  await assert.rejects(devAdopt({ db, copyOnce: copies().copyOnce }, { runId: "daily-20261207-1", by: "a@example.com" }), /baselineKey/);
  assert.equal((await db.collection("baselines").get()).size, 0);
});

emulatorTest("dev-adopt を 2 回実行すると、2 回目は既にある基準画像を飛ばし、写さない", async (db) => {
  await seed(db);
  await devAdopt({ db, copyOnce: copies().copyOnce }, { runId: "daily-20261207-1", by: "a@example.com" });
  const c = copies();
  assert.deepEqual(await devAdopt({ db, copyOnce: c.copyOnce }, { runId: "daily-20261207-1", by: "b@example.com" }), Result.succeed({ adopted: 0, skipped: 1, noShot: 1, uncounted: 0 }));
  assert.deepEqual(c.done, []);
  assert.equal((await db.doc(`baselines/${baselineKey(page(URL_NEW))}`).get()).get("approvedBy"), "ops:a@example.com");
});

emulatorTest("dev-adopt は、run が無いか、集計済みの毎日の見守りでなければ何もしない", async (db) => {
  for (const [over, expected] of [
    [{ state: "active" }, { kind: "not_adoptable", state: "active", runKind: "daily" }],
    [{ kind: "release-after", state: "finalized" }, { kind: "not_adoptable", state: "finalized", runKind: "release-after" }],
  ] as const) {
    await seed(db, over);
    const c = copies();
    assert.deepEqual(await devAdopt({ db, copyOnce: c.copyOnce }, { runId: "daily-20261207-1", by: "a@example.com" }), Result.fail(expected));
    assert.deepEqual(c.done, []);
  }
  assert.deepEqual(await devAdopt({ db, copyOnce: copies().copyOnce }, { runId: "nothing", by: "a@example.com" }), Result.fail({ kind: "not_found" }));
});

test("写しは、写し先を読み直した generation を返し、既にあれば（412）写し元と中身（md5Hash）が同じときだけそれを使う", async () => {
  const exists = Object.assign(new Error("exists"), { code: 412 });
  const gen = (target: { generation?: string | number; md5Hash?: string }, copyError?: unknown, sourceMd5 = "m1") =>
    copyOnceWith({
      copy: async () => {
        if (copyError !== undefined) throw copyError;
      },
      source: async () => ({ md5Hash: sourceMd5 }),
      target: async () => target,
    })("a.png", "b.png");
  assert.equal(await gen({ generation: 1700000000000001 }), "1700000000000001");
  assert.equal(await gen({ generation: "42", md5Hash: "m1" }, exists), "42");
  await assert.rejects(gen({ generation: "42", md5Hash: "m2" }, exists), /中身が違います/);
  await assert.rejects(gen({ generation: "42" }, exists), /中身が違います/);
  await assert.rejects(gen({}), /generation が取れません/);
  await assert.rejects(gen({ generation: "1" }, Object.assign(new Error("forbidden"), { code: 403 })), /forbidden/);
});

test("dev-adopt の引数は、プロジェクト・そのプロジェクトの借りる SA・実行者（メール）・run を全て要り、重複と知らない引数を拒む", () => {
  const all = ["--project", "vg-example-123456", "--impersonate", "vg-tf-admin@vg-example-123456.iam.gserviceaccount.com", "--by", "d@example.com", "--run=daily-20261207-1"];
  assert.deepEqual(parseDevAdoptArgs(all), Result.succeed({ project: "vg-example-123456", impersonate: "vg-tf-admin@vg-example-123456.iam.gserviceaccount.com", by: "d@example.com", runId: "daily-20261207-1" }));
  const otherProjectSa = all.map((a) => (a.startsWith("vg-tf-admin@") ? "vg-tf-admin@other-project.iam.gserviceaccount.com" : a));
  for (const args of [all.slice(2), [...all, "--run=x"], [...all, "--force"], [...all.slice(0, 6), "--run="], [...all, "extra"], all.map((a) => (a === "d@example.com" ? "deployer" : a)), otherProjectSa]) {
    assert.ok(Result.isFailure(parseDevAdoptArgs(args)), args.join(" "));
  }
});

test("ops.ts は、引数の誤りなら GCP に触れずに使い方を出して 2 で終わり、import しただけでは何もしない", () => {
  const script = fileURLToPath(new URL("../src/ops.ts", import.meta.url));
  const r = spawnSync(process.execPath, [script, "dev-adopt", "--run=x"], { encoding: "utf8", timeout: 60_000 });
  assert.match(r.stderr, /^必須の引数がありません: --project --impersonate --by\n使い方:/);
  assert.equal(r.status, 2);
  const imported = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(script)}); console.log("imported")`], { encoding: "utf8", timeout: 60_000 });
  assert.equal(imported.stdout, "imported\n");
  assert.equal(imported.status, 0);
});
