import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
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

// 通知の設定を届かない値でそろえるのは、手元用の切り替えが壊れたときに、端末に残った本物の設定で投稿しないため
const UNREACHABLE_NOTIFY = { VG_NOTIFY_KIND: "mattermost", VG_NOTIFY_WEBHOOK_URL: "https://hooks.invalid/x", VG_MATTERMOST_URL: "https://mattermost.invalid", VG_MATTERMOST_CHANNEL_ID: "c", VG_MATTERMOST_TOKEN: "t" };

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
  const jobExecution = "vg-cap-s01-a";
  const env = { ...process.env, ...UNREACHABLE_NOTIFY, VG_PLATFORM: "local", VG_LOCAL_DIR: dir, VG_IMAGE_DIGEST: "sha256:1" };
  const run = (args: readonly string[], over: Readonly<Record<string, string>> = {}) =>
    new Promise<string>((resolve, reject) => execFile(process.execPath, [job, ...args], { env: { ...env, ...over }, timeout: 60_000 }, (e, stdout, stderr) => (e === null ? resolve(stdout) : reject(new Error(`${args[0]}: ${stdout}${stderr}`)))));

  const site = { id: siteId, slot: "s01", name: siteId, kind: "app", dataClass: "public", environments: { prod: { baseUrl: fx.baseUrl } }, pages: { include: ["/"] }, viewports: ["desktop"] };
  const stores = platform.blobs();
  await stores.config.write("sites/g-1.json", Buffer.from(JSON.stringify({ sources: [site], sites: [site], mattermostUsers: {} })), "application/json");
  await stores.config.write("sites/active", Buffer.from("g-1\n"), "text/plain");

  await run(["prepare", "daily", runId, siteId, "prod", execId, "ops:dev@example.com", "_", "_", "false"]);
  const runRef = db.collection("runs").doc(runId);
  const generation: unknown = (await runRef.get()).get(`configGenerations.${siteId}`);
  assert.ok(typeof generation === "string");
  await run(["capture", runId, execId, generation], { VG_SLOT: "s01", VG_JOB_EXECUTION: jobExecution });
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

test("手元の画面の「チェックを始める」は実行役を起動し、返した実行 ID の run が集計まで進む", { skip, timeout: 180_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vg-local-launch-"));
  const fx = await startFixture({ "/": (_q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end("<h1>top</h1>"); } });
  const platform = localPlatform(dir);
  const db = platform.db();
  const siteId = `u${randomBytes(6).toString("hex")}`;
  const site = { id: siteId, slot: "s01", name: siteId, kind: "app", dataClass: "public", environments: { prod: { baseUrl: fx.baseUrl } }, pages: { include: ["/"] }, viewports: ["desktop"] };
  const stores = platform.blobs();
  await stores.config.write("sites/g-1.json", Buffer.from(JSON.stringify({ sources: [site], sites: [site], mattermostUsers: {} })), "application/json");
  await stores.config.write("sites/active", Buffer.from("g-1\n"), "text/plain");

  const { VG_LOCAL_EXEC_SUFFIX: _s, ...rest } = process.env;
  // detached にするのは、失敗したときに、画面が起動した実行役と撮影の子までプロセスグループごと止めるため（Chromium は別のグループで、撮影の子が終われば終わる）
  const web = spawn(process.execPath, [app], { env: { ...rest, ...UNREACHABLE_NOTIFY, VG_PLATFORM: "local", VG_LOCAL_DIR: dir, PORT: "0" }, stdio: ["ignore", "pipe", "inherit"], detached: true });
  const { pid } = web;
  assert.ok(pid !== undefined, "画面を起動できない");
  const group = (signal: NodeJS.Signals) => { try { process.kill(-pid, signal); } catch { /* 既に全て終わっている */ } };
  // 別のプロセスグループには端末の Ctrl-C が届かないので、打ち切られたときも画面と実行役を残さない
  const abort = () => { group("SIGKILL"); process.exit(1); };
  process.once("SIGINT", abort).once("SIGTERM", abort);
  t.after(async () => {
    process.off("SIGINT", abort).off("SIGTERM", abort);
    group("SIGTERM");
    if (web.exitCode === null) await once(web, "exit", { signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
    group("SIGKILL");
    await fx.close();
    await db.terminate();
    await rm(dir, { recursive: true, force: true });
  });
  // 読み続けるのは、実行役のログも同じパイプに出て、詰まると実行役が止まるため
  let output = "";
  web.stdout.on("data", (chunk) => (output += String(chunk)));
  while (!/listening on \d+/.test(output)) await once(web.stdout, "data", { signal: AbortSignal.timeout(10_000) });
  const origin = `http://127.0.0.1:${/listening on (\d+)/.exec(output)?.[1]}`;

  const started = await fetch(`${origin}/sites/${siteId}/update`, { method: "POST", redirect: "manual", headers: { origin }, body: new URLSearchParams({ kind: "update-before", env: "prod", key: `ui-${randomUUID()}` }) });
  assert.equal(started.status, 303, await started.text());
  const [, runId, execId] = /^\/runs\/([^?]+)\?exec=(.+)$/.exec(started.headers.get("location") ?? "") ?? [];
  assert.ok(runId !== undefined && execId !== undefined, String(started.headers.get("location")));
  assert.match(execId, /^local-\d+-[0-9a-f]{12}$/);

  // 画面が返した ID と、実行役が自分で名乗る ID が同じでなければ、準備の結果がこの ID に書かれない
  const outcome = db.collection("prepareOutcomes").doc(execId);
  const summary = db.collection("runSummaries").doc(runId);
  const until = Date.now() + 150_000;
  while (!(await summary.get()).exists) {
    assert.ok(Date.now() < until, `集計まで進まない: ${output.slice(-2000)}`);
    await sleep(500);
  }
  assert.equal((await outcome.get()).get("runId"), runId);
  const run = await db.collection("runs").doc(runId).get();
  assert.deepEqual([run.get("workflowExecution"), run.get("kind"), run.get("triggeredBy")], [execId, "update-before", "dev@example.com"]);
  assert.notEqual(run.get("state"), "active");
  assert.deepEqual((await db.collection("runs").doc(runId).collection("results").get()).docs.map((d) => d.get("status")), ["captured"]);
  assert.equal((await fetch(`${origin}/runs/${runId}?exec=${execId}`)).status, 200);
});
