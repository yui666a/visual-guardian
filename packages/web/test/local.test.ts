import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { localPlatform } from "@vg/shared/platform";
import { startFixture } from "../../capture/test/fixture/server.ts";
import { IAP_JWT_HEADER } from "../src/iap.ts";

const pathOf = (url: string) => fileURLToPath(new URL(url, import.meta.url));
const job = pathOf("../../capture/src/main.ts");
const app = pathOf("../local/main.ts");
const skip = process.env["FIRESTORE_EMULATOR_HOST"] === undefined && process.env["CI"] === undefined ? "FIRESTORE_EMULATOR_HOST が無い（packages/shared/scripts/firestore-emulator.sh で流す）" : false;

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
  const web = spawn(process.execPath, [app], { env: { ...env, PORT: "0" }, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => web.kill());
  let output = "";
  web.stdout.on("data", (chunk) => (output += String(chunk)));
  const [line] = await once(web.stdout, "data");
  const port = /listening on (\d+)/.exec(String(line))?.[1];
  assert.ok(port, String(line));
  const get = (path: string): Promise<Response> => fetch(`http://127.0.0.1:${port}${path}`);
  const approved: Response = await fetch(`http://127.0.0.1:${port}/runs/${runId}/decisions/batch`, {
    method: "POST",
    // IAP のヘッダーを付けても、利用者は変わらない
    headers: { [IAP_JWT_HEADER]: "x", "content-type": "application/json", origin: `http://127.0.0.1:${port}` },
    body: JSON.stringify({ items: [{ resultId, expectedLatest: null }] }),
  });
  assert.equal(approved.status, 200);
  assert.equal((await approved.json() as { recorded: number }).recorded, 1);
  const approvals = await db.collection("approvals").where("runId", "==", runId).get();
  assert.deepEqual(approvals.docs.map((d) => [d.get("userSub"), d.get("userEmail")]), [["local:dev@example.com", "dev@example.com"]]);
  const baseline = await db.collection("baselines").doc(resultId).get();
  assert.equal(baseline.get("version"), 1);
  const object = String(baseline.get("object"));
  const image = await get(`/files/baselines/${object}`);
  assert.equal(image.status, 200);
  const shot = String(results.docs[0]?.get("images.shot"));
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from(await (await get(`/files/artifacts/${shot}`)).arrayBuffer()));
  assert.equal((await get(`/files/baselines/${object.replace("v1", "v9")}`)).status, 404);
  assert.equal((await get(`/runs/${runId}`)).status, 200);

  // 画面からの投稿も、本物の通知先でなくログに出る
  const recorded: Response = await fetch(`http://127.0.0.1:${port}/sites/${siteId}/deployments`, {
    method: "POST",
    redirect: "manual",
    headers: { origin: `http://127.0.0.1:${port}` },
    body: new URLSearchParams({ key: `ui-${randomUUID()}`, sha: "a".repeat(40), expectedDeploymentId: "" }),
  });
  assert.match(recorded.headers.get("location") ?? "", /done=recorded_initial$/);
  // 応答とログは別の経路で届くので、応答の後にログが遅れて着くことがある
  while (!/"event":"notify_local"/.test(output)) await once(web.stdout, "data", { signal: AbortSignal.timeout(10_000) });
  assert.match(output, /"post":"deploy_recorded".*"to":"dev@example\.com".*"event":"notify_local"/);
});
