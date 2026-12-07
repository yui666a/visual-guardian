import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Result } from "@praha/byethrow";
import { browserEnv } from "../src/browser.ts";
import { parseModeArgs } from "../src/main.ts";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const run = (args: string[], env: NodeJS.ProcessEnv = process.env) => spawnSync(process.execPath, [main, ...args], { encoding: "utf8", env, timeout: 60_000 });

test("--self-check は Chromium を起動して 1 枚撮り、ok と Chromium の版を出して 0 で終わる", () => {
  const r = run(["--self-check"]);
  assert.match(r.stdout, /^ok chromium \d+\.\d+\.\d+\.\d+ \d+px\n$/);
  assert.equal(r.status, 0);
});

test("まだ配線していないモード（capture・ingest）は、そう出して 1 で終わる", () => {
  for (const mode of ["capture", "ingest"]) {
    const r = run([mode, "x"]);
    assert.equal(r.stderr, `${mode} はまだ実装していません\n`, mode);
    assert.equal(r.status, 1, mode);
  }
});

test("引数の誤りは、GCP に触れずに理由と使い方を出して 2 で終わる", () => {
  const r = run(["unlock", "--exec=e"]);
  assert.match(r.stderr, /^--run か --sites のどちらか一方を指定してください\n使い方:/);
  assert.equal(r.status, 2);
});

test("main.ts を import しただけでは、引数を読まず何もしない", async () => {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(main)}); console.log("imported")`], { encoding: "utf8", env: process.env, timeout: 60_000 });
  assert.equal(r.stdout, "imported\n");
  assert.equal(r.stderr, "");
  assert.equal(r.status, 0);
});

const parsed = (mode: string, args: readonly string[]) => parseModeArgs(mode, args);
const failed = (mode: string, args: readonly string[]) => Result.isFailure(parseModeArgs(mode, args));
const P = ["daily", "daily-20261207-1", "_", "prod", "e1", "system:scheduler", "_", "_", "false"];

test("prepare は 9 個の位置引数を読み、_ を値なしにし、- で始まる値もそのまま読む", () => {
  assert.deepEqual(parsed("prepare", P), Result.succeed({ mode: "prepare", req: { kind: "daily", runId: "daily-20261207-1", env: "prod", execId: "e1", triggeredBy: "system:scheduler" } }));
  const withAll = parsed("prepare", ["release-after", "ui-x", "corp", "stg", "-e2", "-dev@example.com", "a".repeat(40), "-before", "true"]);
  assert.deepEqual(withAll, Result.succeed({
    mode: "prepare",
    req: { kind: "release-after", runId: "ui-x", env: "stg", execId: "-e2", triggeredBy: "-dev@example.com", siteId: "corp", acceptShrink: true },
    releaseId: "a".repeat(40),
    beforeRunId: "-before",
  }));
});

test("prepare の数・種類・環境・acceptShrink の誤りは拒む", () => {
  assert.ok(failed("prepare", P.slice(1)));
  assert.ok(failed("prepare", ["weekly", ...P.slice(1)]));
  assert.ok(failed("prepare", P.map((v, i) => (i === 3 ? "dev" : v))));
  assert.ok(failed("prepare", P.map((v, i) => (i === 8 ? "_" : v))));
});

test("finalize は位置引数 2 個、check-daily は --exec を読む", () => {
  assert.deepEqual(parsed("finalize", ["r", "e"]), Result.succeed({ mode: "finalize", runId: "r", execId: "e" }));
  assert.ok(failed("finalize", ["r"]));
  assert.deepEqual(parsed("check-daily", ["--exec=e"]), Result.succeed({ mode: "check-daily", execId: "e" }));
});

test("unlock は --run か --sites と --env のどちらか一方と --exec を読み、--assume-not-found-ended は値を取らない", () => {
  assert.deepEqual(parsed("unlock", ["--run=r", "--exec=e"]), Result.succeed({ mode: "unlock", execId: "e", assumeNotFoundEnded: false, target: { kind: "run", runId: "r" } }));
  assert.deepEqual(
    parsed("unlock", ["--sites=a,b", "--env=prod", "--exec=e", "--assume-not-found-ended"]),
    Result.succeed({ mode: "unlock", execId: "e", assumeNotFoundEnded: true, target: { kind: "sites", siteIds: ["a", "b"], env: "prod" } }),
  );
});

test("cleanup は --run・--exec・--steps と任意の --sites を読む", () => {
  assert.deepEqual(parsed("cleanup", ["--run=r", "--exec=e", "--steps=dedupe"]), Result.succeed({ mode: "cleanup", runId: "r", execId: "e", steps: "dedupe" }));
  assert.deepEqual(parsed("cleanup", ["--run=r", "--sites=a", "--exec=e", "--steps=cancel"]), Result.succeed({ mode: "cleanup", runId: "r", execId: "e", steps: "cancel", sites: ["a"] }));
});

test("オプションの欠け・重複・知らない名前・空の値・値なしの誤用・組み合わせの誤りは拒む", () => {
  const cases: readonly (readonly [string, readonly string[]])[] = [
    ["check-daily", []],
    ["check-daily", ["--exec=e", "--exec=f"]],
    ["check-daily", ["--exec=e", "--run=r"]],
    ["check-daily", ["--exec="]],
    ["check-daily", ["--exec"]],
    ["unlock", ["--run=r"]],
    ["unlock", ["--run=r", "--sites=a", "--env=prod", "--exec=e"]],
    ["unlock", ["--run=r", "--env=prod", "--exec=e"]],
    ["unlock", ["--sites=a", "--exec=e"]],
    ["unlock", ["--sites=a,,b", "--env=prod", "--exec=e"]],
    ["unlock", ["--run=r", "--exec=e", "--assume-not-found-ended=true"]],
    ["cleanup", ["--run=r", "--exec=e"]],
    ["cleanup", ["--run=r", "--exec=e", "--steps=all"]],
    ["cleanup", ["--exec=e", "--steps=cancel"]],
    ["cleanup", ["r", "--exec=e", "--steps=cancel"]],
    ["deploy", []],
  ];
  for (const [mode, args] of cases) assert.ok(failed(mode, args), `${mode} ${args.join(" ")}`);
});

test("知らないモードと引数なしは、使い方を出して 2 で終わる", () => {
  for (const args of [[], ["deploy"], ["--selfcheck"]]) {
    const r = run(args);
    assert.match(r.stderr, /^使い方:/, JSON.stringify(args));
    assert.equal(r.status, 2, JSON.stringify(args));
  }
});

// deploy.sh は、この終了コードで vg-ops の疎通確認の成否を決める
test("--self-check で Chromium を起動できなければ、ok を出さずに理由を出して 1 で終わる", async (t) => {
  const empty = await mkdtemp(join(tmpdir(), "vg-"));
  t.after(() => rm(empty, { recursive: true, force: true }));
  const r = run(["--self-check"], { ...process.env, PLAYWRIGHT_BROWSERS_PATH: empty });
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^self-check に失敗しました: /);
  assert.equal(r.status, 1);
});

test("ブラウザのプロセスには、VG_ で始まる環境変数（投稿の認証情報など）を渡さない", () => {
  const env = browserEnv({ VG_MATTERMOST_TOKEN: "t", VG_MATTERMOST_WEBHOOK: "w", VG_ANYTHING: "x", PATH: "/bin", HOME: "/home/x", XVG_KEEP: "k" });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/home/x", XVG_KEEP: "k" });
});
