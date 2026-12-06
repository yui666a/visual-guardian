import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { SiteInput } from "@vg/shared/config";

const script = fileURLToPath(new URL("../../src/poc/check-config.ts", import.meta.url));
const site = { id: "corp1", name: "会社 HP", kind: "wordpress", dataClass: "public", environments: { prod: { baseUrl: "https://www.example.co.jp" } }, pages: { sitemap: "/wp-sitemap.xml" } } as const satisfies SiteInput;
const valid = JSON.stringify(site);
const invalid = JSON.stringify({ ...site, id: "corp00", environments: { prod: { baseUrl: "https://www.example.co.jp/sub/" } } } as const satisfies SiteInput);

async function checkConfig(t: TestContext, files?: Record<string, string>, broken: string[] = []) {
  const cwd = await mkdtemp(join(tmpdir(), "vg-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  if (files) {
    const dir = join(cwd, "config/sites");
    await mkdir(dir, { recursive: true });
    for (const [name, body] of Object.entries(files)) await writeFile(join(dir, name), body);
    // 無いファイルを指すリンクは、読もうとすると ENOENT の例外になる
    for (const name of broken) await symlink("/nonexistent-vg/site.yaml", join(dir, name));
  }
  return spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
}

// 終了コードだけを見ないのは、例外で落ちても 1 になるため
test("設定の置き場所を読めなければ終了コード 1", async (t) => {
  const r = await checkConfig(t);
  assert.match(r.stderr, /config\/sites を読めません/);
  assert.equal(r.status, 1);
});

test("*.yaml が 1 つも無ければ（.yml は数えない）終了コード 1", async (t) => {
  const r = await checkConfig(t, { "corp1.yml": valid });
  assert.match(r.stderr, /config\/sites にサイト設定（\*\.yaml）がありません/);
  assert.equal(r.status, 1);
});

test("全ての設定が正しければ終了コード 0", async (t) => {
  const r = await checkConfig(t, { "corp1.yaml": valid });
  assert.match(r.stdout, /^ok   config[\\/]sites[\\/]corp1\.yaml$/m);
  assert.equal(r.status, 0);
});

test("誤りのある設定を全て挙げ、正しい設定も検証したうえで終了コード 1", async (t) => {
  // 誤りと正しい設定をどちらも 1 つにしないのは、それが最後に読まれると、そこで検証をやめる壊れ方に気づけないため。
  // 正しい設定を最後の名前にしないと、終了コードが最後の 1 件だけで決まる壊れ方に気づけない
  const r = await checkConfig(t, { "corp0.yaml": valid, "corp00.yaml": invalid, "corp1.yaml": valid, "corp2.yaml": JSON.stringify({ ...site, id: "corp2" } as const satisfies SiteInput) });
  assert.match(r.stderr, /^NG   config[\\/]sites[\\/]corp0\.yaml\ncorp0\.yaml の id が corp1 になっています$/m);
  assert.match(r.stderr, /^NG   config[\\/]sites[\\/]corp00\.yaml\n[\s\S]*http\(s\) の origin/m);
  assert.match(r.stdout, /^ok   config[\\/]sites[\\/]corp1\.yaml$/m);
  assert.match(r.stdout, /^ok   config[\\/]sites[\\/]corp2\.yaml$/m);
  assert.equal(r.status, 1);
});

test("読めない設定があっても、残りの設定を検証したうえで終了コード 1", async (t) => {
  const r = await checkConfig(t, { "corp1.yaml": valid, "corp2.yaml": JSON.stringify({ ...site, id: "corp2" } as const satisfies SiteInput) }, ["corp0.yaml", "corp00.yaml"]);
  // 読めない設定を 1 つにしないのは、それが最後に読まれると、そこで検証をやめる壊れ方に気づけないため
  for (const id of ["corp0", "corp00"]) assert.match(r.stderr, new RegExp(`^NG   config[\\\\/]sites[\\\\/]${id}\\.yaml\\nENOENT`, "m"));
  assert.match(r.stdout, /^ok   config[\\/]sites[\\/]corp1\.yaml$/m);
  assert.match(r.stdout, /^ok   config[\\/]sites[\\/]corp2\.yaml$/m);
  assert.equal(r.status, 1);
});
