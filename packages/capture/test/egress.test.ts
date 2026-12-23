import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import { test } from "node:test";
import { tcpReachable, waitForEgress } from "../src/egress.ts";

const listen = async (host: string) => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  return { port: (server.address() as AddressInfo).port, close: () => new Promise((resolve) => server.close(resolve)) };
};

test("待ち受けているホストには届き、拒否するホストも経路は通じているとみなす", async () => {
  const s = await listen("127.0.0.1");
  assert.equal(await tcpReachable(`http://127.0.0.1:${s.port}/a?b`), true);
  await s.close();
  assert.equal(await tcpReachable(`http://127.0.0.1:${s.port}/`), true);
});

test("IPv6 のアドレスの直書きにも届く", async (t) => {
  const s = await listen("::1").catch(() => undefined);
  if (!s) return t.skip("IPv6 の無い環境");
  assert.equal(await tcpReachable(`http://[::1]:${s.port}/`), true);
  await s.close();
});

test("名前を解決できないホストには届かない", async () => {
  assert.equal(await tcpReachable("https://vg.invalid/"), false);
});

test("時間内に応答が無ければ、届かないとして終わる", async (t) => {
  // 応答しないアドレスにつながないのは、テストがネットワークの状態に左右されるため
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = await listen("127.0.0.1");
  const reached = tcpReachable(`http://127.0.0.1:${s.port}/`, 5_000);
  t.mock.timers.tick(5_000);
  assert.equal(await reached, false);
  await s.close();
});

test("つながるまで試し直し、つながったら終わる", async () => {
  const seen: string[] = [];
  const ok = await waitForEgress("https://example.com/", { timeoutMs: 5_000, intervalMs: 1 }, async (url) => seen.push(url) >= 3);
  assert.equal(ok, true);
  assert.deepEqual(seen, Array(3).fill("https://example.com/"));
});

test("上限までつながらなければ false で終わる", async () => {
  let n = 0;
  assert.equal(await waitForEgress("https://example.com/", { timeoutMs: 30, intervalMs: 5 }, async () => { n++; return false; }), false);
  assert.ok(n > 1);
});
