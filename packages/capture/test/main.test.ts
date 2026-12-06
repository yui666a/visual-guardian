import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { browserEnv } from "../src/browser.ts";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const run = (args: string[], env: NodeJS.ProcessEnv = process.env) => spawnSync(process.execPath, [main, ...args], { encoding: "utf8", env, timeout: 60_000 });

test("--self-check は Chromium を起動して 1 枚撮り、ok と Chromium の版を出して 0 で終わる", () => {
  const r = run(["--self-check"]);
  assert.match(r.stdout, /^ok chromium \d+\.\d+\.\d+\.\d+ \d+px\n$/);
  assert.equal(r.status, 0);
});

test("まだ実装していないモードは、そう出して 1 で終わる", () => {
  for (const mode of ["prepare", "capture", "ingest", "finalize", "check-daily", "unlock", "cleanup"]) {
    const r = run([mode, "--run=x"]);
    assert.equal(r.stderr, `${mode} はまだ実装していません\n`, mode);
    assert.equal(r.status, 1, mode);
  }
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
