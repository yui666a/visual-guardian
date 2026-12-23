import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const ATTEMPT_MS = 5_000;
const WAIT = { timeoutMs: 120_000, intervalMs: 1_000 };

/** url のホストへ TCP で 1 回つなぐ。拒否も true にするのは、相手まで届いていて、経路の遅れではないため */
export function tcpReachable(url: string, timeoutMs = ATTEMPT_MS): Promise<boolean> {
  const { protocol, hostname, port } = new URL(url);
  return new Promise((resolve) => {
    const socket = connect({ host: hostname.replace(/^\[|\]$/g, ""), port: Number(port) || (protocol === "https:" ? 443 : 80) });
    const timer = setTimeout(() => done(false), timeoutMs);
    const done = (reached: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(reached);
    };
    socket.once("connect", () => done(true));
    // once にしないのは、destroy の後に遅れて届く error を受ける相手がいないと、プロセスごと落ちるため
    socket.on("error", (e: NodeJS.ErrnoException) => done((e instanceof AggregateError ? e.errors : [e]).some((x: NodeJS.ErrnoException) => x.code === "ECONNREFUSED")));
  });
}

/**
 * Direct VPC egress の起動の直後の遅れ（1 分以上になることがある。spec 7 章）が終わるまで、url のホストへつながるのを待つ。
 * つながらないまま上限に達したら false。HTTP の要求で確かめないのは、Basic 認証や版の確認より前に、サイトへ余分な要求を送らないため
 */
export async function waitForEgress(url: string, wait: Readonly<{ timeoutMs: number; intervalMs: number }> = WAIT, attempt: (url: string) => Promise<boolean> = tcpReachable): Promise<boolean> {
  const until = Date.now() + wait.timeoutMs;
  for (;;) {
    if (await attempt(url)) return true;
    if (Date.now() >= until) return false;
    await sleep(wait.intervalMs);
  }
}
