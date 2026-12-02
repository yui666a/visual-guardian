import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../src/check-config.ts", import.meta.url));
const valid = JSON.stringify({ id: "corp1", name: "会社 HP", baseUrl: "https://www.example.co.jp", pages: { sitemap: "/wp-sitemap.xml" } });

async function checkConfig(t: TestContext, files?: Record<string, string>) {
  const cwd = await mkdtemp(join(tmpdir(), "vg-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  if (files) {
    const dir = join(cwd, "config/sites");
    await mkdir(dir, { recursive: true });
    for (const [name, body] of Object.entries(files)) await writeFile(join(dir, name), body);
  }
  return spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
}

// 終了コードだけを見ないのは、例外で落ちても 1 になるため
test("設定の置き場所を読めなければ終了コード 1", async (t) => {
  const r = await checkConfig(t);
  assert.match(r.stderr, /config\/sites を読めません/);
  assert.equal(r.status, 1);
});

test("*.yaml が 1 つも無ければ終了コード 1", async (t) => {
  const r = await checkConfig(t, { "corp1.yml": valid });
  assert.match(r.stderr, /config\/sites にサイト設定（\*\.yaml）がありません/);
  assert.equal(r.status, 1);
});

test("全ての設定が正しければ終了コード 0", async (t) => {
  const r = await checkConfig(t, { "corp1.yaml": valid });
  assert.match(r.stdout, /^ok   config\/sites\/corp1\.yaml$/m);
  assert.equal(r.status, 0);
});
