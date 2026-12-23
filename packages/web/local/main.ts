/**
 * 手元用の画面の入口。ログインが無く、決まった 1 人の利用者で開く。
 * 本番のイメージに COPY されないよう src の外に置く。src から import しない（test/local-entry.test.ts で固定）
 */
import { Result } from "@praha/byethrow";
import { loadPlatformConfig } from "@vg/shared/platform";
import { fail, listen, openApp, portFromEnv } from "../src/app.ts";
import type { IapUser } from "../src/iap.ts";

const EMAIL = "dev@example.com";
/** 監査ログに混ざっても IAP の利用者（accounts.google.com:）と見分けられる値にする */
const USER: IapUser = { sub: `local:${EMAIL}`, email: EMAIL };

/** ログインが無いので、外のページが DNS の付け替えで手元の画面を操作するのを Host で止める（Origin と Host は一致するので、Origin の検査では止まらない） */
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/;

/**
 * 既定の 127.0.0.1 のほかに選べるのは、コンテナの中で動かすときの 0.0.0.0 だけ（ポートの公開は、コンテナの外向きのアドレスに届く）。
 * コンテナの中かどうかを見分けて拒まないのは、見分け方が基盤ごとに違い、当てにならないため。LAN に出さない守りは、ホストの側の公開を 127.0.0.1 に限ること（compose.yaml）
 */
const BINDS = ["127.0.0.1", "0.0.0.0"];
const hostname = process.env["VG_LOCAL_BIND"] ?? "127.0.0.1";
if (!BINDS.includes(hostname)) fail(`VG_LOCAL_BIND に使えるのは ${BINDS.join(" と ")} です: ${hostname}`);

const port = portFromEnv(process.env);
const config = loadPlatformConfig(process.env);
if (Result.isFailure(config)) fail(config.error);
else if (config.value.kind !== "local") fail("手元用の画面は VG_PLATFORM=local のときだけ動きます（ログインの無い画面を本物の Firestore につながないため）");
else {
  const { app, db } = await openApp(config.value, { verify: async () => Result.succeed(USER), scheme: "http" });
  const onlyLocal = (req: Request) => (LOCAL_HOST.test(req.headers.get("host") ?? "") ? app.fetch(req) : new Response("localhost か 127.0.0.1 で開いてください", { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } }));
  if (hostname !== "127.0.0.1") console.error("警告: ログインの無い画面を、全てのアドレスで待ち受けています。コンテナの中だけで使い、コンテナの外にはホストの 127.0.0.1 にだけ公開してください");
  listen(onlyLocal, { port, hostname }, db);
}
