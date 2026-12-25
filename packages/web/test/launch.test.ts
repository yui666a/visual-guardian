import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BEFORE_RUN_ID_PATTERN } from "@vg/shared/store";
import { EMAIL_PATTERN } from "../src/auth.ts";
import { Result } from "@praha/byethrow";
import { opsRunId, validateRunInput } from "@vg/shared/run-input";
import { KEY_PATTERN, runIdOf, workflowsLauncher, type LaunchInput } from "../src/launch.ts";

const KEY = "ui-0123abcd-0000-4000-8000-0123456789ab";

test("runId は vg-run.yaml の runIdUi と同じ式で組み立てる", () => {
  const yaml = readFileSync(join(import.meta.dirname, "../../../infra/workflows/vg-run.yaml"), "utf8");
  assert.match(yaml, /- runId: \$\{"ui-" \+ siteId \+ "-" \+ kind \+ "-" \+ text\.substring\(key, 3, len\(key\)\)\}/);
  assert.equal(runIdOf("corp", "update-before", KEY), "ui-corp-update-before-0123abcd-0000-4000-8000-0123456789ab");
});

test("起動は、入力のキーだけを持つ JSON の文字列を渡し、作った実行の ID を返す", async () => {
  const sent: string[] = [];
  const launch = workflowsLauncher(async (argument) => (sent.push(argument), "exec-123"), async () => true);
  const input = { kind: "update-after", siteId: "corp", env: "prod", idempotencyKey: KEY, triggeredBy: "dev@example.com", beforeRunId: "b1" } as const;
  assert.deepEqual(await launch(input), Result.succeed("exec-123"));
  assert.deepEqual(sent, [JSON.stringify(input)]);
});

test("起動の入力のキーは、4 つの種類それぞれで vg-run.yaml の allowedKeys・requiredKeys と同じ組になる", async () => {
  const yaml = readFileSync(join(import.meta.dirname, "../../../infra/workflows/vg-run.yaml"), "utf8");
  const keysOf = (table: string, kind: string): readonly string[] => {
    const section = yaml.slice(yaml.indexOf(`- ${table}:`));
    const line = new RegExp(`^\\s+${kind}: \\[([^\\]]*)\\]`, "m").exec(section)?.[1];
    assert.ok(line !== undefined, `${table}.${kind}`);
    return line.split(",").map((k) => k.trim()).sort();
  };
  const sent: Record<string, unknown>[] = [];
  const launch = workflowsLauncher(async (argument) => {
    sent.push(JSON.parse(argument) as Record<string, unknown>);
    return "e";
  }, async () => true);
  const base = { siteId: "corp", env: "stg", idempotencyKey: KEY, triggeredBy: "dev@example.com" } as const;
  await launch({ ...base, kind: "release-before" });
  await launch({ ...base, kind: "release-after", beforeRunId: "b1", releaseId: "a".repeat(40) });
  await launch({ ...base, kind: "update-before" });
  await launch({ ...base, kind: "update-after", beforeRunId: "b1" });
  for (const input of sent) {
    const kind = String(input["kind"]);
    const keys = Object.keys(input).sort();
    assert.deepEqual(keys, keysOf("allowedKeys", kind), kind);
    assert.deepEqual(keys, keysOf("requiredKeys", kind), kind);
  }
});

test("最初の撮影の入力は、vg-run の検証を通り、run の画面の URL と同じ runId になる", () => {
  const key = "ops-0123abcd-0000-4000-8000-0123456789ab";
  const input: LaunchInput = { kind: "daily", siteId: "corp", env: "prod", idempotencyKey: key, triggeredBy: "ops:dev@example.com" };
  const r = validateRunInput(input, new Date());
  assert.ok(Result.isSuccess(r) && "runId" in r.value);
  assert.equal(r.value.runId, opsRunId("corp", key));
});

test("画面が確かめるキー・「前」の runId の形は vg-run.yaml の uiKeyPattern・runIdPattern と同じで、IAP の利用者のメールは uiTriggeredPattern に通る", () => {
  const yaml = readFileSync(join(import.meta.dirname, "../../../infra/workflows/vg-run.yaml"), "utf8");
  const patternOf = (name: string): string => yaml.match(new RegExp(`- ${name}: ["']([^"']+)["']`))?.[1] ?? assert.fail(name);
  assert.equal(patternOf("uiKeyPattern"), KEY_PATTERN.source);
  assert.equal(patternOf("runIdPattern"), BEFORE_RUN_ID_PATTERN.source);
  const triggered = new RegExp(patternOf("uiTriggeredPattern"));
  for (const email of ["dev@example.com", "first.last+tag@sub.example.co.jp"]) {
    assert.ok(EMAIL_PATTERN.test(email), email);
    assert.ok(triggered.test(email), email);
  }
});

test("枠の準備が済んでいなければ、vg-run を起動しない", async () => {
  let started = 0;
  const launch = workflowsLauncher(async () => (started++, "e"), async (siteId) => siteId !== "corp");
  const input = { env: "prod", idempotencyKey: KEY, triggeredBy: "dev@example.com", kind: "update-before" } as const;
  assert.deepEqual([await launch({ ...input, siteId: "corp" }), started], [Result.fail("not_prepared"), 0]);
  assert.deepEqual([await launch({ ...input, siteId: "biz" }), started], [Result.succeed("e"), 1]);
});
