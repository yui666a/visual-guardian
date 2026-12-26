/**
 * 手元用の画面の入口。ログインが無く、決まった 1 人の利用者で開く。
 * 本番のイメージに COPY されないよう src の外に置く。src から import しない（test/local-entry.test.ts で固定）
 */
import { Result } from "@praha/byethrow";
import { loadPlatformConfig } from "@vg/shared/platform";
import { fail, listen, openApp, portFromEnv } from "../src/app.ts";
import type { WebUser } from "../src/auth.ts";
import { inContainer, localBind } from "./bind.ts";

const EMAIL = "dev@example.com";
/** 監査ログに混ざっても IAP の利用者（accounts.google.com:）と見分けられる値にする */
const USER: WebUser = { sub: `local:${EMAIL}`, email: EMAIL };

/** ログインが無いので、外のページが DNS の付け替えで手元の画面を操作するのを Host で止める（Origin と Host は一致するので、Origin の検査では止まらない） */
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/;

const port = portFromEnv(process.env);
const bind = localBind(process.env["VG_LOCAL_BIND"], inContainer());
const config = loadPlatformConfig(process.env);
if (Result.isFailure(bind)) fail(bind.error);
else if (Result.isFailure(config)) fail(config.error);
else if (config.value.kind !== "local") fail("手元用の画面は VG_PLATFORM=local のときだけ動きます（ログインの無い画面を本物の Firestore につながないため）");
else {
  const { app, db } = await openApp(config.value, { verify: async () => Result.succeed(USER), scheme: "http" });
  const onlyLocal = (req: Request) => (LOCAL_HOST.test(req.headers.get("host") ?? "") ? app.fetch(req) : new Response("localhost か 127.0.0.1 で開いてください", { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } }));
  if (bind.value.warning !== undefined) console.error(bind.value.warning);
  listen(onlyLocal, { port, hostname: bind.value.hostname }, db);
}
