import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { DocumentReference, type Firestore } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { parseSite } from "@vg/shared/config";
import { plainText } from "@vg/shared/mattermost";
import { localPlatform } from "@vg/shared/platform";
import type { CaptureRunInput, RunInput } from "@vg/shared/run-input";
import { emulatorTest } from "../../shared/test/emulator.ts";
import { fakeCapture, seedLock, seedRun } from "../../shared/test/store-fakes.ts";
import { finishedJobs, launchMain, localExecutionState, newExecId, runInput, type LocalDeps } from "../src/local-run.ts";
import { runMode, type ModeArgs, type ModeContext } from "../src/main.ts";
import { ID } from "../src/shoot.ts";
import { startFixture } from "./fixture/server.ts";

// ---- 流れ（vg-ops は本物の runMode、撮影と取り込みの子プロセスは偽物） ----

const EXEC = `local-${process.pid}-abc`;
const SLOTS: Readonly<Record<string, string>> = { a: "s01", b: "s02", c: "s03" };
const siteOfSlot = (slot: string | undefined): string | undefined => Object.keys(SLOTS).find((id) => SLOTS[id] === slot);
const site = (id: string) => Result.unwrap(parseSite({ id, slot: SLOTS[id] ?? "s09", name: id, kind: "wordpress", dataClass: "public", environments: { prod: { baseUrl: `https://${id}.example.com` } } }));
const RUN = "ops-all-1";
const daily: CaptureRunInput = { kind: "daily", runId: RUN, env: "prod", triggeredBy: "ops:dev@example.com" };

type Launch = Readonly<{ args: readonly string[]; env: Readonly<Record<string, string>> }>;
type World = Readonly<{ deps: LocalDeps; modes: string[]; launches: Launch[]; logs: { event: string; fields: Readonly<Record<string, unknown>> }[] }>;

/** onOps は、本物のモードを動かす run を受けて、終了コードを返す。onLaunch の例外は、子を起動できなかったこと */
function world(db: Firestore, o: Readonly<{ sites?: readonly string[]; execId?: string; onOps?: (args: ModeArgs, run: () => Promise<number>) => Promise<number>; onLaunch?: (l: Launch) => Promise<void> }> = {}): World {
  const modes: string[] = [];
  const launches: Launch[] = [];
  const logs: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  const log = (event: string, fields: Readonly<Record<string, unknown>>) => void logs.push({ event, fields });
  const ctx: ModeContext = {
    db, log, jobs: finishedJobs, capture: fakeCapture(), now: () => new Date(), sleep: async () => {},
    workflows: { executionState: async (id) => localExecutionState(o.execId ?? EXEC, id) },
    loadBundle: async () => ({ sites: (o.sites ?? ["a", "b"]).map(site), mattermostUsers: {}, activated: {} }),
    // 端末に残った通知の設定で本物に投稿しないよう、環境変数から組み立てない
    notifier: { escape: plainText, postChannel: async () => {}, postTo: async () => {} },
    artifacts: { read: async () => ({ kind: "not_found" }) }, webOrigin: undefined, imageDigest: "local",
  };
  const deps: LocalDeps = {
    db, log,
    ops: async (args) => {
      modes.push(args.mode);
      const run = () => runMode(ctx, args);
      return o.onOps === undefined ? run() : o.onOps(args, run);
    },
    launch: async (args, env) => {
      launches.push({ args, env });
      await o.onLaunch?.({ args, env });
    },
  };
  return { deps, modes, launches, logs };
}
const doc = async (db: Firestore, path: string) => (await db.doc(path).get()).data();
const eventsOf = (w: World) => w.logs.map((l) => l.event);
const doneOf = (w: World) => w.logs.find((l) => l.event === "local_run_done")?.fields;
const launched = (w: World, mode: string) => w.launches.filter((l) => l.args[0] === mode);

emulatorTest("準備 → サイトごとの撮影 → シャードごとの取り込み → dedupe → 集計の順に 1 つずつ動かし、実行名と取り込む一覧を記録する", async (db) => {
  const order: string[] = [];
  const w = world(db, { onOps: async (a, run) => (order.push(a.mode), run()), onLaunch: async (l) => {
    order.push(`${l.args[0]}:${siteOfSlot(l.env["VG_SLOT"]) ?? l.env["VG_TASK_INDEX"]}`);
    // 子が動く時点で、実行名は記録済み（取り込みの子は、記録が無いと 2 分待つ）
    const run = await doc(db, `runs/${RUN}`);
    assert.equal(l.args[0] === "capture" ? run?.["jobExecutions"]?.[siteOfSlot(l.env["VG_SLOT"]) ?? ""] : run?.["ingestExecution"], l.env["VG_JOB_EXECUTION"]);
  } });
  assert.equal(await runInput(w.deps, daily, EXEC), 0);
  assert.deepEqual(order, ["prepare", "capture:a", "capture:b", "ingest:0", "ingest:1", "cleanup", "finalize"]);
  const run = await doc(db, `runs/${RUN}`);
  assert.deepEqual(run?.["ingestShards"], ["a_prod", "b_prod"]);
  assert.deepEqual(launched(w, "capture").map((l) => l.args), ["a", "b"].map((s) => ["capture", RUN, EXEC, run?.["configGenerations"]?.[s]]));
  assert.deepEqual(doneOf(w), { runId: RUN, outcome: "created", state: "notified" });
  for (const s of ["a_prod", "b_prod"]) assert.equal(await doc(db, `locks/${s}`), undefined);
});

for (const mode of ["prepare", "finalize"] as const) {
  emulatorTest(`${mode} が失敗で終われば、unlock で run を片付けてロックを外し、1 で終わる`, async (db) => {
    const w = world(db, { onOps: async (a, run) => {
      if (a.mode !== mode) return run();
      if (mode === "prepare") {
        await seedRun(db, RUN, { siteIds: ["a"], shards: ["a_prod"], workflowExecution: EXEC });
        await seedLock(db, "a_prod", RUN, EXEC);
      }
      return 1;
    } });
    assert.equal(await runInput(w.deps, daily, EXEC), 1);
    assert.equal(w.modes.at(-1), "unlock");
    assert.equal((await doc(db, `runs/${RUN}`))?.["state"], "failed");
    assert.equal(await doc(db, "locks/a_prod"), undefined);
    assert.ok(eventsOf(w).includes("workflow_error"));
    assert.equal(doneOf(w)?.["outcome"], "error");
  });
}

emulatorTest("prepare の後の読み取りが例外になっても、unlock で片付ける", async (db) => {
  const w = world(db, { onOps: async (a, run) => {
    const code = await run();
    if (a.mode === "prepare") await db.doc(`prepareOutcomes/${EXEC}`).set({ outcome: "知らない値" });
    return code;
  } });
  assert.equal(await runInput(w.deps, daily, EXEC), 1);
  assert.equal((await doc(db, `runs/${RUN}`))?.["state"], "failed");
  assert.equal(await doc(db, "locks/a_prod"), undefined);
});

for (const path of [`prepareOutcomes/${EXEC}`, `runs/${RUN}`]) {
  emulatorTest(`prepare が成功したのに ${path} が無ければ、撮らずに後始末に回して 1 で終わる`, async (db) => {
    const w = world(db, { onOps: async (a, run) => {
      const code = await run();
      if (a.mode === "prepare") await db.doc(path).delete();
      return code;
    } });
    assert.equal(await runInput(w.deps, daily, EXEC), 1);
    assert.deepEqual([w.modes, w.launches], [["prepare", "unlock"], []]);
    assert.match(String(doneOf(w)?.["error"]), new RegExp(`${path} がありません`));
  });
}

emulatorTest("unlock も失敗したら、そのことをログに出して 1 で終わる", async (db) => {
  const w = world(db, { onOps: async () => 1 });
  assert.equal(await runInput(w.deps, daily, EXEC), 1);
  assert.ok(eventsOf(w).includes("cleanup_failed"));
});

emulatorTest("拒否された run には何も書かず、理由を出して 0 で終わる", async (db) => {
  await db.doc("systemLocks/deploy").set({ holder: "dev@example.com" });
  const w = world(db);
  assert.equal(await runInput(w.deps, daily, EXEC), 0);
  assert.deepEqual(w.modes, ["prepare"]);
  assert.deepEqual(doneOf(w), { runId: RUN, outcome: "rejected", rejectReason: "deploying" });
  assert.equal(await doc(db, `runs/${RUN}`), undefined);
});

emulatorTest("既にある run は、撮らず、書き換えずに状態を出して 0 で終わる。動作中のままなら片付け方を添える", async (db) => {
  await seedRun(db, RUN, { workflowExecution: "local-1-0", ingestShards: ["s1_prod"] });
  const before = await doc(db, `runs/${RUN}`);
  const w = world(db);
  assert.equal(await runInput(w.deps, daily, EXEC), 0);
  assert.deepEqual([w.modes, w.launches], [["prepare"], []]);
  assert.deepEqual(await doc(db, `runs/${RUN}`), before);
  assert.equal(doneOf(w)?.["outcome"], "existing");
  assert.match(String(doneOf(w)?.["hint"]), /\{"kind":"unlock","runId":"ops-all-1"\}/);
});

emulatorTest("prepare が拒否の run を作ったら、撮らずに状態と理由を出して 0 で終わる", async (db) => {
  const w = world(db);
  assert.equal(await runInput(w.deps, { kind: "update-after", runId: RUN, siteId: "a", env: "prod", triggeredBy: "ops:dev@example.com", beforeRunId: "none" }, EXEC), 0);
  assert.deepEqual([w.modes, w.launches], [["prepare"], []]);
  assert.deepEqual(doneOf(w), { runId: RUN, outcome: "created", state: "rejected", rejectReason: "no_valid_before" });
});

emulatorTest("ロックを取れたサイトが無ければ、空の取り込む一覧を書き、撮影も取り込みもせずに集計する", async (db) => {
  await seedRun(db, "other", { workflowExecution: `local-${process.ppid}-0`, siteIds: ["a"], shards: ["a_prod"] });
  await seedLock(db, "a_prod", "other", `local-${process.ppid}-0`);
  const w = world(db, { sites: ["a"] });
  assert.equal(await runInput(w.deps, daily, EXEC), 0);
  assert.deepEqual([w.modes, w.launches], [["prepare", "finalize"], []]);
  assert.deepEqual((await doc(db, `runs/${RUN}`))?.["ingestShards"], []);
  assert.equal((await doc(db, `runs/${RUN}/shards/a_prod`))?.["status"], "busy", "動いている実行のロックは奪わない");
});

emulatorTest("1 つのサイトの子を起動できなくても、残りのサイトを撮り、集計まで進む", async (db) => {
  const w = world(db, { onLaunch: async (l) => { if (siteOfSlot(l.env["VG_SLOT"]) === "a") throw new Error("spawn EAGAIN"); } });
  assert.equal(await runInput(w.deps, daily, EXEC), 0);
  assert.deepEqual(launched(w, "capture").map((l) => siteOfSlot(l.env["VG_SLOT"])), ["a", "b"]);
  assert.deepEqual(w.logs.filter((l) => l.event === "capture_branch_failed").map((l) => l.fields["siteId"]), ["a"]);
  assert.equal(doneOf(w)?.["outcome"], "created");
});

emulatorTest("撮る前にロックを失ったサイトと、世代の無いサイトは、子を起動せずに飛ばして集計まで進む", async (db) => {
  const w = world(db, {
    sites: ["a", "b", "c"],
    onOps: async (a, run) => {
      const code = await run();
      if (a.mode === "prepare") await db.doc(`runs/${RUN}`).update({ configGenerations: { a: "1", b: "1" } });
      return code;
    },
    onLaunch: async (l) => { if (siteOfSlot(l.env["VG_SLOT"]) === "a") await db.doc("locks/b_prod").delete(); },
  });
  assert.equal(await runInput(w.deps, daily, EXEC), 0);
  assert.deepEqual(launched(w, "capture").map((l) => siteOfSlot(l.env["VG_SLOT"])), ["a"]);
  assert.deepEqual(w.logs.filter((l) => l.event === "capture_branch_failed").map((l) => l.fields["siteId"]), ["b", "c"]);
  assert.equal(doneOf(w)?.["outcome"], "created");
});

emulatorTest("1 つ目のシャードの取り込みを起動できなくても、残りのシャードを取り込み、集計まで進む", async (db) => {
  const w = world(db, { onLaunch: async (l) => { if (l.env["VG_TASK_INDEX"] === "0") throw new Error("spawn EAGAIN"); } });
  assert.equal(await runInput(w.deps, daily, EXEC), 0);
  assert.deepEqual(launched(w, "ingest").map((l) => l.env["VG_TASK_INDEX"]), ["0", "1"]);
  assert.ok(eventsOf(w).includes("ingest_job_failed"));
  assert.equal(doneOf(w)?.["outcome"], "created");
});

emulatorTest("取り込みの実行名を記録できなければ、取り込みの子を起動せずに集計へ進む", async (db) => {
  const w = world(db);
  // 撮影の実行名はトランザクションで書くので、この差し替えに当たらない
  const update = DocumentReference.prototype.update;
  DocumentReference.prototype.update = function (this: DocumentReference, ...args: Parameters<typeof update>) {
    return "ingestExecution" in Object(args[0]) ? Promise.reject(new Error("14 UNAVAILABLE")) : update.apply(this, args);
  };
  try {
    assert.equal(await runInput(w.deps, daily, EXEC), 0);
  } finally {
    DocumentReference.prototype.update = update;
  }
  assert.deepEqual(launched(w, "ingest"), []);
  assert.ok(eventsOf(w).includes("ingest_job_failed"));
  assert.deepEqual(w.modes, ["prepare", "cleanup", "finalize"]);
});

emulatorTest("dedupe の失敗と、最後の状態の読み取りの失敗では、run を失敗にしない", async (db) => {
  const w = world(db, { onOps: async (a, run) => {
    if (a.mode === "cleanup") return 1;
    const code = await run();
    if (a.mode === "finalize") await db.doc(`runs/${RUN}`).update({ startedAt: "昨日" });
    return code;
  } });
  assert.equal(await runInput(w.deps, daily, EXEC), 0);
  assert.deepEqual(eventsOf(w).filter((e) => e === "dedupe_failed" || e === "state_read_failed"), ["dedupe_failed", "state_read_failed"]);
  assert.deepEqual(w.modes, ["prepare", "cleanup", "finalize"]);
  assert.deepEqual(doneOf(w), { runId: RUN, outcome: "created" });
});

emulatorTest("check-daily と unlock は、そのモードを 1 回だけ動かし、その終了コードで終わる", async (db) => {
  const inputs: readonly RunInput[] = [
    { kind: "check-daily" },
    { kind: "unlock", target: { kind: "sites", siteIds: ["a"], env: "prod" }, assumeNotFoundEnded: true },
  ];
  for (const input of inputs) {
    for (const code of [0, 1]) {
      const seen: ModeArgs[] = [];
      const w = world(db, { onOps: async (a) => (seen.push(a), code) });
      assert.equal(await runInput(w.deps, input, EXEC), code);
      const { kind, ...rest } = input;
      assert.deepEqual(seen, [{ mode: kind, execId: EXEC, ...rest }]);
    }
  }
});

// ---- 落ちた実行の片付け ----

/** 起動して終わらせた子プロセスの pid */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""]);
  await once(child, "exit");
  assert.ok(child.pid !== undefined);
  return child.pid;
}

emulatorTest("落ちた実行のロックは、別の runId の次の実行が片付けて撮る", async (db) => {
  const dead = `local-${await deadPid()}-0`;
  await seedRun(db, "ops-all-0", { siteIds: ["a"], shards: ["a_prod"], workflowExecution: dead, jobExecutions: { a: "vg-cap-a-0" } });
  await seedLock(db, "a_prod", "ops-all-0", dead);
  const w = world(db);
  assert.equal(await runInput(w.deps, daily, EXEC), 0);
  assert.equal((await doc(db, "runs/ops-all-0"))?.["state"], "failed");
  assert.deepEqual(launched(w, "capture").map((l) => siteOfSlot(l.env["VG_SLOT"])), ["a", "b"]);
});

emulatorTest("落ちた run は、run を指定した unlock で片付けられる。動いている実行の run は片付けない", async (db) => {
  const alive = `local-${process.ppid}-0`;
  const seeds = { dead: `local-${await deadPid()}-0`, alive };
  for (const [runId, execId] of Object.entries(seeds)) {
    await seedRun(db, runId, { siteIds: [runId], shards: [`${runId}_prod`], workflowExecution: execId });
    await seedLock(db, `${runId}_prod`, runId, execId);
    assert.equal(await runInput(world(db).deps, { kind: "unlock", target: { kind: "run", runId }, assumeNotFoundEnded: false }, EXEC), 0);
  }
  assert.equal((await doc(db, "runs/dead"))?.["state"], "failed");
  assert.equal(await doc(db, "locks/dead_prod"), undefined);
  assert.equal((await doc(db, "runs/alive"))?.["state"], "active");
  assert.ok((await doc(db, "locks/alive_prod")) !== undefined);
});

test("実行の状態は pid で見分け、確かめられなければ動作中とみなす", async (t: TestContext) => {
  const state = (id: string) => localExecutionState(EXEC, id);
  assert.deepEqual(state(EXEC), { kind: "state", state: "ACTIVE" });
  assert.deepEqual(state(`local-${process.ppid}-0`), { kind: "state", state: "ACTIVE" });
  assert.deepEqual(state(`local-${await deadPid()}-0`), { kind: "state", state: "FAILED" });
  assert.deepEqual(state(`local-${process.pid}-0`), { kind: "state", state: "FAILED" }, "前の実行が落ちた後に、同じ pid で起動した");
  for (const id of ["exec-1", "local-x-0", "local-1", ""]) assert.throws(() => state(id), /手元の実行役が作った実行ではない/);
  t.mock.method(process, "kill", () => { throw Object.assign(new Error("kill EPERM"), { code: "EPERM" }); });
  assert.deepEqual(state("local-1-0"), { kind: "state", state: "ACTIVE" });
});

const newId = (env: NodeJS.ProcessEnv = {}): string => Result.unwrap(newExecId(env));

test("実行 ID は、実行の状態を pid で見分けられる形にする", () => {
  assert.deepEqual(localExecutionState("local-1-0", newId()), { kind: "state", state: "FAILED" });
});

test("画面が渡した VG_LOCAL_EXEC_SUFFIX があれば、実行 ID の後ろをその値にし、子に引き継がないよう環境から消す", () => {
  const env: NodeJS.ProcessEnv = { VG_LOCAL_EXEC_SUFFIX: "0123456789ab", OTHER: "x" };
  assert.equal(newId(env), `local-${process.pid}-0123456789ab`);
  assert.deepEqual(env, { OTHER: "x" });
  assert.notEqual(newId({}), newId({}));
});

test("VG_LOCAL_EXEC_SUFFIX が 16 進 12 文字でなければ、実行 ID を作らず、環境からは消す", () => {
  for (const bad of ["", "0123456789a", "0123456789abc", "0123456789AB", "0123456789ag", " 0123456789ab"]) {
    const env: NodeJS.ProcessEnv = { VG_LOCAL_EXEC_SUFFIX: bad };
    const r = newExecId(env);
    assert.ok(Result.isFailure(r), JSON.stringify(bad));
    assert.match(r.error, /VG_LOCAL_EXEC_SUFFIX/);
    assert.deepEqual(env, {});
  }
});

emulatorTest("実行 ID と子の実行名は、最も長いサイト id でも、撮影ジョブが受ける形に収まる", async (db) => {
  const w = world(db, { sites: ["a".repeat(20)] });
  assert.equal(await runInput(w.deps, daily, EXEC), 0);
  for (const id of [newId(), ...w.launches.map((l) => l.env["VG_JOB_EXECUTION"] ?? "")]) assert.match(id, ID);
});

// ---- 入口 ----

const entry = fileURLToPath(new URL("../src/local-run.ts", import.meta.url));
const main = (args: readonly string[], env: NodeJS.ProcessEnv) => spawnSync(process.execPath, [entry, ...args], { encoding: "utf8", env, timeout: 60_000 });

test("入力か設定が誤っていれば、何も書かずに理由と使い方を出して 2 で終わる", () => {
  const { FIRESTORE_EMULATOR_HOST: _f, VG_PLATFORM: _p, VG_LOCAL_DIR: _d, ...rest } = process.env;
  const local = { ...rest, VG_PLATFORM: "local", VG_LOCAL_DIR: "/nonexistent" };
  const ok = '{"kind":"daily","env":"prod"}';
  for (const [args, env, why] of [
    [[ok], rest, /VG_PLATFORM=local のときだけ/],
    [[ok], { ...rest, VG_PLATFORM: "local" }, /VG_LOCAL_DIR/],
    [[], local, /引数は入力の JSON の 1 つ/],
    [["{"], local, /JSON ではありません/],
    [['{"kind":"daily","env":"stg"}'], local, /daily は env prod だけ/],
    [[ok], { ...local, VG_LOCAL_EXEC_SUFFIX: "x" }, /VG_LOCAL_EXEC_SUFFIX/],
    [[ok], local, /FIRESTORE_EMULATOR_HOST/],
  ] as const) {
    const r = main(args, env);
    assert.match(r.stderr, why);
    assert.match(r.stderr, /使い方: node packages\/capture\/src\/local-run\.ts/);
    assert.equal(r.status, 2, String(why));
  }
});

test("子プロセスが失敗で終わっても例外にせず、終わりを待って次へ進む", async () => {
  await launchMain("local")(["知らないモード"], {});
});

const skip = process.env["FIRESTORE_EMULATOR_HOST"] === undefined && process.env["CI"] === undefined ? "FIRESTORE_EMULATOR_HOST が無い（packages/shared/scripts/firestore-emulator.sh で流す）" : false;
test("入口から 1 つのサイトを撮って集計まで進み、同じ入力でもう一度動かしても run を変えない。VG_IMAGE_DIGEST は、あってもなくても準備と撮影で同じ値になる", { skip, timeout: 120_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vg-local-run-"));
  const fx = await startFixture({ "/": (_q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end("<h1>top</h1>"); } });
  const platform = localPlatform(dir);
  const db = platform.db();
  t.after(async () => {
    await fx.close();
    await db.terminate();
    await rm(dir, { recursive: true, force: true });
  });
  // 毎回変えるのは、入口が既定のデータベースを使い、同じエミュレーターに前の回の run とロックが残るため
  const key = randomBytes(6).toString("hex");
  const siteId = `r${key}`;
  const stores = platform.blobs();
  const siteInput = { id: siteId, slot: "s01", name: siteId, kind: "app", dataClass: "public", environments: { prod: { baseUrl: fx.baseUrl } }, pages: { include: ["/"] }, viewports: ["desktop"] };
  await stores.config.write("sites/g-1.json", Buffer.from(JSON.stringify({ sources: [siteInput], sites: [siteInput], mattermostUsers: {} })), "application/json");
  await stores.config.write("sites/active", Buffer.from("g-1\n"), "text/plain");
  const { VG_IMAGE_DIGEST: _i, ...rest } = process.env;
  const env = { ...rest, VG_PLATFORM: "local", VG_LOCAL_DIR: dir };
  // 固定サイトがこのプロセスで応えるので、同期で待たない
  const run = async (opsKey: string, over: Readonly<Record<string, string>> = {}) => {
    const input = JSON.stringify({ kind: "daily", siteId, env: "prod", idempotencyKey: `ops-${opsKey}`, triggeredBy: "ops:dev@example.com" });
    const child = spawn(process.execPath, [entry, input], { env: { ...env, ...over }, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    const [code] = await once(child, "close");
    return { code, out };
  };
  const runRef = db.doc(`runs/ops-${siteId}-${key}`);

  const first = await run(key);
  assert.equal(first.code, 0, first.out);
  const after = await runRef.get();
  assert.ok(["finalized", "notified"].includes(after.get("state")), first.out);
  assert.deepEqual(after.get("ingestShards"), [`${siteId}_prod`]);
  assert.match(after.get(`jobExecutions.${siteId}`), new RegExp(`^vg-cap-s01-`));
  assert.match(after.get("ingestExecution"), /^vg-ingest-/);
  assert.equal(after.get("imageDigest"), "local");
  assert.deepEqual((await runRef.collection("results").get()).docs.map((d) => d.get("status")), ["new"], first.out);
  assert.deepEqual((await db.doc(`runSummaries/${runRef.id}`).get()).get("failedShards"), []);
  assert.equal((await db.doc(`locks/${siteId}_prod`).get()).exists, false);

  const second = await run(key);
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /"outcome":"existing"/);
  assert.deepEqual((await runRef.get()).data(), after.data());

  // 撮影は、run に記録された値と自分の値が違えば撮らない
  const third = await run(`${key}-2`, { VG_IMAGE_DIGEST: "sha256:1" });
  assert.equal(third.code, 0, third.out);
  const given = db.doc(`runs/ops-${siteId}-${key}-2`);
  assert.equal((await given.get()).get("imageDigest"), "sha256:1");
  assert.deepEqual((await given.collection("results").get()).docs.map((d) => d.get("status")), ["new"], third.out);
});
