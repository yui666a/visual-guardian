import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, test } from "node:test";
import { Storage } from "@google-cloud/storage";
import { Result } from "@praha/byethrow";
import { bucketName, GCP_REGION, gcpPlatform, loadPlatformConfig, localExecutionAlive, localPlatform, localRunStarter, RUN_WORKFLOW, storageOptions, workflowStarter } from "../src/platform.ts";
import { FakeBucket } from "./gcs-fake.ts";

const root = join(import.meta.dirname, "../../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

/** 環境変数を差し替えて f を呼び、終わったら戻す */
async function withEnv(vars: Readonly<Record<string, string>>, f: () => Promise<void>): Promise<void> {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    await f();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("基盤の選択", () => {
  test("VG_PLATFORM が無いか gcp なら GCP で動く", () => {
    for (const env of [{}, { VG_PLATFORM: "gcp" }]) assert.deepEqual(loadPlatformConfig(env), Result.succeed({ kind: "gcp" }));
  });

  test("VG_PLATFORM が空文字か知らない値なら、GCP とみなさずに失敗する", () => {
    for (const VG_PLATFORM of ["", "GCP", "aws", "gcp "]) assert.ok(Result.isFailure(loadPlatformConfig({ VG_PLATFORM })), JSON.stringify(VG_PLATFORM));
  });

  test("Terraform は VG_PLATFORM も手元用の変数も設定しない（本番は変数を足さずに GCP で動き、手元用の変数があると起動に失敗する）", () => {
    for (const f of readdirSync(join(root, "infra")).filter((f) => f.endsWith(".tf"))) assert.doesNotMatch(read(`infra/${f}`), /VG_PLATFORM|VG_LOCAL_DIR|VG_CAPTURE_DIR|FIRESTORE_EMULATOR_HOST/, f);
  });
});

describe("手元の選択", () => {
  const fails = (env: Record<string, string>, why: RegExp) => {
    const r = loadPlatformConfig(env);
    assert.ok(Result.isFailure(r), JSON.stringify(env));
    assert.match(r.error, why);
  };

  test("VG_PLATFORM=local は VG_LOCAL_DIR のフォルダを使い、無いか空文字なら失敗する", () => {
    assert.deepEqual(loadPlatformConfig({ VG_PLATFORM: "local", VG_LOCAL_DIR: "data/local" }), Result.succeed({ kind: "local", dir: "data/local" }));
    fails({ VG_PLATFORM: "local" }, /VG_LOCAL_DIR/);
    fails({ VG_PLATFORM: "local", VG_LOCAL_DIR: "" }, /VG_LOCAL_DIR/);
  });

  test("GCP で動くのに手元用の設定（フォルダとエミュレーター）が残っていれば失敗する。空文字は無いのと同じ", () => {
    for (const name of ["VG_LOCAL_DIR", "VG_CAPTURE_DIR", "FIRESTORE_EMULATOR_HOST"]) {
      fails({ [name]: "/tmp/x" }, new RegExp(name));
      fails({ VG_PLATFORM: "gcp", [name]: "/tmp/x" }, new RegExp(name));
      assert.deepEqual(loadPlatformConfig({ [name]: "" }), Result.succeed({ kind: "gcp" }));
    }
  });

  test("Cloud Run の口は組み立てでは失敗せず、操作を呼ぶと失敗する", async () => {
    const jobs = await localPlatform("/nonexistent").jobs();
    for (const call of [() => jobs.get("j", "e"), () => jobs.list("j"), () => jobs.cancel("j", "e")]) await assert.rejects(call(), /手元では/);
  });

  test("Workflows の口の実行の状態は、実行 ID の pid が動いているかで決まる", async () => {
    const { executionState } = localPlatform("/nonexistent").workflows();
    assert.deepEqual(await executionState(`local-${process.pid}-0`), { kind: "state", state: "ACTIVE" });
    assert.deepEqual(await executionState(`local-${deadPid()}-0`), { kind: "state", state: "FAILED" });
  });

  test("Firestore は、エミュレーターの指定が無ければ本物につながずに例外にし、あれば同じインスタンスを返す", async () => {
    await withEnv({ FIRESTORE_EMULATOR_HOST: "" }, async () => assert.throws(() => localPlatform("/x").db(), /FIRESTORE_EMULATOR_HOST/));
    await withEnv({ FIRESTORE_EMULATOR_HOST: "127.0.0.1:1" }, async () => {
      const platform = localPlatform("/x");
      const db = platform.db();
      assert.equal(platform.db(), db);
      assert.match(platform.project, /^demo-/);
      await db.terminate();
    });
  });
});

/** 終わったプロセスの pid。すぐには使い回されない */
const deadPid = (): number => {
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(pid > 0);
  return pid;
};

describe("手元の実行の状態", () => {
  test("pid が動いていれば ACTIVE、いなければ FAILED", () => {
    assert.deepEqual(localExecutionAlive(`local-${process.pid}-0123456789ab`), { kind: "state", state: "ACTIVE" });
    assert.deepEqual(localExecutionAlive(`local-${deadPid()}-0123456789ab`), { kind: "state", state: "FAILED" });
  });

  test("手元の形でない ID は、無いとみなさずに例外にする（確かめられない実行を unlock が外さないため）", () => {
    for (const id of ["exec-1", "local-x-0", "local-1", "local--1-0", "", "abcd1234-0000-0000-0000-000000000000"]) assert.throws(() => localExecutionAlive(id), /手元の実行役が作った実行ではない/, id);
  });

  test("確かめられない pid（0 と、pid に収まらない値）は動作中とみなす", () => {
    for (const pid of ["0", String(2 ** 31), "9".repeat(30)]) assert.deepEqual(localExecutionAlive(`local-${pid}-0`), { kind: "state", state: "ACTIVE" }, pid);
  });
});

const isActive = (execId: string): boolean => { const s = localExecutionAlive(execId); return s.kind === "state" && s.state === "ACTIVE"; };

describe("手元の実行役の起動", () => {
  /** 受けた引数・渡された後ろの部分・自分の pid を out に書いて、止められるまで動き続けるスクリプト */
  const SCRIPT = `const { writeFileSync, renameSync } = require("node:fs");
const out = process.env.VG_TEST_OUT;
writeFileSync(out + ".tmp", JSON.stringify({ argv: process.argv.slice(2), suffix: process.env.VG_LOCAL_EXEC_SUFFIX, pid: process.pid }));
renameSync(out + ".tmp", out);
setTimeout(() => {}, 60_000);`;

  test("入力を 1 つの引数のまま渡して起動し、local-<子の pid>-<渡した後ろの部分> を返す", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "vg-starter-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const script = join(dir, "child.cjs");
    const out = join(dir, "out.json");
    writeFileSync(script, SCRIPT);
    // シェルを通していれば、引用符と $() で引数が割れるか、コマンドとして動く
    const argument = JSON.stringify({ kind: "daily", note: `a b "c" 'd' $(touch ${join(dir, "pwned")}) ; echo x` });
    await withEnv({ VG_TEST_OUT: out }, async () => {
      const execId = await localRunStarter({ exec: process.execPath, script })(argument);
      const childPid = Number(/^local-(\d+)-/.exec(execId)?.[1]);
      t.after(() => { try { process.kill(childPid, "SIGKILL"); } catch { /* 既に終わっている */ } });
      let text: string | undefined;
      for (let i = 0; i < 100 && text === undefined; i++) {
        try { text = readFileSync(out, "utf8"); } catch { await sleep(50); }
      }
      assert.ok(text !== undefined, "子が起動しなかった");
      const got = JSON.parse(text) as { argv: string[]; suffix: string; pid: number };
      assert.deepEqual(got.argv, [argument]);
      assert.match(got.suffix, /^[0-9a-f]{12}$/);
      assert.equal(execId, `local-${got.pid}-${got.suffix}`);
      assert.deepEqual(localExecutionAlive(execId), { kind: "state", state: "ACTIVE" });
      // 終わった子がゾンビで残ると、画面が終わった実行を動作中とみなし続ける
      process.kill(got.pid, "SIGKILL");
      for (let i = 0; i < 100 && isActive(execId); i++) await sleep(50);
      assert.deepEqual(localExecutionAlive(execId), { kind: "state", state: "FAILED" });
      assert.deepEqual(readdirSync(dir).sort(), ["child.cjs", "out.json"]);
    });
  });

  test("起動できなければ例外にする", async () => {
    await assert.rejects(localRunStarter({ exec: "/nonexistent/node", script: "x" })("{}"), { code: "ENOENT" });
  });

  test("子プロセスを起動するのは手元の口だけで、GCP の口は Workflows の実行を作る", () => {
    const src = read("packages/shared/src/platform.ts");
    assert.deepEqual([...src.matchAll(/localRunStarter\(/g)].length, 1, "呼び出しは 1 か所（定義は = で始まる）");
    const local = src.slice(src.indexOf("export function localPlatform("), src.indexOf("export const openPlatform"));
    assert.match(local, /start: localRunStarter\(\)/);
    const gcp = src.slice(src.indexOf("export async function gcpPlatform("), src.indexOf("// ---- 手元の Workflows の代わり"));
    assert.match(gcp, /start: workflowStarter\(workflow, client\)/);
    assert.doesNotMatch(gcp, /spawn|localRunStarter/);
    // 起動に使う関数は、この 1 か所でしか呼ばない
    assert.deepEqual([...src.matchAll(/\bspawn\(/g)].length, 1);
  });
});

describe("GCP の名前", () => {
  test("バケットは <プロジェクト ID>-<用途> で、Terraform が作るバケットと、deploy.sh が設定を置くバケットと同じ", () => {
    assert.deepEqual((["capture", "artifacts", "baselines", "config"] as const).map((p) => bucketName("demo", p)), ["demo-capture", "demo-artifacts", "demo-baselines", "demo-config"]);
    const tf = read("infra/main.tf");
    for (const p of ["capture", "artifacts", "baselines", "config"] as const) assert.ok(tf.includes(`"${bucketName("${var.project_id}", p)}"`), p);
    assert.match(read("scripts/deploy.sh"), /^config_bucket=gs:\/\/\$project-config$/m);
  });

  test("region と Workflow の名前は、Terraform と 2 つのスクリプトが使うものと同じ", () => {
    assert.deepEqual([GCP_REGION, RUN_WORKFLOW], ["asia-northeast1", "vg-run"]);
    assert.match(read("infra/main.tf"), new RegExp(`^\\s*region\\s*=\\s*"${GCP_REGION}"$`, "m"));
    for (const f of ["deploy.sh", "build-base.sh"]) assert.match(read(`scripts/${f}`), new RegExp(`^region=${GCP_REGION}$`, "m"), f);
    assert.match(read("infra/main.tf"), new RegExp(`^\\s*name\\s*=\\s*"${RUN_WORKFLOW}"$`, "m"));
  });
});

describe("GCP の口", () => {
  test("渡したプロジェクトを、環境から決めたものより優先する", () =>
    // google-auth-library は GCLOUD_PROJECT を GOOGLE_CLOUD_PROJECT より先に読む
    withEnv({ GCLOUD_PROJECT: "from-env", GOOGLE_CLOUD_PROJECT: "from-env" }, async () => {
      assert.equal((await gcpPlatform()).project, "from-env");
      assert.equal((await gcpPlatform({ project: "from-arg" })).project, "from-arg");
    }));

  test("blobs は、用途ごとに <プロジェクト ID>-<用途> のバケットを使い、bounded のときだけ要求の待ちに上限を付ける", async (t) => {
    // 要求を送って確かめないのは、エミュレーターの指定があってもライブラリが認証の情報を読みに行くため
    const opened: { bucket: string; timeout: unknown }[] = [];
    t.mock.method(Storage.prototype, "bucket", function (this: Storage, name: string) {
      opened.push({ bucket: name, timeout: Reflect.get(this.storageTransport, "timeout") });
      const b = new FakeBucket();
      b.put("who", name);
      return b;
    });
    const platform = await gcpPlatform({ project: "demo" });
    for (const [options, timeout] of [[undefined, undefined], [{ bounded: true }, 60_000]] as const) {
      opened.length = 0;
      const stores = platform.blobs(options);
      for (const p of ["capture", "artifacts", "baselines", "config"] as const) assert.partialDeepStrictEqual(await stores[p].read("who", 100), { kind: "found", bytes: Buffer.from(`demo-${p}`) });
      assert.ok(opened.length > 0 && opened.every((o) => o.timeout === timeout), JSON.stringify(opened));
    }
  });

  test("Storage の設定は再試行まで含めてそのまま渡り、region と vg-run は Workflows と Cloud Run の口に渡る", () => {
    // クライアントの中の設定は外から見えないので、組み立ての書き方で確かめる
    const src = read("packages/shared/src/platform.ts");
    assert.match(src, /new Storage\(storageOptions\(project, bounded\)\)/);
    assert.match(src, /const where = \{ project, location: GCP_REGION \};/);
    assert.match(src, /const workflow = \{ \.\.\.where, workflow: RUN_WORKFLOW \};/);
    assert.match(src, /cloudRunJobsApi\(where, /);
  });

  test("db は何度呼んでも同じインスタンスを返す", async () => {
    const p = await gcpPlatform({ project: "demo-vg-test" });
    const db = p.db();
    assert.equal(p.db(), db);
    await db.terminate();
  });

  test("待ちの上限を付けた Storage は 1 回の要求を 60 秒で打ち切り、3 回まで再試行する。付けなければライブラリの既定に任せる", () => {
    assert.deepEqual(storageOptions("demo", true), { projectId: "demo", timeout: 60_000, retryOptions: { maxRetries: 3, totalTimeout: 240 } });
    assert.deepEqual(storageOptions("demo", false), { projectId: "demo" });
  });
});

describe("vg-run の起動", () => {
  const where = { project: "p", location: "asia-northeast1", workflow: "vg-run" };

  test("渡した文字列を入力にして実行を作り、実行の名前の最後の区切りを返す", async () => {
    const calls: unknown[] = [];
    const start = workflowStarter(where, {
      createExecution: async (request) => {
        calls.push(request);
        return [{ name: "projects/p/locations/asia-northeast1/workflows/vg-run/executions/exec-123" }];
      },
    });
    assert.equal(await start('{"a":1}'), "exec-123");
    assert.deepEqual(calls, [{ parent: "projects/p/locations/asia-northeast1/workflows/vg-run", execution: { argument: '{"a":1}' } }]);
  });

  test("実行の名前が返らなければ例外にする", async () => {
    for (const name of [null, undefined, ""]) await assert.rejects(workflowStarter(where, { createExecution: async () => [{ name }] })("{}"), /名前/);
  });
});

test("Firestore・Cloud Storage・Workflows のライブラリを使ってクライアントを作るのは platform.ts だけ", () => {
  const sources = ["shared/src", "capture/src", "web/src", "web/local"].flatMap((dir) =>
    readdirSync(join(root, "packages", dir), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts")).map((f) => `packages/${dir}/${f}`));
  const makers = sources.filter((f) => /new (Firestore|Storage|ExecutionsClient)\(/.test(read(f)) || /from "@google-cloud\/(storage|workflows)"/.test(read(f)));
  assert.deepEqual(makers, ["packages/shared/src/platform.ts"]);
});

test("vg-ops・取り込み・手元の実行役の入口は、Firestore を store.ts の関数越しに読み書きする", () => {
  for (const f of ["main", "ingest", "local-run"]) assert.doesNotMatch(read(`packages/capture/src/${f}.ts`), /\.(collection|doc)\(/, f);
});

test("Firestore の Timestamp を値として使うのは、問い合わせの境目と書き込む時刻を作る store.ts と deploy.ts だけ", () => {
  const users = ["shared", "capture", "web"].flatMap((pkg) =>
    readdirSync(join(root, "packages", pkg, "src"), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts"))
      .map((f) => `${pkg}/src/${f}`)
      .filter((f) => [...read(`packages/${f}`).matchAll(/^import \{([^}]*)\} from "@google-cloud\/firestore";$/gm)].some((m) => (m[1] ?? "").split(",").some((name) => /^\s*Timestamp\b/.test(name)))),
  );
  assert.deepEqual(users.sort(), ["shared/src/store.ts", "web/src/deploy.ts"]);
});
