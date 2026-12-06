import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("../src/app.ts", import.meta.url));

test("--self-check は @vg/shared の定数を読み、ok を出して 0 で終わる", () => {
  const r = spawnSync(process.execPath, [app, "--self-check"], { encoding: "utf8" });
  assert.equal(r.stdout, "ok desktop,mobile,tablet\n");
  assert.equal(r.status, 0);
});

test("SIGTERM を受けたら、待ち受けを閉じて 0 で終わる", async () => {
  const child = spawn(process.execPath, [app], { env: { ...process.env, PORT: "0" } });
  await once(child.stdout, "data");
  child.kill("SIGTERM");
  const [code] = await once(child, "exit");
  assert.equal(code, 0);
});

test("引数なしでは PORT で待ち受け、どのパスにも 200 を返す", async (t) => {
  const child = spawn(process.execPath, [app], { env: { ...process.env, PORT: "0" } });
  t.after(() => child.kill());
  const [line] = await once(child.stdout, "data");
  const port = /listening on (\d+)/.exec(String(line))?.[1];
  assert.ok(port, String(line));
  for (const path of ["/", "/any/path"]) {
    const res: Response = await fetch(`http://127.0.0.1:${port}${path}`);
    assert.equal(res.status, 200, path);
    assert.equal(await res.text(), "ok", path);
  }
});

test("PORT が 0〜65535 の整数でなければ、待ち受けずに理由を出して 1 で終わる", () => {
  for (const port of ["", "abc", "70000", "8080.5"]) {
    const r = spawnSync(process.execPath, [app], { encoding: "utf8", env: { ...process.env, PORT: port }, timeout: 10_000 });
    assert.match(r.stderr, /^PORT は 0〜65535 の整数で指定してください/, port);
    assert.equal(r.status, 1, port);
  }
});
