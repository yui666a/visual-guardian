import { existsSync } from "node:fs";
import { Result } from "@praha/byethrow";

/** Docker と Podman が、コンテナの中に置くファイル */
const CONTAINER_MARKS = ["/.dockerenv", "/run/.containerenv"];
export const inContainer = (exists: (path: string) => boolean = existsSync): boolean => CONTAINER_MARKS.some(exists);

const LOOPBACK = "127.0.0.1";
const ALL = "0.0.0.0";

export type LocalBind = Readonly<{ hostname: string; warning?: string }>;

/**
 * 手元用の画面が待ち受けるアドレス（VG_LOCAL_BIND）。既定の 127.0.0.1 のほかに選べるのは、コンテナの中の 0.0.0.0 だけ（ポートの公開は、コンテナの外向きのアドレスに届く）。
 * コンテナの外で 0.0.0.0 を拒むのは、ログインの無い画面を LAN に出さないため。コンテナの中では、ホストの側の公開を 127.0.0.1 に限って守る（compose.yaml）。
 * 目印の無い基盤のコンテナでは 0.0.0.0 を使えない。目印は、ネットワークがホストと分かれていることまでは示さないので、ホストのネットワークを共有するコンテナでは 0.0.0.0 を使わない（docs/development.md）。目印を環境変数で差し替えられるようにしないのは、ホストでもその変数 1 つで守りを外せるため
 */
export function localBind(value: string | undefined, container: boolean): Result.Result<LocalBind, string> {
  const hostname = value ?? LOOPBACK;
  if (hostname === LOOPBACK) return Result.succeed({ hostname });
  if (hostname !== ALL) return Result.fail(`VG_LOCAL_BIND に使えるのは ${LOOPBACK} と ${ALL} です: ${hostname}`);
  if (!container) return Result.fail(`VG_LOCAL_BIND=${ALL} は、コンテナの中で動かすときだけ使えます（ログインの無い画面を、この端末の外から届くアドレスで待ち受けないため）`);
  return Result.succeed({ hostname, warning: "警告: ログインの無い画面を、全てのアドレスで待ち受けています。コンテナの外には、ホストの 127.0.0.1 にだけ公開してください" });
}
