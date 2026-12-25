import assert from "node:assert/strict";
import { test } from "node:test";
import { Result } from "@praha/byethrow";
import { gcsBlobStore } from "../src/blob-gcs.ts";
import { parseSite, type SiteInput } from "../src/config.ts";
import { publishGeneration, readActiveGeneration } from "../src/config-store.ts";
import { CONFIG_MAX_BYTES } from "../src/models.ts";
import { assignSlots, buildGeneration, type Generation } from "../src/site-generation.ts";
import { FakeBucket } from "./gcs-fake.ts";

const source = (id: string, slot: string) => ({ id, slot, name: id, kind: "wordpress", dataClass: "public", environments: { prod: { baseUrl: `https://${id}.example.com` } } }) as const satisfies SiteInput;
const generation = (...sources: readonly unknown[]): Generation =>
  Result.unwrap(buildGeneration({ sources, mattermostUsers: { "dev@example.com": "u1" }, retired: [], activated: {}, slots: ["s01", "s02", "s03"] }));

function bucketWith(active: string, generations: Readonly<Record<string, unknown>>) {
  const bucket = new FakeBucket();
  bucket.put("sites/active", active);
  for (const [name, body] of Object.entries(generations)) bucket.put(`sites/${name}.json`, JSON.stringify(body));
  return { bucket, store: gcsBlobStore(bucket) };
}

test("sites/active が指す世代を読み、サイトと対応表と、切り替えに使う版を返す", async () => {
  const g = generation(source("corp", "s01"));
  const { bucket, store } = bucketWith("g-1\n", { "g-1": g });
  const active = await readActiveGeneration(store);
  assert.deepEqual([active.name, active.activeVersion, active.generation, active.beforeSlots], ["g-1", String(bucket.objects.get("sites/active")?.generation), g, false]);
});

test("世代の名前が英数字・_・- でなければ、その名前でパスを組み立てずに失敗する", async () => {
  for (const name of ["../x", "a/b", "", "a.json"]) {
    const { bucket, store } = bucketWith(name, {});
    await assert.rejects(readActiveGeneration(store), Error, name);
    assert.deepEqual([...new Set(bucket.calls.map((c) => c.name))], ["sites/active"], name);
  }
});

test("サイト設定が規則に合わないか、対応表が無ければ失敗する", async () => {
  const g = generation(source("corp", "s01"));
  for (const bad of [{ ...g, sites: [{ ...g.sites[0], id: "Bad" }] }, { ...g, mattermostUsers: undefined }]) {
    await assert.rejects(readActiveGeneration(bucketWith("g", { g: bad }).store));
  }
});

// ---- 移行の前の世代 ----

const old = (id: string, over: Readonly<Record<string, unknown>> = {}) => {
  const { slot: _s, ...rest } = source(id, "s01");
  return { ...rest, ...over };
};
const basic = { environments: { prod: { baseUrl: "https://shop.example.com", basicAuthSecret: "vg-shop-prod-basic" } } };

test("移行の前の世代（sites と対応表だけで、どのサイトにも slot が無い）は、移行のコマンドと同じ枠の割り当てで読む", async () => {
  // 既定値を埋めて保存した形。sitemap は、前の版の既定が書かれている
  const stored = [old("shop", { ...basic, pages: { sitemap: "/wp-sitemap.xml", include: [], exclude: [], maxPages: 100 } }), old("corp", { pages: { sitemap: "/wp-sitemap.xml", include: [], exclude: [], maxPages: 100 } })];
  const { generation: g, beforeSlots } = await readActiveGeneration(bucketWith("g", { g: { sites: stored, mattermostUsers: {} } }).store);
  assert.equal(beforeSlots, true, "画面が変更を断るための印");
  assert.deepEqual(g.sites.map((s) => [s.id, s.slot, s.state]), [["corp", "s01", "active"], ["shop", "s02", "active"]]);
  assert.equal(g.sites[1]?.environments.prod?.basicAuthSecret, "vg-s02-prod-basic");
  // 移行の入力は、利用者が書いた形（既定値を埋める前）で、並びも違いうる
  const migrated = assignSlots([old("corp"), old("shop", basic)]).map((s) => Result.unwrap(parseSite(s)));
  assert.deepEqual(g.sites, migrated);
  assert.equal(g.sources.length, 2, "画面の変更が、移行の前の世代からサイトを消さない");
});

test("一部のサイトにだけ slot がある世代と、slot はあるのに sources が無い世代は拒む", async () => {
  const mixed = [source("corp", "s01"), old("shop")];
  for (const bad of [{ sites: mixed }, { sites: mixed, sources: mixed }, { sites: [source("corp", "s01")] }]) {
    await assert.rejects(readActiveGeneration(bucketWith("g", { g: { ...bad, mattermostUsers: {} } }).store));
  }
});

// ---- 切り替え ----

test("publish は、読んだときの版のままなら、新しい名前の世代を置いて切り替える", async () => {
  const { bucket, store } = bucketWith("g-1", { "g-1": generation(source("corp", "s01")) });
  const next = generation(source("corp", "s01"), source("shop", "s02"));
  const { name } = Result.unwrap(await publishGeneration(store, await readActiveGeneration(store), next));
  assert.equal(bucket.objects.get("sites/active")?.bytes.toString(), name);
  assert.deepEqual((await readActiveGeneration(store)).generation, next);
  assert.ok(bucket.objects.has("sites/g-1.json"), "前の世代は残す");
});

test("世代を置いた後の応答が途切れて、再試行が「既にある」になっても、切り替えまで進む", async () => {
  const { store } = bucketWith("g-1", { "g-1": generation(source("corp", "s01")) });
  const next = generation(source("shop", "s02"));
  const retried: typeof store.createOnce = async (path, bytes, type) => (await store.createOnce(path, bytes, type), store.createOnce(path, bytes, type));
  assert.ok(Result.isSuccess(await publishGeneration({ ...store, createOnce: retried }, await readActiveGeneration(store), next)));
  assert.deepEqual((await readActiveGeneration(store)).generation, next);
});

test("間に別の publish があれば conflict を返し、先に切り替えた人の設定を変えない", async () => {
  const { store } = bucketWith("g-1", { "g-1": generation(source("corp", "s01")) });
  const base = await readActiveGeneration(store);
  const first = generation(source("corp", "s01"), source("shop", "s02"));
  assert.ok(Result.isSuccess(await publishGeneration(store, base, first)));
  assert.deepEqual(await publishGeneration(store, base, generation(source("corp", "s01"), source("biz", "s02"))), Result.fail("conflict"));
  assert.deepEqual((await readActiveGeneration(store)).generation, first);
});

test("読める大きさを超える世代と、同じ名前で中身の違う世代があるときは、切り替えずに例外にする", async () => {
  const { bucket, store } = bucketWith("g-1", { "g-1": generation(source("corp", "s01")) });
  const base = await readActiveGeneration(store);
  const next = generation(source("shop", "s02"));
  await assert.rejects(publishGeneration(store, base, { ...next, mattermostUsers: { "a@example.com": "a".repeat(CONFIG_MAX_BYTES) } }), /大きすぎます/);
  const taken: typeof store.createOnce = async (path, _bytes, type) => (await store.createOnce(path, Buffer.from("{}"), type), store.createOnce(path, Buffer.from("{}"), type));
  await assert.rejects(publishGeneration({ ...store, createOnce: taken }, base, next), /既にあります/);
  assert.equal(bucket.objects.get("sites/active")?.bytes.toString(), "g-1");
});
