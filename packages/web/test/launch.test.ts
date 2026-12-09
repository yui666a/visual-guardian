import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runIdOf, workflowsLauncher, type CreateExecutionClient } from "../src/launch.ts";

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
