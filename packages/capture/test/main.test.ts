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
  for (const mode of ["prepare", "ingest", "finalize", "check-daily", "unlock", "cleanup"]) {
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

test("capture は、サイト id と実行名の環境変数が無ければ、使い方を出して 2 で終わる", () => {
  const { CLOUD_RUN_JOB: _j, CLOUD_RUN_EXECUTION: _e, ...env } = process.env;
  const r = run(["capture", "daily-20260101-1", "exec-1", "1"], env);
  assert.match(r.stderr, /^使い方:/);
  assert.equal(r.status, 2);
});

test("capture は、VG_CAPTURE_DIR のフォルダから config.json を読み、同じ配置の出力フォルダに manifest.json を書く", async (t) => {
  const { execFile } = await import("node:child_process");
  const { mkdir, readFile, writeFile } = await import("node:fs/promises");
  const { startFixture } = await import("./fixture/server.ts");
  const fx = await startFixture({ "/": (_q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end("<h1>top</h1>"); } });
  const dir = await mkdtemp(join(tmpdir(), "vg-main-"));
  t.after(async () => { await fx.close(); await rm(dir, { recursive: true, force: true }); });
  const config = {
    runId: "daily-20260101-1", kind: "daily", env: "prod", imageDigest: "sha256:1", fixedTime: "2026-01-01T12:00:00+09:00", baselineUrls: [],
    site: { id: "t", name: "t", kind: "app", dataClass: "public", environments: { prod: { baseUrl: fx.baseUrl } }, pages: { include: ["/"] }, viewports: ["desktop"] },
  };
  await mkdir(join(dir, "t/in/runs/daily-20260101-1"), { recursive: true });
  await writeFile(join(dir, "t/in/runs/daily-20260101-1/config.json"), JSON.stringify(config));
  const env = { ...process.env, CLOUD_RUN_JOB: "vg-cap-t", CLOUD_RUN_EXECUTION: "vg-cap-t-x1", VG_IMAGE_DIGEST: "sha256:1", VG_CAPTURE_DIR: dir };
  const code = await new Promise<number | null>((ok) => execFile(process.execPath, [main, "capture", "daily-20260101-1", "exec-1", "1"], { env, timeout: 60_000 }, (e) => ok(e ? (e.code as number) : 0)));
  assert.equal(code, 0);
  const manifest = JSON.parse(await readFile(join(dir, "t/out/runs/daily-20260101-1/vg-cap-t-x1/t_prod/manifest.json"), "utf8"));
  assert.equal(manifest.status, "ok");
  assert.equal(manifest.pages.length, 1);
});
