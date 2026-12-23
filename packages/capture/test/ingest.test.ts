import assert from "node:assert/strict";
import { test } from "node:test";
import { FieldValue, Timestamp, type Firestore } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { siteSchema, type SiteInput } from "@vg/shared/config";
import { encodePng } from "@vg/shared/diff";
import { IMAGE_MAX_BYTES, MANIFEST_MAX_BYTES, type Manifest, type ManifestPage } from "@vg/shared/manifest";
import {
  artifactImagePath, artifactRequestsPath, baselineObjectPath, captureImagePath, captureManifestPath, captureOutDir, captureRequestsPath, pageKey, resultId,
  type ArtifactImage, type PageRef, type RunKind,
} from "@vg/shared/models";
import { finalizeRun } from "@vg/shared/store";
import type { Bucket } from "@google-cloud/storage";
import { artifactsBucketApi, ingestWith, readBucketApi, runIngest, type ArtifactsBucket, type IngestDeps } from "../src/ingest.ts";
import { parseRediffArgs, rediff, rediffCommand, type MadeDeps, type RediffArgs } from "../src/rediff.ts";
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

function okManifest(siteId: string, paths: readonly string[], over: Partial<Extract<Manifest, { status: "ok" }>> & Readonly<{ runId?: string; env?: string }> = {}): Extract<Manifest, { status: "ok" }> {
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

emulatorTest("Cloud Run の環境変数が無くても、VG_TASK_INDEX と VG_JOB_EXECUTION でシャードと実行名が決まる", async (db) => {
  await seed(db);
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s1"), { status: "sitemap_failed", runId: RUN, shardId: "s1_prod", imageDigest: DIGEST, error: "fetch_failed" });
  assert.equal(await runIngest(h.deps, [RUN, EXEC], { VG_TASK_INDEX: "0", VG_JOB_EXECUTION: INGEST_EXEC }), 0);
  assert.equal((await shardDoc(db, "s1_prod"))?.["status"], "sitemap_failed");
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
  { name: "URL が正規化した後に 2,048 バイトを超える（パーセントエンコードで伸びた非 ASCII）", issue: /正規化されていない URL/, manifest: (s) => {
    const long = `${baseUrlOf(s)}/${encodeURIComponent("あ".repeat(250))}`;
    return { ...okManifest(s, ["/"]), urls: [long], pages: [{ ...mPage(s, "/"), url: long }] };
  } },
  { name: "全ページの一覧の合計が 7.5MB を超える", issue: /全ページの一覧の合計/, manifest: (s) => okManifest(s, paths(100), {
    pages: paths(100).map((p) => mPage(s, p, {
      console: { items: Array.from({ length: 50 }, () => "c".repeat(500)), total: 50 },
      ignoreCandidates: { items: Array.from({ length: 50 }, () => ({ selector: "s".repeat(1_000), region: { x: 0, y: 0, w: 1, h: 1 } })), total: 50 },
      blockedRequests: { items: Array.from({ length: 30 }, () => ({ reason: "write" as const, method: "POST", url: `${baseUrlOf(s)}/${"u".repeat(2_000)}` })), total: 30 },
    })),
  }) },
  { name: "release-before の ok に stgVersionBefore が無い", issue: /stgVersionBefore: release-before では必須です/, manifest: (s) => okManifest(s, ["/"], { env: "stg" }), kind: "release-before", env: "stg", siteOver: { kind: "app" } },
  { name: "ページが 600 を超える", issue: /(^|; )pages: .*600/, manifest: (s) => okManifest(s, paths(601), { skippedUrlCount: 601 - 100 }) },
  { name: "release-before の stgVersionBefore が 40 桁の 16 進でない", issue: /stgVersionBefore: 40 桁の 16 進ではありません/, manifest: (s) => ({ ...okManifest(s, ["/"], { env: "stg" }), stgVersionBefore: "v1" }), kind: "release-before", env: "stg", siteOver: { kind: "app" } },
  { name: "毎日の見守りの prereject", issue: /prereject は、シャードが 1 つのリリース前チェックでだけ/, manifest: (s) => ({ status: "prereject", runId: RUN, shardId: `${s}_prod`, imageDigest: DIGEST, error: "version_mismatch" }) },
  { name: "prereject の形が崩れている", issue: /"urls"/, manifest: (s) => ({ status: "prereject", runId: RUN, shardId: `${s}_stg`, imageDigest: DIGEST, error: "version_mismatch", urls: [] }), kind: "release-after", env: "stg", siteOver: { kind: "app" } },
  { name: "version_changed がページの一覧を持たない", issue: /(^|; )urls: /, manifest: (s) => ({ status: "version_changed", runId: RUN, shardId: `${s}_stg`, imageDigest: DIGEST, versionAtClose: SHA_A }), kind: "release-after", env: "stg", siteOver: { kind: "app" } },
];

// invalidCases が別の理由で落ちていないことの対照。種の manifest は検証を通る（invalid_manifest にならない）
for (const c of [{ kind: "daily", env: "prod" }, { kind: "release-before", env: "stg", siteOver: { kind: "app" }, stgVersionBefore: SHA_A }] as const) {
  emulatorTest(`種の manifest は検証を通る（${c.kind}）`, async (db) => {
    await seed(db, { kind: c.kind, env: c.env, ...("siteOver" in c ? { siteOver: c.siteOver } : {}) });
    const h = harness(db);
    putJson(h.capture, manifestPathOf("s1", RUN, c.env), { ...okManifest("s1", ["/"], { env: c.env }), ...("stgVersionBefore" in c ? { stgVersionBefore: c.stgVersionBefore } : {}) });
    await runIngest(h.deps, [RUN, EXEC], taskEnv());
    assert.notEqual((await shardDoc(db, `s1_${c.env}`))?.["error"], "invalid_manifest");
    assert.ok(failedEvents(h).every((l) => l.fields["error"] !== "invalid_manifest"));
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

// ---- status: ok の取り込み（毎日の見守り） ----

const solidPng = (width: number, height: number, v = 255): Buffer => encodePng({ width, height, data: new Uint8Array(width * height * 4).fill(v) });
/** 左上に黒い正方形を置いた画像（白地との差は minRegionPx を超える） */
const markedPng = (width: number, height: number, size = 40, at = 0): Buffer => {
  const data = new Uint8Array(width * height * 4).fill(255);
  for (let y = at; y < at + size; y++) for (let x = at; x < at + size; x++) data.set([0, 0, 0, 255], (y * width + x) * 4);
  return encodePng({ width, height, data });
};
/** IHDR と IEND だけの PNG（画素が無くデコードできないので、デコードの前に止めたことを確かめられる）。CRC は 0 */
const headerOnlyPng = (width: number, height: number, opts: Readonly<{ interlace?: number; extraIhdr?: boolean }> = {}): Buffer => {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, data, Buffer.alloc(4)]);
  };
  const ihdr = (w: number, h: number) => {
    const d = Buffer.alloc(13);
    d.writeUInt32BE(w, 0);
    d.writeUInt32BE(h, 4);
    d[8] = 8;
    d[9] = 6;
    d[12] = opts.interlace ?? 0;
    return d;
  };
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr(width, height)),
    ...(opts.extraIhdr === true ? [chunk("IHDR", ihdr(20_000, 20_000))] : []),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};

const refOf = (siteId: string, path: string, over: Partial<PageRef> = {}): PageRef =>
  ({ siteId, env: "prod", role: "anon", viewport: "desktop", pageKey: pageKey(`${baseUrlOf(siteId)}${path}`), ...over });
const idOf = (siteId: string, path: string, over: Partial<PageRef> = {}) => resultId(refOf(siteId, path, over));
const putShot = (h: Harness, siteId: string, path: string, png: Buffer, runId = RUN) =>
  void h.capture.objects.set(captureImagePath(outDirOf(siteId, runId), refOf(siteId, path)), { bytes: png });

async function seedBaseline(db: Firestore, siteId: string, path: string, over: Readonly<{ version?: number; retired?: boolean; viewport?: "desktop" | "mobile" | "tablet"; role?: string }> = {}) {
  const ref = refOf(siteId, path, { ...(over.viewport === undefined ? {} : { viewport: over.viewport }), ...(over.role === undefined ? {} : { role: over.role }) });
  const version = over.version ?? 1;
  await db.collection("baselines").doc(resultId(ref)).set({
    url: `${baseUrlOf(siteId)}${path}`, version, object: baselineObjectPath(ref, version), generation: "1", sourceResultPath: "x", approvedBy: "u", updatedAt: STARTED_AT,
    ...(over.retired === undefined ? {} : { retired: over.retired }),
  });
  return ref;
}
const putBase = (h: Harness, ref: PageRef, png: Buffer, version = 1) => void h.baselines.objects.set(baselineObjectPath(ref, version), { bytes: png });

async function result(db: Firestore, id: string, runId = RUN) {
  const s = await db.collection("runs").doc(runId).collection("results").doc(id).get();
  return s.exists ? s.data() : undefined;
}
const resultCount = async (db: Firestore, runId = RUN) => (await db.collection("runs").doc(runId).collection("results").get()).size;
const artifact = (siteId: string, path: string, image: ArtifactImage, runId = RUN) => artifactImagePath("public", runId, EXEC, refOf(siteId, path), image);

emulatorTest("毎日の見守りは、基準画像と比べて unchanged・changed・new を作り、集めた URL に無い基準画像と設定から外した画面幅の基準画像を missing にする", async (db) => {
  await seed(db);
  const h = harness(db);
  const same = await seedBaseline(db, "s1", "/");
  const diff = await seedBaseline(db, "s1", "/b", { version: 2 });
  await seedBaseline(db, "s1", "/gone", { version: 3 });
  await seedBaseline(db, "s1", "/", { viewport: "tablet" });
  await seedBaseline(db, "s1", "/c", { retired: true });
  putBase(h, same, solidPng(100, 100));
  putBase(h, diff, solidPng(100, 100), 2);
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/", "/b", "/c", "/n0"]));
  putShot(h, "s1", "/", solidPng(100, 100));
  putShot(h, "s1", "/b", markedPng(100, 120));
  putShot(h, "s1", "/c", solidPng(100, 100));
  putShot(h, "s1", "/n0", solidPng(100, 100));
  h.capture.objects.set(captureRequestsPath(outDirOf("s1")), { bytes: Buffer.from('{"method":"GET"}\n') });

  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.equal((await result(db, idOf("s1", "/")))?.["status"], "unchanged");
  assert.deepEqual((await result(db, idOf("s1", "/")))?.["images"], {});
  const changed = await result(db, idOf("s1", "/b"));
  assert.equal(changed?.["status"], "changed");
  assert.equal(changed?.["baselineVersion"], 2);
  assert.equal(changed?.["heightDelta"], 20);
  assert.equal(changed?.["widthDelta"], 0);
  assert.ok(Array.isArray(changed?.["regions"]) && changed["regions"].length > 0);
  assert.deepEqual(changed?.["images"], { shot: artifact("s1", "/b", "shot"), base: artifact("s1", "/b", "base"), diff: artifact("s1", "/b", "diff"), notify: artifact("s1", "/b", "notify") });
  assert.equal(changed?.["firstSeenAt"]?.toMillis(), STARTED_AT.toMillis());
  assert.equal((await result(db, idOf("s1", "/c")))?.["status"], "new");
  // retired の基準画像（版 1）の上に出た new は、その版を持つ
  assert.equal((await result(db, idOf("s1", "/c")))?.["baselineVersion"], 1);
  assert.equal("baselineVersion" in ((await result(db, idOf("s1", "/n0"))) ?? {}), false);
  assert.equal((await result(db, idOf("s1", "/gone")))?.["status"], "missing");
  assert.equal((await result(db, idOf("s1", "/gone")))?.["baselineVersion"], 3);
  assert.equal((await result(db, idOf("s1", "/", { viewport: "tablet" })))?.["status"], "missing");
  assert.equal(await resultCount(db), 6);
  for (const [path, o] of h.artifacts.objects) assert.equal(o.contentType, path.endsWith(".ndjson") ? "application/x-ndjson" : "image/png", path);
  assert.equal(h.capture.reads.get(captureImagePath(outDirOf("s1"), refOf("s1", "/b"))), IMAGE_MAX_BYTES);
  const shard = await shardDoc(db, "s1_prod");
  assert.equal(shard?.["status"], "ok");
  assert.equal(shard?.["ingest"], "ok");
  assert.equal(shard?.["urlCount"], 4);
  assert.equal(shard?.["requestLogPath"], artifactRequestsPath("public", RUN, EXEC, "s1", "prod"));
  assert.equal("urls" in (shard ?? {}), false);
  const finalized = await finalizeRun({ db, now: () => new Date("2026-01-02T00:00:00Z") }, RUN, EXEC);
  assert.ok(finalized.kind === "finalized" && finalized.summary.failedShards.length === 0);
});

emulatorTest("集めた URL に無い基準画像が 50% を超えると、results を作らずに sitemap_shrunk にし、ちょうど 50% なら missing を作る", async (db) => {
  await seed(db, { runId: "r-over" });
  await seedBaseline(db, "s1", "/");
  await seedBaseline(db, "s1", "/x");
  await seedBaseline(db, "s1", "/y");
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s1", "r-over"), okManifest("s1", ["/"], { runId: "r-over" }));
  putShot(h, "s1", "/", solidPng(10, 10), "r-over");
  h.baselines.objects.set(baselineObjectPath(refOf("s1", "/"), 1), { bytes: solidPng(10, 10) });
  assert.equal(await runIngest(h.deps, ["r-over", EXEC], taskEnv()), 0);
  const shard = await shardDoc(db, "s1_prod", "r-over");
  assert.equal(shard?.["status"], "sitemap_failed");
  assert.equal(shard?.["error"], "sitemap_shrunk");
  assert.equal(await resultCount(db, "r-over"), 0);

  await db.collection("baselines").doc(idOf("s1", "/y")).delete();
  await seed(db, { runId: "r-half" });
  putJson(h.capture, manifestPathOf("s1", "r-half"), okManifest("s1", ["/"], { runId: "r-half" }));
  putShot(h, "s1", "/", solidPng(10, 10), "r-half");
  assert.equal(await runIngest(h.deps, ["r-half", EXEC], taskEnv()), 0);
  assert.equal((await shardDoc(db, "s1_prod", "r-half"))?.["status"], "ok");
  assert.equal((await result(db, idOf("s1", "/x"), "r-half"))?.["status"], "missing");
});

emulatorTest("acceptShrink の run では、50% を超えても missing を作る", async (db) => {
  await seed(db, { extra: { acceptShrink: true } });
  await seedBaseline(db, "s1", "/x");
  await seedBaseline(db, "s1", "/y");
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/"]));
  putShot(h, "s1", "/", solidPng(10, 10));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.equal((await shardDoc(db, "s1_prod"))?.["status"], "ok");
  assert.equal((await result(db, idOf("s1", "/x")))?.["status"], "missing");
  assert.equal((await result(db, idOf("s1", "/y")))?.["status"], "missing");
});

emulatorTest("50MB を超える画像・IHDR の幅や高さや画素数が上限を超える画像は、デコードせずにそのページだけを too_large にし、シャードは取り込む", async (db) => {
  await seed(db);
  const h = harness(db);
  const m = okManifest("s1", ["/big", "/wide", "/tall", "/pixels", "/unstable", "/ok"]);
  putJson(h.capture, manifestPathOf("s1"), { ...m, pages: m.pages.map((p) => (p.url.endsWith("/unstable") ? { ...p, unconfirmedReason: "unstable" } : p)) });
  putShot(h, "s1", "/big", Buffer.concat([headerOnlyPng(10, 10), Buffer.alloc(IMAGE_MAX_BYTES)]));
  putShot(h, "s1", "/wide", headerOnlyPng(4 * 1440 + 1, 10));
  putShot(h, "s1", "/tall", headerOnlyPng(1440, 27_001));
  putShot(h, "s1", "/pixels", headerOnlyPng(5_000, 8_001));
  putShot(h, "s1", "/unstable", headerOnlyPng(5_000, 8_001));
  putShot(h, "s1", "/ok", solidPng(10, 10));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  for (const path of ["/big", "/wide", "/tall", "/pixels", "/unstable"]) {
    const r = await result(db, idOf("s1", path));
    assert.equal(r?.["status"], "unconfirmed", path);
    assert.equal(r?.["unconfirmedReason"], "too_large", path);
    assert.deepEqual(r?.["images"], {}, path);
  }
  assert.equal((await result(db, idOf("s1", "/ok")))?.["status"], "new");
  assert.equal((await shardDoc(db, "s1_prod"))?.["status"], "ok");
});

emulatorTest("壊れた PNG のシャードは ingest_failed になり、同じ run の他のシャードは取り込まれる", async (db) => {
  await seed(db, { sites: ["s1", "s2"] });
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/"]));
  putShot(h, "s1", "/", Buffer.from("not a png at all, really not"));
  putJson(h.capture, manifestPathOf("s2"), okManifest("s2", ["/"]));
  putShot(h, "s2", "/", solidPng(10, 10));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv(0)), 0);
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv(1)), 0);
  assert.equal((await shardDoc(db, "s1_prod"))?.["error"], "ingest_failed");
  assert.equal((await shardDoc(db, "s2_prod"))?.["status"], "ok");
  assert.equal((await result(db, idOf("s2", "/")))?.["status"], "new");
});

emulatorTest("撮影画像の合計が上限ちょうどなら取り込み、1 バイト超えると ingest_failed にし、比較元の画像は数えない", async (db) => {
  const shotA = solidPng(10, 10);
  const shotB = markedPng(50, 50);
  const limit = shotA.length + shotB.length;
  for (const [runId, max, want] of [["r-eq", limit, "ok"], ["r-over", limit - 1, "failed"]] as const) {
    await seed(db, { runId });
    const ref = await seedBaseline(db, "s1", "/b");
    const h = harness(db);
    putBase(h, ref, solidPng(2_000, 2_000));
    putJson(h.capture, manifestPathOf("s1", runId), okManifest("s1", ["/a", "/b"], { runId }));
    putShot(h, "s1", "/a", shotA, runId);
    putShot(h, "s1", "/b", shotB, runId);
    assert.equal(await ingestWith(h.deps, [runId, EXEC], taskEnv(), { shardImagesMaxBytes: max }), 0);
    assert.equal((await shardDoc(db, "s1_prod", runId))?.["status"], want, runId);
    await db.collection("baselines").doc(resultId(ref)).delete();
  }
});

emulatorTest("形の崩れた基準画像の文書と、文書 ID が分けられない基準画像の文書は ingest_failed にする", async (db) => {
  for (const [runId, docId, data] of [
    ["r-shape", idOf("s1", "/"), { url: `${baseUrlOf("s1")}/`, version: "1" }],
    ["r-id", "s1_prod_broken", { url: `${baseUrlOf("s1")}/`, version: 1 }],
  ] as const) {
    await seed(db, { runId });
    await db.collection("baselines").doc(docId).set(data);
    const h = harness(db);
    putJson(h.capture, manifestPathOf("s1", runId), okManifest("s1", ["/"], { runId }));
    putShot(h, "s1", "/", solidPng(10, 10), runId);
    assert.equal(await runIngest(h.deps, [runId, EXEC], taskEnv()), 0);
    assert.equal((await shardDoc(db, "s1_prod", runId))?.["error"], "ingest_failed", runId);
    await db.collection("baselines").doc(docId).delete();
  }
});

emulatorTest("基準画像の文書があるのに画像が読めなければ、new にせず ingest_failed にする", async (db) => {
  await seed(db);
  await seedBaseline(db, "s1", "/");
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/"]));
  putShot(h, "s1", "/", solidPng(10, 10));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.equal((await shardDoc(db, "s1_prod"))?.["error"], "ingest_failed");
});

const PREV = "daily-20251231-1";
async function seedPrev(db: Firestore, h: Harness, prevPng: Buffer | undefined, over: Readonly<{ shardStatus?: string; state?: string; status?: string; baselineVersion?: number }> = {}) {
  await seed(db, { runId: PREV, state: over.state ?? "notified", extra: { startedAt: Timestamp.fromDate(new Date("2025-12-31T00:00:00Z")) } });
  await db.collection("locks").doc("s1_prod").delete();
  await db.collection("runs").doc(PREV).collection("shards").doc("s1_prod").set({ status: over.shardStatus ?? "ok", ingest: "ok" });
  const shot = artifactImagePath("public", PREV, EXEC, refOf("s1", "/b"), "shot");
  await db.collection("runs").doc(PREV).collection("results").doc(idOf("s1", "/b")).set({
    status: over.status ?? "changed", images: { shot }, baselineVersion: over.baselineVersion ?? 1, firstSeenAt: Timestamp.fromDate(new Date("2025-12-30T00:00:00Z")),
  });
  if (prevPng !== undefined) h.artifacts.objects.set(shot, { bytes: prevPng });
}
async function seedChangedToday(db: Firestore, h: Harness, todayPng: Buffer) {
  await seed(db);
  const ref = await seedBaseline(db, "s1", "/b");
  putBase(h, ref, solidPng(100, 100));
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/b"]));
  putShot(h, "s1", "/b", todayPng);
}

emulatorTest("前回も未承認の changed で、今回の画像が前回と同じなら持ち越し、前回の firstSeenAt と carriedFrom を付け、通知用の画像を作らず、領域は基準画像との差にする", async (db) => {
  const h = harness(db);
  await seedPrev(db, h, markedPng(100, 100));
  await seedChangedToday(db, h, markedPng(100, 100));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  const r = await result(db, idOf("s1", "/b"));
  assert.equal(r?.["status"], "changed");
  assert.equal(r?.["carriedFrom"], PREV);
  assert.equal(r?.["firstSeenAt"]?.toMillis(), Date.parse("2025-12-30T00:00:00Z"));
  assert.equal("notify" in (r?.["images"] ?? {}), false);
  assert.ok(Array.isArray(r?.["regions"]) && r["regions"].length > 0);
});

const notCarried = async (db: Firestore, h: Harness) => {
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  const r = await result(db, idOf("s1", "/b"));
  assert.equal(r?.["status"], "changed");
  assert.equal("carriedFrom" in (r ?? {}), false);
  assert.equal(r?.["firstSeenAt"]?.toMillis(), STARTED_AT.toMillis());
  assert.ok("notify" in (r?.["images"] ?? {}));
};

emulatorTest("今回の画像が前回の画像と違えば、新しい変化として通知用の画像を作る", async (db) => {
  const h = harness(db);
  await seedPrev(db, h, markedPng(100, 100, 40, 0));
  await seedChangedToday(db, h, markedPng(100, 100, 40, 50));
  await notCarried(db, h);
});

emulatorTest("前回の見た目の最新の判断が承認なら、持ち越さない", async (db) => {
  const h = harness(db);
  await seedPrev(db, h, markedPng(100, 100));
  await db.collection("approvals").doc("a1").set({ runId: PREV, siteId: "s1", resultId: idOf("s1", "/b"), scope: "visual", decision: "reject", at: Timestamp.fromMillis(1) });
  await db.collection("approvals").doc("a2").set({ runId: PREV, siteId: "s1", resultId: idOf("s1", "/b"), scope: "visual", decision: "approve", at: Timestamp.fromMillis(2) });
  await seedChangedToday(db, h, markedPng(100, 100));
  await notCarried(db, h);
});

emulatorTest("前回の見た目の最新の判断が差し戻しなら、同じ変化を持ち越す", async (db) => {
  const h = harness(db);
  await seedPrev(db, h, markedPng(100, 100));
  await db.collection("approvals").doc("a1").set({ runId: PREV, siteId: "s1", resultId: idOf("s1", "/b"), scope: "visual", decision: "approve", at: Timestamp.fromMillis(1) });
  await db.collection("approvals").doc("a2").set({ runId: PREV, siteId: "s1", resultId: idOf("s1", "/b"), scope: "visual", decision: "reject", at: Timestamp.fromMillis(2) });
  await seedChangedToday(db, h, markedPng(100, 100));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.equal((await result(db, idOf("s1", "/b")))?.["carriedFrom"], PREV);
});

for (const [name, over, png] of [
  ["前回の変化が別の版の基準画像に対するものだった（あいだの承認で基準画像が変わった）", { baselineVersion: 2 }, markedPng(100, 100)],
  ["前回のシャードが ok でない", { shardStatus: "failed" }, markedPng(100, 100)],
  ["前回の run が集計を終えていない", { state: "active" }, markedPng(100, 100)],
  ["前回の画像が読めない", {}, undefined],
] as const) {
  emulatorTest(`${name}ときは、新しい変化として扱う`, async (db) => {
    const h = harness(db);
    await seedPrev(db, h, png, over);
    await seedChangedToday(db, h, markedPng(100, 100));
    await notCarried(db, h);
  });
}

emulatorTest("notify: false のサイトには通知用の画像を作らず、keepAllImages のサイトは unchanged の撮影画像も残す", async (db) => {
  await seed(db, { siteOver: { notify: false, keepAllImages: true } });
  const h = harness(db);
  const same = await seedBaseline(db, "s1", "/");
  const diff = await seedBaseline(db, "s1", "/b");
  putBase(h, same, solidPng(100, 100));
  putBase(h, diff, solidPng(100, 100));
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/", "/b"]));
  putShot(h, "s1", "/", solidPng(100, 100));
  putShot(h, "s1", "/b", markedPng(100, 100));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.deepEqual((await result(db, idOf("s1", "/")))?.["images"], { shot: artifact("s1", "/", "shot") });
  assert.equal("notify" in ((await result(db, idOf("s1", "/b")))?.["images"] ?? {}), false);
});

emulatorTest("一覧が上限で切られたページは総件数と truncated を持ち、healthIssues が空でも総件数があれば finalize の needsDecision.health に入り、result は 1 MiB を超えない", async (db) => {
  await seed(db);
  const h = harness(db);
  const big = "x".repeat(500);
  const m = okManifest("s1", ["/"]);
  putJson(h.capture, manifestPathOf("s1"), { ...m, pages: [mPage("s1", "/", {
    healthIssues: { items: [], total: 3 },
    console: { items: Array.from({ length: 50 }, () => big), total: 80 },
    httpStatus: 200,
    error: "TimeoutError",
  })] });
  putShot(h, "s1", "/", solidPng(10, 10));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  const r = await result(db, idOf("s1", "/"));
  assert.equal(r?.["healthIssuesTotal"], 3);
  assert.equal(r?.["consoleTotal"], 80);
  assert.deepEqual(r?.["truncated"], { healthIssues: true, console: true });
  assert.deepEqual(r?.["errors"]?.["httpStatus"], 200);
  assert.deepEqual(r?.["errors"]?.["pageError"], "TimeoutError");
  assert.ok(Buffer.byteLength(JSON.stringify(r)) < 1024 * 1024);
  const finalized = await finalizeRun({ db, now: () => new Date("2026-01-02T00:00:00Z") }, RUN, EXEC);
  assert.ok(finalized.kind === "finalized" && finalized.summary.needsDecision.health.includes(idOf("s1", "/")));
});

emulatorTest("requests.ndjson が無い・5MiB を超えるときは写さずに警告し、シャードは ok のまま requestLogPath を持たない", async (db) => {
  for (const [runId, bytes] of [["r-none", undefined], ["r-big", Buffer.alloc(5 * 1024 * 1024 + 1, 0x41)]] as const) {
    await seed(db, { runId });
    const h = harness(db);
    putJson(h.capture, manifestPathOf("s1", runId), okManifest("s1", ["/"], { runId }));
    putShot(h, "s1", "/", solidPng(10, 10), runId);
    if (bytes !== undefined) h.capture.objects.set(captureRequestsPath(outDirOf("s1", runId)), { bytes });
    assert.equal(await runIngest(h.deps, [runId, EXEC], taskEnv()), 0);
    const shard = await shardDoc(db, "s1_prod", runId);
    assert.equal(shard?.["status"], "ok", runId);
    assert.equal("requestLogPath" in (shard ?? {}), false, runId);
    assert.ok(h.logs.some((l) => l.event === "requests_log_skipped"), runId);
  }
});

emulatorTest("同じ task をやり直しても、同じ内容の results に当たって成功する", async (db) => {
  await seed(db);
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/"]));
  putShot(h, "s1", "/", solidPng(10, 10));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.equal((await shardDoc(db, "s1_prod"))?.["status"], "ok");
  assert.equal(failedEvents(h).length, 0);
});

emulatorTest("同じ ID の違う内容の result が既にあれば、ingest_failed にする", async (db) => {
  await seed(db);
  await db.collection("runs").doc(RUN).collection("results").doc(idOf("s1", "/")).set({ status: "unchanged" });
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/"]));
  putShot(h, "s1", "/", solidPng(10, 10));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.equal((await shardDoc(db, "s1_prod"))?.["error"], "ingest_failed");
});

emulatorTest("results を作る途中でフェンスが外れたら、残りもシャードも書かずに 0 で終わる", async (db) => {
  await seed(db);
  const h = harness(db);
  let writes = 0;
  const artifacts: ArtifactsBucket = {
    read: h.artifacts.read,
    write: async (path, bytes, contentType) => {
      writes++;
      if (writes === 2) await db.collection("locks").doc("s1_prod").set({ runId: "other", workflowExecution: "exec-other" });
      await h.artifacts.write(path, bytes, contentType);
    },
  };
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/a", "/b"]));
  putShot(h, "s1", "/a", solidPng(10, 10));
  putShot(h, "s1", "/b", solidPng(10, 10));
  assert.equal(await runIngest({ ...h.deps, artifacts }, [RUN, EXEC], taskEnv()), 0);
  assert.equal((await result(db, idOf("s1", "/a")))?.["status"], "new");
  assert.equal(await result(db, idOf("s1", "/b")), undefined);
  assert.equal(await shardDoc(db, "s1_prod"), undefined);
});

emulatorTest("上限内の画像を持つ unstable・too_tall のページは、理由のまま unconfirmed にし、撮影画像を残す", async (db) => {
  await seed(db);
  const h = harness(db);
  const m = okManifest("s1", ["/u", "/t"]);
  putJson(h.capture, manifestPathOf("s1"), { ...m, pages: [mPage("s1", "/u", { unconfirmedReason: "unstable" }), mPage("s1", "/t", { unconfirmedReason: "too_tall" })] });
  putShot(h, "s1", "/u", solidPng(10, 10));
  putShot(h, "s1", "/t", solidPng(10, 10));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  for (const [path, reason] of [["/u", "unstable"], ["/t", "too_tall"]] as const) {
    const r = await result(db, idOf("s1", path));
    assert.equal(r?.["unconfirmedReason"], reason);
    assert.deepEqual(r?.["images"], { shot: artifact("s1", path, "shot") });
  }
});

emulatorTest("前回の候補の先頭が集計を終えていなければ、その前の集計済みの毎日の見守りから持ち越す", async (db) => {
  const h = harness(db);
  await seedPrev(db, h, markedPng(100, 100));
  await seed(db, { runId: "daily-20251231-2", state: "active", extra: { startedAt: Timestamp.fromDate(new Date("2025-12-31T12:00:00Z")) } });
  await db.collection("locks").doc("s1_prod").delete();
  await seedChangedToday(db, h, markedPng(100, 100));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.equal((await result(db, idOf("s1", "/b")))?.["carriedFrom"], PREV);
});

emulatorTest("持ち越した changed のページも、同じ task のやり直しで同じ内容になって成功する", async (db) => {
  const h = harness(db);
  await seedPrev(db, h, markedPng(100, 100));
  await seedChangedToday(db, h, markedPng(100, 100));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  const first = await result(db, idOf("s1", "/b"));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.deepEqual(await result(db, idOf("s1", "/b")), first);
  assert.equal(failedEvents(h).length, 0);
  assert.equal((await shardDoc(db, "s1_prod"))?.["status"], "ok");
});

// ---- status: ok の取り込み（「前」と「後」） ----

emulatorTest("release-before は判定せずに captured を作って撮影画像を残し、stgVersionBefore を記録して finalize が run に写す", async (db) => {
  await seed(db, { kind: "release-before", env: "stg", siteOver: { kind: "app" } });
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s1", RUN, "stg"), { ...okManifest("s1", ["/"], { env: "stg" }), stgVersionBefore: SHA_A });
  h.capture.objects.set(captureImagePath(outDirOf("s1", RUN, "stg"), refOf("s1", "/", { env: "stg" })), { bytes: solidPng(10, 10) });
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  const r = await result(db, resultId(refOf("s1", "/", { env: "stg" })));
  assert.equal(r?.["status"], "captured");
  assert.equal("baselineVersion" in (r ?? {}), false);
  assert.ok(typeof r?.["images"]?.["shot"] === "string");
  assert.equal((await shardDoc(db, "s1_stg"))?.["stgVersionBefore"], SHA_A);
  await finalizeRun({ db, now: () => new Date("2026-01-02T00:00:00Z") }, RUN, EXEC);
  assert.equal((await db.collection("runs").doc(RUN).get()).get("stgVersionBefore"), SHA_A);
});

emulatorTest("update-before は、retired でない基準画像の版を baselineVersion に記録し、missing を作らない", async (db) => {
  await seed(db, { kind: "update-before" });
  await seedBaseline(db, "s1", "/", { version: 4 });
  await seedBaseline(db, "s1", "/gone");
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/"]));
  putShot(h, "s1", "/", solidPng(10, 10));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  const r = await result(db, idOf("s1", "/"));
  assert.equal(r?.["status"], "captured");
  assert.equal(r?.["baselineVersion"], 4);
  assert.equal(await resultCount(db), 1);
});

const BEFORE = "ui-s1-update-before-00000000-0000-0000-0000-000000000001";
async function seedBefore(
  db: Firestore, h: Harness, pages: readonly { path: string; status?: string; png?: Buffer; baselineVersion?: number; role?: string }[],
  over: Readonly<{ state?: string; env?: "prod" | "stg"; shardStatus?: string }> = {},
) {
  const env = over.env ?? "prod";
  await seed(db, { runId: BEFORE, kind: "update-before", env, state: over.state ?? "notified" });
  await db.collection("locks").doc(`s1_${env}`).delete();
  await db.collection("runs").doc(BEFORE).collection("shards").doc(`s1_${env}`).set({ status: over.shardStatus ?? "ok", ingest: "ok" });
  for (const p of pages) {
    const ref = refOf("s1", p.path, { env, ...(p.role === undefined ? {} : { role: p.role }) });
    const shot = artifactImagePath("public", BEFORE, EXEC, ref, "shot");
    if (p.png !== undefined) h.artifacts.objects.set(shot, { bytes: p.png });
    await db.collection("runs").doc(BEFORE).collection("results").doc(resultId(ref)).set({
      url: `${baseUrlOf("s1")}${p.path}`, siteId: "s1", env, role: ref.role, viewport: "desktop", status: p.status ?? "captured",
      images: p.png === undefined ? {} : { shot }, ...(p.baselineVersion === undefined ? {} : { baselineVersion: p.baselineVersion }),
      healthIssues: [], regions: [], baselineKey: resultId(ref), errors: { console: [], failedResources: [] }, blockedRequests: [], ignoreCandidates: [], firstSeenAt: STARTED_AT,
    });
  }
}
const afterRun = (db: Firestore, kind: "update-after" | "release-after" = "update-after", env: "prod" | "stg" = "prod") =>
  seed(db, { kind, env, ...(kind === "release-after" ? { siteOver: { kind: "app" } } : {}), extra: { beforeRunId: BEFORE } });

emulatorTest("update-after は「前」と比べて unchanged・changed・new・no_before を作り、今回の URL に無い「前」のページを missing にし、通知用の画像を作らない", async (db) => {
  const h = harness(db);
  await seedBefore(db, h, [
    { path: "/a", png: solidPng(50, 50) },
    { path: "/b", png: solidPng(50, 50) },
    { path: "/c", status: "unconfirmed" },
    { path: "/gone", png: solidPng(50, 50) },
    { path: "/a", png: solidPng(50, 50), role: "admin" },
  ]);
  await afterRun(db);
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/a", "/b", "/c", "/n"]));
  putShot(h, "s1", "/a", solidPng(50, 50));
  putShot(h, "s1", "/b", markedPng(50, 50));
  putShot(h, "s1", "/c", solidPng(50, 50));
  putShot(h, "s1", "/n", solidPng(50, 50));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.equal((await result(db, idOf("s1", "/a")))?.["status"], "unchanged");
  const changed = await result(db, idOf("s1", "/b"));
  assert.equal(changed?.["status"], "changed");
  assert.deepEqual(Object.keys(changed?.["images"] ?? {}).sort(), ["base", "diff", "shot"]);
  assert.equal(changed?.["beforeMatchesBaseline"], false);
  const noBefore = await result(db, idOf("s1", "/c"));
  assert.equal(noBefore?.["status"], "unconfirmed");
  assert.equal(noBefore?.["unconfirmedReason"], "no_before");
  assert.ok(typeof noBefore?.["images"]?.["shot"] === "string");
  assert.equal((await result(db, idOf("s1", "/n")))?.["status"], "new");
  assert.equal((await result(db, idOf("s1", "/gone")))?.["status"], "missing");
  assert.equal((await result(db, idOf("s1", "/a", { role: "admin" })))?.["status"], "missing");
  assert.equal(await resultCount(db), 6);
});

emulatorTest("update-after の changed は、「前」の画像が「前」の時点の基準画像と同じときだけ beforeMatchesBaseline を true にし、「前」の baselineVersion を写す", async (db) => {
  const h = harness(db);
  await seedBefore(db, h, [
    { path: "/same", png: solidPng(50, 50), baselineVersion: 3 },
    { path: "/differs", png: solidPng(50, 50), baselineVersion: 3 },
    { path: "/nobase", png: solidPng(50, 50), baselineVersion: 3 },
    { path: "/broken", png: solidPng(50, 50), baselineVersion: 3 },
  ]);
  h.baselines.objects.set(baselineObjectPath(refOf("s1", "/broken"), 3), { bytes: Buffer.from("not a png at all, really not") });
  h.baselines.objects.set(baselineObjectPath(refOf("s1", "/same"), 3), { bytes: solidPng(50, 50) });
  h.baselines.objects.set(baselineObjectPath(refOf("s1", "/differs"), 3), { bytes: markedPng(50, 50) });
  await afterRun(db);
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/same", "/differs", "/nobase", "/broken"]));
  for (const p of ["/same", "/differs", "/nobase", "/broken"]) putShot(h, "s1", p, markedPng(50, 50, 20, 10));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  for (const [p, want] of [["/same", true], ["/differs", false], ["/nobase", false], ["/broken", false]] as const) {
    const r = await result(db, idOf("s1", p));
    assert.equal(r?.["status"], "changed", p);
    assert.equal(r?.["beforeMatchesBaseline"], want, p);
    assert.equal(r?.["baselineVersion"], 3, p);
  }
});

emulatorTest("release-after は「前」と比べ、beforeMatchesBaseline も通知用の画像も持たない", async (db) => {
  const h = harness(db);
  await seedBefore(db, h, [{ path: "/", png: solidPng(50, 50) }], { env: "stg" });
  await afterRun(db, "release-after", "stg");
  putJson(h.capture, manifestPathOf("s1", RUN, "stg"), okManifest("s1", ["/"], { env: "stg" }));
  h.capture.objects.set(captureImagePath(outDirOf("s1", RUN, "stg"), refOf("s1", "/", { env: "stg" })), { bytes: markedPng(50, 50) });
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  const r = await result(db, resultId(refOf("s1", "/", { env: "stg" })));
  assert.equal(r?.["status"], "changed");
  assert.equal("beforeMatchesBaseline" in (r ?? {}), false);
  assert.equal("notify" in (r?.["images"] ?? {}), false);
});

emulatorTest("今回の URL にあって maxPages で撮らなかった「前」のページは、結果を作らない", async (db) => {
  const h = harness(db);
  await seedBefore(db, h, [{ path: "/a", png: solidPng(50, 50) }, { path: "/later", png: solidPng(50, 50) }]);
  await seed(db, { kind: "update-after", siteOver: { pages: { maxPages: 1 } }, extra: { beforeRunId: BEFORE } });
  putJson(h.capture, manifestPathOf("s1"), { ...okManifest("s1", ["/a", "/later"]), skippedUrlCount: 1, pages: [mPage("s1", "/a")] });
  putShot(h, "s1", "/a", solidPng(50, 50));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.equal((await shardDoc(db, "s1_prod"))?.["status"], "ok");
  assert.equal(await resultCount(db), 1);
});

for (const [name, setup] of [
  ["「後」の run に beforeRunId が無い", async (db: Firestore, h: Harness) => { await seedBefore(db, h, []); await seed(db, { kind: "update-after" }); }],
  ["「前」の run が無い", async (db: Firestore) => { await seed(db, { kind: "update-after", extra: { beforeRunId: "missing" } }); }],
  ["「前」の run が集計を終えていない", async (db: Firestore, h: Harness) => { await seedBefore(db, h, [], { state: "active" }); await afterRun(db); }],
  ["「前」の run の環境が違う", async (db: Firestore, h: Harness) => { await seedBefore(db, h, [], { env: "stg" }); await afterRun(db); }],
  ["「前」のシャードを取り込めていない", async (db: Firestore, h: Harness) => { await seedBefore(db, h, [], { shardStatus: "failed" }); await afterRun(db); }],
  ["「前」の captured の結果に画像が無い", async (db: Firestore, h: Harness) => { await seedBefore(db, h, [{ path: "/" }]); await afterRun(db); }],
] as const) {
  emulatorTest(`${name}ときは、全ページを new にせず ingest_failed にする`, async (db) => {
    const h = harness(db);
    await setup(db, h);
    putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/"]));
    putShot(h, "s1", "/", solidPng(10, 10));
    assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
    assert.equal((await shardDoc(db, "s1_prod"))?.["error"], "ingest_failed");
    assert.equal(await resultCount(db), 0);
  });
}

// ---- 細工した画像と、失敗の経路 ----

emulatorTest("2 つ目の IHDR やインターレースを持つ撮影画像は、デコードせずにシャードを ingest_failed にする", async (db) => {
  for (const [runId, png] of [["r-2ihdr", headerOnlyPng(10, 10, { extraIhdr: true })], ["r-interlace", headerOnlyPng(10, 10, { interlace: 1 })]] as const) {
    await seed(db, { runId });
    const h = harness(db);
    putJson(h.capture, manifestPathOf("s1", runId), okManifest("s1", ["/"], { runId }));
    putShot(h, "s1", "/", png, runId);
    assert.equal(await runIngest(h.deps, [runId, EXEC], taskEnv()), 0);
    assert.equal((await shardDoc(db, "s1_prod", runId))?.["error"], "ingest_failed", runId);
  }
});

emulatorTest("比較元の画像も、デコードしてよい形と上限を確かめ、外れればデコードせずに ingest_failed にする", async (db) => {
  for (const [runId, base] of [["r-int", headerOnlyPng(10, 10, { interlace: 1 })], ["r-huge", headerOnlyPng(4 * 1440 + 1, 10)]] as const) {
    await seed(db, { runId });
    const ref = await seedBaseline(db, "s1", "/");
    const h = harness(db);
    putBase(h, ref, base);
    putJson(h.capture, manifestPathOf("s1", runId), okManifest("s1", ["/"], { runId }));
    putShot(h, "s1", "/", solidPng(10, 10), runId);
    assert.equal(await runIngest(h.deps, [runId, EXEC], taskEnv()), 0);
    assert.equal((await shardDoc(db, "s1_prod", runId))?.["error"], "ingest_failed", runId);
  }
});

emulatorTest("前回の画像がデコードしてよい形でなければ、デコードせずに新しい変化として扱う", async (db) => {
  const h = harness(db);
  await seedPrev(db, h, headerOnlyPng(10, 10, { extraIhdr: true }));
  await seedChangedToday(db, h, markedPng(100, 100));
  await notCarried(db, h);
});

emulatorTest("「前」の時点の基準画像を読むときに GCS が例外を投げたら、ingest_failed にする", async (db) => {
  const h = harness(db);
  await seedBefore(db, h, [{ path: "/", png: solidPng(50, 50), baselineVersion: 3 }]);
  await afterRun(db);
  h.baselines.failOn.add(baselineObjectPath(refOf("s1", "/"), 3));
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/"]));
  putShot(h, "s1", "/", markedPng(50, 50));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.equal((await shardDoc(db, "s1_prod"))?.["error"], "ingest_failed");
});

emulatorTest("requests.ndjson を読むときに GCS が例外を投げたら、ingest_failed にする", async (db) => {
  await seed(db);
  const h = harness(db);
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/"]));
  putShot(h, "s1", "/", solidPng(10, 10));
  h.capture.failOn.add(captureRequestsPath(outDirOf("s1")));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.equal((await shardDoc(db, "s1_prod"))?.["error"], "ingest_failed");
});

emulatorTest("取り込みの task が shards を書かずに終わったシャードは、status も ingest も無いまま finalize の failedShards に入る", async (db) => {
  await seed(db);
  const h = harness(db);
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv(0, "vg-ingest-other")), 0);
  assert.equal(await shardDoc(db, "s1_prod"), undefined);
  const finalized = await finalizeRun({ db, now: () => new Date("2026-01-02T00:00:00Z") }, RUN, EXEC);
  assert.ok(finalized.kind === "finalized" && finalized.summary.failedShards.includes("s1_prod"));
  assert.ok(finalized.kind === "finalized" && finalized.shardFailed.includes("s1_prod"));
});

test("artifactsBucketApi の書き込みは、一時的な失敗を待ちを伸ばしながら 3 回まで試し、直らない失敗はやり直さない", async () => {
  let calls = 0;
  let failWith: () => unknown = () => new Error("通信の切断");
  let failures = 2;
  const bucket = {
    file: () => ({
      metadata: {},
      save: async () => { calls++; if (calls <= failures) throw failWith(); },
      getMetadata: async () => [{}] as const,
      download: async () => [Buffer.alloc(0)] as const,
    }),
  };
  const waits: number[] = [];
  const api = artifactsBucketApi(bucket, async (ms) => void waits.push(ms));
  await api.write("p", new Uint8Array([1]), "image/png");
  assert.equal(calls, 3);
  assert.deepEqual(waits, [1_000, 2_000]);

  calls = 0;
  failures = 3;
  failWith = () => Object.assign(new Error("503"), { code: 503 });
  await assert.rejects(api.write("p", new Uint8Array([1]), "image/png"));
  assert.equal(calls, 3);

  calls = 0;
  failWith = () => Object.assign(new Error("403"), { code: 403 });
  await assert.rejects(api.write("p", new Uint8Array([1]), "image/png"));
  assert.equal(calls, 1);
});

emulatorTest("比較元は設定の高さの上限では確かめず、設定を下げる前の背の高い基準画像とも比べて changed にする", async (db) => {
  await seed(db, { siteOver: { threshold: { maxHeightPx: { desktop: 1_000 } } } });
  const ref = await seedBaseline(db, "s1", "/");
  const h = harness(db);
  putBase(h, ref, solidPng(10, 2_000));
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/"]));
  putShot(h, "s1", "/", solidPng(10, 500));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  const r = await result(db, idOf("s1", "/"));
  assert.equal(r?.["status"], "changed");
  assert.equal(r?.["heightDelta"], -1_500);
});

emulatorTest("形は通るがデコードできない画像は、new として写さず ingest_failed にする（承認で基準画像にさせない）", async (db) => {
  await seed(db);
  const h = harness(db);
  const broken = Buffer.from(solidPng(10, 10));
  broken[broken.length - 20] ^= 0xff;
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/"]));
  putShot(h, "s1", "/", broken);
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.equal((await shardDoc(db, "s1_prod"))?.["error"], "ingest_failed");
  assert.equal(h.artifacts.objects.size, 0);
  assert.ok(typeof failedEvents(h)[0]?.fields["stack"] === "string");
});

emulatorTest("待っている途中で別の実行名が書かれたら、何も書かずに 0 で終わる", async (db) => {
  await seed(db, { ingestExecution: null });
  const h = harness(db, {
    sleep: async () => { await db.collection("runs").doc(RUN).update({ ingestExecution: "vg-ingest-other" }); },
  });
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/"]));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.equal(h.capture.reads.size, 0);
  assert.equal(await shardDoc(db, "s1_prod"), undefined);
});

emulatorTest("task の番号が巨大でも、件数以上として何もせずに 0 で終わる", async (db) => {
  await seed(db);
  const h = harness(db);
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv("99999999999999999999")), 0);
  assert.equal(h.capture.reads.size, 0);
});

// ---- 比べ直し（vg rediff）。取り込みの種と偽の GCS を共用するため、ここに置く ----

/** 白地に幅 4px の黒い縦の帯を x に置いた 100x300 の画像。x を 2 ずらすと、shiftTolerancePx 2 では位置ずれとして消え、1 以下では変化になる */
const barPng = (x: number): Buffer => {
  const width = 100, height = 300;
  const data = new Uint8Array(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) for (let dx = 0; dx < 4; dx++) data.set([0, 0, 0, 255], (y * width + x + dx) * 4);
  return encodePng({ width, height, data });
};

type RediffHarness = Readonly<{ deps: MadeDeps; progress: string[]; closed: () => number }>;
function rediffDeps(db: Firestore, h: Harness): RediffHarness {
  const progress: string[] = [];
  let closed = 0;
  return { deps: { db, artifacts: h.artifacts, baselines: h.baselines, progress: (l) => void progress.push(l), close: async () => void closed++ }, progress, closed: () => closed };
}
const rediffArgs = (argv: readonly string[] = []): RediffArgs => {
  const a = parseRediffArgs(["--project", "vg-test-1", "--run", RUN, ...argv]);
  assert.ok(Result.isSuccess(a), JSON.stringify(a));
  return a.value;
};
async function rediffOk(db: Firestore, h: Harness, argv: readonly string[] = []) {
  const r = await rediff(rediffDeps(db, h).deps, rediffArgs(argv));
  assert.ok(Result.isSuccess(r), JSON.stringify(r));
  return r.value;
}
/** IHDR の直後に長さ 0 の gAMA を差し込んだ PNG。形の検査は通り、pngjs が Buffer の範囲外を読んで code 付きの RangeError を投げる */
const withEmptyGama = (png: Buffer): Buffer => {
  const at = 8 + 25;
  const chunk = Buffer.alloc(12);
  chunk.write("gAMA", 4, "latin1");
  return Buffer.concat([png.subarray(0, at), chunk, png.subarray(at)]);
};
/** 取り込みの読み取りの記録を消す（比べ直しが読んだものだけを見るため） */
const clearReads = (h: Harness) => {
  h.artifacts.reads.clear();
  h.baselines.reads.clear();
};
/** 取り込みが書いたものを丸ごと控える（比べ直しが何も書かないことを確かめる） */
async function written(db: Firestore, h: Harness) {
  const results = await db.collection("runs").doc(RUN).collection("results").get();
  return {
    results: results.docs.map((d) => [d.id, JSON.stringify(d.data())]),
    run: JSON.stringify((await db.collection("runs").doc(RUN).get()).data()),
    artifacts: [...h.artifacts.objects].map(([k, v]) => [k, v.bytes.toString("base64")]),
    baselines: [...h.baselines.objects].map(([k, v]) => [k, v.bytes.toString("base64")]),
  };
}

/**
 * keepAllImages の毎日の見守りを取り込む: / は unchanged、/b は changed、/s は 2px の位置ずれだけの unchanged。
 * shiftTolerancePx を既定（1）から変えておき、比べ直しが既定値ではなく取り込んだときの設定の値を使うことを確かめる
 */
async function ingestKeepAll(db: Firestore): Promise<Harness> {
  await seed(db, { siteOver: { keepAllImages: true, threshold: { shiftTolerancePx: 2 } } });
  const h = harness(db);
  putBase(h, await seedBaseline(db, "s1", "/"), solidPng(100, 300));
  putBase(h, await seedBaseline(db, "s1", "/b"), solidPng(100, 300));
  putBase(h, await seedBaseline(db, "s1", "/s"), barPng(50));
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/", "/b", "/s"]));
  putShot(h, "s1", "/", solidPng(100, 300));
  putShot(h, "s1", "/b", markedPng(100, 300));
  putShot(h, "s1", "/s", barPng(52));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  assert.deepEqual([(await result(db, idOf("s1", "/")))?.["status"], (await result(db, idOf("s1", "/b")))?.["status"], (await result(db, idOf("s1", "/s")))?.["status"]], ["unchanged", "changed", "unchanged"]);
  clearReads(h);
  return h;
}

emulatorTest("取り込みと同じ閾値で比べ直すと、keepAllImages の unchanged と changed を全件比べ直し、判定の変わるページは 0 件で、何も書かない", async (db) => {
  const h = await ingestKeepAll(db);
  const before = await written(db, h);
  const r = rediffDeps(db, h);
  const result = await rediff(r.deps, rediffArgs());
  assert.ok(Result.isSuccess(result), JSON.stringify(result));
  const report = result.value;
  assert.deepEqual(r.progress, ["サイト s1: results 3 件を読みました"]);
  assert.equal(report.sites.length, 1);
  const site = report.sites[0]!;
  assert.deepEqual(site.flips, []);
  assert.equal(site.same, 3);
  assert.deepEqual(site.skipped, {});
  assert.deepEqual(site.used, site.configured);
  assert.deepEqual(await written(db, h), before);
});

emulatorTest("minRegionPx を大きくすると changed が unchanged に、shiftTolerancePx を下げると位置ずれのページが changed になる", async (db) => {
  const h = await ingestKeepAll(db);
  const larger = (await rediffOk(db, h, ["--min-region-px", "100000"])).sites[0]!;
  assert.deepEqual(larger.flips.map((f) => [f.resultId, f.was, f.now]), [[idOf("s1", "/b"), "changed", "unchanged"]]);
  assert.equal(larger.used.minRegionPx, 100000);
  assert.equal(larger.configured.minRegionPx, 400);
  const strict = (await rediffOk(db, h, ["--shift-tolerance", "0"])).sites[0]!;
  const flip = strict.flips.find((f) => f.resultId === idOf("s1", "/s"));
  assert.deepEqual([flip?.was, flip?.now, flip?.regionCount], ["unchanged", "changed", 1]);
  assert.deepEqual([flip?.base, flip?.shot], [{ bucket: "baselines", path: baselineObjectPath(refOf("s1", "/s"), 1) }, { bucket: "artifacts", path: artifact("s1", "/s", "shot") }]);
  assert.equal(strict.flips.length, 1);
  assert.equal(strict.same, 2);
});

emulatorTest("取り込みの後に基準画像の版が進んでも、unchanged は取り込みが比べた版と比べる", async (db) => {
  const h = await ingestKeepAll(db);
  const ref = refOf("s1", "/");
  await seedBaseline(db, "s1", "/", { version: 2 });
  putBase(h, ref, markedPng(100, 300), 2);
  const site = (await rediffOk(db, h)).sites[0]!;
  assert.deepEqual(site.flips, []);
  assert.ok(h.baselines.reads.has(baselineObjectPath(ref, 1)));
  assert.equal(h.baselines.reads.has(baselineObjectPath(ref, 2)), false);
  // changed は基準画像ではなく、取り込みが写した比較元と比べる
  assert.ok(h.artifacts.reads.has(artifact("s1", "/b", "base")));
  assert.equal(h.baselines.reads.has(baselineObjectPath(refOf("s1", "/b"), 1)), false);
});

emulatorTest("update-after の changed は取り込みが写した比較元（images.base）と比べ、unchanged は「前」と比べたものとして数える", async (db) => {
  const h = harness(db);
  await seedBefore(db, h, [{ path: "/a", png: solidPng(50, 50) }, { path: "/b", png: solidPng(50, 50) }]);
  await afterRun(db);
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", ["/a", "/b"]));
  putShot(h, "s1", "/a", solidPng(50, 50));
  putShot(h, "s1", "/b", markedPng(50, 50));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  clearReads(h);
  const site = (await rediffOk(db, h)).sites[0]!;
  assert.equal(site.same, 1);
  assert.deepEqual(site.skipped, { after_unchanged: 1 });
  assert.ok(h.artifacts.reads.has(artifact("s1", "/b", "base")));
});

emulatorTest("比べ直せないページは止めずに理由ごとに数え（残していない撮影画像・消えた画像・消えた古い版・上限を超えるか読めない画像・形の崩れた文書）、比べ直しの対象でない status の文書は数えない", async (db) => {
  await seed(db, { siteOver: { keepAllImages: true } });
  const h = harness(db);
  const paths = ["/noshot", "/gone-base", "/nover", "/b-gone", "/b-junk", "/b-header", "/b-big", "/b-gama", "/b-ok"];
  for (const p of paths) putBase(h, await seedBaseline(db, "s1", p), solidPng(100, 300));
  putJson(h.capture, manifestPathOf("s1"), okManifest("s1", paths));
  for (const p of paths) putShot(h, "s1", p, p.startsWith("/b-") ? markedPng(100, 300) : solidPng(100, 300));
  assert.equal(await runIngest(h.deps, [RUN, EXEC], taskEnv()), 0);
  const results = db.collection("runs").doc(RUN).collection("results");
  await results.doc(idOf("s1", "/noshot")).update({ "images.shot": FieldValue.delete() });
  h.baselines.objects.delete(baselineObjectPath(refOf("s1", "/gone-base"), 1));
  await results.doc(idOf("s1", "/nover")).update({ baselineVersion: FieldValue.delete() });
  h.artifacts.objects.delete(artifact("s1", "/b-gone", "shot"));
  h.artifacts.objects.set(artifact("s1", "/b-junk", "base"), { bytes: Buffer.from("not a png") });
  h.artifacts.objects.set(artifact("s1", "/b-header", "base"), { bytes: headerOnlyPng(100, 300) });
  h.artifacts.objects.set(artifact("s1", "/b-big", "base"), { bytes: Buffer.alloc(IMAGE_MAX_BYTES + 1) });
  h.artifacts.objects.set(artifact("s1", "/b-gama", "base"), { bytes: withEmptyGama(solidPng(100, 300)) });
  await results.doc("s1_prod_new-bad-id").set({ siteId: "s1", status: "new" });
  await results.doc("s1_prod_bad-id").set({ url: "https://s1.example.com/x", siteId: "s1", status: "changed", images: {} });
  await results.doc(idOf("s1", "/no-images")).set({ url: "https://s1.example.com/no-images", siteId: "s1", status: "changed", images: {} });
  await results.doc(idOf("s1", "/odd-path")).set({ url: "https://s1.example.com/odd-path", siteId: "s1", status: "changed", images: { shot: "$(touch x).png", base: artifact("s1", "/b-ok", "base") } });
  const before = await written(db, h);
  const site = (await rediffOk(db, h)).sites[0]!;
  assert.deepEqual(site.skipped, { no_shot: 1, baseline_missing: 1, malformed: 4, artifact_missing: 1, unreadable_image: 4 });
  assert.equal(site.same, 1);
  assert.deepEqual(site.flips, []);
  assert.deepEqual(await written(db, h), before);
});

emulatorTest("画面と集計が数えないシャードのサイトは、残っている results を比べ直さず、シャードの状態を添える", async (db) => {
  const h = await ingestKeepAll(db);
  await db.collection("runs").doc(RUN).collection("shards").doc("s1_prod").update({ ingest: "failed", status: "failed" });
  const site = (await rediffOk(db, h)).sites[0]!;
  assert.equal(site.uncounted, "status=failed ingest=failed");
  assert.deepEqual([site.flips, site.same, site.skipped], [[], 0, {}]);
  assert.equal(h.artifacts.reads.size + h.baselines.reads.size, 0);
  await db.collection("runs").doc(RUN).collection("shards").doc("s1_prod").delete();
  assert.equal((await rediffOk(db, h)).sites[0]!.uncounted, "記録が無いか読めない");
});

emulatorTest("run が無い・--site が run に無い・configSnapshot にサイトの閾値が無いか崩れているなら failed、範囲外の上書きは画像を読まずに usage", async (db) => {
  const missing = await rediff(rediffDeps(db, harness(db)).deps, rediffArgs());
  assert.deepEqual(Result.isFailure(missing) ? missing.error.kind : "ok", "failed");
  const h = await ingestKeepAll(db);
  const run = db.collection("runs").doc(RUN);
  const kindOf = async (argv: readonly string[]) => {
    const r = await rediff(rediffDeps(db, h).deps, rediffArgs(argv));
    return Result.isFailure(r) ? r.error.kind : "ok";
  };
  assert.equal(await kindOf(["--site", "s9"]), "failed");
  for (const argv of [["--pixel-threshold", "2"], ["--dilate=-1"], ["--min-region-px", "0"], ["--shift-tolerance", "1.5"]]) {
    assert.equal(await kindOf(argv), "usage", argv.join(" "));
  }
  assert.equal(h.artifacts.reads.size + h.baselines.reads.size, 0);
  await run.update({ "configSnapshot.s1.threshold.minRegionPx": "x" });
  assert.equal(await kindOf([]), "failed");
  await run.update({ "configSnapshot.s1.threshold": FieldValue.delete() });
  assert.equal(await kindOf([]), "failed");
  await run.update({ "configSnapshot.s1": FieldValue.delete() });
  assert.equal(await kindOf([]), "failed");
  assert.equal(h.artifacts.reads.size + h.baselines.reads.size, 0);
});

emulatorTest("rediffCommand は、比べ直し終えれば 0、止まれば 1、範囲外の上書きなら 2、GCS の読み取りの例外なら 1 で終わり、どれも接続を閉じる", async (db) => {
  const h = await ingestKeepAll(db);
  const run = async (argv: readonly string[]) => {
    const r = rediffDeps(db, h);
    const out: string[] = [], err: string[] = [];
    const code = await rediffCommand(["--project", "vg-test-1", "--run", RUN, ...argv], () => r.deps, { out: (t) => void out.push(t), err: (t) => void err.push(t) });
    return { code, out: out.join(""), err: err.join(""), closed: r.closed() };
  };
  const ok = await run(["--min-region-px", "100000"]);
  assert.deepEqual([ok.code, ok.closed, ok.err], [0, 1, ""]);
  assert.match(ok.out, /^run daily-20260101-1（daily・prod・active）  取り込んだイメージ sha256:0$/m);
  assert.match(ok.out, /^サイト s1: pixelThreshold=0\.1 shiftTolerancePx=2 dilatePx=8 minRegionPx=100000（設定 400）$/m);
  assert.match(ok.out, new RegExp(`^  changed → unchanged  https://s1\\.example\\.com/b  anon desktop  /runs/${RUN}/results/${idOf("s1", "/b")}$`, "m"));
  assert.match(ok.out, /^  比べ直した 3 件: changed → unchanged 1 件、unchanged → changed 0 件、変わらない 2 件$/m);
  const failed = await run(["--site", "s9"]);
  assert.deepEqual([failed.code, failed.closed, failed.out], [1, 1, ""]);
  assert.match(failed.err, /^止まりました: --site s9 はこの run にありません/);
  const usage = await run(["--pixel-threshold", "2"]);
  assert.deepEqual([usage.code, usage.closed], [2, 1]);
  assert.match(usage.err, /使い方: pnpm vg rediff/);
  h.artifacts.failOn.add(artifact("s1", "/b", "base"));
  const thrown = await run([]);
  assert.deepEqual([thrown.code, thrown.closed, thrown.out], [1, 1, ""]);
  assert.match(thrown.err, /^止まりました: 偽の GCS の失敗/);
});
