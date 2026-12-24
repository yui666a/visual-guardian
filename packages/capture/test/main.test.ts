import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Result } from "@praha/byethrow";
import { browserEnv } from "../src/browser.ts";
import { Firestore } from "@google-cloud/firestore";
import { gcsBlobStores } from "@vg/shared/blob-gcs";
import { localBlobStores } from "@vg/shared/blob-local";
import { FakeBucket } from "../../shared/test/gcs-fake.ts";
import { captureLog, firstLine, ingestDeps, jsonLog, parseModeArgs } from "../src/main.ts";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const run = (args: string[], env: NodeJS.ProcessEnv = process.env) => spawnSync(process.execPath, [main, ...args], { encoding: "utf8", env, timeout: 60_000 });

test("--self-check は Chromium を起動して 1 枚撮り、ok と Chromium の版を出して 0 で終わる", () => {
  const r = run(["--self-check"]);
  assert.match(r.stdout, /^ok chromium \d+\.\d+\.\d+\.\d+ \d+px\n$/);
  assert.equal(r.status, 0);
});

test("ingest の位置引数が runId と execId の 2 つでなければ、GCP のクライアントを作らずに ingest_bad_input を出して 1 で終わる", () => {
  // 認証の情報を探せない環境にして、クライアントを作りに行けば mode_failed になることを使い分ける
  const env = { ...process.env, GOOGLE_APPLICATION_CREDENTIALS: "/nonexistent", GOOGLE_CLOUD_PROJECT: "" };
  for (const args of [["ingest"], ["ingest", "r"], ["ingest", "r", "e", "x"]]) {
    const r = run(args, env);
    assert.match(r.stdout, /"event":"ingest_bad_input"/, args.join(" "));
    assert.doesNotMatch(r.stdout, /mode_failed/, args.join(" "));
    assert.match(r.stderr, /ingest <runId> <execId>/, args.join(" "));
    assert.equal(r.status, 1, args.join(" "));
  }
});

test("ingest は GCP のクライアントを作った後、取り込みの依存を組み立てて環境変数の検証まで進む", () => {
  const { CLOUD_RUN_TASK_INDEX: _t, CLOUD_RUN_EXECUTION: _e, FIRESTORE_EMULATOR_HOST: _f, ...rest } = process.env;
  const r = run(["ingest", "r", "e"], { ...rest, GOOGLE_CLOUD_PROJECT: "vg-test", GOOGLE_APPLICATION_CREDENTIALS: "/nonexistent" });
  assert.doesNotMatch(r.stderr, /ReferenceError/);
  assert.match(r.stdout, /"event":"ingest_bad_input"/);
  assert.match(r.stdout, /taskIndex/);
  assert.equal(r.status, 1);
});

test("取り込みの依存は、capture・artifacts・baselines をそれぞれの用途のバケットから作る", async () => {
  const buckets = { capture: new FakeBucket(), artifacts: new FakeBucket(), baselines: new FakeBucket(), config: new FakeBucket() };
  for (const [purpose, b] of Object.entries(buckets)) b.put("who", purpose);
  const deps = ingestDeps(new Firestore({ projectId: "demo-vg-test" }), gcsBlobStores((purpose) => buckets[purpose]));
  for (const purpose of ["capture", "artifacts", "baselines"] as const) assert.deepEqual(await deps[purpose].read("who", 100), { kind: "found", bytes: Buffer.from(purpose) });
  await deps.artifacts.write("shot", Buffer.from("x"), "image/png");
  assert.ok(buckets.artifacts.objects.has("shot"));
  await deps.db.terminate();
});

test("VG_PLATFORM が知らない値なら、GCP につながずに、組み立ての失敗と同じ event を出して 1 で終わる", () => {
  const env = { ...process.env, VG_PLATFORM: "aws", VG_SITE_ID: "t", VG_JOB_EXECUTION: "x1", GOOGLE_CLOUD_PROJECT: "vg-test", GOOGLE_APPLICATION_CREDENTIALS: "/nonexistent" };
  for (const [args, event] of [[["finalize", "r", "e"], "mode_failed"], [["ingest", "r", "e"], "mode_failed"], [["capture", "r", "e", "1"], "capture_failed"]] as const) {
    const r = run([...args], env);
    assert.match(r.stdout, new RegExp(`"event":"${event}"`), args.join(" "));
    assert.match(r.stdout, /VG_PLATFORM に使えるのは/, args.join(" "));
    assert.equal(r.status, 1, args.join(" "));
  }
});

test("手元用の設定があるのに VG_PLATFORM が無ければ、GCP につながずに 1 で終わる", () => {
  const { FIRESTORE_EMULATOR_HOST: _f, ...rest } = process.env;
  const env = { ...rest, VG_SITE_ID: "t", VG_JOB_EXECUTION: "x1", GOOGLE_CLOUD_PROJECT: "vg-test", GOOGLE_APPLICATION_CREDENTIALS: "/nonexistent" };
  for (const name of ["VG_LOCAL_DIR", "VG_CAPTURE_DIR", "FIRESTORE_EMULATOR_HOST"]) {
    const r = run(["capture", "r", "e", "1"], { ...env, [name]: "/tmp/x" });
    assert.match(r.stdout, new RegExp(`${name} は手元で動かすときの設定です`), name);
    assert.equal(r.status, 1, name);
  }
});

test("手元の vg-ops と ingest は、Firestore のエミュレーターの指定が無ければ、本物につながずに mode_failed を出して 1 で終わる", () => {
  const { FIRESTORE_EMULATOR_HOST: _f, ...rest } = process.env;
  for (const args of [["finalize", "r", "e"], ["ingest", "r", "e"]]) {
    const r = run(args, { ...rest, VG_PLATFORM: "local", VG_LOCAL_DIR: "/tmp/x" });
    assert.match(r.stdout, /"event":"mode_failed"/, args.join(" "));
    assert.match(r.stdout, /FIRESTORE_EMULATOR_HOST/, args.join(" "));
    assert.equal(r.status, 1, args.join(" "));
  }
});

test("引数の誤りは、GCP に触れずに理由と使い方を出して 2 で終わる", () => {
  const r = run(["unlock", "--exec=e"]);
  assert.match(r.stderr, /^--run か --sites のどちらか一方を指定してください\n使い方:/);
  assert.equal(r.status, 2);
});

test("main.ts を import しただけでは、引数を読まず何もしない", async () => {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(main)}); console.log("imported")`], { encoding: "utf8", env: process.env, timeout: 60_000 });
  assert.equal(r.stdout, "imported\n");
  assert.equal(r.stderr, "");
  assert.equal(r.status, 0);
});

const parsed = (mode: string, args: readonly string[]) => parseModeArgs(mode, args);
const failed = (mode: string, args: readonly string[]) => Result.isFailure(parseModeArgs(mode, args));
const P = ["daily", "daily-20261207-1", "_", "prod", "e1", "system:scheduler", "_", "_", "false"];

test("prepare は 9 個の位置引数を読み、_ を値なしにし、- で始まる値もそのまま読む", () => {
  assert.deepEqual(parsed("prepare", P), Result.succeed({ mode: "prepare", req: { kind: "daily", runId: "daily-20261207-1", env: "prod", execId: "e1", triggeredBy: "system:scheduler" } }));
  const withAll = parsed("prepare", ["release-after", "ui-x", "corp", "stg", "-e2", "-dev@example.com", "a".repeat(40), "-before", "true"]);
  assert.deepEqual(withAll, Result.succeed({
    mode: "prepare",
    req: { kind: "release-after", runId: "ui-x", env: "stg", execId: "-e2", triggeredBy: "-dev@example.com", siteId: "corp", acceptShrink: true, releaseId: "a".repeat(40), beforeRunId: "-before" },
  }));
});

test("prepare の数・種類・環境・acceptShrink の誤りは拒む", () => {
  assert.ok(failed("prepare", P.slice(1)));
  assert.ok(failed("prepare", ["weekly", ...P.slice(1)]));
  assert.ok(failed("prepare", P.map((v, i) => (i === 3 ? "dev" : v))));
  assert.ok(failed("prepare", P.map((v, i) => (i === 8 ? "_" : v))));
});

test("finalize は位置引数 2 個、check-daily は --exec を読む", () => {
  assert.deepEqual(parsed("finalize", ["r", "e"]), Result.succeed({ mode: "finalize", runId: "r", execId: "e" }));
  assert.ok(failed("finalize", ["r"]));
  assert.deepEqual(parsed("check-daily", ["--exec=e"]), Result.succeed({ mode: "check-daily", execId: "e" }));
});

test("unlock は --run か --sites と --env のどちらか一方と --exec を読み、--assume-not-found-ended は値を取らない", () => {
  assert.deepEqual(parsed("unlock", ["--run=r", "--exec=e"]), Result.succeed({ mode: "unlock", execId: "e", assumeNotFoundEnded: false, target: { kind: "run", runId: "r" } }));
  assert.deepEqual(
    parsed("unlock", ["--sites=a,b", "--env=prod", "--exec=e", "--assume-not-found-ended"]),
    Result.succeed({ mode: "unlock", execId: "e", assumeNotFoundEnded: true, target: { kind: "sites", siteIds: ["a", "b"], env: "prod" } }),
  );
});

test("cleanup は --run・--exec・--steps と任意の --sites を読む", () => {
  assert.deepEqual(parsed("cleanup", ["--run=r", "--exec=e", "--steps=dedupe"]), Result.succeed({ mode: "cleanup", runId: "r", execId: "e", steps: "dedupe" }));
  assert.deepEqual(parsed("cleanup", ["--run=r", "--sites=a", "--exec=e", "--steps=cancel"]), Result.succeed({ mode: "cleanup", runId: "r", execId: "e", steps: "cancel", sites: ["a"] }));
});

test("オプションの欠け・重複・知らない名前・空の値・値なしの誤用・組み合わせの誤りは拒む", () => {
  const cases: readonly (readonly [string, readonly string[]])[] = [
    ["check-daily", []],
    ["check-daily", ["--exec=e", "--exec=f"]],
    ["check-daily", ["--exec=e", "--run=r"]],
    ["check-daily", ["--exec="]],
    ["check-daily", ["--exec"]],
    ["unlock", ["--run=r"]],
    ["unlock", ["--run=r", "--sites=a", "--env=prod", "--exec=e"]],
    ["unlock", ["--run=r", "--env=prod", "--exec=e"]],
    ["unlock", ["--sites=a", "--exec=e"]],
    ["unlock", ["--sites=a,,b", "--env=prod", "--exec=e"]],
    ["unlock", ["--run=r", "--exec=e", "--assume-not-found-ended=true"]],
    ["cleanup", ["--run=r", "--exec=e"]],
    ["cleanup", ["--run=r", "--exec=e", "--steps=all"]],
    ["cleanup", ["--exec=e", "--steps=cancel"]],
    ["cleanup", ["r", "--exec=e", "--steps=cancel"]],
    ["deploy", []],
  ];
  for (const [mode, args] of cases) assert.ok(failed(mode, args), `${mode} ${args.join(" ")}`);
});

test("知らないモードと引数なしは、使い方を出して 2 で終わる", () => {
  for (const args of [[], ["deploy"], ["--selfcheck"]]) {
    const r = run(args);
    assert.match(r.stderr, /^使い方:/, JSON.stringify(args));
    assert.equal(r.status, 2, JSON.stringify(args));
  }
});

// deploy.sh は、この終了コードで vg-ops の疎通確認の成否を決める
test("--self-check で Chromium を起動できなければ、ok を出さずに理由を出して 1 で終わる", async (t) => {
  const empty = await mkdtemp(join(tmpdir(), "vg-"));
  t.after(() => rm(empty, { recursive: true, force: true }));
  const r = run(["--self-check"], { ...process.env, PLAYWRIGHT_BROWSERS_PATH: empty });
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^self-check に失敗しました: /);
  assert.equal(r.status, 1);
});

test("ブラウザのプロセスには、VG_ で始まる環境変数（投稿の認証情報など）を渡さない", () => {
  const env = browserEnv({ VG_MATTERMOST_TOKEN: "t", VG_MATTERMOST_WEBHOOK: "w", VG_ANYTHING: "x", PATH: "/bin", HOME: "/home/x", XVG_KEEP: "k" });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/home/x", XVG_KEEP: "k" });
});

test("capture は、サイト id と実行名の環境変数が無ければ、使い方を出して 2 で終わる", () => {
  const { CLOUD_RUN_JOB: _j, CLOUD_RUN_EXECUTION: _e, ...env } = process.env;
  for (const partial of [{}, { VG_SITE_ID: "t" }, { VG_JOB_EXECUTION: "x1" }, { VG_SITE_ID: "T/..", VG_JOB_EXECUTION: "x1" }, { CLOUD_RUN_JOB: `vg-cap-${"a".repeat(21)}`, CLOUD_RUN_EXECUTION: "x1" }]) {
    const r = run(["capture", "daily-20260101-1", "exec-1", "1"], { ...env, ...partial });
    assert.match(r.stderr, /^使い方:/, JSON.stringify(partial));
    assert.equal(r.status, 2, JSON.stringify(partial));
  }
});

test("手元（VG_PLATFORM=local）の capture は、エミュレーターが無くても、渡した版の config.json を capture のフォルダから読み、出力フォルダに manifest.json を書く", async (t) => {
  const { execFile } = await import("node:child_process");
  const { readFile } = await import("node:fs/promises");
  const { startFixture } = await import("./fixture/server.ts");
  const fx = await startFixture({ "/": (_q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end("<h1>top</h1>"); } });
  const dir = await mkdtemp(join(tmpdir(), "vg-main-"));
  t.after(async () => { await fx.close(); await rm(dir, { recursive: true, force: true }); });
  const config = {
    runId: "daily-20260101-1", kind: "daily", env: "prod", imageDigest: "sha256:1", fixedTime: "2026-01-01T12:00:00+09:00", baselineUrls: [],
    site: { id: "t", slot: "s01", name: "t", kind: "app", dataClass: "public", environments: { prod: { baseUrl: fx.baseUrl } }, pages: { include: ["/"] }, viewports: ["desktop"] },
  };
  const { capture } = localBlobStores(dir);
  const { version } = await capture.createOnce("t/in/runs/daily-20260101-1/config.json", Buffer.from(JSON.stringify(config)), "application/json");
  const { CLOUD_RUN_JOB: _j, CLOUD_RUN_EXECUTION: _e, FIRESTORE_EMULATOR_HOST: _f, ...rest } = process.env;
  const env = { ...rest, VG_IMAGE_DIGEST: "sha256:1", VG_PLATFORM: "local", VG_LOCAL_DIR: dir };
  const shoot = (generation: string, identity: Readonly<Record<string, string>>) => new Promise<number | null>((ok) => execFile(process.execPath, [main, "capture", "daily-20260101-1", "exec-1", generation], { env: { ...env, ...identity }, timeout: 60_000 }, (e) => ok(e ? (e.code as number) : 0)));
  // Cloud Run が入れる変数だけのとき（本番）と、VG_* で渡すとき（手元）
  const identities = { "vg-cap-t-x1": { CLOUD_RUN_JOB: "vg-cap-t", CLOUD_RUN_EXECUTION: "vg-cap-t-x1" }, "local-1": { VG_SITE_ID: "t", VG_JOB_EXECUTION: "local-1" } };
  assert.equal(await shoot("0".repeat(64), identities["local-1"]), 1, "別の版なら撮らずに失敗する");
  for (const [execution, identity] of Object.entries(identities)) {
    assert.equal(await shoot(version, identity), 0, execution);
    const manifest = JSON.parse(await readFile(join(dir, `capture/t/out/runs/daily-20260101-1/${execution}/t_prod/manifest.json`), "utf8"));
    assert.equal(manifest.status, "ok", execution);
    assert.equal(manifest.pages.length, 1, execution);
  }
});

/** 1 回の呼び出しで stdout に書いた行を JSON で読む */
function captured(write: () => void): Record<string, unknown> {
  const lines: string[] = [];
  const orig = process.stdout.write;
  process.stdout.write = ((chunk: string) => { lines.push(chunk); return true; }) as typeof process.stdout.write;
  try {
    write();
  } finally {
    process.stdout.write = orig;
  }
  assert.equal(lines.length, 1);
  return JSON.parse(lines[0]) as Record<string, unknown>;
}

test("jsonLog と captureLog は、fields の event・message で引数の event を上書きさせない", () => {
  const a = captured(() => jsonLog("real", { event: "forged", severity: "ERROR" }));
  assert.equal(a.event, "real");
  assert.equal(a.severity, "ERROR");
  const b = captured(() => captureLog("real", { event: "forged", message: "forged" }));
  assert.equal(b.event, "real");
  assert.equal(b.message, "real");
  assert.equal(b.severity, "INFO");
  assert.equal(captured(() => captureLog("e", { severity: "ERROR" })).severity, "ERROR");
});

test("jsonLog と captureLog は、入力値・Cookie・Authorization のキーの値を、入れ子と配列の中でも伏せる", () => {
  const fields = {
    password: "p1", Username: "u1", nested: { cookie: "sid=1", list: [{ Authorization: "Basic eA==" }, { "set-cookie": "a=1" }] },
    credentials: { username: "u2", password: "p2" }, url: "https://example.com/", count: 3,
    passwd: "p3", "Proxy-Authorization": "Basic p4", httpCredentials: { origin: "o", password: "p5" },
    bare: Object.assign(Object.create(null) as object, { password: "p6" }),
  };
  for (const log of [jsonLog, captureLog]) {
    const line = captured(() => log("e", fields));
    assert.doesNotMatch(JSON.stringify(line), /p1|u1|sid=1|eA==|a=1|u2|p2|p3|p4|p5|p6/);
    assert.equal(line.url, "https://example.com/");
    assert.equal(line.count, 3);
    assert.deepEqual((line.nested as { list: unknown[] }).list, [{ Authorization: "[redacted]" }, { "set-cookie": "[redacted]" }]);
  }
});

test("伏せ字は、素のオブジェクトと配列のほかは中をたどらずにそのまま出す", () => {
  const at = new Date("2026-01-01T00:00:00Z");
  const line = captured(() => jsonLog("e", { at }));
  assert.equal(line.at, "2026-01-01T00:00:00.000Z");
});

test("撮影ジョブの失敗のログに出す例外の文は 1 行目だけで、Call log の行を捨てる", () => {
  const e = new Error("locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - fill(\"pw-secret-1\")");
  assert.equal(firstLine(e), "locator.fill: Timeout 30000ms exceeded.");
  assert.equal(firstLine("一行"), "一行");
});
