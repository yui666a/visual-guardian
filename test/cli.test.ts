import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

for (const args of [["run", "--site", "../x"], ["adopt", "--site", "../x", "--run", "r"]]) {
  test(`不正なサイト id の ${args[0]} は、何も書かず、やり直しを案内せずに終了コード 1`, async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "vg-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const r = spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8", timeout: 30_000 });
    assert.match(r.stderr, /^止まりました: サイト id が不正です: \.\.\/x$/m);
    assert.doesNotMatch(r.stderr, /もう一度/);
    // ブラウザの起動を直接見ないのは、run が起動より前に data/ を作るので、何も書いていなければ起動もしていないため
    assert.deepEqual(await readdir(cwd), []);
    assert.equal(r.status, 1);
  });
}
