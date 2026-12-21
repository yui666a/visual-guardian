import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BEFORE_RUN_ID_PATTERN } from "@vg/shared/store";
import { EMAIL_PATTERN } from "../src/iap.ts";
import { KEY_PATTERN, runIdOf, workflowsLauncher, type CreateExecutionClient } from "../src/launch.ts";

const KEY = "ui-0123abcd-0000-4000-8000-0123456789ab";

test("runId は vg-run.yaml の runIdUi と同じ式で組み立てる", () => {
  const yaml = readFileSync(join(import.meta.dirname, "../../../infra/workflows/vg-run.yaml"), "utf8");
  assert.match(yaml, /- runId: \$\{"ui-" \+ siteId \+ "-" \+ kind \+ "-" \+ text\.substring\(key, 3, len\(key\)\)\}/);
  assert.equal(runIdOf("corp", "update-before", KEY), "ui-corp-update-before-0123abcd-0000-4000-8000-0123456789ab");
});

test("起動は vg-run の実行を、入力のキーだけを持つ JSON の文字列で作り、実行の名前の最後の区切りを返す", async () => {
  const calls: unknown[] = [];
  const client: CreateExecutionClient = {
    createExecution: async (request) => {
      calls.push(request);
      return [{ name: "projects/p/locations/asia-northeast1/workflows/vg-run/executions/exec-123" }];
    },
  };
  const launch = workflowsLauncher({ project: "p", location: "asia-northeast1", workflow: "vg-run" }, client);
  const execId = await launch({ kind: "update-after", siteId: "corp", env: "prod", idempotencyKey: KEY, triggeredBy: "dev@example.com", beforeRunId: "b1" });
  assert.equal(execId, "exec-123");
  assert.deepEqual(calls, [{
    parent: "projects/p/locations/asia-northeast1/workflows/vg-run",
    execution: { argument: JSON.stringify({ kind: "update-after", siteId: "corp", env: "prod", idempotencyKey: KEY, triggeredBy: "dev@example.com", beforeRunId: "b1" }) },
  }]);
});

test("実行の名前が返らなければ例外にする", async () => {
  const launch = workflowsLauncher({ project: "p", location: "l", workflow: "w" }, { createExecution: async () => [{ name: null }] });
  await assert.rejects(launch({ kind: "update-before", siteId: "corp", env: "prod", idempotencyKey: KEY, triggeredBy: "dev@example.com" }), /名前/);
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
  const launch = workflowsLauncher({ project: "p", location: "l", workflow: "w" }, {
    createExecution: async (request) => {
      sent.push(JSON.parse(request.execution.argument) as Record<string, unknown>);
      return [{ name: "x/executions/e" }];
    },
  });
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
