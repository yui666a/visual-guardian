import assert from "node:assert/strict";
import { test } from "node:test";
import { Result } from "@praha/byethrow";
import { dailyRunId, validateRunInput } from "../src/run-input.ts";
import { OPS, rejected, SHA, UI, UUID } from "./run-input-cases.ts";

const NOW = new Date("2026-12-06T18:00:00Z");

const accepted: readonly Readonly<{ name: string; input: object; expected: object }>[] = [
  { name: "キーの無い daily は、JST の日付の runId とスケジューラーの起動", input: { kind: "daily", env: "prod" }, expected: { kind: "daily", runId: "daily-20261207-1", env: "prod", triggeredBy: "system:scheduler" } },
  { name: "ops- の全サイトの daily", input: { kind: "daily", env: "prod", ...OPS }, expected: { kind: "daily", runId: "ops-all-onboard-1", env: "prod", triggeredBy: "ops:dev@example.com" } },
  {
    name: "ops- の 1 サイトの daily と縮小の受け入れ", input: { kind: "daily", env: "prod", ...OPS, siteId: "corp", acceptShrink: true },
    expected: { kind: "daily", runId: "ops-corp-onboard-1", env: "prod", triggeredBy: "ops:dev@example.com", siteId: "corp", acceptShrink: true },
  },
  { name: "acceptShrink: false と null のキーは、無いのと同じ", input: { kind: "daily", env: "prod", ...OPS, siteId: null, acceptShrink: false }, expected: { kind: "daily", runId: "ops-all-onboard-1", env: "prod", triggeredBy: "ops:dev@example.com" } },
  { name: "release-before", input: { kind: "release-before", siteId: "biz", env: "stg", ...UI }, expected: { kind: "release-before", runId: `ui-biz-release-before-${UUID}`, env: "stg", triggeredBy: "dev@example.com", siteId: "biz" } },
  {
    name: "release-after", input: { kind: "release-after", siteId: "biz", env: "stg", ...UI, releaseId: SHA, beforeRunId: "b-1" },
    expected: { kind: "release-after", runId: `ui-biz-release-after-${UUID}`, env: "stg", triggeredBy: "dev@example.com", siteId: "biz", releaseId: SHA, beforeRunId: "b-1" },
  },
  { name: "update-before は本番でも、ops- のキーでもよい", input: { kind: "update-before", siteId: "corp", env: "prod", ...OPS }, expected: { kind: "update-before", runId: "ops-corp-onboard-1", env: "prod", triggeredBy: "ops:dev@example.com", siteId: "corp" } },
  {
    name: "update-after", input: { kind: "update-after", siteId: "corp", env: "stg", ...UI, beforeRunId: "b-1" },
    expected: { kind: "update-after", runId: `ui-corp-update-after-${UUID}`, env: "stg", triggeredBy: "dev@example.com", siteId: "corp", beforeRunId: "b-1" },
  },
  { name: "check-daily", input: { kind: "check-daily" }, expected: { kind: "check-daily" } },
  { name: "run を指定した unlock", input: { kind: "unlock", runId: "daily-20261207-1" }, expected: { kind: "unlock", target: { kind: "run", runId: "daily-20261207-1" }, assumeNotFoundEnded: false } },
  {
    name: "サイトを指定した unlock", input: { kind: "unlock", siteIds: ["corp", "biz"], env: "stg", assumeNotFoundEnded: true },
    expected: { kind: "unlock", target: { kind: "sites", siteIds: ["corp", "biz"], env: "stg" }, assumeNotFoundEnded: true },
  },
];
for (const { name, input, expected } of accepted) test(`受け付ける: ${name}`, () => assert.deepEqual(validateRunInput(input, NOW), Result.succeed(expected)));

for (const [input, message] of rejected) test(`拒む: ${JSON.stringify(input)}`, () => assert.deepEqual(validateRunInput(input, NOW), Result.fail({ kind: "invalid_input", message })));

test("JSON で書いた __proto__ も、受け付けないキーとして拒む", () => {
  assert.deepEqual(validateRunInput(JSON.parse('{"kind":"check-daily","__proto__":{"env":"prod"}}'), NOW), Result.fail({ kind: "invalid_input", message: "kind check-daily では受け付けないキーです: __proto__" }));
});

test("daily の runId の日付は、JST の 0 時に変わる", () => {
  assert.equal(dailyRunId(new Date("2026-12-31T14:59:59.999Z")), "daily-20261231-1");
  assert.equal(dailyRunId(new Date("2026-12-31T15:00:00Z")), "daily-20270101-1");
});
