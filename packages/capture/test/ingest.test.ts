import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp, type Firestore } from "@google-cloud/firestore";
import { siteSchema, type SiteInput } from "@vg/shared/config";
import { MANIFEST_MAX_BYTES, type Manifest, type ManifestPage } from "@vg/shared/manifest";
import { captureManifestPath, captureOutDir, type RunKind } from "@vg/shared/models";
import { finalizeRun } from "@vg/shared/store";
import type { Bucket } from "@google-cloud/storage";
import { artifactsBucketApi, readBucketApi, runIngest, type ArtifactsBucket, type IngestDeps } from "../src/ingest.ts";
import { emulatorTest } from "../../shared/test/emulator.ts";

// ---- 偽物と種 ----

type Stored = { bytes: Buffer; contentType?: string };
type FakeBucket = ArtifactsBucket & Readonly<{ objects: Map<string, Stored>; reads: Map<string, number>; failOn: Set<string> }>;

/** read に渡された maxBytes と write の contentType をパスごとに記録する GCS の偽物 */
function fakeBucket(initial: Readonly<Record<string, Buffer | string>> = {}): FakeBucket {
  const objects = new Map<string, Stored>(Object.entries(initial).map(([k, v]) => [k, { bytes: Buffer.from(v) }]));
  const reads = new Map<string, number>();
  const failOn = new Set<string>();
  return {
    objects,
    reads,
    failOn,
    read: async (path, maxBytes) => {
      reads.set(path, maxBytes);
      if (failOn.has(path)) throw new Error(`偽の GCS の失敗: ${path}`);
      const o = objects.get(path);
      if (o === undefined) return { kind: "not_found" };
      return o.bytes.length > maxBytes ? { kind: "too_large" } : { kind: "found", bytes: o.bytes };
    },
    write: async (path, bytes, contentType) => {
      if (failOn.has(path)) throw new Error(`偽の GCS の失敗: ${path}`);
      objects.set(path, { bytes: Buffer.from(bytes), contentType });
    },
  };
}

const RUN = "daily-20260101-1";
const EXEC = "exec-run";
const INGEST_EXEC = "vg-ingest-a";
const JOB_EXEC = "vg-cap-s1-a";
const STARTED_AT = Timestamp.fromDate(new Date("2026-01-01T00:00:00Z"));
const DIGEST = "sha256:0";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

const baseUrlOf = (siteId: string) => `https://${siteId}.example.com`;

function siteConfig(siteId: string, over: Partial<SiteInput> = {}) {
  const env = over.kind === "app" ? { stg: { baseUrl: baseUrlOf(siteId), versionUrl: "/version.txt" }, prod: { baseUrl: baseUrlOf(siteId) } } : { prod: { baseUrl: baseUrlOf(siteId) }, stg: { baseUrl: baseUrlOf(siteId) } };
  return siteSchema.parse({
    id: siteId, name: siteId, kind: "wordpress", dataClass: "public", environments: env, viewports: ["desktop"],
    ...(over.kind === "app" ? { pages: { include: ["/"] } } : {}),
    ...over,
  });
}

type RunOver = Readonly<{
  runId?: string;
  kind?: RunKind;
  env?: "prod" | "stg";
  sites?: readonly string[];
  shards?: readonly string[];
  ingestShards?: readonly string[] | null;
  jobExecutions?: Readonly<Record<string, string>>;
  ingestExecution?: string | null;
  state?: string;
  siteOver?: Partial<SiteInput>;
  extra?: Readonly<Record<string, unknown>>;
}>;

/** run・ロックを直接書く（P2 の prepare は *-after を作れないため） */
async function seed(db: Firestore, o: RunOver = {}): Promise<{ runId: string; env: "prod" | "stg" }> {
  const runId = o.runId ?? RUN;
  const env = o.env ?? "prod";
  const sites = o.sites ?? ["s1"];
  const shards = o.shards ?? sites.map((s) => `${s}_${env}`);
  await db.collection("runs").doc(runId).set({
    kind: o.kind ?? "daily",
    env,
    siteIds: sites,
    shards,
    ...(o.ingestShards === null ? {} : { ingestShards: o.ingestShards ?? shards }),
    workflowExecution: EXEC,
    jobExecutions: o.jobExecutions ?? Object.fromEntries(sites.map((s) => [s, `projects/p/locations/l/jobs/vg-cap-${s}/executions/vg-cap-${s}-a`])),
    ...(o.ingestExecution === null ? {} : { ingestExecution: o.ingestExecution ?? `projects/p/locations/l/jobs/vg-ingest/executions/${INGEST_EXEC}` }),
    imageDigest: DIGEST,
    configHashes: Object.fromEntries(sites.map((s) => [s, "h"])),
    configSnapshot: Object.fromEntries(sites.map((s) => [s, siteConfig(s, o.siteOver)])),
    baselineUrlCount: Object.fromEntries(sites.map((s) => [s, 0])),
    baselineUrlHash: Object.fromEntries(sites.map((s) => [s, "h"])),
    fixedTime: "2026-01-01T12:00:00+09:00",
    startedAt: STARTED_AT,
    triggeredBy: "system:scheduler",
    state: o.state ?? "active",
    ...o.extra,
  });
  for (const shard of shards) await db.collection("locks").doc(shard).set({ runId, workflowExecution: EXEC });
  return { runId, env };
}

const outDirOf = (siteId: string, runId = RUN, env: "prod" | "stg" = "prod", jobExec = `vg-cap-${siteId}-a`) => captureOutDir(siteId, runId, jobExec, env);
const manifestPathOf = (siteId: string, runId = RUN, env: "prod" | "stg" = "prod", jobExec?: string) => captureManifestPath(outDirOf(siteId, runId, env, jobExec));

const emptyList = { items: [], total: 0 };
const mPage = (siteId: string, path: string, over: Partial<ManifestPage> = {}): ManifestPage => ({
  url: `${baseUrlOf(siteId)}${path}`, role: "anon", viewport: "desktop",
  healthIssues: emptyList, blockedRequests: emptyList, failedResources: emptyList, console: emptyList, ignoreCandidates: emptyList,
  ...over,
});

function okManifest(siteId: string, paths: readonly string[], over: Partial<Extract<Manifest, { status: "ok" }>> & Readonly<{ runId?: string; env?: string }> = {}): Manifest {
  const { env, ...rest } = over;
  return {
    status: "ok", runId: RUN, shardId: `${siteId}_${env ?? "prod"}`, imageDigest: DIGEST,
    urls: paths.map((p) => `${baseUrlOf(siteId)}${p}`), urlCount: paths.length, offOriginUrlCount: 0, skippedUrlCount: 0, shootSeconds: 10,
    pages: paths.map((p) => mPage(siteId, p)),
    ...rest,
  };
}

type Harness = Readonly<{ deps: IngestDeps; capture: FakeBucket; artifacts: FakeBucket; baselines: FakeBucket; logs: { event: string; fields: Readonly<Record<string, unknown>> }[]; sleeps: number[] }>;

function harness(db: Firestore, over: Partial<IngestDeps> = {}): Harness {
  const capture = fakeBucket();
  const artifacts = fakeBucket();
  const baselines = fakeBucket();
  const logs: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  const sleeps: number[] = [];
  const deps: IngestDeps = {
    db, capture, artifacts, baselines,
    sleep: async (ms) => void sleeps.push(ms),
    log: (event, fields) => void logs.push({ event, fields }),
    ...over,
  };
  return { deps, capture, artifacts, baselines, logs, sleeps };
}

const taskEnv = (index: string | number = 0, execution = INGEST_EXEC) => ({ CLOUD_RUN_TASK_INDEX: String(index), CLOUD_RUN_EXECUTION: execution });
const putJson = (b: FakeBucket, path: string, value: unknown) => void b.objects.set(path, { bytes: Buffer.from(JSON.stringify(value)) });

async function shardDoc(db: Firestore, shard: string, runId = RUN) {
  const s = await db.collection("runs").doc(runId).collection("shards").doc(shard).get();
  return s.exists ? s.data() : undefined;
}

const failedEvents = (h: Harness) => h.logs.filter((l) => l.event === "shard_failed");

// ---- 入口 ----

emulatorTest("取り込みの入口は、環境変数と引数が崩れていれば何も読まずに 1 で終わる", async (db) => {
  await seed(db);
  const h = harness(db);
  for (const index of ["", "-1", "1.5", "01", " 0"]) assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv(index)), 1, `CLOUD_RUN_TASK_INDEX=${JSON.stringify(index)}`);
  assert.equal(await runIngest(h.deps, [RUN, EXEC], { CLOUD_RUN_TASK_INDEX: "0" }), 1);
  assert.equal(await runIngest(h.deps, [RUN], taskEnv()), 1);
  assert.equal(await runIngest(h.deps, [RUN, EXEC, "x"], taskEnv()), 1);
  assert.equal(h.capture.reads.size, 0);
  assert.equal(await shardDoc(db, "s1_prod"), undefined);
});

emulatorTest("run が無い・ingestShards が無い・シャードが run と合わなければ 1、run が active でなければ何も書かずに 0", async (db) => {
  const h = harness(db);
  assert.equal(await runIngest(h.deps, ["missing-run", EXEC], taskEnv()), 1);
  await seed(db, { runId: "r-no-ingest", ingestShards: null });
  assert.equal(await runIngest(h.deps, ["r-no-ingest", EXEC], taskEnv()), 1);
  await seed(db, { runId: "r-bad-shard", ingestShards: ["s9_prod"] });
  assert.equal(await runIngest(h.deps, ["r-bad-shard", EXEC], taskEnv()), 1);
  await seed(db, { runId: "r-done", state: "failed" });
  putJson(h.capture, manifestPathOf("s1", "r-done"), okManifest("s1", ["/"], { runId: "r-done" }));
  assert.equal(await runIngest(h.deps, ["r-done", EXEC], taskEnv()), 0);
  assert.equal(await shardDoc(db, "s1_prod", "r-done"), undefined);
});

emulatorTest("run の読み取りで Firestore が例外を投げたら、構造化ログを出して 1 で終わる（reject しない）", async (db) => {
  const broken = new Proxy(db, { get: (t, p) => (p === "collection" ? () => { throw new Error("偽の Firestore の失敗"); } : Reflect.get(t, p)) });
  const h = harness(db, { db: broken });
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 1);
  assert.deepEqual(h.logs.map((l) => l.event), ["ingest_crashed"]);
});

emulatorTest("task の番号が ingestShards の件数以上なら、何もせずに 0 で終わる", async (db) => {
  await seed(db);
  const h = harness(db);
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv(1)), 0);
  assert.equal(h.capture.reads.size, 0);
});

emulatorTest("task の番号は ingestShards で決まり、busy で撮らなかったシャードが途中にあってもずれない", async (db) => {
  await seed(db, { sites: ["s1", "s2", "s3"], ingestShards: ["s1_prod", "s3_prod"] });
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s3"), { status: "sitemap_failed", runId: RUN, shardId: "s3_prod", imageDigest: DIGEST, error: "fetch_failed" });
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv(1)), 0);
  assert.equal((await shardDoc(db, "s3_prod"))?.["status"], "sitemap_failed");
  assert.equal(await shardDoc(db, "s2_prod"), undefined);
});

emulatorTest("CLOUD_RUN_EXECUTION が runs.ingestExecution と違えば、何も読まず書かずに 0 で終わる", async (db) => {
  await seed(db);
  const h = harness(db);
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv(0, "vg-ingest-other")), 0);
  assert.equal(h.capture.reads.size, 0);
  assert.equal(await shardDoc(db, "s1_prod"), undefined);
});

emulatorTest("ingestExecution がまだ無ければ読み直して待ち、自分の名前が書かれれば取り込み、2 分たっても無ければ何も書かずに 1", async (db) => {
  await seed(db, { ingestExecution: null });
  const waiting = harness(db, {
    sleep: async () => { await db.collection("runs").doc(RUN).update({ ingestExecution: INGEST_EXEC }); },
  });
  putJson(waiting.capture, manifestPathOf("s1"), { status: "sitemap_failed", runId: RUN, shardId: "s1_prod", imageDigest: DIGEST, error: "fetch_failed" });
  assert.equal(await runIngest(waiting.deps, [RUN, EXEC], taskEnv()), 0);
  assert.equal((await shardDoc(db, "s1_prod"))?.["status"], "sitemap_failed");

  await seed(db, { runId: "r-late", ingestExecution: null });
  const h = harness(db);
  assert.equal(await runIngest(h.deps, ["r-late", EXEC], taskEnv()), 1);
  assert.equal(h.sleeps.length, 24);
  assert.equal(await shardDoc(db, "s1_prod", "r-late"), undefined);
});

// ---- 撮影ジョブの失敗 ----

emulatorTest("記録した実行名のフォルダだけを読み、別の実行名のフォルダに manifest があっても no_manifest にする", async (db) => {
  await seed(db);
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s1", RUN, "prod", "vg-cap-s1-other"), okManifest("s1", ["/"]));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.deepEqual([...h.capture.reads.keys()], [manifestPathOf("s1")]);
  assert.equal(h.capture.reads.get(manifestPathOf("s1")), MANIFEST_MAX_BYTES);
  assert.deepEqual(await shardDoc(db, "s1_prod"), { status: "failed", ingest: "failed", error: "no_manifest", workflowExecution: EXEC });
  assert.equal(failedEvents(h).length, 1);
});

emulatorTest("jobExecutions.<siteId> が無いシャードは、manifest が無いシャードと同じく撮影ジョブの失敗（no_manifest）になり、finalize で failedShards に入る", async (db) => {
  await seed(db, { sites: ["s1", "s2"], jobExecutions: { s2: "vg-cap-s2-a" } });
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s2"), { status: "sitemap_failed", runId: RUN, shardId: "s2_prod", imageDigest: DIGEST, error: "fetch_failed" });
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv(0)), 0);
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv(1)), 0);
  assert.equal((await shardDoc(db, "s1_prod"))?.["error"], "no_manifest");
  assert.equal(h.capture.reads.size, 1);
  const finalized = await finalizeRun({ db, now: () => new Date("2026-01-02T00:00:00Z") }, RUN, EXEC);
  assert.equal(finalized.kind, "finalized");
  assert.ok(finalized.kind === "finalized" && finalized.summary.failedShards.includes("s1_prod"));
  assert.ok(finalized.kind === "finalized" && finalized.shardFailed.includes("s1_prod"));
});

const paths = (n: number) => Array.from({ length: n }, (_, i) => `/p${i}`);
/** issue は、その理由で外れたことを確かめる detail の一部（ほかの理由で外れても通らないように） */
const invalidCases: readonly { name: string; issue: RegExp; manifest: (siteId: string) => unknown; kind?: RunKind; env?: "prod" | "stg"; siteOver?: Partial<SiteInput> }[] = [
  { name: "JSON でない", issue: /JSON ではありません/, manifest: () => "not json" },
  { name: "知らない項目がある", issue: /"extra"/, manifest: (s) => ({ ...okManifest(s, ["/"]), extra: 1 }) },
  { name: "ページ・ロール・画面幅の組が重なる", issue: /同じページ・ロール・画面幅の組/, manifest: (s) => ({ ...okManifest(s, ["/"]), pages: [mPage(s, "/"), mPage(s, "/")] }) },
  { name: "設定に無いロール", issue: /pages\.1\.role: 設定に無いロール/, manifest: (s) => ({ ...okManifest(s, ["/"]), pages: [mPage(s, "/"), mPage(s, "/", { role: "admin" })] }) },
  { name: "設定に無い画面幅", issue: /pages\.1\.viewport: 設定に無い画面幅/, manifest: (s) => ({ ...okManifest(s, ["/"]), pages: [mPage(s, "/"), mPage(s, "/", { viewport: "mobile" })] }) },
  { name: "imageDigest が run と違う", issue: /imageDigest: 実行の記録と違います/, manifest: (s) => ({ ...okManifest(s, ["/"]), imageDigest: "sha256:x" }) },
  { name: "runId が違う", issue: /runId: 実行の記録と違います/, manifest: (s) => ({ ...okManifest(s, ["/"]), runId: "other" }) },
  { name: "shardId が違う", issue: /shardId: 実行の記録と違います/, manifest: (s) => ({ ...okManifest(s, ["/"]), shardId: "s2_prod" }) },
  { name: "URL の origin が baseUrl と違う", issue: /baseUrl と origin が違います/, manifest: (s) => ({ ...okManifest(s, ["/"]), urls: ["https://evil.example.com/"], pages: [{ ...mPage(s, "/"), url: "https://evil.example.com/" }] }) },
  { name: "正規化すると変わる URL", issue: /正規化されていない URL/, manifest: (s) => ({ ...okManifest(s, ["/"]), urls: [`${baseUrlOf(s)}/%7Ea`], pages: [{ ...mPage(s, "/"), url: `${baseUrlOf(s)}/%7Ea` }] }) },
  { name: "URL が 5,000 件を超える", issue: /(^|; )urls: .*5000/, manifest: (s) => okManifest(s, paths(5_001), { pages: paths(100).map((p) => mPage(s, p)), skippedUrlCount: 5_001 - 100 }) },
  { name: "一覧が 50 件を超える", issue: /pages\.0\.console\.items: .*50/, manifest: (s) => ({ ...okManifest(s, ["/"]), pages: [mPage(s, "/", { console: { items: Array.from({ length: 51 }, () => "e"), total: 51 } })] }) },
  { name: "ページが 600 を超える", issue: /(^|; )pages: .*600/, manifest: (s) => okManifest(s, paths(601), { skippedUrlCount: 601 - 100 }) },
  { name: "release-before の stgVersionBefore が 40 桁の 16 進でない", issue: /stgVersionBefore: 40 桁の 16 進ではありません/, manifest: (s) => ({ ...okManifest(s, ["/"], { env: "stg" }), stgVersionBefore: "v1" }), kind: "release-before", env: "stg", siteOver: { kind: "app" } },
  { name: "毎日の見守りの prereject", issue: /prereject は、シャードが 1 つのリリース前チェックでだけ/, manifest: (s) => ({ status: "prereject", runId: RUN, shardId: `${s}_prod`, imageDigest: DIGEST, error: "version_mismatch" }) },
  { name: "prereject の形が崩れている", issue: /"urls"/, manifest: (s) => ({ status: "prereject", runId: RUN, shardId: `${s}_stg`, imageDigest: DIGEST, error: "version_mismatch", urls: [] }), kind: "release-after", env: "stg", siteOver: { kind: "app" } },
  { name: "version_changed がページの一覧を持たない", issue: /(^|; )urls: /, manifest: (s) => ({ status: "version_changed", runId: RUN, shardId: `${s}_stg`, imageDigest: DIGEST, versionAtClose: SHA_A }), kind: "release-after", env: "stg", siteOver: { kind: "app" } },
];

// invalidCases が別の理由で落ちていないことの対照。ok の取り込みを作るまでは、検証を通った ok は未実装の例外（ingest_failed）になる
for (const c of [{ kind: "daily", env: "prod" }, { kind: "release-before", env: "stg", siteOver: { kind: "app" }, stgVersionBefore: SHA_A }] as const) {
  emulatorTest(`種の manifest は検証を通る（${c.kind}）`, async (db) => {
    await seed(db, { kind: c.kind, env: c.env, ...("siteOver" in c ? { siteOver: c.siteOver } : {}) });
    const h = harness(db);
    putJson(h.capture, manifestPathOf("s1", RUN, c.env), { ...okManifest("s1", ["/"], { env: c.env }), ...("stgVersionBefore" in c ? { stgVersionBefore: c.stgVersionBefore } : {}) });
    await runIngest(h.deps, [RUN, EXEC], taskEnv());
    assert.equal(failedEvents(h)[0]?.fields["error"], "ingest_failed");
    assert.match(String(failedEvents(h)[0]?.fields["detail"]), /まだ作っていません/);
  });
}

for (const c of invalidCases) {
  emulatorTest(`manifest が契約に合わない（${c.name}）シャードは取り込まず、invalid_manifest にして shard_failed を出す`, async (db) => {
    const env = c.env ?? "prod";
    await seed(db, { kind: c.kind ?? "daily", env, ...(c.siteOver === undefined ? {} : { siteOver: c.siteOver }) });
    const h = harness(db);
    const m = c.manifest("s1");
    h.capture.objects.set(manifestPathOf("s1", RUN, env), { bytes: Buffer.from(typeof m === "string" ? m : JSON.stringify(m)) });
    assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
    assert.deepEqual(await shardDoc(db, `s1_${env}`), { status: "failed", ingest: "failed", error: "invalid_manifest", workflowExecution: EXEC });
    assert.equal(failedEvents(h).length, 1);
    assert.match(String(failedEvents(h)[0]?.fields["detail"]), c.issue);
  });
}

emulatorTest("20MB を超える manifest は読まずに invalid_manifest にし、同じ run の他のシャードは取り込まれる", async (db) => {
  await seed(db, { sites: ["s1", "s2"] });
  const h = harness(db);
  h.capture.objects.set(manifestPathOf("s1"), { bytes: Buffer.alloc(MANIFEST_MAX_BYTES + 1, 0x20) });
  putJson(h.capture, manifestPathOf("s2"), { status: "sitemap_failed", runId: RUN, shardId: "s2_prod", imageDigest: DIGEST, error: "fetch_failed" });
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv(0)), 0);
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv(1)), 0);
  assert.equal((await shardDoc(db, "s1_prod"))?.["error"], "invalid_manifest");
  assert.equal((await shardDoc(db, "s2_prod"))?.["status"], "sitemap_failed");
});

emulatorTest("manifest の読み取りで GCS が例外を投げたら、ingest_failed にして shard_failed を出す", async (db) => {
  await seed(db);
  const h = harness(db);
  h.capture.failOn.add(manifestPathOf("s1"));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.deepEqual(await shardDoc(db, "s1_prod"), { status: "failed", ingest: "failed", error: "ingest_failed", workflowExecution: EXEC });
  assert.equal(failedEvents(h).length, 1);
});

// ---- results を作らない状態 ----

emulatorTest("sitemap_failed（too_many_urls）の manifest は、URL の一覧が無くても sitemap_failed として件数とともに記録し、shard_failed を出さない", async (db) => {
  await seed(db);
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s1"), { status: "sitemap_failed", runId: RUN, shardId: "s1_prod", imageDigest: DIGEST, error: "too_many_urls", urlCount: 5_001 });
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.deepEqual(await shardDoc(db, "s1_prod"), {
    status: "sitemap_failed", ingest: "ok", error: "too_many_urls", urlCount: 5_001, manifestPath: manifestPathOf("s1"), workflowExecution: EXEC,
  });
  assert.equal(failedEvents(h).length, 0);
});

emulatorTest("シャードが 1 つの release-after の prereject は、observedVersion を確かめて記録し、finalize が run を rejected にする", async (db) => {
  await seed(db, { kind: "release-after", env: "stg", siteOver: { kind: "app" } });
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s1", RUN, "stg"), { status: "prereject", runId: RUN, shardId: "s1_stg", imageDigest: DIGEST, error: "version_mismatch", observedVersion: "@all <https://x>" });
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  const s = await shardDoc(db, "s1_stg");
  assert.equal(s?.["status"], "prereject");
  assert.equal(s?.["observedVersion"], "unreadable");
  const finalized = await finalizeRun({ db, now: () => new Date("2026-01-02T00:00:00Z") }, RUN, EXEC);
  assert.deepEqual(finalized, { kind: "rejected", rejectReason: "version_mismatch" });
});

emulatorTest("prereject の observedVersion は、40 桁の 16 進ならその値を、無ければ unreadable を書く", async (db) => {
  await seed(db, { kind: "release-after", env: "stg", siteOver: { kind: "app" } });
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s1", RUN, "stg"), { status: "prereject", runId: RUN, shardId: "s1_stg", imageDigest: DIGEST, error: "version_mismatch", observedVersion: SHA_A });
  await runIngest(h.deps, [RUN, EXEC], taskEnv());
  assert.equal((await shardDoc(db, "s1_stg"))?.["observedVersion"], SHA_A);

  await seed(db, { runId: "r2", kind: "release-after", env: "stg", siteOver: { kind: "app" } });
  putJson(h.capture, manifestPathOf("s1", "r2", "stg"), { status: "prereject", runId: "r2", shardId: "s1_stg", imageDigest: DIGEST, error: "version_mismatch" });
  await runIngest(h.deps, ["r2", EXEC], taskEnv());
  assert.equal((await shardDoc(db, "s1_stg", "r2"))?.["observedVersion"], "unreadable");
});

emulatorTest("release-before の bad_version の prereject は observedVersion を持たずに記録される", async (db) => {
  await seed(db, { kind: "release-before", env: "stg", siteOver: { kind: "app" } });
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s1", RUN, "stg"), { status: "prereject", runId: RUN, shardId: "s1_stg", imageDigest: DIGEST, error: "bad_version" });
  await runIngest(h.deps, [RUN, EXEC], taskEnv());
  assert.deepEqual(await shardDoc(db, "s1_stg"), { status: "prereject", ingest: "ok", error: "bad_version", manifestPath: manifestPathOf("s1", RUN, "stg"), workflowExecution: EXEC });
});

emulatorTest("version_changed のシャードは results を作らず、versionAtClose を確かめて記録し、shard_failed を出さず、finalize の失敗したシャードに入る", async (db) => {
  await seed(db, { kind: "release-before", env: "stg", siteOver: { kind: "app" } });
  const h = harness(db);
  const m = { ...okManifest("s1", ["/"], { env: "stg" }), status: "version_changed", stgVersionBefore: SHA_A, versionAtClose: "<!doctype html>" };
  putJson(h.capture, manifestPathOf("s1", RUN, "stg"), m);
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  const s = await shardDoc(db, "s1_stg");
  assert.equal(s?.["status"], "version_changed");
  assert.equal(s?.["versionAtClose"], "unreadable");
  assert.equal(s?.["stgVersionBefore"], SHA_A);
  assert.equal(s?.["urlCount"], 1);
  assert.equal(failedEvents(h).length, 0);
  assert.equal((await db.collection("runs").doc(RUN).collection("results").get()).size, 0);
  const finalized = await finalizeRun({ db, now: () => new Date("2026-01-02T00:00:00Z") }, RUN, EXEC);
  assert.ok(finalized.kind === "finalized" && finalized.versionChanged.includes("s1_stg"));
});

emulatorTest("ロックが別の run のもの（フェンスが外れた）なら、書き込みは捨てられ、何も書かずに 0 で終わる", async (db) => {
  await seed(db);
  await db.collection("locks").doc("s1_prod").set({ runId: "other", workflowExecution: "exec-other" });
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s1"), { status: "sitemap_failed", runId: RUN, shardId: "s1_prod", imageDigest: DIGEST, error: "fetch_failed" });
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.equal(await shardDoc(db, "s1_prod"), undefined);
});

emulatorTest("失敗を書く書き込みがフェンスで捨てられたら、shard_failed を出さずに 0 で終わる", async (db) => {
  await seed(db);
  await db.collection("locks").doc("s1_prod").set({ runId: "other", workflowExecution: "exec-other" });
  const h = harness(db);
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.equal(failedEvents(h).length, 0);
  assert.deepEqual(h.logs.filter((l) => l.event === "ingest_discarded").map((l) => l.fields["error"]), ["no_manifest"]);
});

/** runTransaction を failures 回だけ例外にする Firestore（読み取りは本物） */
const flakyTx = (db: Firestore, failures: number) => {
  let left = failures;
  return new Proxy(db, {
    get: (t, p) => (p === "runTransaction" && left-- > 0 ? () => Promise.reject(new Error("偽のコミットの失敗")) : Reflect.get(t, p)),
  });
};

emulatorTest("取り込んだシャードを書く書き込みが例外なら、ingest_failed を 1 回書き直して shard_failed を出す", async (db) => {
  await seed(db);
  const h = harness(db, { db: flakyTx(db, 1) });
  putJson(h.capture, manifestPathOf("s1"), { status: "sitemap_failed", runId: RUN, shardId: "s1_prod", imageDigest: DIGEST, error: "fetch_failed" });
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.deepEqual(await shardDoc(db, "s1_prod"), { status: "failed", ingest: "failed", error: "ingest_failed", workflowExecution: EXEC });
  assert.match(String(failedEvents(h)[0]?.fields["detail"]), /取り込んだシャードを書けません/);
});

emulatorTest("書き直しの書き込みも例外なら、ingest_crashed を出して 1 で終わる", async (db) => {
  await seed(db);
  const h = harness(db, { db: flakyTx(db, 2) });
  putJson(h.capture, manifestPathOf("s1"), { status: "sitemap_failed", runId: RUN, shardId: "s1_prod", imageDigest: DIGEST, error: "fetch_failed" });
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 1);
  assert.equal(await shardDoc(db, "s1_prod"), undefined);
  assert.ok(h.logs.some((l) => l.event === "ingest_crashed"));
});

// ---- 本物のアダプタ ----

test("artifactsBucketApi は、contentType を付け、ifGenerationMatch を付けずに保存する", async () => {
  const saves: { name: string; options: unknown }[] = [];
  const bucket = {
    file: (name: string) => ({
      metadata: {},
      save: async (_data: Buffer, options: unknown) => void saves.push({ name, options }),
      getMetadata: async () => [{}] as const,
      download: async () => [Buffer.alloc(0)] as const,
    }),
  };
  await artifactsBucketApi(bucket).write("public/x/shot.png", new Uint8Array([1, 2]), "image/png");
  assert.deepEqual(saves, [{ name: "public/x/shot.png", options: { resumable: false, contentType: "image/png" } }]);
});

/** 本物の @google-cloud/storage の File と同じく、メソッドをプロトタイプに持ち、this を使う偽物 */
class FakeFile {
  readonly metadata = {};
  readonly opened: { name: string; generation?: string | number }[];
  readonly name: string;
  readonly generation: string | number | undefined;
  constructor(name: string, generation: string | number | undefined, opened: { name: string; generation?: string | number }[]) {
    this.name = name;
    this.generation = generation;
    this.opened = opened;
  }
  async getMetadata() { return [{ generation: "7", size: "2" }] as const; }
  async download() { return [Buffer.from(this.generation === "7" ? "ok" : "stale")] as const; }
  async save() { return undefined; }
}

test("readBucketApi と artifactsBucketApi の読み取りは、メソッドがプロトタイプにある File でも、大きさを確かめた世代を読む", async () => {
  for (const api of [readBucketApi, artifactsBucketApi]) {
    const opened: { name: string; generation?: string | number }[] = [];
    const bucket = { file: (name: string, options?: { generation?: string | number }) => {
      opened.push({ name, ...(options?.generation === undefined ? {} : { generation: options.generation }) });
      return new FakeFile(name, options?.generation, opened);
    } };
    const got = await api(bucket).read("a", 10);
    assert.deepEqual(got, { kind: "found", bytes: Buffer.from("ok") });
    assert.deepEqual(opened, [{ name: "a" }, { name: "a", generation: "7" }]);
  }
});

// 本物の Bucket を渡せることを型で確かめる（ops が main.ts で配線するときの形）
const _realBuckets = [(b: Bucket) => artifactsBucketApi(b), (b: Bucket) => readBucketApi(b)];
