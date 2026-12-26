import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { DocumentReference, Timestamp, type Firestore, type Transaction } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import type { Decider } from "@vg/shared/approvals";
import { plainText } from "@vg/shared/mattermost";
import { notifierFromEnv, type Notifier, type PostMeta } from "@vg/shared/notifier";
import { emulatorTest } from "../../shared/test/emulator.ts";
import {
  invalidatedBefores, parseDeploymentForm, readReleaseDocs, recordDeployment, releasePort, releaseView, returnSha, defaultSha,
  type DeployDeps, type DeploymentInput, type RecordOutcome,
} from "../src/deploy.ts";
import { counts, LATER } from "./fixtures.ts";

const SITE = "biz";
const P = "a".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
const HOUR = 60 * 60 * 1000;
const BY: Decider = { sub: "accounts.google.com:1", email: "dev@example.com" };
const ts = (ms: number) => Timestamp.fromMillis(ms);

// ---- 偽物と種 ----

type Post = Readonly<{ to: string; message: string }>;
type World = { deps: DeployDeps; posts: Post[]; metas: PostMeta[]; siteNotifies: boolean[]; logs: { event: string; fields: Readonly<Record<string, unknown>> }[] };

function world(db: Firestore, over: Partial<DeployDeps> & Readonly<{ escape?: Notifier["escape"]; failChannel?: boolean; failTo?: boolean; hangTo?: boolean }> = {}): World {
  const posts: Post[] = [];
  const metas: PostMeta[] = [];
  const siteNotifies: boolean[] = [];
  const logs: World["logs"] = [];
  const { escape = plainText, failChannel, failTo, hangTo, ...rest } = over;
  const notifier: Notifier = {
    escape,
    postChannel: async (message, meta) => {
      if (failChannel === true) throw new Error("Mattermost が 503 を返しました");
      metas.push(meta);
      posts.push({ to: "channel", message });
    },
    postTo: async (to, message, meta, siteNotify) => {
      if (hangTo === true) await new Promise(() => {});
      if (failTo === true) throw new Error("Mattermost が 503 を返しました");
      metas.push(meta);
      siteNotifies.push(siteNotify);
      posts.push({ to, message });
    },
  };
  return {
    posts,
    metas,
    siteNotifies,
    logs,
    deps: { db, now: () => new Date(), newAuditId: randomUUID, notifier, log: (event, fields) => void logs.push({ event, fields }), postCommitTimeoutMs: 10_000, ...rest },
  };
}

/** 記録と guard を直接置く（記録の時刻を決めたいときに使う） */
async function seedRecord(db: Firestore, id: string, sha: string, recordedAt: Timestamp, over: Readonly<Record<string, unknown>> = {}): Promise<void> {
  await db.doc(`deployments/${id}`).set({ auditId: `a-${id}`, auditPending: false, notifyPending: false, siteId: SITE, sha, recordedAt, recordedBy: { sub: "u", email: "ops@example.com" }, ...over });
  await db.doc(`deploymentGuards/${SITE}`).set({ latestDeploymentId: id });
}

type AfterOver = Readonly<{
  releaseId?: string; state?: string; startedAt?: Timestamp; completedAt?: Timestamp | null; siteIds?: readonly string[];
  unchanged?: number; visual?: readonly string[]; summary?: boolean;
}>;
/** release-after の run と集計。既定は区切りの後に集計が終わり、比べたページが 1 件ある完了した「後」 */
async function seedAfter(db: Firestore, runId: string, o: AfterOver = {}): Promise<void> {
  const completedAt = o.completedAt === undefined ? ts(Date.now()) : o.completedAt;
  const siteIds = o.siteIds ?? [SITE];
  await db.doc(`runs/${runId}`).set({
    kind: "release-after", env: "stg", siteIds, state: o.state ?? "notified", releaseId: o.releaseId ?? C,
    startedAt: o.startedAt ?? ts((completedAt?.toMillis() ?? Date.now()) - HOUR), ...(completedAt === null ? {} : { completedAt }),
  });
  if (o.summary === false) return;
  await db.doc(`runSummaries/${runId}`).set({
    perSite: Object.fromEntries(siteIds.map((s) => [s, counts({ unchanged: o.unchanged ?? 1 })])), offOriginUrlCount: 0, skippedUrlCount: 0,
    needsDecision: { visual: o.visual ?? [], health: [], unconfirmed: [] }, imagesExpireAt: Object.fromEntries(siteIds.map((s) => [s, LATER])), failedShards: [],
  });
}
const approve = (db: Firestore, runId: string, over: Readonly<Record<string, unknown>>) =>
  db.collection("approvals").add({ auditId: "x", auditPending: false, runId, siteId: SITE, env: "stg", kind: "release-after", comment: "", userSub: "u", userEmail: "dev@example.com", at: ts(Date.now()), ...over });

const key = () => `ui-${randomUUID()}`;
const form = (o: Readonly<Record<string, unknown>> = {}) => ({ sha: C, key: key(), expectedDeploymentId: "", bypassReason: "", ...o });
const input = (body: Readonly<Record<string, unknown>>): DeploymentInput => Result.unwrap(parseDeploymentForm(body, SITE));
const record = (w: World, body: Readonly<Record<string, unknown>>, by: Decider = BY, notify = true): Promise<RecordOutcome> => recordDeployment(w.deps, by, SITE, { name: "業務システム", notify }, input(body));
const guardOf = async (db: Firestore) => (await db.doc(`deploymentGuards/${SITE}`).get()).get("latestDeploymentId") as string | undefined;
const recordsOf = async (db: Firestore) => (await db.collection("deployments").where("siteId", "==", SITE).get()).docs;
const blockersOf = async (db: Firestore, sha = C) => (await releaseView(db, SITE, sha, new Date())).status?.blockers.map((b) => b.reason);

/** 導入時の記録を作り、その ID を返す */
async function initial(w: World, sha = P): Promise<string> {
  assert.equal(await record(w, form({ sha })), "recorded_initial");
  const id = await guardOf(w.deps.db);
  assert.ok(id !== undefined);
  return id;
}

// ---- 入力 ----

describe("parseDeploymentForm", () => {
  const k = key();
  const exp = `${SITE}_${randomUUID()}`;
  test("SHA を正規化し、空の最新の記録の ID と理由は無いものとして読む", () => {
    assert.deepEqual(Result.unwrap(parseDeploymentForm({ sha: ` ${C.toUpperCase()} `, key: k, expectedDeploymentId: "", bypassReason: "  " }, SITE)), { sha: C, key: k, expected: undefined, reason: undefined });
  });
  test("理由の CRLF を LF にそろえ、前後の空白を除く", () => {
    assert.equal(Result.unwrap(parseDeploymentForm({ sha: C, key: k, expectedDeploymentId: exp, bypassReason: " a\r\nb " }, SITE)).reason, "a\nb");
  });
  test("SHA が 40 桁の 16 進でなければ invalid_sha", () => {
    for (const sha of [C.slice(1), `${C.slice(1)}g`, undefined, 1]) assert.deepEqual(parseDeploymentForm({ sha, key: k }, SITE), Result.fail("invalid_sha"), String(sha));
  });
  test("キーと最新の記録の ID の書式が違うか、理由が文字列でないか、対になっていないサロゲートを含めば malformed", () => {
    const bad = [
      { sha: C, key: "ui-x" },
      { sha: C, key: k, expectedDeploymentId: `other_${randomUUID()}` },
      { sha: C, key: k, expectedDeploymentId: "biz_x" },
      { sha: C, key: k, bypassReason: ["a"] },
      { sha: C, key: k, bypassReason: "\uD800" },
    ];
    for (const b of bad) assert.deepEqual(parseDeploymentForm(b, SITE), Result.fail("malformed"), JSON.stringify(b));
  });
  test("理由は 1,000 コードポイントまで受け付け、超えたら reason_too_long", () => {
    assert.equal(Result.unwrap(parseDeploymentForm({ sha: C, key: k, bypassReason: "😀".repeat(1000) }, SITE)).reason?.length, 2000);
    assert.deepEqual(parseDeploymentForm({ sha: C, key: k, bypassReason: "a".repeat(1001) }, SITE), Result.fail("reason_too_long"));
  });
});

describe("releasePort", () => {
  test("本文が読めなければ、Firestore に触れずに入力の誤りを返す", async () => {
    const port = releasePort(world({} as Firestore).deps);
    assert.equal(await port.record(BY, SITE, { name: "業務システム", notify: true }, { sha: "abc", key: key() }), "invalid_sha");
    assert.equal(await port.record(BY, SITE, { name: "業務システム", notify: true }, { sha: C, key: "x" }), "malformed");
  });
});

describe("returnSha", () => {
  test("通常のフォームは正規化した SHA を返し、導入時のフォームと読めない SHA は付けない", () => {
    assert.equal(returnSha({ sha: C.toUpperCase(), expectedDeploymentId: "biz_x" }), C);
    assert.equal(returnSha({ sha: C, expectedDeploymentId: "" }), undefined);
    assert.equal(returnSha({ sha: "abc", expectedDeploymentId: "biz_x" }), undefined);
  });
});

// ---- 判定の読み取り（レーン仕様 4 章・9.2） ----

emulatorTest("記録が無いサイトは判定せず、最新の記録も無い", async (db) => {
  await seedAfter(db, "after-c");
  assert.deepEqual(await releaseView(db, SITE, C, new Date()), { latest: undefined, invalidSha: false, sha: C, status: undefined, progress: [], startedAt: new Map() });
  // guard の文書があって欄が無いときも、記録なしとして扱う
  await db.doc(`deploymentGuards/${SITE}`).set({});
  assert.equal((await releaseView(db, SITE, C, new Date())).latest, undefined);
  assert.equal(await record(world(db), form({ sha: P })), "recorded_initial");
});

emulatorTest("guard の ID が記録の ID の形でなければ、deployments の外の文書を読まずに例外にする", async (db) => {
  await seedRecord(db, "nested/sub/r1", P, ts(Date.now() - HOUR));
  await assert.rejects(releaseView(db, SITE, C, new Date()));
  await assert.rejects(async () => record(world(db), form()));
});

emulatorTest("guard が別のサイトの記録を指していれば、その記録を区切りに使わずに例外にする", async (db) => {
  await seedRecord(db, "other_r1", P, ts(Date.now() - HOUR), { siteId: "other" });
  await assert.rejects(releaseView(db, SITE, C, new Date()), /別のサイトの記録/);
});

emulatorTest("全て完了すれば「大丈夫」（blockers が空）、承認待ちの「後」があれば未完了の一覧に出る", async (db) => {
  await seedRecord(db, "biz_r1", P, ts(Date.now() - 3 * HOUR));
  await seedAfter(db, "after-c1");
  assert.deepEqual(await blockersOf(db), []);
  await seedAfter(db, "after-c2", { visual: ["r1"] });
  assert.deepEqual(await blockersOf(db), ["pending_approval"]);
});

emulatorTest("区切りより前に始まり今も撮影中の別の SHA の「後」と、区切りの後に始まって失敗した別の SHA の「後」が未完了に出る", async (db) => {
  const cut = Date.now() - 3 * HOUR;
  await seedRecord(db, "biz_r1", P, ts(cut));
  await seedAfter(db, "after-c");
  await seedAfter(db, "after-active", { releaseId: D, state: "active", startedAt: ts(cut - 5 * HOUR), completedAt: null, summary: false });
  await seedAfter(db, "after-failed", { releaseId: D, state: "failed", startedAt: ts(cut + HOUR), completedAt: ts(cut + 2 * HOUR), summary: false });
  assert.deepEqual((await blockersOf(db))?.sort(), ["capturing", "failed"]);
});

emulatorTest("区切りと同じミリ秒の中で、区切りより前のマイクロ秒に集計が終わった別の SHA の「後」も対象に入る", async (db) => {
  const sec = Math.floor(Date.now() / 1000) - 3600;
  await seedRecord(db, "biz_r1", P, new Timestamp(sec, 500_000));
  await seedAfter(db, "after-c");
  await seedAfter(db, "after-d", { releaseId: D, visual: ["r1"], completedAt: new Timestamp(sec, 200_000), startedAt: ts(sec * 1000 - HOUR) });
  assert.deepEqual(await blockersOf(db), ["pending_approval"]);
});

emulatorTest("C と D をチェックし、本番に C を記録した後、区切りより前に終わった D の判定は「大丈夫」になる", async (db) => {
  const w = world(db);
  await initial(w);
  await seedAfter(db, "after-c", { completedAt: ts(Date.now() - 1000) });
  await seedAfter(db, "after-d", { releaseId: D, completedAt: ts(Date.now() - 1000) });
  assert.equal(await record(w, form({ sha: C, expectedDeploymentId: await guardOf(db) })), "recorded");
  assert.deepEqual(await blockersOf(db, D), []);
});

emulatorTest("記録より後に集計が終わった「後」は、次の判定の対象に入る", async (db) => {
  const w = world(db);
  await initial(w);
  await seedAfter(db, "after-c");
  assert.equal(await record(w, form({ sha: C, expectedDeploymentId: await guardOf(db) })), "recorded");
  await seedAfter(db, "after-d", { releaseId: D, visual: ["r1"], completedAt: ts(Date.now() + 1000) });
  assert.deepEqual(await blockersOf(db, C), ["pending_approval"]);
});

emulatorTest("撮影の前に拒否で終わった「後」（version_mismatch など）は、未完了の一覧に出ない", async (db) => {
  await seedRecord(db, "biz_r1", P, ts(Date.now() - 3 * HOUR));
  await seedAfter(db, "after-c");
  await seedAfter(db, "after-rejected", { releaseId: D, state: "rejected", summary: false });
  assert.deepEqual(await blockersOf(db), []);
});

emulatorTest("差し戻しの残る古い「後」に実行ごとの確認不要を付けると完了になる", async (db) => {
  await seedRecord(db, "biz_r1", P, ts(Date.now() - 3 * HOUR));
  await seedAfter(db, "after-c-old", { visual: ["r1"] });
  await seedAfter(db, "after-c-new");
  await approve(db, "after-c-old", { scope: "visual", resultId: "r1", decision: "reject" });
  assert.deepEqual(await blockersOf(db), ["rejected_remaining"]);
  await approve(db, "after-c-old", { scope: "run", decision: "waive", comment: "C で修正済み", at: ts(Date.now() + 1000) });
  assert.deepEqual(await blockersOf(db), []);
});

emulatorTest("他のサイトの run は対象に入らず、他のサイトの崩れた run があっても判定できる", async (db) => {
  await seedRecord(db, "biz_r1", P, ts(Date.now() - 3 * HOUR));
  await seedAfter(db, "after-c");
  await seedAfter(db, "after-other", { siteIds: ["other"], visual: ["r1"] });
  await db.doc("runs/other-active").set({ kind: "release-after", siteIds: ["other"], state: "active", releaseId: C });
  assert.deepEqual(await blockersOf(db), []);
});

emulatorTest("対象のサイトの崩れた run・集計・判断の行は、外さずに例外にする", async (db) => {
  await seedRecord(db, "biz_r1", P, ts(Date.now() - 3 * HOUR));
  await seedAfter(db, "after-c");
  await db.doc("runs/after-broken").set({ kind: "release-after", siteIds: [SITE], state: "notified", releaseId: C, startedAt: ts(Date.now()) });
  await assert.rejects(releaseView(db, SITE, C, new Date()));
  await db.doc("runs/after-broken").delete();
  await db.doc("runSummaries/after-c").update({ failedShards: "x" });
  await assert.rejects(releaseView(db, SITE, C, new Date()));
  await seedAfter(db, "after-c");
  await approve(db, "after-c", { scope: "page", resultId: "r1", decision: "approve" });
  await assert.rejects(releaseView(db, SITE, C, new Date()));
});

emulatorTest("区切りの後に始まり completedAt の欠けた別の SHA の「後」も読み、失敗なら未完了、集計済みなら例外にする", async (db) => {
  const cut = Date.now() - 3 * HOUR;
  await seedRecord(db, "biz_r1", P, ts(cut));
  await seedAfter(db, "after-c");
  await db.doc("runs/after-failed").set({ kind: "release-after", siteIds: [SITE], state: "failed", releaseId: D, startedAt: ts(cut + HOUR) });
  assert.deepEqual(await blockersOf(db), ["failed"]);
  await db.doc("runs/after-failed").update({ state: "finalized" });
  await assert.rejects(releaseView(db, SITE, C, new Date()));
});

emulatorTest("判断の decision を読めない行は外さずに残す（1 つ前の承認を最新にしない）", async (db) => {
  await seedRecord(db, "biz_r1", P, ts(Date.now() - 3 * HOUR));
  await seedAfter(db, "after-c", { visual: ["r1"], unchanged: 1 });
  await approve(db, "after-c", { scope: "visual", resultId: "r1", decision: "approve", at: ts(Date.now() - 1000) });
  await approve(db, "after-c", { scope: "visual", resultId: "r1", decision: "maybe" });
  assert.deepEqual(await blockersOf(db), ["pending_approval"]);
});

emulatorTest("既定の SHA は、拒否と releaseId の無い「後」を飛ばした最新の「後」の releaseId で、新しい 10 件に無ければ undefined", async (db) => {
  const t = Date.now();
  await seedAfter(db, "after-c", { startedAt: ts(t - 3 * HOUR) });
  await db.doc("runs/after-noid").set({ kind: "release-after", siteIds: [SITE], state: "active", startedAt: ts(t) });
  for (let i = 0; i < 8; i++) await seedAfter(db, `after-r${i}`, { releaseId: D, state: "rejected", startedAt: ts(t + i + 1) });
  assert.equal(await defaultSha(db, SITE), C);
  await seedAfter(db, "after-r8", { releaseId: D, state: "rejected", startedAt: ts(t + 100) });
  assert.equal(await defaultSha(db, SITE), undefined);
});

emulatorTest("SHA を渡さないか空なら、既定の SHA（最後に「後」を撮ったリリース ID）で判定する", async (db) => {
  await seedRecord(db, "biz_r1", P, ts(Date.now() - 3 * HOUR));
  await seedAfter(db, "after-c", { visual: ["r1"] });
  for (const raw of [undefined, ""]) {
    const v = await releaseView(db, SITE, raw, new Date());
    assert.deepEqual([v.sha, v.invalidSha, v.status?.blockers.map((b) => b.reason)], [C, false, ["pending_approval"]], String(raw));
  }
});

emulatorTest("大文字・前後に空白のある SHA で開いても、小文字の releaseId の「後」が対象になり、読めない SHA は判定しない", async (db) => {
  await seedRecord(db, "biz_r1", P, ts(Date.now() - 3 * HOUR));
  await seedAfter(db, "after-c", { visual: ["r1"] });
  const v = await releaseView(db, SITE, ` ${C.toUpperCase()} `, new Date());
  assert.equal(v.sha, C);
  assert.deepEqual(v.status?.blockers.map((b) => b.reason), ["pending_approval"]);
  assert.deepEqual(v.progress.map((p) => p.runId), ["after-c"]);
  const bad = await releaseView(db, SITE, "abc", new Date());
  assert.deepEqual([bad.invalidSha, bad.sha, bad.status], [true, undefined, undefined]);
  assert.equal(bad.latest?.id, "biz_r1");
});

emulatorTest("進み具合は、対象の SHA の「後」（拒否を除く）を新しい順に、判断済み／全体と実行ごとの確認不要で返す", async (db) => {
  const t = Date.now();
  await seedRecord(db, "biz_r1", P, ts(t - 5 * HOUR));
  await seedAfter(db, "after-old", { visual: ["r1", "r2"], startedAt: ts(t - 4 * HOUR), completedAt: ts(t - 3 * HOUR) });
  await seedAfter(db, "after-new", { visual: [], startedAt: ts(t - 2 * HOUR), completedAt: ts(t - HOUR) });
  await seedAfter(db, "after-rej", { state: "rejected", startedAt: ts(t), summary: false });
  await approve(db, "after-old", { scope: "visual", resultId: "r1", decision: "approve" });
  await approve(db, "after-old", { scope: "run", decision: "waive", comment: "C で修正済み" });
  const v = await releaseView(db, SITE, C, new Date());
  assert.deepEqual(v.progress, [
    { runId: "after-new", state: "notified", startedAt: ts(t - 2 * HOUR), decided: 0, total: 0, waived: false },
    { runId: "after-old", state: "notified", startedAt: ts(t - 4 * HOUR), decided: 1, total: 2, waived: true },
  ]);
  assert.equal(v.startedAt.get("after-rej")?.toMillis(), t);
  assert.equal(v.latest?.id, "biz_r1");
  assert.equal(v.status?.deploymentId, "biz_r1");
});

// ---- 記録（レーン仕様 3.2・9.1・9.3） ----

emulatorTest("記録すると区切りが進み、二度押しでも記録は 1 件で、確定した後の二度押しは判定せずに成功する", async (db) => {
  const w = world(db);
  const first = await initial(w);
  await seedAfter(db, "after-c");
  const body = form({ sha: C, expectedDeploymentId: first });
  assert.equal(await record(w, body), "recorded");
  const id = await guardOf(db);
  assert.notEqual(id, first);
  // 確定した後に判定が未完了になっても、同じキーは理由を求めずに成功する
  await seedAfter(db, "after-active", { releaseId: D, state: "active", completedAt: null, summary: false });
  assert.equal(await record(w, body), "recorded");
  assert.equal((await recordsOf(db)).length, 2);
  assert.equal(await guardOf(db), id);
});

emulatorTest("導入時の記録の二度押しは 1 件で recorded_initial、記録がある状態の導入時のフォームは initial_exists", async (db) => {
  const w = world(db);
  const body = form({ sha: P });
  assert.equal(await record(w, body), "recorded_initial");
  assert.equal(await record(w, body), "recorded_initial");
  assert.equal(await record(w, form({ sha: P })), "initial_exists");
  const docs = await recordsOf(db);
  assert.equal(docs.length, 1);
  assert.equal(docs[0]?.get("initial"), true);
  assert.equal(docs[0]?.get("notifyPending"), false);
});

emulatorTest("同じキーで別の SHA を送ると key_conflict", async (db) => {
  const w = world(db);
  const body = form({ sha: P });
  await record(w, body);
  assert.equal(await record(w, { ...body, sha: D }), "key_conflict");
});

emulatorTest("同じ SHA を 2 回本番に出して記録すると、記録は 2 件になる", async (db) => {
  const w = world(db);
  await initial(w);
  await seedAfter(db, "after-c");
  assert.equal(await record(w, form({ expectedDeploymentId: await guardOf(db) })), "recorded");
  assert.equal(await record(w, form({ expectedDeploymentId: await guardOf(db) })), "recorded");
  assert.equal((await recordsOf(db)).filter((d) => d.get("sha") === C).length, 2);
});

emulatorTest("判定が未完了の SHA を理由なし（空白だけを含む）で送ると、記録せずに reason_required", async (db) => {
  const w = world(db);
  const first = await initial(w);
  await seedAfter(db, "after-c", { visual: ["r1"] });
  assert.equal(await record(w, form({ expectedDeploymentId: first, bypassReason: " \r\n " })), "reason_required");
  assert.equal((await recordsOf(db)).length, 1);
  assert.equal(await guardOf(db), first);
});

emulatorTest("判定が未完了で理由があれば迂回として記録し、通知チャンネルに投稿して notifyPending と auditPending を外す", async (db) => {
  const w = world(db);
  const first = await initial(w);
  await seedAfter(db, "after-c", { visual: ["r1"] });
  assert.equal(await record(w, form({ expectedDeploymentId: first, bypassReason: "障害の修正" })), "recorded");
  const id = await guardOf(db);
  const doc = await db.doc(`deployments/${id}`).get();
  assert.deepEqual([doc.get("bypassReason"), doc.get("notifyPending"), doc.get("auditPending")], ["障害の修正", false, false]);
  assert.ok(w.posts.some((p) => p.to === "channel" && p.message === `判定を見ずに本番に出しました：業務システム ${C}（理由: 障害の修正）`));
  assert.deepEqual(w.metas.filter((m) => m.deploymentId === id), [{ event: "deploy_recorded", deploymentId: id }, { event: "bypass", deploymentId: id }]);
  const line = w.logs.find((l) => l.event === "deployment" && l.fields["deploymentId"] === id);
  assert.equal(line?.fields["bypassReason"], "障害の修正");
  assert.equal(line?.fields["recordedAt"], (doc.get("recordedAt") as Timestamp).toDate().toISOString());
  assert.deepEqual([line?.fields["auditId"], line?.fields["sha"], line?.fields["reemitted"]], [doc.get("auditId"), C, undefined]);
});

emulatorTest("判定が完了しているときに書いた理由は記録も投稿もせず、二度押しを含めて recorded_reason_dropped を返す", async (db) => {
  const w = world(db);
  const first = await initial(w);
  await seedAfter(db, "after-c");
  const body = form({ expectedDeploymentId: first, bypassReason: "念のため" });
  assert.equal(await record(w, body), "recorded_reason_dropped");
  assert.equal(await record(w, body), "recorded_reason_dropped", "二度押しの 2 本目も同じ");
  const doc = await db.doc(`deployments/${await guardOf(db)}`).get();
  assert.deepEqual([doc.get("bypassReason"), doc.get("notifyPending")], [undefined, false]);
  assert.equal(w.posts.some((p) => p.to === "channel"), false);
});

emulatorTest("記録の後の投稿の、サイト名と迂回の理由には、通知先のエスケープを当てる", async (db) => {
  const w = world(db, { escape: (s) => `<${s}>` });
  const first = await initial(w);
  await seedAfter(db, "after-c", { visual: ["r1"] });
  await record(w, form({ expectedDeploymentId: first, bypassReason: "障害の修正" }));
  assert.deepEqual(w.posts.map((p) => p.message), [
    `<業務システム>の導入時の記録を作りました（${P}）。次のリリース前チェックは『デプロイ前を撮る』から`,
    `<業務システム>の本番デプロイを記録しました（${C}）。次のリリース前チェックは『デプロイ前を撮る』から`,
    `判定を見ずに本番に出しました：<業務システム> ${C}（理由: <障害の修正>）`,
  ]);
});

emulatorTest("記録の後、本人あてに「次のリリース前チェックは『デプロイ前を撮る』から」を送る", async (db) => {
  const w = world(db);
  const first = await initial(w);
  await seedAfter(db, "after-c");
  await record(w, form({ expectedDeploymentId: first }));
  assert.deepEqual(w.posts.filter((p) => p.to === BY.email).map((p) => p.message), [
    `業務システムの導入時の記録を作りました（${P}）。次のリリース前チェックは『デプロイ前を撮る』から`,
    `業務システムの本番デプロイを記録しました（${C}）。次のリリース前チェックは『デプロイ前を撮る』から`,
  ]);
});

emulatorTest("2 つのタブで同じ判定を見て両方押すと、後のほうは理由が無くても stale で、記録されない", async (db) => {
  const w = world(db);
  const first = await initial(w);
  await seedAfter(db, "after-c", { visual: ["r1"] });
  assert.equal(await record(w, form({ expectedDeploymentId: first, bypassReason: "障害の修正" })), "recorded");
  assert.equal(await record(w, form({ expectedDeploymentId: first })), "stale");
  assert.equal((await recordsOf(db)).length, 2);
});

/** 読み書きのトランザクションの直前に、別の人の記録をはさむ */
function raceBeforeWrite(db: Firestore, race: () => Promise<void>): Firestore {
  let done = false;
  return new Proxy(db, {
    get(target, prop) {
      const v: unknown = Reflect.get(target, prop, target);
      if (prop !== "runTransaction" || typeof v !== "function") return typeof v === "function" ? v.bind(target) : v;
      return async (fn: never, opts?: { readOnly?: boolean }) => {
        if (opts?.readOnly !== true && !done) {
          done = true;
          await race();
        }
        return target.runTransaction(fn, opts);
      };
    },
  });
}

emulatorTest("判定の後、トランザクションの前に別の人が記録したら stale、導入時なら initial_exists で、記録しない", async (db) => {
  const w = world(db);
  const first = await initial(w);
  await seedAfter(db, "after-c");
  const other = world(db);
  const raced = world(raceBeforeWrite(db, async () => void (await record(other, form({ expectedDeploymentId: first })))));
  assert.equal(await record(raced, form({ expectedDeploymentId: first })), "stale");
  assert.equal((await recordsOf(db)).length, 2);

  await db.doc(`deploymentGuards/${SITE}`).delete();
  const racedInitial = world(raceBeforeWrite(db, async () => void (await db.doc(`deploymentGuards/${SITE}`).set({ latestDeploymentId: first }))));
  assert.equal(await record(racedInitial, form({ sha: P })), "initial_exists");
});

emulatorTest("二度押しの 1 本目が、2 本目の判定の後、トランザクションの前にコミットしても、2 本目は成功する", async (db) => {
  const w = world(db);
  const first = await initial(w);
  await seedAfter(db, "after-c");
  const body = form({ expectedDeploymentId: first });
  const raced = world(raceBeforeWrite(db, async () => assert.equal(await record(w, body), "recorded")));
  assert.equal(await record(raced, body), "recorded");
  assert.equal((await recordsOf(db)).length, 2);
});

emulatorTest("二度押しの 1 本目が、2 本目の最初の読み取りと判定の読み取りのあいだにコミットしても、2 本目は成功する", async (db) => {
  const w = world(db);
  const first = await initial(w);
  await seedAfter(db, "after-c");
  const body = form({ expectedDeploymentId: first });
  let done = false;
  const racing = new Proxy(db, {
    get(target, prop) {
      const v: unknown = Reflect.get(target, prop, target);
      if (prop !== "runTransaction" || typeof v !== "function") return typeof v === "function" ? v.bind(target) : v;
      return async (fn: never, opts?: { readOnly?: boolean }) => {
        if (opts?.readOnly === true && !done) {
          done = true;
          assert.equal(await record(w, body), "recorded");
        }
        return target.runTransaction(fn, opts);
      };
    },
  });
  assert.equal(await record(world(racing), body), "recorded");
  assert.equal((await recordsOf(db)).length, 2);
});

emulatorTest("記録の時刻はコミットのサーバーの時刻で、画面のサーバーの時計やフォームの時刻は使わない", async (db) => {
  const w = world(db, { now: () => new Date("2030-01-01T00:00:00Z") });
  const before = Date.now();
  const body = { ...form({ sha: P }), recordedAt: "2000-01-01T00:00:00Z" };
  assert.equal(await record(w, body), "recorded_initial");
  const after = Date.now();
  const at = ((await recordsOf(db))[0]?.get("recordedAt") as Timestamp).toMillis();
  // emulator とテストの時計のずれを 1 秒まで許す
  assert.ok(at >= before - 1000 && at <= after + 1000, `${new Date(at).toISOString()}`);
});

emulatorTest("コミットの応答だけが失われて SDK がトランザクションを呼び直しても、自分の記録を二度押しと取り違えずに後処理を送る", async (db) => {
  const w = world(db);
  const first = await initial(w);
  await seedAfter(db, "after-c", { visual: ["r1"] });
  // 1 つ前の記録（導入時）で既に使えなかった「前」。呼び直しで 1 つ前の記録を失うと、この人に DM が送られる
  await seedBefore(db, "before-stale", { stgVersionBefore: D });
  const retried = new Proxy(db, {
    get(target, prop) {
      const v: unknown = Reflect.get(target, prop, target);
      if (prop !== "runTransaction" || typeof v !== "function") return typeof v === "function" ? v.bind(target) : v;
      return async (fn: (tx: Transaction) => Promise<unknown>, opts?: { readOnly?: boolean }) => {
        if (opts?.readOnly === true) return target.runTransaction(fn, opts);
        await target.runTransaction(fn);
        return target.runTransaction(fn);
      };
    },
  });
  const r = world(retried);
  assert.equal(await record(r, form({ expectedDeploymentId: first, bypassReason: "障害の修正" })), "recorded");
  assert.equal((await recordsOf(db)).length, 2);
  assert.ok(r.posts.some((p) => p.to === BY.email));
  assert.ok(r.posts.some((p) => p.to === "channel"));
  assert.equal(r.posts.some((p) => p.to === "other@example.com"), false);
});

emulatorTest("迂回の投稿に失敗しても記録は成功し、notifyPending が残り notify_post_failed が出る。本人あての失敗も記録を変えない", async (db) => {
  const w = world(db);
  const first = await initial(w);
  await seedAfter(db, "after-c", { visual: ["r1"] });
  const failing = world(db, { failChannel: true, failTo: true });
  assert.equal(await record(failing, form({ expectedDeploymentId: first, bypassReason: "障害の修正" })), "recorded");
  assert.equal((await db.doc(`deployments/${await guardOf(db)}`).get()).get("notifyPending"), true);
  const posts = failing.logs.filter((l) => l.event === "notify_post_failed").map((l) => l.fields["post"]).sort();
  assert.deepEqual(posts, ["bypass", "deploy_recorded"]);
});

emulatorTest("本人あての投稿には、サイトの通知の設定を渡す", async (db) => {
  const first = await initial(world(db));
  await seedAfter(db, "after-c");
  await seedBefore(db, "before-ok");
  const muted = world(db);
  assert.equal(await record(muted, form({ expectedDeploymentId: first }), BY, false), "recorded");
  assert.deepEqual(muted.metas.map((m) => m.event).sort(), ["before_invalidated", "deploy_recorded"]);
  assert.deepEqual(muted.siteNotifies, [false, false]);
  const on = world(db);
  assert.equal(await record(on, form({ sha: D, expectedDeploymentId: await guardOf(db), bypassReason: "障害の修正" })), "recorded");
  assert.deepEqual([...new Set(on.siteNotifies)], [true]);
});

emulatorTest("使えなくなった「前」の人への投稿の失敗のログは、post・deploymentId・error だけを持つ", async (db) => {
  const first = await initial(world(db));
  await seedAfter(db, "after-c");
  await seedBefore(db, "before-ok");
  const failing = world(db, { failTo: true });
  assert.equal(await record(failing, form({ expectedDeploymentId: first })), "recorded");
  const log = failing.logs.find((l) => l.event === "notify_post_failed" && l.fields["post"] === "before_invalidated");
  assert.deepEqual(log?.fields, { severity: "ERROR", post: "before_invalidated", deploymentId: await guardOf(db), error: "Mattermost が 503 を返しました" });
});

emulatorTest("エスケープが例外を投げても、記録は成功し、投稿の失敗として記録する", async (db) => {
  const w = world(db, { escape: () => { throw new Error("エスケープの失敗"); } });
  assert.equal(await record(w, form({ sha: P })), "recorded_initial");
  assert.deepEqual(w.logs.filter((l) => l.event === "notify_post_failed").map((l) => [l.fields["post"], l.fields["error"]]), [["deploy_recorded", "エスケープの失敗"]]);
});

emulatorTest("通知の環境変数に不備があっても、記録は成功し、投稿の失敗だけがログに出る", async (db) => {
  const w = world(db, { notifier: notifierFromEnv({}, { log: () => {}, loadUsers: async () => ({}), recordedUser: async () => undefined }) });
  assert.equal(await record(w, form({ sha: P })), "recorded_initial");
  assert.deepEqual(w.logs.filter((l) => l.event === "notify_post_failed").map((l) => l.fields), [
    { severity: "ERROR", post: "deploy_recorded", deploymentId: await guardOf(db), error: "通知の環境変数がありません: VG_MATTERMOST_URL、VG_MATTERMOST_CHANNEL_ID、VG_MATTERMOST_TOKEN" },
  ]);
});

emulatorTest("コミットの後の処理が上限の時間を超えたら、打ち切って成功を返し post_commit_timeout を出す", async (db) => {
  const w = world(db, { hangTo: true, postCommitTimeoutMs: 50 });
  assert.equal(await record(w, form({ sha: P })), "recorded_initial");
  const timeout = w.logs.find((l) => l.event === "post_commit_timeout");
  assert.deepEqual([timeout?.fields["severity"], timeout?.fields["deploymentId"]], ["WARNING", await guardOf(db)]);
});

emulatorTest("コミットの後に記録を読み直せなければ、audit_emit_failed を出して「前」の DM を送らず、本人あてと迂回の投稿は送る", async (db) => {
  const w = world(db);
  const first = await initial(w);
  await seedAfter(db, "after-c", { visual: ["r1"] });
  await seedBefore(db, "before-1", { startedAt: ts(Date.now() - HOUR) });
  let gets = 0;
  const flaky = patchDeployments(db, (ref) => ({ get: async () => (++gets >= 2 ? Promise.reject(new Error("読めません")) : ref.get()) }));
  const f = world(flaky);
  assert.equal(await record(f, form({ expectedDeploymentId: first, bypassReason: "障害の修正" })), "recorded");
  assert.ok(f.logs.some((l) => l.event === "audit_emit_failed"));
  assert.deepEqual(f.posts.map((p) => p.to).sort(), ["channel", BY.email]);
});

/** deployments の文書の get か update を差し替えた db（それ以外は本物） */
function patchDeployments(db: Firestore, patch: (ref: DocumentReference) => Partial<Record<"get" | "update", unknown>>): Firestore {
  return new Proxy(db, {
    get(target, prop) {
      const v: unknown = Reflect.get(target, prop, target);
      if (prop !== "collection") return typeof v === "function" ? v.bind(target) : v;
      return (name: string) => {
        const col = target.collection(name);
        if (name !== "deployments") return col;
        return new Proxy(col, {
          get(c, p) {
            const cv: unknown = Reflect.get(c, p, c);
            if (p !== "doc") return typeof cv === "function" ? cv.bind(c) : cv;
            return (id: string) => {
              const ref = c.doc(id);
              // Object.create で本物を原型にするのは、トランザクションの tx.get(ref) が DocumentReference であることを確かめるため
              const wrapped = Object.create(ref) as DocumentReference;
              for (const [k, value] of Object.entries(patch(ref))) Object.defineProperty(wrapped, k, { value });
              return wrapped;
            };
          },
        });
      };
    },
  });
}

emulatorTest("迂回の投稿は送れたが印を外せなければ bypass_mark_failed を出し、記録は成功する", async (db) => {
  const w = world(db);
  const first = await initial(w);
  await seedAfter(db, "after-c", { visual: ["r1"] });
  const f = world(patchDeployments(db, (ref) => ({
    update: async (data: Readonly<Record<string, unknown>>) => ("notifyPending" in data ? Promise.reject(new Error("書けません")) : ref.update(data)),
  })));
  assert.equal(await record(f, form({ expectedDeploymentId: first, bypassReason: "障害の修正" })), "recorded");
  assert.ok(f.posts.some((p) => p.to === "channel"));
  assert.equal(f.logs.find((l) => l.event === "bypass_mark_failed")?.fields["severity"], "WARNING");
  assert.equal((await db.doc(`deployments/${await guardOf(db)}`).get()).get("notifyPending"), true);
});

emulatorTest("「前」を探す問い合わせが失敗すれば before_lookup_failed を出し、記録は成功する", async (db) => {
  const failingRuns = new Proxy(db, {
    get(target, prop) {
      const v: unknown = Reflect.get(target, prop, target);
      if (prop !== "collection") return typeof v === "function" ? v.bind(target) : v;
      return (name: string) => (name === "runs" ? { where: () => { throw new Error("runs を読めません"); } } : target.collection(name));
    },
  });
  const w = world(failingRuns);
  assert.equal(await record(w, form({ sha: P })), "recorded_initial");
  assert.equal(w.logs.find((l) => l.event === "before_lookup_failed")?.fields["severity"], "WARNING");
});

// ---- 使えなくなった「前」の DM（レーン仕様 3.3） ----

async function seedBefore(db: Firestore, runId: string, o: Readonly<Record<string, unknown>> = {}): Promise<void> {
  const startedAt = (o["startedAt"] as Timestamp | undefined) ?? ts(Date.now() - 2 * HOUR);
  await db.doc(`runs/${runId}`).set({
    kind: "release-before", env: "stg", siteIds: [SITE], state: "finalized", stgVersionBefore: P, triggeredBy: "other@example.com",
    startedAt, completedAt: ts(startedAt.toMillis() + HOUR), ...o,
  });
}

emulatorTest("記録で使えなくなった期限内の「前」を撮った人に DM を送り、本人と、もともと使えなかった「前」には送らない", async (db) => {
  const w = world(db);
  const first = await initial(w);
  await seedAfter(db, "after-c");
  await seedBefore(db, "before-ok");
  await seedBefore(db, "before-self", { triggeredBy: "ops:DEV@example.com" });
  await seedBefore(db, "before-same", { stgVersionBefore: C });
  await seedBefore(db, "before-active", { state: "active" });
  await seedBefore(db, "before-other-env", { env: "prod" });
  await seedBefore(db, "before-broken", { triggeredBy: 1 });
  assert.equal(await record(w, form({ expectedDeploymentId: first })), "recorded");
  const dms = w.posts.filter((p) => p.to === "other@example.com").map((p) => p.message);
  assert.deepEqual(dms, [`業務システムのリリース前チェックの『前』（run: before-ok）は使えなくなりました（本番に別の版が出ました）。本番に出た版を含む版に戻してから『デプロイ前を撮る』から`]);
  assert.deepEqual(w.metas.find((m) => m.event === "before_invalidated"), { event: "before_invalidated", runId: "before-ok", deploymentId: await guardOf(db) });
  assert.equal(w.posts.some((p) => p.to === "ops:DEV@example.com"), false);
  assert.ok(w.logs.some((l) => l.event === "before_unreadable" && l.fields["runId"] === "before-broken"));
});

emulatorTest("記録の 24 時間より前に始まり、24 時間以内に集計が終わった「前」にも DM を送る（48 時間前から探す）", async (db) => {
  const w = world(db);
  const first = await initial(w);
  await seedAfter(db, "after-c");
  const startedAt = ts(Date.now() - 25 * HOUR);
  await seedBefore(db, "before-long", { startedAt, completedAt: ts(Date.now() - 23 * HOUR) });
  await seedBefore(db, "before-old", { startedAt: ts(Date.now() - 49 * HOUR), completedAt: ts(Date.now() - 23 * HOUR) });
  assert.equal(await record(w, form({ expectedDeploymentId: first })), "recorded");
  assert.deepEqual(w.posts.filter((p) => p.to === "other@example.com").map((p) => /run: ([^）]+)/.exec(p.message)?.[1]), ["before-long"]);
});

emulatorTest("導入時の記録では、版の違う「前」に導入時の文で DM を送る", async (db) => {
  await seedBefore(db, "before-x", { stgVersionBefore: C });
  const w = world(db);
  await initial(w, P);
  assert.deepEqual(w.posts.filter((p) => p.to === "other@example.com").map((p) => p.message), [
    `業務システムのリリース前チェックの『前』（run: before-x）は、導入時の記録の版と違うため使えません。本番の版を含む版で『デプロイ前を撮る』から`,
  ]);
});

describe("invalidatedBefores", () => {
  const at = Date.parse("2026-12-09T00:00:00Z");
  const before = (o: Readonly<Record<string, unknown>> = {}) => ({
    state: "finalized", startedAt: ts(at - 2 * HOUR), completedAt: ts(at - HOUR), stgVersionBefore: P, triggeredBy: "other@example.com", ...o,
  });
  const pick = (data: unknown, previous: Parameters<typeof invalidatedBefores>[2] = { sha: P, recordedAt: ts(at - 10 * HOUR) }) =>
    invalidatedBefores([{ runId: "b", data }], { sha: C, recordedAt: ts(at) }, previous, "dev@example.com", () => {}).map((b) => b.runId);
  test("この記録で使えなくなった期限内の「前」を選ぶ", () => assert.deepEqual(pick(before()), ["b"]));
  test("1 つ前の記録で既に使えなかった「前」は選ばない", () => assert.deepEqual(pick(before(), { sha: D, recordedAt: ts(at - HOUR / 2) }), []));
  test("集計の終わりから記録まで 24 時間を超えた「前」は選ばず、ちょうど 24 時間は選ぶ", () => {
    assert.deepEqual(pick(before({ completedAt: ts(at - 24 * HOUR - 1) })), []);
    assert.deepEqual(pick(before({ completedAt: ts(at - 24 * HOUR) })), ["b"]);
  });
  test("集計が記録より後に終わった（撮影の途中で記録された）「前」も選ぶ", () => assert.deepEqual(pick(before({ completedAt: ts(at + HOUR) })), ["b"]));
  test("人でない起動（system:）と、記録した本人（大文字や ops: 付き）の「前」は選ばない", () => {
    for (const triggeredBy of ["system:scheduler", "DEV@example.com", "ops:dev@example.com"]) assert.deepEqual(pick(before({ triggeredBy })), [], triggeredBy);
  });
  test("失敗した「前」と、版が記録と同じ「前」は選ばない", () => {
    assert.deepEqual(pick(before({ state: "failed" })), []);
    assert.deepEqual(pick(before({ stgVersionBefore: C })), []);
  });
});

// readReleaseDocs は記録の読み直しで二度押しを見分ける
emulatorTest("判定の読み取りは、キーを渡すと同じ時点の記録の文書も返す", async (db) => {
  const w = world(db);
  const body = form({ sha: P });
  await record(w, body);
  const read = await readReleaseDocs(db, SITE, undefined, String(body.key));
  assert.equal(read.existing?.sha, P);
  assert.equal(read.latest?.doc.initial, true);
});

emulatorTest("判定の画面は、キーを渡したときだけ、そのキーの記録が既にあるかを返す", async (db) => {
  const w = world(db);
  const body = form({ sha: P });
  await record(w, body);
  assert.equal((await releaseView(db, SITE, P, new Date(), String(body.key))).keyRecorded, true);
  assert.equal((await releaseView(db, SITE, P, new Date(), key())).keyRecorded, false);
  assert.equal("keyRecorded" in (await releaseView(db, SITE, P, new Date())), false);
});
