import assert from "node:assert/strict";
import { test } from "node:test";
import { Result } from "@praha/byethrow";
import type { SiteInput } from "../src/config.ts";
import { buildGeneration, generationErrorText, generationSchema, isBeforeSlots, type GenerationError, type Retired } from "../src/site-generation.ts";

const source = (id: string, slot: string) => ({ id, slot, name: id, kind: "wordpress", dataClass: "public", environments: { prod: { baseUrl: `https://${id}.example.com` } } }) as const satisfies SiteInput;
const input = (sources: readonly unknown[], retired: readonly Retired[] = []) => ({ sources, mattermostUsers: { "a@example.com": "a".repeat(26) }, retired, activated: {}, slots: ["s01", "s02"] });
const gone = { siteId: "old", slot: "s02", reason: "removed", removedAt: "2026-01-01T00:00:00Z", cleanupRequired: false } as const satisfies Retired;

const failsWith = (sources: readonly unknown[], error: GenerationError, text: RegExp, retired?: readonly Retired[]) => {
  const r = buildGeneration(input(sources, retired));
  assert.ok(Result.isFailure(r));
  assert.deepEqual(r.error, error);
  assert.match(generationErrorText(r.error), text);
};

test("同じ id の 2 サイトを拒む", () => failsWith([source("corp", "s01"), source("corp", "s02")], { kind: "duplicate_id", siteId: "corp" }, /corp/));
test("同じ枠の 2 サイトを拒む", () => failsWith([source("corp", "s01"), source("biz", "s01")], { kind: "duplicate_slot", slot: "s01" }, /s01/));
test("slots に無い枠を拒む", () => failsWith([source("corp", "s03")], { kind: "unknown_slot", slot: "s03" }, /s03/));
test("外した id で足し直すのを拒む", () => failsWith([source("old", "s01")], { kind: "retired_id", siteId: "old" }, /old/, [gone]));

test("使い続けている枠でシークレットを減らした記録があっても、同じ id のまま使える", () => {
  const dropped = { ...gone, siteId: "corp", slot: "s01", reason: "secrets_dropped" } as const satisfies Retired;
  assert.ok(Result.isSuccess(buildGeneration(input([source("corp", "s01")], [dropped]))));
});

test("検査に通らないサイトは、何番目のどの項目かを伝える", () => {
  const r = buildGeneration(input([source("corp", "s01"), { ...source("biz", "s02"), name: "" }]));
  assert.ok(Result.isFailure(r) && r.error.kind === "invalid_site");
  assert.equal(r.error.index, 1);
  assert.match(generationErrorText(r.error), /^2 番目のサイト[\s\S]*name/);
});

test("sources をそのまま残し、sites に既定値を埋め、宛先と外した記録を引き継ぐ", () => {
  const sources = [source("corp", "s01")];
  const g = Result.unwrap(buildGeneration(input(sources, [gone])));
  assert.deepEqual(g.sources, sources);
  assert.equal(g.sites[0]?.threshold.pixelThreshold, 0.1);
  assert.deepEqual([g.mattermostUsers, g.retired], [{ "a@example.com": "a".repeat(26) }, [gone]]);
});

test("作った世代は、JSON にして読み直しても同じ", () => {
  const g = Result.unwrap(buildGeneration(input([source("corp", "s01")], [gone])));
  assert.deepEqual(generationSchema.parse(JSON.parse(JSON.stringify(g))), JSON.parse(JSON.stringify(g)));
});

test("世代の最上位に知らない欄があっても読め、retired と activated が無ければ空にする", () => {
  assert.deepEqual(generationSchema.parse({ sources: [], sites: [], mattermostUsers: {}, later: 1 }), { sources: [], sites: [], mattermostUsers: {}, retired: [], activated: {} });
});

test("id か枠が重複した世代は、読むときにも拒む", () => {
  const g = Result.unwrap(buildGeneration(input([source("corp", "s01"), source("biz", "s02")])));
  for (const over of [{ id: "corp" }, { slot: "s01" }]) {
    assert.equal(generationSchema.safeParse({ ...g, sites: [g.sites[0], { ...g.sites[1], ...over }] }).success, false, JSON.stringify(over));
  }
});

test("見守りを始めた日時は、今あるサイトの分だけを引き継ぐ", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const g = Result.unwrap(buildGeneration({ ...input([source("corp", "s01")]), activated: { corp: at, old: at } }));
  assert.deepEqual(g.activated, { corp: at });
});

test("移行の前の世代だけを、枠の無い世代と見分ける", () => {
  const { slot: _s, ...old } = source("corp", "s01");
  assert.equal(isBeforeSlots({ sites: [old], mattermostUsers: {} }), true);
  assert.equal(isBeforeSlots(Result.unwrap(buildGeneration(input([source("corp", "s01")])))), false);
  assert.equal(isBeforeSlots(Result.unwrap(buildGeneration(input([])))), false, "サイトが 0 件の世代");
});
