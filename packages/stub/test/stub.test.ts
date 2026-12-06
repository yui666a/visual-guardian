import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const stub = fileURLToPath(new URL("../stub.js", import.meta.url));
const { PORT: _port, ...envWithoutPort } = process.env;
const job = (...args: string[]) => spawnSync(process.execPath, [stub, ...args], { encoding: "utf8", env: envWithoutPort, timeout: 10_000 });

test("PORT が無ければ（Cloud Run Jobs）、引数にかかわらず ok を出して 0 で終わる", () => {
  for (const args of [[], ["prepare", "daily", "daily-20261207-1"], ["--self-check"]]) {
    const r = job(...args);
    assert.equal(r.stdout, "ok\n", JSON.stringify(args));
    assert.equal(r.status, 0, JSON.stringify(args));
  }
});

test("PORT が空なら、待ち受けずに Job として ok を出して 0 で終わる", () => {
  const r = spawnSync(process.execPath, [stub], { encoding: "utf8", env: { ...envWithoutPort, PORT: "" }, timeout: 10_000 });
  assert.equal(r.stdout, "ok\n");
  assert.equal(r.status, 0);
});

test("--sleep=<秒> があれば、その秒数だけ待ってから ok を出す", () => {
  const started = Date.now();
  const r = job("capture", "--sleep=1");
  assert.ok(Date.now() - started >= 1000);
  assert.equal(r.stdout, "ok\n");
  assert.equal(r.status, 0);
});

test("--sleep の値が 0〜3600 の整数でなければ、理由を出して 2 で終わる", () => {
  for (const v of ["3601", "-1", "1.5", "x", ""]) {
    const r = job(`--sleep=${v}`);
    assert.match(r.stderr, /^--sleep は 0〜3600 の整数で指定してください/, v);
    assert.equal(r.status, 2, v);
  }
});

test("PORT が 0〜65535 の整数でなければ、理由を出して 2 で終わる", () => {
  for (const port of ["abc", "70000", "-1"]) {
    const r = spawnSync(process.execPath, [stub], { encoding: "utf8", env: { ...envWithoutPort, PORT: port }, timeout: 10_000 });
    assert.match(r.stderr, /^PORT は 0〜65535 の整数で指定してください/, port);
    assert.equal(r.status, 2, port);
  }
});

test("PORT があれば（Cloud Run の service）待ち受けて 200 を返し、SIGTERM で終わる", async () => {
  const child = spawn(process.execPath, [stub], { env: { ...process.env, PORT: "0" } });
  try {
    const [line] = await once(child.stdout, "data");
    const port = /listening on (\d+)/.exec(String(line))?.[1];
    assert.ok(port, String(line));
    const res: Response = await fetch(`http://127.0.0.1:${port}/x`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "ok");
  } finally {
    child.kill("SIGTERM");
  }
  const [code] = await once(child, "exit");
  assert.equal(code, 0);
});
