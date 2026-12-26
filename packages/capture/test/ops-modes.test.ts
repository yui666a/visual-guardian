import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp, type CollectionReference, type Firestore, type WhereFilterOp } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { parseSite, type SiteConfig, type SiteInput } from "@vg/shared/config";
import type { BlobStore } from "@vg/shared/blob";
import type { JobsApi, WorkflowExecutionState, WorkflowsApi } from "@vg/shared/store";
import { emulatorTest } from "../../shared/test/emulator.ts";
import { jsonLog, onceOnSuccess, runMode, type ModeArgs, type ModeContext } from "../src/main.ts";
import { plainText } from "@vg/shared/mattermost";
import { notifierFromEnv, type Notifier, type PostMeta } from "@vg/shared/notifier";

// ---- 偽物（承認された共通の部品は emulator.ts だけなので、store-fakes.ts は使わない） ----

// images は添付があるときだけ枚数を残す（添付の無い投稿の期待値を { to, message } のまま書けるように）
type Posted = Readonly<{ to: string; message: string; images?: number }>;
type LogLine = Readonly<{ event: string; fields: Readonly<Record<string, unknown>> }>;

const site = (input: Partial<SiteInput> & Pick<SiteInput, "id">): SiteConfig =>
  Result.unwrap(parseSite({ slot: "s01", name: input.id, kind: "wordpress", dataClass: "public", environments: { prod: { baseUrl: `https://${input.id}.example.com` } }, ...input }));
const CORP = site({ id: "corp", name: "会社HP" });

const workflows = (states: Readonly<Record<string, WorkflowExecutionState>>): WorkflowsApi => ({
  executionState: async (execId) => states[execId] ?? { kind: "state", state: "SUCCEEDED" },
});
// list を throwOnList 回目以降で例外にすると、後始末の最後の取り直し（遅れて作られた撮影ジョブの確認）だけを失敗させられる
const jobs = (throwOnList = Infinity): JobsApi => {
  let lists = 0;
  return {
    get: async () => ({ kind: "not_found" }),
    list: async () => {
      lists++;
      if (lists >= throwOnList) throw new Error("list に失敗しました");
      return { kind: "found", executions: [] };
    },
    cancel: async () => {},
  };
};
const capture: ModeContext["capture"] = {
  createOnce: async () => ({ kind: "created", version: "1" }),
  read: async () => ({ kind: "not_found" }),
};

type World = Readonly<{ ctx: ModeContext; posts: Posted[]; metas: PostMeta[]; siteNotifies: boolean[]; logs: LogLine[] }>;

function world(db: Firestore, over: Partial<ModeContext> & Readonly<{ failPosts?: boolean; escape?: Notifier["escape"]; bundle?: Awaited<ReturnType<ModeContext["loadBundle"]>> | Error }> = {}): World {
  const posts: Posted[] = [];
  const metas: PostMeta[] = [];
  const siteNotifies: boolean[] = [];
  const logs: LogLine[] = [];
  const { failPosts, escape = plainText, bundle, ...rest } = over;
  const record = (to: string) => async (message: string, meta: PostMeta, images: readonly Uint8Array[] = []) => {
    metas.push(meta);
    if (failPosts === true) throw new Error("Mattermost が 503 を返しました");
    posts.push({ to, message, ...(images.length === 0 ? {} : { images: images.length }) });
  };
  const notifier: Notifier = { escape, postChannel: record("channel"), postTo: async (who, message, meta, siteNotify) => (siteNotifies.push(siteNotify), record(who)(message, meta)) };
  return {
    posts,
    metas,
    siteNotifies,
    logs,
    ctx: {
      db,
      workflows: workflows({}),
      jobs: jobs(),
      capture,
      now: () => new Date("2026-12-07T06:00:00Z"),
      sleep: async () => {},
      log: (event, fields) => void logs.push({ event, fields }),
      loadBundle: async () => {
        const b = bundle ?? { sites: [CORP], mattermostUsers: {}, activated: {} };
        if (b instanceof Error) throw b;
        return b;
      },
      notifier,
      artifacts: { read: async () => ({ kind: "not_found" }) },
      webOrigin: undefined,
      imageDigest: "sha256:0",
      ...rest,
    },
  };
}

const events = (w: World) => w.logs.map((l) => l.event);
/** 投稿の失敗のログの、どの投稿かを表す欄 */
const postFailures = (w: World) => w.logs.filter((l) => l.event === "notify_post_failed").map((l) => ({ post: l.fields["post"], runId: l.fields["runId"] }));
const severityOf = (w: World, event: string) => w.logs.find((l) => l.event === event)?.fields["severity"];

// 種を RunDoc の型で縛らないのは、形の崩れた文書も書いて、読む側の検証（runDocSchema）を通すため
const runDoc = (over: Readonly<Record<string, unknown>> = {}) => ({
  kind: "daily",
  env: "prod",
  siteIds: ["corp"],
  shards: ["corp_prod"],
  workflowExecution: "exec-old",
  imageDigest: "sha256:0",
  configHashes: { corp: "h" },
  configSnapshot: { corp: CORP },
  baselineUrlCount: { corp: 0 },
  baselineUrlHash: { corp: "h" },
  fixedTime: "2026-01-01T12:00:00+09:00",
  startedAt: Timestamp.fromDate(new Date("2026-12-06T18:00:00Z")),
  triggeredBy: "system:scheduler",
  state: "active",
  ...over,
});
const seedRun = (db: Firestore, runId: string, over: Readonly<Record<string, unknown>> = {}) => db.doc(`runs/${runId}`).set({ slots: Object.fromEntries((Array.isArray(over["siteIds"]) ? over["siteIds"] : ["corp"]).map((id) => [id, "s01"])), ...runDoc(over) });
const seedLock = (db: Firestore, shard: string, runId: string, workflowExecution = "exec-old") => db.doc(`locks/${shard}`).set({ runId, workflowExecution });
const stateOf = async (db: Firestore, runId: string) => (await db.doc(`runs/${runId}`).get()).get("state");

const prepare = (over: Partial<Extract<ModeArgs, { mode: "prepare" }>["req"]> = {}): ModeArgs => ({
  mode: "prepare",
  req: { kind: "daily", runId: "daily-20261207-1", env: "prod", execId: "exec-new", triggeredBy: "ops:dev@example.com", ...over },
});

emulatorTest("エスケープが例外を投げても、prepare は 0 で終わり、投稿の失敗として記録する", async (db) => {
  await db.doc("systemLocks/deploy").set({ holder: "deployer@example.com", token: "t", acquiredAt: Timestamp.now() });
  const w = world(db, { escape: () => { throw new Error("エスケープの失敗"); } });
  assert.equal(await runMode(w.ctx, prepare()), 0);
  assert.deepEqual(postFailures(w), [{ post: "rejected", runId: "daily-20261207-1" }]);
});

emulatorTest("迂回の投稿の送り直しでエスケープが例外を投げても、投稿の失敗として数え、読めない記録とは扱わない", async (db) => {
  await db.doc("deployments/corp_uuid").set(bypassDoc());
  const w = world(db, { escape: () => { throw new Error("エスケープの失敗"); } });
  await runMode(w.ctx, checkDaily);
  assert.equal((await db.doc("deployments/corp_uuid").get()).get("notifyAttempts"), 1);
  assert.equal(events(w).includes("notify_resend_error"), false);
});

// ---- 本人あての投稿に渡す、サイトの通知の設定 ----

const MUTED = site({ id: "muted", name: "試験", notify: false });
const prepareSiteNotify: readonly Readonly<{ name: string; sites: readonly SiteConfig[]; req: Parameters<typeof prepare>[0]; expected: boolean }>[] = [
  { name: "通知を切ったサイト", sites: [CORP, MUTED], req: { runId: "ops-muted-a", siteId: "muted" }, expected: false },
  { name: "通知を切っていないサイト", sites: [CORP, MUTED], req: { runId: "ops-corp-a", siteId: "corp" }, expected: true },
  { name: "通知を切ったサイトの、設定に無い環境", sites: [CORP, MUTED], req: { runId: "ops-muted-a", siteId: "muted", env: "stg" }, expected: false },
  { name: "設定に無いサイト", sites: [MUTED], req: { runId: "ops-gone-a", siteId: "gone" }, expected: true },
  { name: "一部だけ通知を切った全サイト", sites: [CORP, MUTED], req: {}, expected: true },
  { name: "通知を切ったサイトだけの全サイト", sites: [MUTED], req: {}, expected: false },
  { name: "見守り中のサイトが通知を切っていて、止めたサイトは切っていない全サイト", sites: [{ ...CORP, state: "paused" }, MUTED], req: {}, expected: false },
  { name: "停止中のサイト", sites: [{ ...CORP, state: "paused" }], req: { runId: "ops-corp-a", siteId: "corp" }, expected: false },
  { name: "準備中のサイト", sites: [{ ...CORP, state: "onboarding" }], req: { runId: "ops-corp-a", siteId: "corp" }, expected: false },
];
for (const c of prepareSiteNotify) {
  emulatorTest(`prepare の拒否は、${c.name}なら siteNotify: ${c.expected} で投稿する`, async (db) => {
    await db.doc("systemLocks/deploy").set({ holder: "deployer@example.com", token: "t", acquiredAt: Timestamp.now() });
    const w = world(db, { bundle: { sites: [...c.sites], mattermostUsers: {}, activated: {} } });
    assert.equal(await runMode(w.ctx, prepare(c.req)), 0);
    assert.deepEqual([w.metas.map((m) => m.event), w.siteNotifies], [["rejected"], [c.expected]]);
  });
}

for (const [name, sites] of [["サイトが 0 件", []], ["準備中と停止中だけ", [{ ...CORP, state: "onboarding" }, { ...MUTED, state: "paused" }]]] as [string, SiteConfig[]][]) {
  emulatorTest(`見守り中のサイトが無い日（${name}）の毎日の見守りは、投稿せずに INFO のログだけで終わる`, async (db) => {
    const w = world(db, { bundle: { sites, mattermostUsers: {}, activated: {} } });
    assert.equal(await runMode(w.ctx, prepare()), 0);
    assert.deepEqual([w.posts, w.metas, severityOf(w, "daily_no_sites")], [[], [], "INFO"]);
    assert.equal((await db.doc("prepareOutcomes/exec-new").get()).get("outcome"), "rejected", "Workflows が見る記録は変えない");
  });
}

emulatorTest("見守り中のサイトが無くても、サイトの指定の無いほかの種類の拒否は投稿する", async (db) => {
  const w = world(db, { bundle: { sites: [], mattermostUsers: {}, activated: {} } });
  assert.equal(await runMode(w.ctx, prepare({ kind: "update-before", runId: "ui-x" })), 0);
  assert.deepEqual(w.metas.map((m) => m.event), ["rejected"]);
});

for (const [name, configSnapshot, expected] of [
  ["通知を切っていない", { corp: CORP }, true],
  ["通知を切った", { corp: { ...CORP, notify: false } }, false],
  ["設定の写しを読めない", { corp: { name: 1 } }, false],
] as const) {
  emulatorTest(`止まった run の投稿は、${name}サイトなら siteNotify: ${expected} で送る`, async (db) => {
    await seedRun(db, "ui-a", { kind: "update-before", triggeredBy: "dev@example.com", workflowExecution: "exec-dead", configSnapshot });
    const w = world(db, { workflows: workflows({ "exec-dead": { kind: "state", state: "FAILED" } }) });
    await runMode(w.ctx, checkDaily);
    assert.deepEqual([w.metas[0]?.event, w.siteNotifies], ["stopped", [expected]]);
  });
}

for (const notify of [true, false]) {
  emulatorTest(`後始末で拒否にした run の投稿は、run のサイトの notify: ${notify} を渡す`, async (db) => {
    const app = site({ id: "corp", name: "会社HP", notify, kind: "app", environments: { stg: { baseUrl: "https://stg.corp.example.com", versionUrl: "/version.txt" } }, pages: { include: ["/"] } });
    await seedRun(db, "ui-r", { kind: "release-before", env: "stg", shards: ["corp_stg"], triggeredBy: "dev@example.com", workflowExecution: "exec-dead", jobExecutions: { corp: "vg-cap-corp-a" }, configSnapshot: { corp: app } });
    const manifest = Buffer.from(JSON.stringify({ status: "prereject", runId: "ui-r", shardId: "corp_stg", imageDigest: "sha256:0", error: "bad_version" }));
    const w = world(db, {
      workflows: workflows({ "exec-dead": { kind: "state", state: "FAILED" } }),
      capture: { ...capture, read: async () => ({ kind: "found", bytes: manifest, version: "1" }) },
    });
    await runMode(w.ctx, checkDaily);
    assert.deepEqual([w.metas[0]?.event, w.siteNotifies], ["rejected", [notify]]);
  });

  const configSnapshot = { corp: { ...CORP, notify } };
  emulatorTest(`finalize の本人あての投稿（版の変化・「前」の集計）は、run のサイトの notify: ${notify} を渡す`, async (db) => {
    const run = { env: "stg", shards: ["corp_stg"], ingestShards: ["corp_stg"], triggeredBy: "dev@example.com", configSnapshot };
    await seedFinalizable(db, "ui-after", { ...run, kind: "release-after", releaseId: "c".repeat(40) });
    await db.doc("locks/corp_stg").set({ runId: "ui-after", workflowExecution: "exec-run" });
    await db.doc("runs/ui-after/shards/corp_stg").set({ status: "version_changed", ingest: "ok", versionAtClose: "b".repeat(40) });
    const after = world(db);
    assert.equal(await runMode(after.ctx, finalize("ui-after")), 0);
    assert.deepEqual([after.metas[0]?.event, after.siteNotifies], ["version_changed", [notify]]);

    await seedFinalizable(db, "ui-before", { kind: "update-before", triggeredBy: "dev@example.com", configSnapshot });
    const before = world(db);
    assert.equal(await runMode(before.ctx, finalize("ui-before")), 0);
    assert.deepEqual([before.metas.map((m) => m.event), before.siteNotifies], [["summary"], [notify]]);
  });
}

emulatorTest("本人あてを送らない通知先で、通知を切ったサイトの「前」の集計は、送らずに notified にし、送り直しの対象に残さない", async (db) => {
  await seedFinalizable(db, "ui-before", { kind: "update-before", triggeredBy: "dev@example.com", configSnapshot: { corp: { ...CORP, notify: false } } });
  const logs: LogLine[] = [];
  const log = (event: string, fields: Readonly<Record<string, unknown>>) => void logs.push({ event, fields });
  const env = { VG_NOTIFY_KIND: "webhook", VG_NOTIFY_WEBHOOK_URL: "https://hooks.example.com/x" };
  const w = world(db, { log, notifier: notifierFromEnv(env, { log, loadUsers: async () => ({}), recordedUser: async () => undefined, fetch: async () => assert.fail("送らない") }) });
  assert.equal(await runMode(w.ctx, finalize("ui-before")), 0);
  assert.equal(await stateOf(db, "ui-before"), "notified");
  assert.deepEqual(logs.find((l) => l.event === "person_post_skipped")?.fields, { severity: "INFO", post: "summary", runId: "ui-before" });
  assert.equal(logs.some((l) => l.event === "notify_post_failed"), false);
});

// ---- prepare ----

emulatorTest("prepare の拒否（デプロイ中）は、起動した人あてに、デプロイ担当と時刻を付けて投稿し、0 で終わる", async (db) => {
  await db.doc("systemLocks/deploy").set({ holder: "deployer@example.com", token: "t", acquiredAt: Timestamp.fromDate(new Date("2026-12-07T01:02:00Z")) });
  const w = world(db);
  assert.equal(await runMode(w.ctx, prepare()), 0);
  assert.deepEqual(w.posts, [{ to: "ops:dev@example.com", message: "毎日の見守りを始められませんでした：本システムのデプロイ中です（デプロイ担当: deployer＠example.com、2026-12-07 10:02 から）\nrun: daily-20261207-1" }]);
});

emulatorTest("prepare の組にできる「前」が無い拒否は、起動した人あてに満たさなかった条件を付けて投稿する", async (db) => {
  const w = world(db);
  assert.equal(await runMode(w.ctx, prepare({ kind: "update-after", runId: "ui-corp-update-after-x", siteId: "corp", triggeredBy: "dev@example.com", beforeRunId: "nothing" })), 0);
  assert.deepEqual(w.posts, [{ to: "dev@example.com", message: "更新前後チェック（更新後）を始められませんでした：組にできる「前」がありません（満たさなかった条件: 指定した「前」が無い）\nrun: ui-corp-update-after-x" }]);
});

emulatorTest("prepare が既にある run を返すとき（existing）は投稿しない", async (db) => {
  await seedRun(db, "daily-20261207-1");
  const w = world(db);
  assert.equal(await runMode(w.ctx, prepare()), 0);
  assert.deepEqual(w.posts, []);
});

emulatorTest("prepare が後始末で終わらせた古い run にだけ「止まりました」を投稿し、撮影ジョブの確認の失敗（orphan）でも 0 で終わる", async (db) => {
  await seedRun(db, "daily-20261206-1", { workflowExecution: "exec-old" });
  await seedLock(db, "corp_prod", "daily-20261206-1");
  const w = world(db, { jobs: jobs(2), workflows: workflows({ "exec-old": { kind: "state", state: "FAILED" } }) });
  assert.equal(await runMode(w.ctx, prepare()), 0);
  assert.equal(severityOf(w, "orphan_capture_check_failed"), "ERROR");
  assert.equal(await stateOf(db, "daily-20261206-1"), "failed");
  assert.equal(await stateOf(db, "daily-20261207-1"), "active");
  assert.deepEqual(w.posts, [{ to: "channel", message: "毎日の見守り：撮影が途中で止まりました（会社HP）\nrun: daily-20261206-1" }]);
  assert.ok(events(w).includes("run_failed"));
});

emulatorTest("prepare は、ロックの持ち主を確かめられなければ lock_check_failed を出し、拒否を本人に投稿する。同じ要求の 2 回目（existing）では出さない", async (db) => {
  await seedRun(db, "ops-corp-a", { workflowExecution: "exec-old" });
  await seedLock(db, "corp_prod", "ops-corp-a");
  const w = world(db, { webOrigin: "https://vg.example.com", workflows: workflows({ "exec-old": { kind: "state", state: "UNAVAILABLE" } }) });
  const req = { kind: "update-before", runId: "ui-00000000-0000-0000-0000-000000000000", siteId: "corp", triggeredBy: "dev@example.com" } as const;
  assert.equal(await runMode(w.ctx, prepare(req)), 0);
  assert.equal(severityOf(w, "lock_check_failed"), "ERROR");
  assert.equal(w.posts[0]?.to, "dev@example.com");
  assert.deepEqual(w.metas, [{ event: "rejected", runId: req.runId }]);
  assert.match(w.posts[0]?.message ?? "", /^更新前後チェック（更新前）を始められませんでした：実行中のチェックの状態を確かめられませんでした/);
  const again = world(db, { workflows: workflows({ "exec-old": { kind: "state", state: "UNAVAILABLE" } }) });
  assert.equal(await runMode(again.ctx, prepare({ ...req, execId: "exec-again" })), 0);
  assert.deepEqual([events(again).includes("lock_check_failed"), again.posts], [false, []]);
});

emulatorTest("prepare の拒否の投稿が失敗しても、notify_post_failed を出して 0 で終わる。環境変数の欠けた notifier でも同じ", async (db) => {
  await db.doc("systemLocks/deploy").set({ holder: "deployer@example.com", token: "t", acquiredAt: Timestamp.now() });
  const failing = world(db, { failPosts: true });
  assert.equal(await runMode(failing.ctx, prepare()), 0);
  assert.deepEqual(postFailures(failing), failing.metas.map(({ event, runId }) => ({ post: event, runId })));
  assert.equal(failing.metas[0]?.event, "rejected");
  assert.equal(severityOf(failing, "notify_post_failed"), "ERROR");
  const noEnv = world(db, { notifier: notifierFromEnv({}, { log: () => {}, loadUsers: async () => ({}), recordedUser: async () => undefined }) });
  assert.equal(await runMode(noEnv.ctx, prepare({ execId: "exec-2" })), 0);
  assert.match(String(noEnv.logs.find((l) => l.event === "notify_post_failed")?.fields["error"]), /VG_MATTERMOST_URL/);
});

emulatorTest("prepare は、VG_IMAGE_DIGEST が無いか、設定を読めなければ、run を作らずに 1 で終わる", async (db) => {
  const noDigest = world(db, { imageDigest: undefined });
  assert.equal(await runMode(noDigest.ctx, prepare()), 1);
  const noConfig = world(db, { bundle: new Error("sites/active を読めません") });
  assert.equal(await runMode(noConfig.ctx, prepare()), 1);
  assert.equal((await db.doc("runs/daily-20261207-1").get()).exists, false);
  assert.equal(severityOf(noConfig, "mode_failed"), "ERROR");
});

// ---- finalize ----

const seedFinalizable = async (db: Firestore, runId: string, over: Readonly<Record<string, unknown>> = {}, shard: Readonly<Record<string, unknown>> = { status: "ok", ingest: "ok" }) => {
  await seedRun(db, runId, { workflowExecution: "exec-run", ingestShards: ["corp_prod"], ...over });
  await seedLock(db, "corp_prod", runId, "exec-run");
  await db.doc(`runs/${runId}/shards/corp_prod`).set(shard);
};
const finalize = (runId: string): ModeArgs => ({ mode: "finalize", runId, execId: "exec-run" });

emulatorTest("finalize は集計を通知チャンネルに投稿してから notified にする", async (db) => {
  await seedFinalizable(db, "daily-20261207-1");
  const w = world(db);
  assert.equal(await runMode(w.ctx, finalize("daily-20261207-1")), 0);
  assert.deepEqual(w.posts, [{ to: "channel", message: "昨夜のチェック：会社HP、全 0 件異常なし ✅\nrun: daily-20261207-1" }]);
  assert.deepEqual(w.metas, [{ event: "summary", runId: "daily-20261207-1" }], "結果画面の origin が無ければ url を付けない");
  assert.equal(await stateOf(db, "daily-20261207-1"), "notified");
});

emulatorTest("finalize は、版が変わったシャードがあり集計がチャンネルあてなら、起動した人にも版の変化を投稿する", async (db) => {
  await seedFinalizable(db, "ui-a", { kind: "release-after", env: "stg", shards: ["corp_stg"], ingestShards: ["corp_stg"], triggeredBy: "dev@example.com", releaseId: "c".repeat(40) });
  await db.doc("locks/corp_stg").set({ runId: "ui-a", workflowExecution: "exec-run" });
  await db.doc("runs/ui-a/shards/corp_stg").set({ status: "version_changed", ingest: "ok", versionAtClose: "b".repeat(40) });
  const w = world(db, { webOrigin: "https://vg.example.com" });
  assert.equal(await runMode(w.ctx, finalize("ui-a")), 0);
  assert.deepEqual(w.posts.map((p) => p.to), ["dev@example.com", "channel"]);
  const link = { runId: "ui-a", url: "https://vg.example.com/runs/ui-a" };
  assert.deepEqual(w.metas, [{ event: "version_changed", ...link }, { event: "summary", ...link }]);
  assert.match(w.posts[0]?.message ?? "", new RegExp(`^リリース前チェック（デプロイ後）：撮影中に STG の版が変わりました（会社HP）\n入力した SHA: ${"c".repeat(40)}\nSTG が今返している版: ${"b".repeat(40)}\nまず結果の画面で`));
});

emulatorTest("finalize は release-before の完了を、集計の後の版と最新の本番デプロイの記録から組にできるかを決めて本人に投稿する", async (db) => {
  const v = "a".repeat(40);
  const seed = async (runId: string, deployment: Readonly<{ sha: string; at: Date }> | undefined) => {
    await seedFinalizable(db, runId, { kind: "release-before", env: "stg", shards: ["corp_stg"], ingestShards: ["corp_stg"], triggeredBy: "dev@example.com", startedAt: Timestamp.fromDate(new Date("2026-12-07T03:00:00Z")) });
    await db.doc("locks/corp_stg").set({ runId, workflowExecution: "exec-run" });
    await db.doc(`runs/${runId}/shards/corp_stg`).set({ status: "ok", ingest: "ok", stgVersionBefore: v });
    if (deployment === undefined) await db.doc("deploymentGuards/corp").delete();
    else if (deployment.sha === "missing") await db.doc("deploymentGuards/corp").set({ latestDeploymentId: "nowhere" });
    else {
      await db.doc(`deployments/d-${runId}`).set({ sha: deployment.sha, recordedAt: Timestamp.fromDate(deployment.at) });
      await db.doc("deploymentGuards/corp").set({ latestDeploymentId: `d-${runId}` });
    }
  };
  const cases: [string, Readonly<{ sha: string; at: Date }> | undefined, RegExp][] = [
    ["記録が無い", undefined, new RegExp(`\nSTG にデプロイしてよい（\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} まで）\nSTG の版: ${v}\n`)],
    ["撮影の開始の後に別の版を記録", { sha: "c".repeat(40), at: new Date("2026-12-07T03:10:00Z") }, /\nこの撮影は使えません（撮った後に本番に別の版が出ました）/],
    ["撮影の開始の後に同じ版を記録", { sha: v, at: new Date("2026-12-07T03:10:00Z") }, /\nSTG にデプロイしてよい（/],
    ["guard が無い記録を指す", { sha: "missing", at: new Date(0) }, /\n組にできるかを確かめられませんでした。結果の画面で確かめてください\n/],
  ];
  for (const [i, [name, deployment, expected]] of cases.entries()) {
    const runId = `ui-rb${i}`;
    await seed(runId, deployment);
    const w = world(db);
    assert.equal(await runMode(w.ctx, finalize(runId)), 0, name);
    assert.deepEqual(w.posts.map((p) => p.to), ["dev@example.com"], name);
    assert.match(w.posts[0]?.message ?? "", expected, name);
  }
});

emulatorTest("check-daily の送り直しでも、release-before は集計済みの run の版と最新の記録から組にできるかを決める", async (db) => {
  const v = "a".repeat(40);
  await seedRun(db, "ui-rb", { kind: "release-before", env: "stg", shards: ["corp_stg"], triggeredBy: "dev@example.com", state: "finalized", completedAt: Timestamp.fromDate(new Date("2026-12-07T04:00:00Z")), stgVersionBefore: v, startedAt: Timestamp.fromDate(new Date("2026-12-07T03:00:00Z")) });
  await db.doc("runSummaries/ui-rb").set({ perSite: { corp: { captured: 3, unchanged: 0, changed: 0, new: 0, missing: 0, unconfirmed: 0, carried: 0, attention: 0 } }, failedShards: [], offOriginUrlCount: 0, skippedUrlCount: 0, needsDecision: { visual: [], health: [], unconfirmed: [] }, imagesExpireAt: {} });
  await db.doc("runs/ui-rb/shards/corp_stg").set({ status: "ok", ingest: "ok", stgVersionBefore: v });
  await db.doc("deployments/d1").set({ sha: "c".repeat(40), recordedAt: Timestamp.fromDate(new Date("2026-12-07T05:00:00Z")) });
  await db.doc("deploymentGuards/corp").set({ latestDeploymentId: "d1" });
  const w = world(db);
  await runMode(w.ctx, checkDaily);
  const post = w.posts.find((p) => p.to === "dev@example.com");
  assert.match(post?.message ?? "", new RegExp(`\nこの撮影は使えません（撮った後に本番に別の版が出ました）。[^\n]+\nSTG の版: ${v}\n`));
});

emulatorTest("finalize の投稿が失敗すると、notify_post_failed を出し、finalized のまま 0 で終わる", async (db) => {
  await seedFinalizable(db, "daily-20261207-1");
  const w = world(db, { failPosts: true });
  assert.equal(await runMode(w.ctx, finalize("daily-20261207-1")), 0);
  assert.equal(await stateOf(db, "daily-20261207-1"), "finalized");
  assert.equal(severityOf(w, "notify_post_failed"), "ERROR");
  assert.deepEqual([postFailures(w), w.metas], [[{ post: "summary", runId: "daily-20261207-1" }], [{ event: "summary", runId: "daily-20261207-1" }]]);
});

emulatorTest("finalize は、全てのサイトが notify: false で失敗も無ければ、投稿せずに notified にする", async (db) => {
  await seedFinalizable(db, "daily-20261207-1", { configSnapshot: { corp: { ...CORP, notify: false } } });
  const w = world(db);
  assert.equal(await runMode(w.ctx, finalize("daily-20261207-1")), 0);
  assert.deepEqual(w.posts, []);
  assert.equal(await stateOf(db, "daily-20261207-1"), "notified");
});

emulatorTest("finalize は、準備中と停止中のサイトの集計を、通知を切ったサイトと同じくチャンネルに出さず、撮影ジョブの失敗は出す", async (db) => {
  for (const state of ["onboarding", "paused"]) {
    await seedFinalizable(db, `ops-corp-${state}`, { configSnapshot: { corp: { ...CORP, state } } });
    const quiet = world(db);
    assert.equal(await runMode(quiet.ctx, finalize(`ops-corp-${state}`)), 0);
    assert.deepEqual(quiet.posts, [], state);
    await seedFinalizable(db, `ops-corp-${state}-ng`, { configSnapshot: { corp: { ...CORP, state } } }, { status: "failed", ingest: "failed", error: "no_manifest" });
    const failed = world(db);
    assert.equal(await runMode(failed.ctx, finalize(`ops-corp-${state}-ng`)), 0);
    assert.equal(failed.posts.length, 1, state);
    assert.match(failed.posts[0]?.message ?? "", /：撮影できなかった部分があります\n[\s\S]*撮影ジョブが失敗しました/, state);
  }
});

emulatorTest("finalize は、撮影ジョブの失敗のシャードに shard_failed を出し、失敗の行を投稿する", async (db) => {
  await seedFinalizable(db, "daily-20261207-1", {}, { status: "failed", ingest: "failed", error: "no_manifest" });
  const w = world(db);
  assert.equal(await runMode(w.ctx, finalize("daily-20261207-1")), 0);
  assert.equal(w.logs.find((l) => l.event === "shard_failed")?.fields["shard"], "corp_prod");
  assert.match(w.posts[0]?.message ?? "", /会社HP：撮影ジョブが失敗しました/);
});

emulatorTest("finalize が版の確認の拒否（prereject）で run を rejected にしたら、起動した人に拒否を投稿する", async (db) => {
  const app = site({ id: "corp", name: "会社HP", kind: "app", environments: { stg: { baseUrl: "https://stg.corp.example.com", versionUrl: "/version.txt" } }, pages: { include: ["/"] } });
  await seedRun(db, "ui-r", { kind: "release-after", env: "stg", shards: ["corp_stg"], configSnapshot: { corp: app }, workflowExecution: "exec-run", triggeredBy: "dev@example.com", ingestShards: ["corp_stg"] });
  await seedLock(db, "corp_stg", "ui-r", "exec-run");
  await db.doc("runs/ui-r/shards/corp_stg").set({ status: "prereject", ingest: "ok", error: "version_mismatch", observedVersion: "unreadable" });
  const w = world(db);
  assert.equal(await runMode(w.ctx, finalize("ui-r")), 0);
  assert.equal(await stateOf(db, "ui-r"), "rejected");
  assert.deepEqual(w.posts, [{ to: "dev@example.com", message: "リリース前チェック（デプロイ後）を始められませんでした：STG の版が入力した版になりませんでした（10 分待ちました。STG が返した版: 読めない値）\nrun: ui-r" }]);
  assert.deepEqual(w.siteNotifies, [true]);
});

emulatorTest("finalize の拒否は、通知を切ったサイトならそれを渡して投稿し、投稿が失敗しても run は rejected のまま 0 で終わる", async (db) => {
  const app = site({ id: "corp", name: "会社HP", notify: false, kind: "app", environments: { stg: { baseUrl: "https://stg.corp.example.com", versionUrl: "/version.txt" } }, pages: { include: ["/"] } });
  await seedRun(db, "ui-r", { kind: "release-before", env: "stg", shards: ["corp_stg"], configSnapshot: { corp: app }, workflowExecution: "exec-run", triggeredBy: "dev@example.com", ingestShards: ["corp_stg"] });
  await seedLock(db, "corp_stg", "ui-r", "exec-run");
  await db.doc("runs/ui-r/shards/corp_stg").set({ status: "prereject", ingest: "ok", error: "bad_version" });
  const w = world(db, { failPosts: true });
  assert.equal(await runMode(w.ctx, finalize("ui-r")), 0);
  assert.equal(await stateOf(db, "ui-r"), "rejected");
  assert.ok(events(w).includes("notify_post_failed"));
  assert.deepEqual(w.siteNotifies, [false]);
});

emulatorTest("finalize は、run が active でなければ何も書かず投稿もせず、finalize_discarded を出す", async (db) => {
  await seedFinalizable(db, "daily-20261207-1", { state: "failed" });
  const w = world(db);
  assert.equal(await runMode(w.ctx, finalize("daily-20261207-1")), 0);
  assert.deepEqual(w.posts, []);
  assert.deepEqual(events(w), ["finalize_discarded"]);
});

// ---- check-daily ----

const checkDaily: ModeArgs = { mode: "check-daily", execId: "exec-check" };

emulatorTest("check-daily は、止まった run を failed にして投稿し、確かめられない run には lock_check_failed を出し、最後に check_daily_alive を出す", async (db) => {
  await seedRun(db, "daily-20261206-1", { workflowExecution: "exec-dead" });
  await seedRun(db, "ops-corp-x", { workflowExecution: "exec-gone" });
  const w = world(db, { workflows: workflows({ "exec-dead": { kind: "state", state: "FAILED" }, "exec-gone": { kind: "not_found" } }) });
  await runMode(w.ctx, checkDaily);
  assert.equal(await stateOf(db, "daily-20261206-1"), "failed");
  assert.equal(await stateOf(db, "ops-corp-x"), "active");
  assert.deepEqual(w.posts[0], { to: "channel", message: "毎日の見守り：撮影が途中で止まりました（会社HP）\nrun: daily-20261206-1" });
  assert.equal(w.logs.find((l) => l.event === "lock_check_failed")?.fields["runId"], "ops-corp-x");
  assert.equal(events(w).at(-1), "check_daily_alive");
});

emulatorTest("check-daily は、notify: false のサイトだけが欠けていても、完了確認の欠けを投稿する。投稿が失敗しても daily_overdue は先に出ていて、0 で終わる", async (db) => {
  const trial = site({ id: "trial", name: "試験", notify: false });
  const w = world(db, { bundle: { sites: [trial], mattermostUsers: {}, activated: {} } });
  assert.equal(await runMode(w.ctx, checkDaily), 0);
  assert.equal(severityOf(w, "daily_overdue"), "ERROR");
  assert.deepEqual(w.posts, [{ to: "channel", message: "今朝のチェックが完了していません（試験）" }]);
  assert.deepEqual(w.metas, [{ event: "overdue" }]);
  const failing = world(db, { failPosts: true, bundle: { sites: [trial], mattermostUsers: {}, activated: {} } });
  assert.equal(await runMode(failing.ctx, checkDaily), 0);
  const order = events(failing);
  assert.ok(order.indexOf("daily_overdue") < order.indexOf("notify_post_failed"));
});

emulatorTest("check-daily は、止まった run の後始末に失敗すれば cleanup_failed と手順の失敗を出して 1 で終わる。orphan の警告でも 1", async (db) => {
  await seedRun(db, "daily-20261206-1", { workflowExecution: "exec-dead" });
  const w = world(db, { jobs: jobs(1), workflows: workflows({ "exec-dead": { kind: "state", state: "FAILED" } }) });
  assert.equal(await runMode(w.ctx, checkDaily), 1);
  assert.equal(severityOf(w, "cleanup_failed"), "ERROR");
  assert.deepEqual(w.logs.filter((l) => l.event === "check_daily_step_failed").map((l) => l.fields["step"]), [1]);
  await db.doc("runs/daily-20261206-1").update({ state: "failed" });
  await seedRun(db, "daily-20261205-1", { workflowExecution: "exec-dead" });
  const orphan = world(db, { jobs: jobs(2), workflows: workflows({ "exec-dead": { kind: "state", state: "FAILED" } }) });
  assert.equal(await runMode(orphan.ctx, checkDaily), 1);
  assert.equal(severityOf(orphan, "orphan_capture_check_failed"), "ERROR");
  assert.equal(orphan.logs.some((l) => l.event === "check_daily_step_failed"), false);
});

emulatorTest("check-daily は、設定を読めなければ確かめられないことを投稿し、残りの手順と check_daily_alive を行って 1 で終わる", async (db) => {
  await seedRun(db, "daily-20261206-1", { workflowExecution: "exec-dead" });
  const w = world(db, { webOrigin: "https://vg.example.com", bundle: new Error("sites/active を読めません"), workflows: workflows({ "exec-dead": { kind: "state", state: "FAILED" } }) });
  assert.equal(await runMode(w.ctx, checkDaily), 1);
  assert.equal(await stateOf(db, "daily-20261206-1"), "failed");
  assert.deepEqual(w.posts.map((p) => p.message.split("\n")[0]), ["毎日の見守り：撮影が途中で止まりました（会社HP）", "今朝のチェックの完了を確かめられませんでした（設定を読めません）"]);
  assert.deepEqual(w.metas, [{ event: "stopped", runId: "daily-20261206-1" }, { event: "check_unconfirmed" }]);
  assert.deepEqual(w.logs.filter((l) => l.event === "check_daily_step_failed").map((l) => l.fields["step"]), [3, 4]);
  assert.equal(events(w).at(-1), "check_daily_alive");
});

emulatorTest("check-daily は、auditPending の承認とデプロイ記録を出し直し、形の崩れた 1 件に audit_resend_failed を出して、手順 5 の失敗として check_daily_alive の前に記録し 1 で終わる", async (db) => {
  const at = Timestamp.fromDate(new Date("2026-12-07T01:00:00Z"));
  const approval = { auditPending: true, runId: "r1", resultId: "corp_prod_anon_desktop_0123456789abcdef", siteId: "corp", env: "prod", kind: "daily", scope: "visual", decision: "approve", comment: "", userSub: "u", userEmail: "dev@example.com", at };
  await db.doc("approvals/a-ok").set({ ...approval, auditId: "a-ok" });
  await db.doc("approvals/a-broken").set({ ...approval, auditId: "a-broken", at: "昨日" });
  await db.doc("deployments/corp_uuid").set({ auditId: "d1", auditPending: true, notifyPending: false, siteId: "corp", sha: "a".repeat(40), recordedAt: at, recordedBy: { sub: "u", email: "dev@example.com" } });
  const w = world(db);
  assert.equal(await runMode(w.ctx, checkDaily), 1);
  assert.equal(w.logs.find((l) => l.event === "approval" && l.fields["auditId"] === "a-ok")?.fields["reemitted"], true);
  assert.equal(w.logs.find((l) => l.event === "deployment")?.fields["deploymentId"], "corp_uuid");
  const failed = w.logs.find((l) => l.event === "audit_resend_failed");
  assert.deepEqual(failed?.fields, { severity: "ERROR", collection: "approvals", docId: "a-broken", error: "schema_mismatch" });
  assert.deepEqual(w.logs.filter((l) => l.event === "check_daily_step_failed").map((l) => l.fields["step"]), [5]);
  assert.equal(events(w).at(-1), "check_daily_alive");
  assert.equal((await db.doc("approvals/a-ok").get()).get("auditPending"), false);
  assert.equal((await db.doc("approvals/a-broken").get()).get("auditPending"), true);
  assert.equal((await db.doc("deployments/corp_uuid").get()).get("auditPending"), false);
});

const bypassDoc = (over: Readonly<Record<string, unknown>> = {}) => ({
  auditId: "d1", auditPending: false, notifyPending: true, siteId: "corp", sha: "a".repeat(40),
  recordedAt: Timestamp.fromDate(new Date("2026-12-07T04:00:00Z")), recordedBy: { sub: "u", email: "dev@example.com" }, bypassReason: "障害の修正", ...over,
});

emulatorTest("投稿の本文の、設定と利用者の入力から来た断片には、通知先のエスケープを当てる", async (db) => {
  await seedRun(db, "daily-20261206-1", { workflowExecution: "exec-dead" });
  await db.doc("deployments/corp_uuid").set(bypassDoc());
  const w = world(db, { escape: (s) => `<${s}>`, workflows: workflows({ "exec-dead": { kind: "state", state: "FAILED" } }) });
  await runMode(w.ctx, checkDaily);
  assert.deepEqual(w.posts.map((p) => p.message), [
    "毎日の見守り：撮影が途中で止まりました（<会社HP>）\nrun: daily-20261206-1",
    `判定を見ずに本番に出しました：<会社HP> ${"a".repeat(40)}（理由: <障害の修正>）`,
    "今朝のチェックが完了していません（<会社HP>）",
  ]);
});

emulatorTest("check-daily は、投稿が残った迂回の記録をサイト名付きで通知チャンネルに送り直し、notifyPending を外す", async (db) => {
  await db.doc("deployments/corp_uuid").set(bypassDoc());
  const w = world(db);
  assert.equal(await runMode(w.ctx, checkDaily), 0);
  assert.deepEqual(w.posts[0], { to: "channel", message: `判定を見ずに本番に出しました：会社HP ${"a".repeat(40)}（理由: 障害の修正）` });
  assert.deepEqual(w.metas[0], { event: "bypass", deploymentId: "corp_uuid" });
  assert.equal((await db.doc("deployments/corp_uuid").get()).get("notifyPending"), false);
});

emulatorTest("check-daily は、迂回の投稿の送り直しに失敗すれば post: bypass の notify_post_failed を出し、読めない記録は notify_resend_error で手順 2 の失敗にする", async (db) => {
  await db.doc("deployments/corp_uuid").set(bypassDoc());
  await db.doc("deployments/corp_broken").set(bypassDoc({ sha: 1 }));
  const w = world(db, { failPosts: true });
  assert.equal(await runMode(w.ctx, checkDaily), 1);
  const failed = w.logs.find((l) => l.event === "notify_post_failed" && l.fields["post"] === "bypass");
  assert.deepEqual([failed?.fields["severity"], failed?.fields["deploymentId"], failed?.fields["result"]], ["ERROR", "corp_uuid", "failed"]);
  assert.equal(w.logs.find((l) => l.event === "notify_resend_error")?.fields["deploymentId"], "corp_broken");
  assert.deepEqual(w.logs.filter((l) => l.event === "check_daily_step_failed").map((l) => l.fields["step"]), [2]);
  assert.equal((await db.doc("deployments/corp_uuid").get()).get("notifyAttempts"), 1);
});

emulatorTest("check-daily は、集計の通知の送り直しの問い合わせが例外になっても、迂回の投稿を送り直す", async (db) => {
  await db.doc("deployments/corp_uuid").set(bypassDoc());
  const failing = new Proxy(db, {
    get(target, prop) {
      if (prop !== "collection") {
        const v: unknown = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      }
      return (name: string) => (name === "runs" ? { where: () => { throw new Error("runs を読めません"); } } : target.collection(name));
    },
  });
  const w = world(failing);
  assert.equal(await runMode(w.ctx, checkDaily), 1);
  assert.equal(w.posts.filter((p) => p.message.startsWith("判定を見ずに本番に出しました")).length, 1);
  assert.equal((await db.doc("deployments/corp_uuid").get()).get("notifyPending"), false);
});

emulatorTest("check-daily は、承認の問い合わせが失敗すれば query_failed と例外の文を audit_resend_failed に出し、手順 5 の失敗にする", async (db) => {
  const failing = new Proxy(db, {
    get(target, prop) {
      if (prop !== "collection") {
        const v: unknown = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      }
      return (name: string) => (name === "approvals" ? { where: () => ({ get: async () => { throw new Error("7 PERMISSION_DENIED: 権限がありません"); } }) } : target.collection(name));
    },
  });
  const w = world(failing);
  assert.equal(await runMode(w.ctx, checkDaily), 1);
  assert.deepEqual(w.logs.find((l) => l.event === "audit_resend_failed")?.fields, { severity: "ERROR", collection: "approvals", docId: "*", error: "query_failed", detail: "7 PERMISSION_DENIED: 権限がありません" });
  assert.deepEqual(w.logs.filter((l) => l.event === "check_daily_step_failed").map((l) => l.fields["step"]), [5]);
});

emulatorTest("check-daily は、1 時間以上 finalized の run の集計を送り直して notified にする", async (db) => {
  await seedRun(db, "daily-20261207-1", { state: "finalized", completedAt: Timestamp.fromDate(new Date("2026-12-07T04:00:00Z")) });
  await db.doc("runSummaries/daily-20261207-1").set({ perSite: { corp: { captured: 0, unchanged: 3, changed: 0, new: 0, missing: 0, unconfirmed: 0, carried: 0, attention: 0 } }, failedShards: [], offOriginUrlCount: 0, skippedUrlCount: 0, needsDecision: { visual: [], health: [], unconfirmed: [] }, imagesExpireAt: {} });
  await db.doc("runs/daily-20261207-1/shards/corp_prod").set({ status: "ok", ingest: "ok" });
  const w = world(db);
  await runMode(w.ctx, checkDaily);
  assert.deepEqual(w.posts[0], { to: "channel", message: "昨夜のチェック：会社HP、全 3 件異常なし ✅\nrun: daily-20261207-1" });
  assert.equal(await stateOf(db, "daily-20261207-1"), "notified");
});

emulatorTest("check-daily は、サイトマップの取得の失敗が 3 日続いたサイトに sitemap_failed_repeated を ERROR で出す", async (db) => {
  for (const [day, runId] of [["2026-12-04T19:00:00Z", "daily-20261205-1"], ["2026-12-05T19:00:00Z", "daily-20261206-1"], ["2026-12-06T19:00:00Z", "daily-20261207-1"]] as const) {
    await seedRun(db, runId, { state: "notified", startedAt: Timestamp.fromDate(new Date(day)) });
    await db.doc(`runs/${runId}/shards/corp_prod`).set({ status: "sitemap_failed", error: "fetch_failed" });
  }
  const w = world(db);
  await runMode(w.ctx, checkDaily);
  assert.deepEqual(w.logs.filter((l) => l.event === "sitemap_failed_repeated").map((l) => [l.fields["severity"], l.fields["siteId"]]), [["ERROR", "corp"]]);
});

emulatorTest("check-daily の送り直しで集計の記録が無ければ、notify_resend_error を出して 1 で終わる", async (db) => {
  await seedRun(db, "daily-20261207-1", { state: "finalized", completedAt: Timestamp.fromDate(new Date("2026-12-07T04:00:00Z")) });
  const w = world(db);
  assert.equal(await runMode(w.ctx, checkDaily), 1);
  assert.equal(severityOf(w, "notify_resend_error"), "ERROR");
  assert.deepEqual(w.logs.filter((l) => l.event === "check_daily_step_failed").map((l) => l.fields["step"]), [2]);
});

// ---- 集計の投稿の画像・持ち越し・リンク ----

// runs/<runId> の開始は JST の 2026-12-07 03:00
const changedResult = (over: Readonly<Record<string, unknown>> = {}) => ({
  url: "https://corp.example.com/", siteId: "corp", env: "prod", role: "anonymous", viewport: "desktop", status: "changed",
  healthIssues: [], regions: [], baselineKey: "k", blockedRequests: [], ignoreCandidates: [],
  errors: { console: [], failedResources: [] }, images: {}, firstSeenAt: Timestamp.fromDate(new Date("2026-12-06T18:00:00Z")),
  ...over,
});
const notifyPath = (id: string) => `public/runs/daily-20261207-1/exec-run/corp/prod/anonymous/desktop/${id}/notify.png`;

emulatorTest("finalize は、新しい変化の画像を候補の順（1 サイトの中では id の昇順）に読み、無い画像を飛ばして 3 枚まで添付し、持ち越しの日数と結果画面のリンクを付ける。撮影から来た文字列は本文に入れない", async (db) => {
  await seedFinalizable(db, "daily-20261207-1");
  const results = db.collection("runs/daily-20261207-1/results");
  const evil = { url: "https://corp.example.com/@all", errors: { pageError: "@all [x](https://evil.example.com)", console: ["@here"], failedResources: [] } };
  for (const id of ["e", "d", "c", "b", "a"]) await results.doc(id).set(changedResult({ ...evil, images: { notify: notifyPath(id) } }));
  await results.doc("carried").set(changedResult({ carriedFrom: "daily-20261205-1", firstSeenAt: Timestamp.fromDate(new Date("2026-12-04T18:00:00Z")) }));
  // 形の崩れた文書は、画像の候補にも日数にも使わない
  await results.doc("0broken").set(changedResult({ firstSeenAt: "2026-11-01", images: { notify: notifyPath("0broken") } }));
  const read: string[] = [];
  const artifacts = { read: async (path: string) => {
    read.push(path);
    return path === notifyPath("b") ? { kind: "not_found" as const } : { kind: "found" as const, bytes: Buffer.from(path), version: "1" };
  } };
  const w = world(db, { artifacts, webOrigin: "https://vg.example.com" });
  assert.equal(await runMode(w.ctx, finalize("daily-20261207-1")), 0);
  assert.deepEqual(read, ["a", "b", "c", "d"].map(notifyPath));
  assert.deepEqual(w.posts, [{
    to: "channel",
    message: "昨夜のチェック：6 件で見た目が変わりました\n確認待ち 1 件（2 日前から）\n結果: https://vg.example.com/runs/daily-20261207-1\nrun: daily-20261207-1",
    images: 3,
  }]);
  assert.deepEqual(w.metas, [{ event: "summary", runId: "daily-20261207-1", url: "https://vg.example.com/runs/daily-20261207-1" }]);
  assert.ok(!events(w).includes("web_url_unset"));
  assert.ok(!events(w).includes("image_upload_failed"), "1 枚でも読めれば no_image_found を出さない");
});

emulatorTest("finalize は、artifacts の読み取りが例外なら image_upload_failed を出し、画像なしで投稿して notified にする", async (db) => {
  await seedFinalizable(db, "daily-20261207-1");
  await db.doc("runs/daily-20261207-1/results/a").set(changedResult({ images: { notify: notifyPath("a") } }));
  const w = world(db, { artifacts: { read: async () => { throw new Error("GCS が 503 を返しました"); } } });
  assert.equal(await runMode(w.ctx, finalize("daily-20261207-1")), 0);
  assert.deepEqual(w.posts, [{ to: "channel", message: "昨夜のチェック：1 件で見た目が変わりました\nrun: daily-20261207-1" }]);
  assert.deepEqual(w.logs.find((l) => l.event === "image_upload_failed")?.fields, { severity: "WARNING", reason: "artifacts_read_failed", count: 1 });
  assert.equal(await stateOf(db, "daily-20261207-1"), "notified");
});

emulatorTest("結果画面の origin が無ければ、投稿するときだけ web_url_unset を出す", async (db) => {
  await seedFinalizable(db, "daily-20261207-1");
  const w = world(db);
  await runMode(w.ctx, finalize("daily-20261207-1"));
  assert.deepEqual(w.logs.find((l) => l.event === "web_url_unset")?.fields, { severity: "WARNING", runId: "daily-20261207-1" });
  await seedFinalizable(db, "daily-20261208-1", { configSnapshot: { corp: { ...CORP, notify: false } } });
  const quiet = world(db);
  await runMode(quiet.ctx, finalize("daily-20261208-1"));
  assert.deepEqual(quiet.posts, []);
  assert.ok(!events(quiet).includes("web_url_unset"));
});

emulatorTest("check-daily の送り直しでも、新しい変化の画像を添付し、結果画面のリンクを付ける", async (db) => {
  await seedRun(db, "daily-20261207-1", { state: "finalized", completedAt: Timestamp.fromDate(new Date("2026-12-07T04:00:00Z")) });
  await db.doc("runSummaries/daily-20261207-1").set({ perSite: { corp: { captured: 0, unchanged: 3, changed: 1, new: 0, missing: 0, unconfirmed: 0, carried: 0, attention: 0 } }, failedShards: [], offOriginUrlCount: 0, skippedUrlCount: 0, needsDecision: { visual: ["a"], health: [], unconfirmed: [] }, imagesExpireAt: {} });
  await db.doc("runs/daily-20261207-1/shards/corp_prod").set({ status: "ok", ingest: "ok" });
  await db.doc("runs/daily-20261207-1/results/a").set(changedResult({ images: { notify: notifyPath("a") } }));
  const w = world(db, { artifacts: { read: async (path) => ({ kind: "found", bytes: Buffer.from(path), version: "1" }) }, webOrigin: "https://vg.example.com" });
  await runMode(w.ctx, checkDaily);
  assert.deepEqual(w.posts[0], { to: "channel", message: "昨夜のチェック：1 件で見た目が変わりました\n結果: https://vg.example.com/runs/daily-20261207-1\nrun: daily-20261207-1", images: 1 });
  assert.equal(await stateOf(db, "daily-20261207-1"), "notified");
});

emulatorTest("本人あての集計（「前」）は results を読まず、問い合わせが失敗する状態でも投稿される", async (db) => {
  await seedFinalizable(db, "ui-c", { kind: "update-before", env: "stg", shards: ["corp_stg"], ingestShards: ["corp_stg"], triggeredBy: "dev@example.com" });
  await db.doc("locks/corp_stg").set({ runId: "ui-c", workflowExecution: "exec-run" });
  await db.doc("runs/ui-c/shards/corp_stg").set({ status: "ok", ingest: "ok" });
  const w = world(failChangeQuery(db));
  assert.equal(await runMode(w.ctx, finalize("ui-c")), 0);
  assert.deepEqual(w.posts.map((p) => p.to), ["dev@example.com"]);
  // finalize の前に読んだ run には completedAt が無いので、読み直した集計済みの時刻から期限を出す
  assert.match(w.posts[0]?.message ?? "", /\n「後」と組にできます（\d{4}-\d{2}-\d{2} \d{2}:\d{2} まで）\n/);
  assert.equal(await stateOf(db, "ui-c"), "notified");
});

emulatorTest("finalize は、複数のサイトの画像の候補を、サイトごとに 1 枚ずつ順に読む", async (db) => {
  const shop = site({ id: "shop", name: "店" });
  await seedFinalizable(db, "daily-20261207-1", { siteIds: ["corp", "shop"], shards: ["corp_prod", "shop_prod"], ingestShards: ["corp_prod", "shop_prod"], configSnapshot: { corp: CORP, shop } });
  await seedLock(db, "shop_prod", "daily-20261207-1", "exec-run");
  await db.doc("runs/daily-20261207-1/shards/shop_prod").set({ status: "ok", ingest: "ok" });
  for (const [siteId, id] of [["corp", "c1"], ["corp", "c2"], ["corp", "c3"], ["shop", "s1"], ["shop", "s2"], ["shop", "s3"]] as const) {
    await db.doc(`runs/daily-20261207-1/results/${siteId}_prod_${id}`).set(changedResult({ siteId, images: { notify: `${siteId}/${id}` } }));
  }
  const read: string[] = [];
  const w = world(db, { artifacts: { read: async (path) => (read.push(path), { kind: "found", bytes: Buffer.from(path), version: "1" }) } });
  assert.equal(await runMode(w.ctx, finalize("daily-20261207-1")), 0);
  assert.deepEqual(read, ["corp/c1", "shop/s1", "corp/c2"]);
  assert.equal(w.posts[0]?.images, 3);
});

emulatorTest("毎日の見守り以外（「後」）の集計は results を読まず、問い合わせが失敗する状態でも投稿される", async (db) => {
  await seedFinalizable(db, "ui-d", { kind: "update-after", env: "stg", shards: ["corp_stg"], ingestShards: ["corp_stg"], triggeredBy: "dev@example.com" });
  await db.doc("locks/corp_stg").set({ runId: "ui-d", workflowExecution: "exec-run" });
  await db.doc("runs/ui-d/shards/corp_stg").set({ status: "ok", ingest: "ok" });
  const w = world(failChangeQuery(db));
  assert.equal(await runMode(w.ctx, finalize("ui-d")), 0);
  assert.deepEqual(w.posts.map((p) => [p.to, p.images]), [["channel", undefined]]);
  assert.equal(await stateOf(db, "ui-d"), "notified");
});

emulatorTest("本人あての集計（「前」）には画像を付けず、artifacts を読まない", async (db) => {
  await seedFinalizable(db, "ui-b", { kind: "release-before", env: "stg", shards: ["corp_stg"], ingestShards: ["corp_stg"], triggeredBy: "dev@example.com" });
  await db.doc("locks/corp_stg").set({ runId: "ui-b", workflowExecution: "exec-run" });
  await db.doc("runs/ui-b/shards/corp_stg").set({ status: "ok", ingest: "ok", stgVersionBefore: "a".repeat(40) });
  await db.doc("runs/ui-b/results/a").set(changedResult({ env: "stg", images: { notify: notifyPath("a") } }));
  const read: string[] = [];
  const w = world(db, { artifacts: { read: async (path) => (read.push(path), { kind: "found", bytes: Buffer.from(path), version: "1" }) }, webOrigin: "https://vg.example.com" });
  assert.equal(await runMode(w.ctx, finalize("ui-b")), 0);
  assert.deepEqual(w.posts.map((p) => [p.to, p.images]), [["dev@example.com", undefined]]);
  assert.deepEqual(read, []);
});

emulatorTest("finalize は、取り込みに回したのにシャードの文書が無いサイトを、取り込みの失敗として投稿する", async (db) => {
  await seedFinalizable(db, "daily-20261207-1");
  await db.doc("runs/daily-20261207-1/shards/corp_prod").delete();
  const w = world(db);
  assert.equal(await runMode(w.ctx, finalize("daily-20261207-1")), 0);
  assert.deepEqual(w.posts, [{ to: "channel", message: "昨夜のチェック：見た目の変化はありません\n会社HP：取り込みに失敗しました\nrun: daily-20261207-1" }]);
});

emulatorTest("finalize は、画像の候補が 1 枚も読めなければ image_upload_failed を出し、試すのは先頭の 10 件まで", async (db) => {
  await seedFinalizable(db, "daily-20261207-1");
  const ids = Array.from({ length: 12 }, (_, i) => `p${String(i).padStart(2, "0")}`);
  for (const id of ids) await db.doc(`runs/daily-20261207-1/results/${id}`).set(changedResult({ images: { notify: notifyPath(id) } }));
  const read: string[] = [];
  const w = world(db, { artifacts: { read: async (path) => (read.push(path), { kind: "not_found" }) } });
  assert.equal(await runMode(w.ctx, finalize("daily-20261207-1")), 0);
  assert.deepEqual(read, ids.slice(0, 10).map(notifyPath));
  assert.equal(w.posts[0]?.images, undefined);
  assert.deepEqual(w.logs.find((l) => l.event === "image_upload_failed")?.fields, { severity: "WARNING", reason: "no_image_found", count: 3 });
});

// results の status での問い合わせだけを失敗させる（finalize の集計の siteId での問い合わせは通す）
function failChangeQuery(db: Firestore): Firestore {
  const bind = <T extends object>(target: T, key: string | symbol) => {
    const v: unknown = Reflect.get(target, key);
    return typeof v === "function" ? v.bind(target) : v;
  };
  const results = (c: CollectionReference) => new Proxy(c, {
    get: (t, key) => (key !== "where" ? bind(t, key) : (field: string, ...rest: [WhereFilterOp, unknown]) => {
      if (field === "status") throw new Error("一時的な問い合わせの失敗");
      return t.where(field, ...rest);
    }),
  });
  return new Proxy(db, {
    get: (t, key) => (key !== "collection" ? bind(t, key) : (path: string) => (path.endsWith("/results") ? results(t.collection(path)) : new Proxy(t.collection(path), {
      get: (ct, ck) => (ck !== "doc" ? bind(ct, ck) : (id: string) => new Proxy(ct.doc(id), {
        get: (dt, dk) => (dk !== "collection" ? bind(dt, dk) : (sub: string) => (sub === "results" ? results(dt.collection(sub)) : dt.collection(sub))),
      })),
    }))),
  });
}

emulatorTest("check-daily の送り直しで results を読めなければ、集計の文書を読めないとして投稿せず、送り直しの回数を数える", async (db) => {
  await seedRun(db, "daily-20261207-1", { state: "finalized", completedAt: Timestamp.fromDate(new Date("2026-12-07T04:00:00Z")) });
  await db.doc("runSummaries/daily-20261207-1").set({ perSite: { corp: { captured: 0, unchanged: 3, changed: 0, new: 0, missing: 0, unconfirmed: 0, carried: 0, attention: 0 } }, failedShards: [], offOriginUrlCount: 0, skippedUrlCount: 0, needsDecision: { visual: [], health: [], unconfirmed: [] }, imagesExpireAt: {} });
  await db.doc("runs/daily-20261207-1/shards/corp_prod").set({ status: "ok", ingest: "ok" });
  const w = world(failChangeQuery(db));
  await runMode(w.ctx, checkDaily);
  assert.deepEqual(w.posts, []);
  assert.match(String(w.logs.find((l) => l.event === "notify_post_failed")?.fields["error"]), /^集計の文書を読めません: 一時的な問い合わせの失敗/);
  assert.equal((await db.doc("runSummaries/daily-20261207-1").get()).get("notifyAttempts"), 1);
  assert.equal(await stateOf(db, "daily-20261207-1"), "finalized");
});

emulatorTest("finalize で results を読めなければ、集計は記録して投稿せず、finalized のまま 0 で終わる", async (db) => {
  await seedFinalizable(db, "daily-20261207-1");
  await db.doc("runs/daily-20261207-1/results/a").set(changedResult({ images: { notify: notifyPath("a") } }));
  const w = world(failChangeQuery(db));
  assert.equal(await runMode(w.ctx, finalize("daily-20261207-1")), 0);
  assert.deepEqual(w.posts, []);
  assert.match(String(w.logs.find((l) => l.event === "notify_post_failed")?.fields["error"]), /^集計の文書を読めません: 一時的な問い合わせの失敗/);
  assert.equal(await stateOf(db, "daily-20261207-1"), "finalized");
  assert.ok((await db.doc("runSummaries/daily-20261207-1").get()).exists);
});

emulatorTest("finalize は、大きすぎる画像を飛ばして次の候補で埋め、何枚か読めた後でも GCS の例外なら画像を全てやめる", async (db) => {
  await seedFinalizable(db, "daily-20261207-1");
  for (const id of ["a", "b", "c"]) await db.doc(`runs/daily-20261207-1/results/${id}`).set(changedResult({ images: { notify: notifyPath(id) } }));
  const tooLarge = world(db, { artifacts: { read: async (path) => (path === notifyPath("a") ? { kind: "too_large" } : { kind: "found", bytes: Buffer.from(path), version: "1" }) } });
  assert.equal(await runMode(tooLarge.ctx, finalize("daily-20261207-1")), 0);
  assert.equal(tooLarge.posts[0]?.images, 2);

  await seedFinalizable(db, "daily-20261208-1");
  for (const id of ["a", "b", "c", "d"]) await db.doc(`runs/daily-20261208-1/results/${id}`).set(changedResult({ images: { notify: notifyPath(id) } }));
  const thrown = world(db, { artifacts: { read: async (path) => {
    if (path === notifyPath("b")) throw new Error("GCS が 503 を返しました");
    return { kind: "found", bytes: Buffer.from(path), version: "1" };
  } } });
  assert.equal(await runMode(thrown.ctx, finalize("daily-20261208-1")), 0);
  assert.equal(thrown.posts.length, 1);
  assert.equal(thrown.posts[0]?.images, undefined);
  assert.deepEqual(thrown.logs.find((l) => l.event === "image_upload_failed")?.fields, { severity: "WARNING", reason: "artifacts_read_failed", count: 3 });
});

// ---- unlock ----

const unlockRun = (runId: string): ModeArgs => ({ mode: "unlock", execId: "exec-unlock", target: { kind: "run", runId }, assumeNotFoundEnded: false });

emulatorTest("unlock は、後始末で failed にした run に「止まりました」を投稿し、Mattermost が失敗しても 0 で終わる", async (db) => {
  await seedRun(db, "daily-20261207-1", { workflowExecution: "exec-dead" });
  await seedLock(db, "corp_prod", "daily-20261207-1", "exec-dead");
  const w = world(db, { failPosts: true, workflows: workflows({ "exec-dead": { kind: "state", state: "CANCELLED" } }) });
  assert.equal(await runMode(w.ctx, unlockRun("daily-20261207-1")), 0);
  assert.equal(await stateOf(db, "daily-20261207-1"), "failed");
  assert.deepEqual(events(w).filter((e) => e === "run_failed" || e === "notify_post_failed"), ["run_failed", "notify_post_failed"]);
});

// runs/<runId> の n 回目の doc().get() だけを失敗させる（トランザクションの中の読み取りは通す）。後始末が run を書いた後の読み直しの失敗を作るため
function failNthRunGet(db: Firestore, runId: string, n: number): Firestore {
  let calls = 0;
  const bind = <T extends object>(target: T, key: string | symbol) => {
    const v: unknown = Reflect.get(target, key);
    return typeof v === "function" ? v.bind(target) : v;
  };
  return new Proxy(db, {
    get: (t, key) =>
      key !== "collection"
        ? bind(t, key)
        : (name: string) => {
            const c = t.collection(name);
            return new Proxy(c, {
              get: (ct, ck) =>
                ck !== "doc" || name !== "runs"
                  ? bind(ct, ck)
                  : (id: string) => {
                      const d = ct.doc(id);
                      return id !== runId
                        ? d
                        : new Proxy(d, {
                            get: (dt, dk) =>
                              dk !== "get"
                                ? bind(dt, dk)
                                : async () => {
                                    calls++;
                                    if (calls === n) throw new Error("一時的な読み取りの失敗");
                                    return dt.get();
                                  },
                          });
                    },
            });
          },
  });
}

emulatorTest("unlock は、後始末の後に run を読み直せなくても run_failed と finished_post_failed を出し、1 で終わる", async (db) => {
  await seedRun(db, "daily-20261207-1", { workflowExecution: "exec-dead" });
  await seedLock(db, "corp_prod", "daily-20261207-1", "exec-dead");
  const w = world(failNthRunGet(db, "daily-20261207-1", 2), { workflows: workflows({ "exec-dead": { kind: "state", state: "FAILED" } }) });
  assert.equal(await runMode(w.ctx, unlockRun("daily-20261207-1")), 1);
  assert.equal(await stateOf(db, "daily-20261207-1"), "failed");
  assert.deepEqual(events(w).filter((e) => e === "run_failed" || e === "finished_post_failed"), ["run_failed", "finished_post_failed"]);
  assert.deepEqual(w.posts, []);
});

emulatorTest("unlock が後始末で failed にした run の run_failed には、後始末が書いた failReason が付く", async (db) => {
  await seedRun(db, "daily-20261207-1", { workflowExecution: "exec-dead" });
  const w = world(db, { workflows: workflows({ "exec-dead": { kind: "state", state: "CANCELLED" } }) });
  assert.equal(await runMode(w.ctx, unlockRun("daily-20261207-1")), 0);
  assert.equal(w.logs.find((l) => l.event === "run_failed")?.fields["failReason"], "cancelled");
});

emulatorTest("unlock は、集計済みの run ではロックだけを消して投稿しない", async (db) => {
  await seedRun(db, "daily-20261207-1", { state: "notified" });
  await seedLock(db, "corp_prod", "daily-20261207-1");
  const w = world(db);
  assert.equal(await runMode(w.ctx, unlockRun("daily-20261207-1")), 0);
  assert.equal((await db.doc("locks/corp_prod").get()).exists, false);
  assert.deepEqual(w.posts, []);
});

emulatorTest("unlock は、持ち主が動作中か確かめられなければ何もせず unlock_skipped を出して 0、run が無ければ unlock_nothing を出して 0", async (db) => {
  await seedRun(db, "daily-20261207-1", { workflowExecution: "exec-live" });
  await seedRun(db, "daily-20261206-1", { workflowExecution: "exec-gone" });
  const w = world(db, { workflows: workflows({ "exec-live": { kind: "state", state: "ACTIVE" }, "exec-gone": { kind: "not_found" } }) });
  assert.equal(await runMode(w.ctx, unlockRun("daily-20261207-1")), 0);
  assert.equal(await runMode(w.ctx, unlockRun("daily-20261206-1")), 0);
  assert.equal(await stateOf(db, "daily-20261207-1"), "active");
  assert.equal(await stateOf(db, "daily-20261206-1"), "active");
  assert.deepEqual(w.logs.filter((l) => l.event === "unlock_skipped").map((l) => [l.fields["severity"], l.fields["liveness"]]), [["WARNING", "live"], ["WARNING", "unknown"]]);
  assert.equal(await runMode(w.ctx, unlockRun("nothing")), 0);
  assert.ok(events(w).includes("unlock_nothing"));
});

emulatorTest("unlock --sites は、ロックが指していた run について投稿し、ロックの無いサイトは 0、サイトの失敗があれば 1", async (db) => {
  await seedRun(db, "daily-20261207-1", { workflowExecution: "exec-dead" });
  await seedLock(db, "corp_prod", "daily-20261207-1", "exec-dead");
  await db.doc("runs/broken").set({ state: "active" });
  await seedLock(db, "shop_prod", "broken");
  const w = world(db, { workflows: workflows({ "exec-dead": { kind: "state", state: "FAILED" } }) });
  const sites = (siteIds: readonly string[]): ModeArgs => ({ mode: "unlock", execId: "exec-unlock", target: { kind: "sites", siteIds, env: "prod" }, assumeNotFoundEnded: false });
  assert.equal(await runMode(w.ctx, sites(["corp", "blog"])), 0);
  assert.deepEqual(w.posts, [{ to: "channel", message: "毎日の見守り：撮影が途中で止まりました（会社HP）\nrun: daily-20261207-1" }]);
  assert.equal(await runMode(w.ctx, sites(["shop"])), 1);
  assert.equal(severityOf(w, "cleanup_failed"), "ERROR");
  assert.equal(w.logs.find((l) => l.event === "cleanup_failed")?.fields["runId"], "broken");
});

emulatorTest("後始末の後の撮影ジョブの確認に失敗した警告は ERROR で出て、unlock を 1 で終える。ほかの store の警告は WARNING", async (db) => {
  await seedRun(db, "daily-20261207-1", { workflowExecution: "exec-dead" });
  const w = world(db, { jobs: jobs(2), workflows: workflows({ "exec-dead": { kind: "state", state: "FAILED" } }) });
  assert.equal(await runMode(w.ctx, unlockRun("daily-20261207-1")), 1);
  assert.equal(await stateOf(db, "daily-20261207-1"), "failed");
  assert.equal(severityOf(w, "orphan_capture_check_failed"), "ERROR");
  await seedRun(db, "daily-20261208-1", { workflowExecution: "exec-dead", jobExecutions: { corp: "vg-cap-corp-x" } });
  const plain = world(db, { jobs: { ...jobs(), list: async () => ({ kind: "job_not_found" }) }, workflows: workflows({ "exec-dead": { kind: "state", state: "FAILED" } }) });
  assert.equal(await runMode(plain.ctx, unlockRun("daily-20261208-1")), 0);
  assert.equal(severityOf(plain, "job_not_found"), "WARNING");
});

// ---- cleanup ----

emulatorTest("cleanup は、投稿せずに指定の手順だけを行って 0 で終わる", async (db) => {
  await seedRun(db, "daily-20261207-1", { workflowExecution: "exec-run" });
  const w = world(db);
  assert.equal(await runMode(w.ctx, { mode: "cleanup", runId: "daily-20261207-1", execId: "exec-run", steps: "dedupe" }), 0);
  assert.equal(await stateOf(db, "daily-20261207-1"), "active");
  assert.deepEqual(w.posts, []);
});


test("ログは severity（無ければ INFO）と event を一番外に置いた JSON の 1 行で出す", (t) => {
  const lines: string[] = [];
  t.mock.method(process.stdout, "write", (chunk: string) => {
    lines.push(chunk);
    return true;
  });
  jsonLog("check_daily_alive", {});
  jsonLog("daily_overdue", { severity: "ERROR", siteIds: ["corp"] });
  t.mock.restoreAll();
  assert.deepEqual(lines.map((l) => [l.endsWith("\n"), JSON.parse(l)]), [
    [true, { severity: "INFO", event: "check_daily_alive" }],
    [true, { severity: "ERROR", event: "daily_overdue", siteIds: ["corp"] }],
  ]);
});

test("設定の読み込みは、成功した結果だけを覚え、失敗したら次の呼び出しで読み直す", async () => {
  let calls = 0;
  const load = onceOnSuccess(async () => {
    calls++;
    if (calls === 1) throw new Error("一時的な失敗");
    return calls;
  });
  await assert.rejects(load(), /一時的な失敗/);
  assert.equal(await load(), 2);
  assert.equal(await load(), 2);
  assert.equal(calls, 2);
});
