import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { localPlatform } from "@vg/shared/platform";
import { startFixture } from "../../capture/test/fixture/server.ts";
import { IAP_ISSUER, IAP_JWT_HEADER } from "../src/iap.ts";

const pathOf = (url: string) => fileURLToPath(new URL(url, import.meta.url));
const job = pathOf("../../capture/src/main.ts");
const app = pathOf("../src/app.ts");
const AUDIENCE = "/projects/123/locations/asia-northeast1/services/vg-web";
const skip = process.env["FIRESTORE_EMULATOR_HOST"] === undefined && process.env["CI"] === undefined ? "FIRESTORE_EMULATOR_HOST が無い（packages/shared/scripts/firestore-emulator.sh で流す）" : false;

function iapToken(): Readonly<{ token: string; keys: string }> {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const input = `${b64({ alg: "ES256", kid: "k1" })}.${b64({ iss: IAP_ISSUER, aud: AUDIENCE, iat, exp: iat + 600, sub: "accounts.google.com:1", email: "dev@example.com" })}`;
  return {
    token: `${input}.${sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`,
    keys: JSON.stringify({ k1: publicKey.export({ type: "spki", format: "pem" }).toString() }),
  };
}

test("手元のフォルダとエミュレーターだけで、準備・撮影・取り込み・集計・承認を通し、承認した基準画像を vg-web が返す", { skip, timeout: 120_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vg-local-e2e-"));
  const fx = await startFixture({ "/": (_q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end("<h1>top</h1>"); } });
  const platform = localPlatform(dir);
  const db = platform.db();
  t.after(async () => {
    await fx.close();
    await db.terminate();
    await rm(dir, { recursive: true, force: true });
  });
  // 毎回変えるのは、入口が既定のデータベースを使い、同じエミュレーターに前の回の run とロックが残るため
  const unique = randomBytes(6).toString("hex");
  const siteId = `l${unique}`;
  const runId = `ops-${siteId}-1`;
  const execId = `exec-${unique}`;
  const jobExecution = `vg-cap-${siteId}-a`;
  // 通知の設定を届かない値でそろえるのは、手元用の切り替えが壊れたときに、端末に残った本物の設定で投稿しないため
  const env = { ...process.env, VG_NOTIFY_KIND: "mattermost", VG_NOTIFY_WEBHOOK_URL: "https://hooks.invalid/x", VG_MATTERMOST_URL: "https://mattermost.invalid", VG_MATTERMOST_CHANNEL_ID: "c", VG_MATTERMOST_TOKEN: "t", VG_PLATFORM: "local", VG_LOCAL_DIR: dir, VG_IMAGE_DIGEST: "sha256:1" };
  const run = (args: readonly string[], over: Readonly<Record<string, string>> = {}) =>
    new Promise<string>((resolve, reject) => execFile(process.execPath, [job, ...args], { env: { ...env, ...over }, timeout: 60_000 }, (e, stdout, stderr) => (e === null ? resolve(stdout) : reject(new Error(`${args[0]}: ${stdout}${stderr}`)))));

  const site = { id: siteId, name: siteId, kind: "app", dataClass: "public", environments: { prod: { baseUrl: fx.baseUrl } }, pages: { include: ["/"] }, viewports: ["desktop"] };
  const stores = platform.blobs();
  await stores.config.write("sites/g-1.json", Buffer.from(JSON.stringify({ sites: [site], mattermostUsers: {} })), "application/json");
  await stores.config.write("sites/active", Buffer.from("g-1\n"), "text/plain");

  await run(["prepare", "daily", runId, siteId, "prod", execId, "ops:dev@example.com", "_", "_", "false"]);
  const runRef = db.collection("runs").doc(runId);
  const generation: unknown = (await runRef.get()).get(`configGenerations.${siteId}`);
  assert.ok(typeof generation === "string");
  await run(["capture", runId, execId, generation], { VG_SITE_ID: siteId, VG_JOB_EXECUTION: jobExecution });
  // 実行名と取り込むシャードの一覧は、本番では Workflows が書く
  await runRef.update({ [`jobExecutions.${siteId}`]: jobExecution, ingestShards: [`${siteId}_prod`], ingestExecution: "ingest-1" });
  await run(["ingest", runId, execId], { VG_TASK_INDEX: "0", VG_JOB_EXECUTION: "ingest-1" });
  assert.match(await run(["finalize", runId, execId]), /"post":"summary".*"event":"notify_local"/);

  const results = await runRef.collection("results").get();
  assert.deepEqual(results.docs.map((d) => d.get("status")), ["new"]);
  const resultId = results.docs[0]?.id ?? "";
  assert.deepEqual((await db.collection("runSummaries").doc(runId).get()).get("needsDecision.visual"), [resultId]);
  const { token, keys } = iapToken();
  const web = spawn(process.execPath, [app], { env: { ...env, PORT: "0", VG_IAP_AUDIENCE: AUDIENCE, VG_IAP_PUBLIC_KEYS: keys, K_SERVICE: undefined }, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => web.kill());
  const [line] = await once(web.stdout, "data");
  const port = /listening on (\d+)/.exec(String(line))?.[1];
  assert.ok(port, String(line));
  const get = (path: string): Promise<Response> => fetch(`http://127.0.0.1:${port}${path}`, { headers: { [IAP_JWT_HEADER]: token } });
  const approved: Response = await fetch(`http://127.0.0.1:${port}/runs/${runId}/decisions/batch`, {
    method: "POST",
    headers: { [IAP_JWT_HEADER]: token, "content-type": "application/json", origin: `https://127.0.0.1:${port}` },
    body: JSON.stringify({ items: [{ resultId, expectedLatest: null }] }),
  });
  assert.equal(approved.status, 200);
  assert.equal((await approved.json() as { recorded: number }).recorded, 1);
  const baseline = await db.collection("baselines").doc(resultId).get();
  assert.equal(baseline.get("version"), 1);
  const object = String(baseline.get("object"));
  const image = await get(`/files/baselines/${object}`);
  assert.equal(image.status, 200);
  const shot = String(results.docs[0]?.get("images.shot"));
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from(await (await get(`/files/artifacts/${shot}`)).arrayBuffer()));
  assert.equal((await get(`/files/baselines/${object.replace("v1", "v9")}`)).status, 404);
  assert.equal((await get(`/runs/${runId}`)).status, 200);
});
