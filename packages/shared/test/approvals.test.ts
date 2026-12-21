import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Timestamp, type DocumentSnapshot, type Firestore, type Transaction } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import {
  artifactsExistsApi, baselineFilesApi, decide, decideBatch, resendAuditLogs, type ApprovalDeps, type CopyBucketLike, type CopyFileLike, type CopyResult, type Decider,
} from "../src/approvals.ts";
import { baselineKey, baselineObjectPath, pageKey, type PageRef } from "../src/models.ts";
import { emulatorTest } from "./emulator.ts";
import { runSeed } from "./store-fakes.ts";

const BY: Decider = { sub: "u-1", email: "alice@example.com" };
const DAY_MS = 24 * 60 * 60 * 1000;
const future = () => Timestamp.fromMillis(Date.now() + 30 * DAY_MS);

// ---- 偽物 ----

type Hooks = { beforeCopy?: (dst: string) => Promise<void>; createdAt: () => Date; existsThrows?: string };

function fakeGcs() {
  const artifacts = new Set<string>();
  const baselines = new Map<string, { generation: string; createdAt: Date }>();
  const copies: { src: string; dst: string }[] = [];
  const hooks: Hooks = { createdAt: () => new Date() };
  let generation = 1000;
  return {
    artifacts, baselines, copies, hooks,
    exists: {
      exists: async (path: string) => {
        if (hooks.existsThrows === path) throw new Error("GCS が 503 を返しました");
        return artifacts.has(path);
      },
    },
    files: {
      copyFromArtifacts: async (src: string, dst: string): Promise<CopyResult> => {
        copies.push({ src, dst });
        await hooks.beforeCopy?.(dst);
        if (!artifacts.has(src)) return { kind: "source_missing" };
        const existing = baselines.get(dst);
        if (existing !== undefined) return { kind: "exists", createdAt: existing.createdAt };
        const created = { generation: String(generation++), createdAt: hooks.createdAt() };
        baselines.set(dst, created);
        return { kind: "created", ...created };
      },
    },
  };
}

type Logged = { event: string; fields: Readonly<Record<string, unknown>> };

function world(db: Firestore, over: Partial<ApprovalDeps> = {}) {
  const gcs = fakeGcs();
  const logs: Logged[] = [];
  const deps: ApprovalDeps = {
    db, now: () => new Date(), newAuditId: () => randomUUID(), artifacts: gcs.exists, baselines: gcs.files,
    log: (event, fields) => void logs.push({ event, fields }), ...over,
  };
  return { deps, gcs, logs };
}

type TxFn = (tx: Transaction) => Promise<unknown>;
/** runTransaction だけを差し替えた Firestore。real は本物の runTransaction */
function withTx(db: Firestore, run: (fn: TxFn, real: (f: TxFn) => Promise<unknown>) => Promise<unknown>): Firestore {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "runTransaction") return (fn: TxFn) => run(fn, (f) => target.runTransaction(f));
      const v: unknown = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** n 件そろうまで待つ関門 */
function barrier(n: number): () => Promise<void> {
  let arrived = 0;
  let release: () => void = () => {};
  const all = new Promise<void>((r) => (release = r));
  return async () => {
    if (++arrived === n) release();
    await all;
  };
}
const gatedTx = (db: Firestore, n: number): Firestore => {
  const gate = barrier(n);
  return withTx(db, async (fn, real) => {
    await gate();
    return real(fn);
  });
};

// ---- 文書 ----

const URL = (n: number) => `https://s1.example.com/p${n}`;
const ref = (n: number, env: "prod" | "stg" = "prod"): PageRef => ({ siteId: "s1", env, role: "anon", viewport: "desktop", pageKey: pageKey(URL(n)) });
const id = (n: number, env: "prod" | "stg" = "prod") => baselineKey(ref(n, env));
const shotOf = (runId: string, n: number) => `public/runs/${runId}/e/s1/x/${n}/shot.png`;

type ResultSeed = Readonly<{ n: number; status: "changed" | "new" | "missing" | "unconfirmed"; baselineVersion?: number; beforeMatchesBaseline?: boolean; images?: Record<string, string> }>;

async function seed(
  db: Firestore,
  gcs: ReturnType<typeof fakeGcs>,
  runId: string,
  o: Readonly<{
    kind?: "daily" | "release-after" | "update-after";
    env?: "prod" | "stg";
    state?: "finalized" | "notified" | "failed" | "active" | "rejected";
    beforeRunId?: string;
    summary?: boolean;
    expiresAt?: Timestamp;
    results: readonly ResultSeed[];
    health?: readonly number[];
    unconfirmed?: readonly number[];
  }>,
): Promise<void> {
  const env = o.env ?? "prod";
  await db.collection("runs").doc(runId).set({ ...runSeed({ kind: o.kind ?? "daily", env, state: o.state ?? "notified" }), ...(o.beforeRunId === undefined ? {} : { beforeRunId: o.beforeRunId }) });
  for (const r of o.results) {
    const images = r.images ?? (r.status === "changed" ? { shot: shotOf(runId, r.n), base: `${shotOf(runId, r.n)}.base`, diff: `${shotOf(runId, r.n)}.diff` } : r.status === "new" ? { shot: shotOf(runId, r.n) } : {});
    for (const p of Object.values(images)) gcs.artifacts.add(p);
    await db.collection("runs").doc(runId).collection("results").doc(id(r.n, env)).set({
      url: URL(r.n), siteId: "s1", env, role: "anon", viewport: "desktop", status: r.status, baselineKey: id(r.n, env),
      ...(r.baselineVersion === undefined ? {} : { baselineVersion: r.baselineVersion }),
      ...(r.beforeMatchesBaseline === undefined ? {} : { beforeMatchesBaseline: r.beforeMatchesBaseline }),
      images, healthIssues: [], regions: [],
    });
  }
  if (o.summary !== false) {
    await db.collection("runSummaries").doc(runId).set({
      perSite: {},
      needsDecision: {
        visual: o.results.filter((r) => r.status !== "unconfirmed").map((r) => id(r.n, env)),
        health: (o.health ?? []).map((n) => id(n, env)),
        unconfirmed: (o.unconfirmed ?? []).map((n) => id(n, env)),
      },
      imagesExpireAt: { s1: o.expiresAt ?? future() },
      failedShards: [],
    });
  }
}

async function seedBaseline(db: Firestore, gcs: ReturnType<typeof fakeGcs>, n: number, version: number, o: Readonly<{ retired?: boolean; updatedAt?: Timestamp; env?: "prod" | "stg" }> = {}) {
  // 外した文書は外す前の版の object を持ち、version の番号のファイルは無い（retire の実装と同じ形）
  const object = baselineObjectPath(ref(n, o.env), o.retired === true ? version - 1 : version);
  gcs.baselines.set(object, { generation: "1", createdAt: new Date() });
  await db.collection("baselines").doc(id(n, o.env)).set({
    url: URL(n), version, object, generation: "1", sourceResultPath: "runs/old/results/x", approvedBy: "ops:bob@example.com",
    updatedAt: o.updatedAt ?? Timestamp.fromMillis(Date.now() - 10 * DAY_MS), ...(o.retired === undefined ? {} : { retired: o.retired }),
  });
}

const baselineDoc = async (db: Firestore, n: number, env: "prod" | "stg" = "prod") => (await db.collection("baselines").doc(id(n, env)).get()).data();
const approvalsOf = async (db: Firestore, runId: string) => (await db.collection("approvals").where("runId", "==", runId).get()).docs.map((d) => d.data());

const visual = (runId: string, n: number, decision: "approve" | "reject" = "approve", expectedLatest: string | null = null, env: "prod" | "stg" = "prod") =>
  ({ runId, target: { scope: "visual", resultId: id(n, env) }, decision, comment: "", expectedLatest });

const ok = <T, E>(r: Result.Result<T, E>): T => {
  assert.ok(Result.isSuccess(r), `成功を期待した: ${JSON.stringify(Result.isFailure(r) ? r.error : undefined)}`);
  return r.value;
};
const err = <T, E>(r: Result.Result<T, E>): E => {
  assert.ok(Result.isFailure(r), "失敗を期待した");
  return r.error;
};

// ---- 入口 ----

emulatorTest("decide の入口は / を含む resultId・本文の by を malformed にし、by が空なら例外にする。decideBatch は by が空なら何も書かずに例外", async (db) => {
  const { deps } = world(db);
  assert.deepEqual(err(await decide(deps, BY, { ...visual("r1", 1), target: { scope: "visual", resultId: "a/b" } })), { kind: "invalid_input", reason: "malformed" });
  assert.deepEqual(err(await decide(deps, BY, { ...visual("r1", 1), by: BY })), { kind: "invalid_input", reason: "malformed" });
  await assert.rejects(decide(deps, { sub: "", email: "a@example.com" }, visual("r1", 1)));
  await assert.rejects(decideBatch(deps, { sub: "u", email: "" }, [visual("r1", 1)]));
  // 監査 ID が入力の書式に合わなければ、ファイルも文書も書かずに例外（画面が expectedLatest として送り返せない ID を作らない）。
  // "a.b" は Firestore が文書 ID として受け付けるが、入力の書式には合わない
  const w = world(db, { newAuditId: () => "a.b" });
  await seed(db, w.gcs, "r1", { results: [{ n: 1, status: "new" }] });
  await assert.rejects(decide(w.deps, BY, visual("r1", 1)), /監査 ID/);
  assert.deepEqual(await approvalsOf(db, "r1"), []);
  assert.deepEqual(w.gcs.copies, []);
});

// ---- 基準画像の CAS（daily） ----

emulatorTest("daily の changed を承認すると、基準の版が上がり、object は baselineObjectPath と同じで、承認の文書と監査ログが残る", async (db) => {
  const { deps, gcs, logs } = world(db);
  await seedBaseline(db, gcs, 1, 3);
  await seed(db, gcs, "d1", { results: [{ n: 1, status: "changed", baselineVersion: 3 }] });
  const out = ok(await decide(deps, BY, visual("d1", 1)));
  assert.deepEqual(out.baseline, { kind: "updated", from: 3, to: 4 });
  const b = await baselineDoc(db, 1);
  assert.equal(b?.["version"], 4);
  assert.equal(b?.["object"], baselineObjectPath(ref(1), 4));
  assert.equal(b?.["retired"], false);
  assert.equal(b?.["approvedBy"], "alice@example.com");
  assert.deepEqual(gcs.copies, [{ src: shotOf("d1", 1), dst: baselineObjectPath(ref(1), 4) }]);
  const [a] = await approvalsOf(db, "d1");
  assert.equal(a?.["auditPending"], false);
  assert.equal(a?.["baselineVersionTo"], 4);
  assert.equal(logs.filter((l) => l.event === "approval").length, 1);
  assert.equal(logs.find((l) => l.event === "approval")?.fields["auditId"], out.auditId);
  // 直後の行には reemitted を付けない（監査ログの側で、出し直しの行より優先するため）
  assert.equal("reemitted" in (logs.find((l) => l.event === "approval")?.fields ?? {}), false);
});

emulatorTest("同じ結果を 2 つのタブから同時に承認すると、片方が成功し、片方が latest_changed", async (db) => {
  const { deps, gcs } = world(db);
  await seedBaseline(db, gcs, 1, 3);
  await seed(db, gcs, "d1", { results: [{ n: 1, status: "changed", baselineVersion: 3 }] });
  const gated = { ...deps, db: gatedTx(db, 2) };
  const outs = await Promise.all([decide(gated, BY, visual("d1", 1)), decide(gated, BY, visual("d1", 1))]);
  assert.equal(outs.filter((o) => Result.isSuccess(o)).length, 1);
  assert.deepEqual(outs.flatMap((o) => (Result.isFailure(o) ? [o.error] : [])), [{ kind: "stale", reason: "latest_changed" }]);
  // 2 つのタブが同時にファイルを作ると、後の側は 412 で版を 1 つ飛ばすので、先にコミットした側の版は 4 か 5 になる
  const b = await baselineDoc(db, 1);
  assert.ok(b?.["version"] === 4 || b?.["version"] === 5);
  assert.equal(b?.["object"], baselineObjectPath(ref(1), Number(b?.["version"])));
  assert.equal((await approvalsOf(db, "d1")).length, 1);
});

emulatorTest("同じ版を期待する同じページの別の結果を同時に承認すると、片方が成功し、片方が baseline_advanced", async (db) => {
  const { deps, gcs } = world(db);
  await seedBaseline(db, gcs, 1, 3);
  await seed(db, gcs, "d1", { results: [{ n: 1, status: "changed", baselineVersion: 3 }] });
  await seed(db, gcs, "d2", { results: [{ n: 1, status: "changed", baselineVersion: 3 }] });
  const gated = { ...deps, db: gatedTx(db, 2) };
  const outs = await Promise.all([decide(gated, BY, visual("d1", 1)), decide(gated, BY, visual("d2", 1))]);
  assert.equal(outs.filter((o) => Result.isSuccess(o)).length, 1);
  assert.deepEqual(outs.flatMap((o) => (Result.isFailure(o) ? [o.error] : [])), [{ kind: "stale", reason: "baseline_advanced" }]);
});

emulatorTest("別の結果への承認を同時に送っても、どちらも記録される", async (db) => {
  const { deps, gcs } = world(db);
  await seedBaseline(db, gcs, 1, 3);
  await seedBaseline(db, gcs, 2, 5);
  await seed(db, gcs, "d1", { results: [{ n: 1, status: "changed", baselineVersion: 3 }, { n: 2, status: "changed", baselineVersion: 5 }] });
  const gated = { ...deps, db: gatedTx(db, 2) };
  const outs = await Promise.all([decide(gated, BY, visual("d1", 1)), decide(gated, BY, visual("d1", 2))]);
  assert.ok(outs.every((o) => Result.isSuccess(o)));
});

emulatorTest("基準にした結果への差し戻し・承認のやり直しは、開き直した画面からは already_baselined（missing は retired）", async (db) => {
  const { deps, gcs } = world(db);
  await seedBaseline(db, gcs, 1, 3);
  await seedBaseline(db, gcs, 2, 7);
  await seed(db, gcs, "d1", { results: [{ n: 1, status: "changed", baselineVersion: 3 }, { n: 2, status: "missing", baselineVersion: 7 }] });
  const first = ok(await decide(deps, BY, visual("d1", 1)));
  assert.deepEqual(err(await decide(deps, BY, visual("d1", 1, "reject", first.auditId))), { kind: "already_baselined", retired: false });
  assert.deepEqual(err(await decide(deps, BY, visual("d1", 1, "approve", first.auditId))), { kind: "already_baselined", retired: false });
  const retired = ok(await decide(deps, BY, visual("d1", 2)));
  assert.deepEqual(err(await decide(deps, BY, visual("d1", 2, "reject", retired.auditId))), { kind: "already_baselined", retired: true });
});

emulatorTest("missing の承認で retired になり版が上がって baselineVersionTo が書かれ、object・generation・url は前の版のまま", async (db) => {
  const { deps, gcs } = world(db);
  await seedBaseline(db, gcs, 2, 7);
  await seed(db, gcs, "d1", { results: [{ n: 2, status: "missing", baselineVersion: 7 }] });
  const out = ok(await decide(deps, BY, visual("d1", 2)));
  assert.deepEqual(out.baseline, { kind: "retired", from: 7, to: 8 });
  const b = await baselineDoc(db, 2);
  assert.equal(b?.["retired"], true);
  assert.equal(b?.["version"], 8);
  assert.equal(b?.["object"], baselineObjectPath(ref(2), 7));
  assert.equal(b?.["generation"], "1");
  assert.equal(b?.["url"], URL(2));
  assert.equal(b?.["approvedBy"], "alice@example.com");
  assert.equal(b?.["sourceResultPath"], `runs/d1/results/${id(2)}`);
  assert.ok((b?.["updatedAt"] as Timestamp).toMillis() > Date.now() - 60_000);
  assert.deepEqual(gcs.copies, []);
  assert.equal((await approvalsOf(db, "d1"))[0]?.["baselineVersionTo"], 8);
});

emulatorTest("同じ結果に承認と差し戻しを同時に送ると、release-after でも片方だけが記録され、他方は latest_changed。差し戻しの後に古い画面から承認しても latest_changed", async (db) => {
  const { deps, gcs } = world(db);
  await seed(db, gcs, "ra", { kind: "release-after", env: "stg", results: [{ n: 1, status: "changed", baselineVersion: 3 }] });
  const gated = { ...deps, db: gatedTx(db, 2) };
  const outs = await Promise.all([decide(gated, BY, visual("ra", 1, "approve", null, "stg")), decide(gated, BY, visual("ra", 1, "reject", null, "stg"))]);
  assert.equal(outs.filter((o) => Result.isSuccess(o)).length, 1);
  assert.deepEqual(outs.flatMap((o) => (Result.isFailure(o) ? [o.error] : [])), [{ kind: "stale", reason: "latest_changed" }]);
  assert.equal((await approvalsOf(db, "ra")).length, 1);
  assert.deepEqual(err(await decide(deps, BY, visual("ra", 1, "approve", null, "stg"))), { kind: "stale", reason: "latest_changed" });
});

emulatorTest("daily の new を retired の基準画像の上で承認すると、retired の次の版で作り直して retired を外す", async (db) => {
  const { deps, gcs } = world(db);
  await seedBaseline(db, gcs, 1, 5, { retired: true });
  await seed(db, gcs, "d1", { results: [{ n: 1, status: "new", baselineVersion: 5 }] });
  assert.deepEqual(ok(await decide(deps, BY, visual("d1", 1))).baseline, { kind: "updated", from: 5, to: 6 });
  const b = await baselineDoc(db, 1);
  assert.equal(b?.["retired"], false);
  assert.equal(b?.["object"], baselineObjectPath(ref(1), 6));
});

emulatorTest("画面に出した最新の判断との照合は health・unconfirmed・run にもかかる", async (db) => {
  const { deps, gcs } = world(db);
  await seed(db, gcs, "ra", { kind: "release-after", env: "stg", results: [{ n: 1, status: "unconfirmed" }], health: [1], unconfirmed: [1] });
  const target = (scope: "health" | "unconfirmed") => ({ runId: "ra", target: { scope, resultId: id(1, "stg") }, decision: "waive", comment: "既知", expectedLatest: null });
  const run = { runId: "ra", target: { scope: "run" }, decision: "waive", comment: "C で修正済み", expectedLatest: null };
  for (const input of [target("health"), target("unconfirmed"), run]) {
    ok(await decide(deps, BY, input));
    assert.deepEqual(err(await decide(deps, BY, input)), { kind: "stale", reason: "latest_changed" });
  }
});

// ---- update-after ----

const BEFORE_START = Timestamp.fromMillis(Date.now() - 2 * DAY_MS);
async function seedBefore(db: Firestore) {
  await db.collection("runs").doc("ub").set(runSeed({ kind: "update-before", state: "notified", startedAt: BEFORE_START }));
}

emulatorTest("本番の update-after は「前」の版を期待値にした CAS で作り、beforeMatchesBaseline が false なら kept と baselineKept を残して、その後の差し戻しは記録される", async (db) => {
  const { deps, gcs, logs } = world(db);
  await seedBefore(db);
  await seedBaseline(db, gcs, 1, 3);
  await seedBaseline(db, gcs, 2, 4);
  await seed(db, gcs, "ua", { kind: "update-after", beforeRunId: "ub", results: [{ n: 1, status: "changed", baselineVersion: 3, beforeMatchesBaseline: true }, { n: 2, status: "changed", baselineVersion: 4, beforeMatchesBaseline: false }] });
  assert.deepEqual(ok(await decide(deps, BY, visual("ua", 1))).baseline, { kind: "updated", from: 3, to: 4 });
  const kept = ok(await decide(deps, BY, visual("ua", 2)));
  assert.deepEqual(kept.baseline, { kind: "kept", reason: "before_mismatch" });
  assert.equal((await baselineDoc(db, 2))?.["version"], 4);
  assert.equal((await db.collection("approvals").doc(kept.auditId).get()).get("baselineKept"), "before_mismatch");
  assert.equal(logs.find((l) => l.fields["auditId"] === kept.auditId)?.fields["baselineKept"], "before_mismatch");
  ok(await decide(deps, BY, visual("ua", 2, "reject", kept.auditId)));
});

emulatorTest("「前」の run の startedAt が崩れていても、update-after の health の判断と、new 以外の見た目の判断は記録できる", async (db) => {
  const { deps, gcs } = world(db);
  await db.collection("runs").doc("ub").set({ ...runSeed({ kind: "update-before", state: "notified" }), startedAt: "壊れた値" });
  await seedBaseline(db, gcs, 1, 1);
  await seed(db, gcs, "ua", { kind: "update-after", beforeRunId: "ub", results: [{ n: 1, status: "changed", baselineVersion: 1, beforeMatchesBaseline: true }], health: [1] });
  ok(await decide(deps, BY, { runId: "ua", target: { scope: "health", resultId: id(1) }, decision: "approve", comment: "", expectedLatest: null }));
  const rejected = ok(await decide(deps, BY, visual("ua", 1, "reject")));
  ok(await decide(deps, BY, visual("ua", 1, "approve", rejected.auditId)));
});

emulatorTest("本番の update-after で版が進んでいれば kept: advanced、missing は外さず、STG は基準に触れない", async (db) => {
  const { deps, gcs } = world(db);
  await seedBefore(db);
  await seedBaseline(db, gcs, 1, 5);
  await seedBaseline(db, gcs, 2, 4);
  await seedBaseline(db, gcs, 3, 2, { env: "stg" });
  await seed(db, gcs, "ua", { kind: "update-after", beforeRunId: "ub", results: [{ n: 1, status: "changed", baselineVersion: 3, beforeMatchesBaseline: true }, { n: 2, status: "missing" }] });
  await seed(db, gcs, "us", { kind: "update-after", env: "stg", beforeRunId: "ub", results: [{ n: 3, status: "changed", baselineVersion: 2, beforeMatchesBaseline: true }] });
  assert.deepEqual(ok(await decide(deps, BY, visual("ua", 1))).baseline, { kind: "kept", reason: "advanced" });
  assert.deepEqual(ok(await decide(deps, BY, visual("ua", 2))).baseline, { kind: "kept", reason: "missing_after" });
  assert.equal((await baselineDoc(db, 2))?.["retired"], undefined);
  assert.deepEqual(ok(await decide(deps, BY, visual("us", 3, "approve", null, "stg"))).baseline, { kind: "none" });
  assert.equal((await baselineDoc(db, 3, "stg"))?.["version"], 2);
});

emulatorTest("本番の update-after の new は、基準が無ければ作り、「前」の撮影の後に作られた・外れた基準の上では kept: advanced", async (db) => {
  const { deps, gcs } = world(db);
  await seedBefore(db);
  const afterBefore = Timestamp.fromMillis(BEFORE_START.toMillis() + 60_000);
  await seedBaseline(db, gcs, 2, 1, { updatedAt: afterBefore });
  await seedBaseline(db, gcs, 3, 2, { updatedAt: afterBefore, retired: true });
  await seed(db, gcs, "ua", { kind: "update-after", beforeRunId: "ub", results: [{ n: 1, status: "new" }, { n: 2, status: "new" }, { n: 3, status: "new" }] });
  assert.deepEqual(ok(await decide(deps, BY, visual("ua", 1))).baseline, { kind: "updated", to: 1 });
  assert.equal((await baselineDoc(db, 1))?.["object"], baselineObjectPath(ref(1), 1));
  assert.deepEqual(ok(await decide(deps, BY, visual("ua", 2))).baseline, { kind: "kept", reason: "advanced" });
  assert.deepEqual(ok(await decide(deps, BY, visual("ua", 3))).baseline, { kind: "kept", reason: "advanced" });
});

emulatorTest("本番の update-after を同じ「前」で 2 回撮って両方を承認すると、2 回目の changed・new は基準を変えずに kept: advanced になる", async (db) => {
  const { deps, gcs } = world(db);
  await seedBefore(db);
  await seedBaseline(db, gcs, 1, 3);
  const results = [{ n: 1, status: "changed", baselineVersion: 3, beforeMatchesBaseline: true }, { n: 2, status: "new" }] as const;
  await seed(db, gcs, "ua1", { kind: "update-after", beforeRunId: "ub", results });
  await seed(db, gcs, "ua2", { kind: "update-after", beforeRunId: "ub", results });
  assert.deepEqual(ok(await decide(deps, BY, visual("ua1", 1))).baseline, { kind: "updated", from: 3, to: 4 });
  assert.deepEqual(ok(await decide(deps, BY, visual("ua1", 2))).baseline, { kind: "updated", to: 1 });
  const second = [ok(await decide(deps, BY, visual("ua2", 1))), ok(await decide(deps, BY, visual("ua2", 2)))];
  assert.deepEqual(second.map((o) => o.baseline), [{ kind: "kept", reason: "advanced" }, { kind: "kept", reason: "advanced" }]);
  assert.deepEqual([(await baselineDoc(db, 1))?.["version"], (await baselineDoc(db, 2))?.["version"]], [4, 1]);
  assert.deepEqual((await approvalsOf(db, "ua2")).map((a) => a["baselineKept"]).sort(), ["advanced", "advanced"]);
});

// ---- 412 と孤児 ----

emulatorTest("ファイルの作成で 412 を起こしたとき、版が進んでいれば daily は baseline_advanced・update-after は kept、進んでいなければ版を 1 つ飛ばして作る", async (db) => {
  const { deps, gcs } = world(db);
  await seedBefore(db);
  await seedBaseline(db, gcs, 1, 3);
  await seedBaseline(db, gcs, 2, 3);
  await seedBaseline(db, gcs, 4, 3);
  await seed(db, gcs, "d1", { results: [{ n: 1, status: "changed", baselineVersion: 3 }, { n: 4, status: "changed", baselineVersion: 3 }] });
  await seed(db, gcs, "ua", { kind: "update-after", beforeRunId: "ub", results: [{ n: 2, status: "changed", baselineVersion: 3, beforeMatchesBaseline: true }] });
  const advance = (n: number) => async (dst: string) => {
    gcs.baselines.set(dst, { generation: "9", createdAt: new Date() });
    await db.collection("baselines").doc(id(n)).update({ version: 4 });
    gcs.hooks.beforeCopy = undefined;
  };
  gcs.hooks.beforeCopy = advance(1);
  assert.deepEqual(err(await decide(deps, BY, visual("d1", 1))), { kind: "stale", reason: "baseline_advanced" });
  gcs.hooks.beforeCopy = advance(2);
  assert.deepEqual(ok(await decide(deps, BY, visual("ua", 2))).baseline, { kind: "kept", reason: "advanced" });
  gcs.baselines.set(baselineObjectPath(ref(4), 4), { generation: "8", createdAt: new Date() });
  assert.deepEqual(ok(await decide(deps, BY, visual("d1", 4))).baseline, { kind: "updated", from: 3, to: 5 });
  assert.equal((await baselineDoc(db, 4))?.["object"], baselineObjectPath(ref(4), 5));
});

emulatorTest("孤児が 5 つ続くと baseline_orphans_exhausted（パスと作成時刻）を出して例外、写し元が無ければ images_expired", async (db) => {
  const { deps, gcs, logs } = world(db);
  await seedBaseline(db, gcs, 1, 3);
  await seed(db, gcs, "d1", { results: [{ n: 1, status: "changed", baselineVersion: 3 }, { n: 2, status: "new" }] });
  for (let v = 4; v <= 8; v++) gcs.baselines.set(baselineObjectPath(ref(1), v), { generation: "7", createdAt: new Date("2026-01-01T00:00:00Z") });
  await assert.rejects(decide(deps, BY, visual("d1", 1)), /5 つ続けて/);
  // log が例外を投げても、孤児が尽きたという例外の文を失わない
  await assert.rejects(decide({ ...deps, log: () => { throw new Error("stdout が閉じています"); } }, BY, visual("d1", 1)), /5 つ続けて/);
  const event = logs.find((l) => l.event === "baseline_orphans_exhausted");
  assert.equal(event?.fields["severity"], "ERROR");
  assert.deepEqual(event?.fields["skipped"], [4, 5, 6, 7, 8].map((v) => ({ path: baselineObjectPath(ref(1), v), createdAt: "2026-01-01T00:00:00.000Z" })));
  gcs.artifacts.delete(shotOf("d1", 2));
  gcs.hooks.beforeCopy = async () => {};
  const original = gcs.exists.exists;
  gcs.exists.exists = async () => true;
  assert.deepEqual(err(await decide(deps, BY, visual("d1", 2))), { kind: "images_expired" });
  gcs.exists.exists = original;
});

emulatorTest("ファイルの作成から 10 分を超えた試行は、書かずに例外", async (db) => {
  const { deps, gcs } = world(db);
  await seed(db, gcs, "d1", { results: [{ n: 1, status: "new" }] });
  gcs.hooks.createdAt = () => new Date(Date.now() - 11 * 60 * 1000);
  await assert.rejects(decide(deps, BY, visual("d1", 1)), /10 分/);
  assert.deepEqual(await approvalsOf(db, "d1"), []);
  assert.equal(await baselineDoc(db, 1), undefined);
});

// ---- #160 と再試行 ----

emulatorTest("kept・stale と分かったときも、コミットの後に例外が返ったときも、作ったファイルを消さない", async (db) => {
  const { deps, gcs } = world(db);
  await seed(db, gcs, "d1", { results: [{ n: 1, status: "new" }, { n: 2, status: "new" }] });
  const lost = { ...deps, db: withTx(db, async (fn, real) => { await real(fn); throw new Error("DEADLINE_EXCEEDED"); }) };
  await assert.rejects(decide(lost, BY, visual("d1", 1)));
  assert.ok(gcs.baselines.has(baselineObjectPath(ref(1), 1)));
  assert.equal((await approvalsOf(db, "d1"))[0]?.["auditPending"], true);
  gcs.hooks.beforeCopy = async () => {
    await db.collection("baselines").doc(id(2)).set({ url: URL(2), version: 1, object: "x", generation: "1", sourceResultPath: "s", approvedBy: "b", updatedAt: Timestamp.now() });
    gcs.hooks.beforeCopy = undefined;
  };
  assert.deepEqual(err(await decide(deps, BY, visual("d1", 2))), { kind: "stale", reason: "baseline_advanced" });
  assert.ok(gcs.baselines.has(baselineObjectPath(ref(2), 1)));
});

emulatorTest("本番の update-after で、写した後にトランザクションの中で版が進んでいたと分かれば kept: advanced を記録し、作ったファイルは残る", async (db) => {
  const { deps, gcs } = world(db);
  await seedBefore(db);
  await seedBaseline(db, gcs, 1, 3);
  await seed(db, gcs, "ua", { kind: "update-after", beforeRunId: "ub", results: [{ n: 1, status: "changed", baselineVersion: 3, beforeMatchesBaseline: true }] });
  gcs.hooks.beforeCopy = async () => {
    await db.collection("baselines").doc(id(1)).update({ version: 9 });
    gcs.hooks.beforeCopy = undefined;
  };
  const out = ok(await decide(deps, BY, visual("ua", 1)));
  assert.deepEqual(out.baseline, { kind: "kept", reason: "advanced" });
  assert.equal((await db.collection("approvals").doc(out.auditId).get()).get("baselineKept"), "advanced");
  assert.equal((await baselineDoc(db, 1))?.["version"], 9);
  assert.ok(gcs.baselines.has(baselineObjectPath(ref(1), 4)));
});

emulatorTest("前の試行がコミット済みなら二重に書かず、版を 2 回上げず、その結果を返す（missing なら retired）", async (db) => {
  const { deps, gcs } = world(db);
  await seedBaseline(db, gcs, 1, 3);
  await seedBaseline(db, gcs, 2, 7);
  await seed(db, gcs, "d1", { results: [{ n: 1, status: "changed", baselineVersion: 3 }, { n: 2, status: "missing", baselineVersion: 7 }] });
  const retried = { ...deps, db: withTx(db, async (fn, real) => { await real(fn); return real(fn); }) };
  assert.deepEqual(ok(await decide(retried, BY, visual("d1", 1))).baseline, { kind: "updated", from: 3, to: 4 });
  assert.deepEqual(ok(await decide(retried, BY, visual("d1", 2))).baseline, { kind: "retired", from: 7, to: 8 });
  assert.equal((await approvalsOf(db, "d1")).length, 2);
  assert.equal((await baselineDoc(db, 1))?.["version"], 4);
  assert.equal((await baselineDoc(db, 2))?.["version"], 8);
});

emulatorTest("監査ログの 1 行だけを出せなかったときは、audit_emit_failed を auditId 付きで出して decide は成功を返す", async (db) => {
  const { deps, gcs, logs } = world(db);
  await seed(db, gcs, "ra", { kind: "release-after", env: "stg", results: [{ n: 1, status: "changed", baselineVersion: 1 }] });
  const out = ok(await decide({ ...deps, log: (event, fields) => { if (event === "approval") throw new Error("落ちた"); logs.push({ event, fields }); } }, BY, visual("ra", 1, "approve", null, "stg")));
  const failed = logs.find((l) => l.event === "audit_emit_failed");
  assert.equal(failed?.fields["auditId"], out.auditId);
  assert.equal(failed?.fields["severity"], "WARNING");
});

emulatorTest("log が全ての event で例外でも decide は成功を返し、auditPending は残る", async (db) => {
  const { deps, gcs } = world(db);
  await seed(db, gcs, "ra", { kind: "release-after", env: "stg", results: [{ n: 1, status: "changed", baselineVersion: 1 }] });
  const throwing = { ...deps, log: () => { throw new Error("stdout が閉じています"); } };
  const out = ok(await decide(throwing, BY, visual("ra", 1, "approve", null, "stg")));
  assert.equal((await db.collection("approvals").doc(out.auditId).get()).get("auditPending"), true);
});

// ---- 期限と画像 ----

emulatorTest("imagesExpireAt を過ぎた run への見た目の判断は、release-after と STG の update-after でも拒否され、トランザクションの中はサーバーの時刻で比べる", async (db) => {
  const past = Timestamp.fromMillis(Date.now() - 1_000);
  const { deps, gcs } = world(db, { now: () => new Date(Date.now() - DAY_MS) });
  await seedBefore(db);
  await seed(db, gcs, "d1", { expiresAt: past, results: [{ n: 1, status: "new" }], health: [1], unconfirmed: [1] });
  await seed(db, gcs, "ra", { kind: "release-after", env: "stg", expiresAt: past, results: [{ n: 2, status: "changed", baselineVersion: 1 }] });
  await seed(db, gcs, "us", { kind: "update-after", env: "stg", beforeRunId: "ub", expiresAt: past, results: [{ n: 3, status: "changed", baselineVersion: 1, beforeMatchesBaseline: true }] });
  assert.deepEqual(err(await decide(deps, BY, visual("d1", 1))), { kind: "images_expired" });
  assert.deepEqual(err(await decide(deps, BY, visual("ra", 2, "reject", null, "stg"))), { kind: "images_expired" });
  assert.deepEqual(err(await decide(deps, BY, visual("us", 3, "approve", null, "stg"))), { kind: "images_expired" });
  ok(await decide(deps, BY, { runId: "d1", target: { scope: "health", resultId: id(1) }, decision: "waive", comment: "既知の 404", expectedLatest: null }));
  ok(await decide(deps, BY, { runId: "d1", target: { scope: "unconfirmed", resultId: id(1) }, decision: "waive", comment: "撮り直し済み", expectedLatest: null }));
});

emulatorTest("集計の前に失敗した run への見た目の判断と、画像が消えた結果への判断は images_expired", async (db) => {
  const { deps, gcs } = world(db);
  await seed(db, gcs, "f1", { state: "failed", summary: false, results: [{ n: 1, status: "new" }] });
  await seed(db, gcs, "d1", { results: [{ n: 2, status: "changed", baselineVersion: 1 }] });
  assert.deepEqual(err(await decide(deps, BY, visual("f1", 1))), { kind: "images_expired" });
  gcs.artifacts.delete(`${shotOf("d1", 2)}.diff`);
  assert.deepEqual(err(await decide(deps, BY, visual("d1", 2, "reject"))), { kind: "images_expired" });
});

emulatorTest("summary の読み取りに readTime が無ければ、見た目の判断は例外", async (db) => {
  const { deps, gcs } = world(db);
  await seed(db, gcs, "ra", { kind: "release-after", env: "stg", results: [{ n: 1, status: "changed", baselineVersion: 1 }] });
  const noReadTime = withTx(db, (fn, real) =>
    real((tx) =>
      fn(new Proxy(tx, {
        get(target, prop) {
          if (prop !== "get") return Reflect.get(target, prop, target);
          return async (r: Parameters<Transaction["get"]>[0]) => {
            const got: unknown = await (target.get as (x: unknown) => Promise<unknown>).call(target, r);
            return "readTime" in (got as object) && !("docs" in (got as object))
              ? new Proxy(got as DocumentSnapshot, { get: (s, p) => (p === "readTime" ? undefined : Reflect.get(s, p, s)) })
              : got;
          };
        },
      })),
    ));
  await assert.rejects(decide({ ...deps, db: noReadTime }, BY, visual("ra", 1, "approve", null, "stg")), /readTime/);
});

// ---- 実行全体の確認不要 ----

emulatorTest("scope: run の確認不要は、終わりの状態の release-after・update-after に付けられ、ほかは拒否される", async (db) => {
  const { deps, gcs } = world(db);
  const waive = (runId: string, comment = "C で修正済み") => ({ runId, target: { scope: "run" }, decision: "waive", comment, expectedLatest: null });
  await seed(db, gcs, "failed", { kind: "release-after", env: "stg", state: "failed", summary: false, results: [] });
  await seed(db, gcs, "expired", { kind: "release-after", env: "stg", expiresAt: Timestamp.fromMillis(Date.now() - 1_000), results: [{ n: 1, status: "changed", baselineVersion: 1 }] });
  await seed(db, gcs, "uncon", { kind: "update-after", env: "stg", results: [{ n: 2, status: "unconfirmed" }], unconfirmed: [2] });
  await seed(db, gcs, "active", { kind: "release-after", env: "stg", state: "active", results: [] });
  await seed(db, gcs, "rejected", { kind: "release-after", env: "stg", state: "rejected", results: [] });
  await seed(db, gcs, "daily", { results: [] });
  ok(await decide(deps, BY, waive("failed")));
  ok(await decide(deps, BY, waive("expired")));
  ok(await decide(deps, BY, waive("uncon")));
  assert.deepEqual(err(await decide(deps, BY, waive("active"))), { kind: "not_decidable", reason: "run_state" });
  assert.deepEqual(err(await decide(deps, BY, waive("rejected"))), { kind: "not_decidable", reason: "run_state" });
  assert.deepEqual(err(await decide(deps, BY, waive("daily"))), { kind: "not_decidable", reason: "run_kind" });
  assert.deepEqual(err(await decide(deps, BY, waive("failed", " "))), { kind: "invalid_input", reason: "comment_required" });
});

// ---- 一括 ----

emulatorTest("decideBatch は入力の順に全件の結果と件数を返し、1 件の例外を unknown にして続け、100 件は通り 101 件で例外", async (db) => {
  const { deps, gcs } = world(db);
  await seedBaseline(db, gcs, 1, 3);
  await seed(db, gcs, "d1", { results: [{ n: 1, status: "changed", baselineVersion: 3 }, { n: 2, status: "new" }, { n: 3, status: "new" }] });
  gcs.hooks.existsThrows = shotOf("d1", 3);
  const report = await decideBatch(deps, BY, [visual("d1", 2), visual("d1", 1, "approve", "nope"), visual("d1", 3), { bad: true }]);
  assert.deepEqual(report.items.map((i) => [i.index, i.kind]), [[0, "recorded"], [1, "failed"], [2, "unknown"], [3, "failed"]]);
  assert.equal(report.recorded, 1);
  assert.equal(report.stale, 1);
  const hundred = await decideBatch(deps, BY, Array.from({ length: 100 }, () => ({ bad: true })));
  assert.equal(hundred.items.length, 100);
  await assert.rejects(decideBatch(deps, BY, Array.from({ length: 101 }, () => ({ bad: true }))));
});

// ---- GCS のアダプタ ----

type FileCalls = { copies: unknown[] };
function fakeBucket(objects: Map<string, { generation: number; timeCreated: string }>, calls: FileCalls, copyError?: number): CopyBucketLike {
  const file = (name: string): CopyFileLike & { name: string } => ({
    name,
    copy: async (dest, options) => {
      const to = String(Reflect.get(Object(dest), "name"));
      calls.copies.push({ from: name, to, options });
      if (copyError !== undefined) throw Object.assign(new Error("gcs"), { code: copyError });
      objects.set(to, { generation: 42, timeCreated: "2026-01-10T00:00:00.000Z" });
    },
    getMetadata: async () => {
      const o = objects.get(name);
      if (o === undefined) throw Object.assign(new Error("gcs"), { code: 404 });
      return [o];
    },
    exists: async () => [objects.has(name)],
  });
  return { file };
}

test("baselineFilesApi は ifGenerationMatch: 0 で写し、412 は既にある、404 は写し元が無い、成功なら generation と作成時刻を返す", async () => {
  const calls: FileCalls = { copies: [] };
  // 写し先の metadata を写し元の偽物からも書けるよう、2 つのバケットで同じ Map を使う
  const objects = new Map<string, { generation: number; timeCreated: string }>();
  const api = baselineFilesApi(fakeBucket(objects, calls), fakeBucket(objects, calls));
  assert.deepEqual(await api.copyFromArtifacts("a.png", "s1/prod/anon/desktop/k/v1.png"), { kind: "created", generation: "42", createdAt: new Date("2026-01-10T00:00:00.000Z") });
  assert.deepEqual(calls.copies, [{ from: "a.png", to: "s1/prod/anon/desktop/k/v1.png", options: { preconditionOpts: { ifGenerationMatch: 0 } } }]);
  const existing = new Map([["v2.png", { generation: 1, timeCreated: "2026-01-01T00:00:00.000Z" }]]);
  assert.deepEqual(await baselineFilesApi(fakeBucket(new Map(), calls, 412), fakeBucket(existing, calls)).copyFromArtifacts("a.png", "v2.png"), { kind: "exists", createdAt: new Date("2026-01-01T00:00:00.000Z") });
  assert.deepEqual(await baselineFilesApi(fakeBucket(new Map(), calls, 404), fakeBucket(new Map(), calls)).copyFromArtifacts("a.png", "v3.png"), { kind: "source_missing" });
  await assert.rejects(baselineFilesApi(fakeBucket(new Map([["a.png", { generation: 1, timeCreated: "t" }]]), calls, 404), fakeBucket(new Map(), calls)).copyFromArtifacts("a.png", "v5.png"));
  await assert.rejects(baselineFilesApi(fakeBucket(new Map(), calls, 503), fakeBucket(new Map(), calls)).copyFromArtifacts("a.png", "v4.png"));
  // 作成時刻か generation が取れなければ例外（10 分の打ち切りが黙って効かなくならないため）
  const noTime = new Map<string, { generation: number; timeCreated: string }>();
  const brokenMeta = fakeBucket(noTime, calls);
  const badTime: CopyBucketLike = { file: (name) => ({ ...brokenMeta.file(name), getMetadata: async () => [{ generation: 1, timeCreated: "壊れた値" }] }) };
  await assert.rejects(baselineFilesApi(fakeBucket(noTime, calls), badTime).copyFromArtifacts("a.png", "v6.png"), /作成時刻/);
  const badGeneration: CopyBucketLike = { file: (name) => ({ ...brokenMeta.file(name), getMetadata: async () => [{ generation: null, timeCreated: "2026-01-10T00:00:00.000Z" }] }) };
  await assert.rejects(baselineFilesApi(fakeBucket(noTime, calls), badGeneration).copyFromArtifacts("a.png", "v7.png"), /generation/);
  assert.deepEqual(await baselineFilesApi(fakeBucket(new Map(), calls, 412), fakeBucket(new Map(), calls)).copyFromArtifacts("a.png", "gone.png"), { kind: "exists" });
});

test("artifactsExistsApi はオブジェクトがあるかを返す", async () => {
  const api = artifactsExistsApi(fakeBucket(new Map([["x.png", { generation: 1, timeCreated: "t" }]]), { copies: [] }));
  assert.equal(await api.exists("x.png"), true);
  assert.equal(await api.exists("y.png"), false);
});

// ---- 監査ログの出し直し ----

const pendingApproval = (auditId: string) => ({
  auditId, auditPending: true, runId: "r1", resultId: id(1), siteId: "s1", env: "prod", kind: "daily", scope: "visual", decision: "approve",
  comment: "ok", userSub: "u-1", userEmail: "alice@example.com", at: Timestamp.now(),
});
const pendingDeployment = { auditId: "d-audit", auditPending: true, notifyPending: true, notifyAttempts: 1, siteId: "s1", sha: "a".repeat(40), recordedAt: Timestamp.now(), recordedBy: { sub: "u-1", email: "alice@example.com" } };

emulatorTest("出し直しは、auditPending の承認とデプロイ記録を reemitted 付きで出して印だけを外し、ログの前に止めた承認も拾う", async (db) => {
  const { deps, gcs, logs } = world(db);
  await seed(db, gcs, "ra", { kind: "release-after", env: "stg", results: [{ n: 1, status: "changed", baselineVersion: 1 }] });
  const stopped = ok(await decide({ ...deps, log: (event) => { if (event === "approval") throw new Error("落ちた"); } }, BY, visual("ra", 1, "approve", null, "stg")));
  await db.collection("deployments").doc("s1_uuid").set(pendingDeployment);
  const items = await resendAuditLogs(deps);
  assert.deepEqual(items, [
    { collection: "approvals", docId: stopped.auditId, result: "emitted" },
    { collection: "deployments", docId: "s1_uuid", result: "emitted" },
  ]);
  assert.equal(logs.find((l) => l.event === "approval")?.fields["reemitted"], true);
  assert.equal(logs.find((l) => l.event === "deployment")?.fields["deploymentId"], "s1_uuid");
  assert.equal(logs.find((l) => l.event === "deployment")?.fields["reemitted"], true);
  assert.equal((await db.collection("approvals").doc(stopped.auditId).get()).get("auditPending"), false);
  const dep = (await db.collection("deployments").doc("s1_uuid").get()).data();
  assert.equal(dep?.["auditPending"], false);
  assert.equal(dep?.["notifyPending"], true);
  assert.equal(dep?.["notifyAttempts"], 1);
});

emulatorTest("出し直しで形の崩れた承認は、中身を出さない unreadable の行を出して印を残し、残りは出し直す。出力の例外は write_failed", async (db) => {
  const { deps, logs } = world(db);
  await db.collection("approvals").doc("a-ok").set(pendingApproval("a-ok"));
  await db.collection("approvals").doc("a-fake").set(pendingApproval("a-ok"));
  await db.collection("approvals").doc("a-broken").set({ ...pendingApproval("a-broken"), at: "昨日" });
  const items = await resendAuditLogs(deps);
  assert.deepEqual(new Set(items.map((i) => JSON.stringify(i))), new Set([
    JSON.stringify({ collection: "approvals", docId: "a-ok", result: "emitted" }),
    JSON.stringify({ collection: "approvals", docId: "a-fake", result: "failed", reason: "audit_id_mismatch" }),
    JSON.stringify({ collection: "approvals", docId: "a-broken", result: "failed", reason: "schema_mismatch" }),
  ]));
  const unreadable = logs.filter((l) => l.fields["unreadable"] === true);
  assert.equal(unreadable.length, 2);
  for (const l of unreadable) {
    assert.deepEqual(Object.keys(l.fields).sort(), ["auditId", "reason", "reemitted", "severity", "unreadable"]);
    assert.equal(JSON.stringify(l.fields).includes("alice@example.com"), false);
  }
  assert.equal((await db.collection("approvals").doc("a-fake").get()).get("auditPending"), true);
  await db.collection("deployments").doc("s1_broken").set({ ...pendingDeployment, recordedAt: "昨日" });
  const withDeployment = await resendAuditLogs(deps);
  assert.ok(withDeployment.some((i) => i.collection === "deployments" && i.docId === "s1_broken" && i.result === "failed" && i.reason === "schema_mismatch"));
  assert.ok(logs.some((l) => l.event === "deployment" && l.fields["deploymentId"] === "s1_broken" && l.fields["unreadable"] === true));
  assert.equal((await db.collection("deployments").doc("s1_broken").get()).get("auditPending"), true);
  await db.collection("deployments").doc("s1_broken").delete();
  await db.collection("approvals").doc("a-later").set(pendingApproval("a-later"));
  const throwing = await resendAuditLogs({ db, log: () => { throw new Error("stdout が閉じています"); } });
  assert.equal(throwing.length, 3);
  assert.ok(throwing.every((i) => i.result === "failed" && i.reason === "write_failed"));
  // 出力に失敗した承認の印は外さない（出力してから外す順）
  assert.equal((await db.collection("approvals").doc("a-later").get()).get("auditPending"), true);

  const queryFails = withTx(db, async () => undefined);
  const brokenDb = new Proxy(queryFails, {
    get(target, prop) {
      if (prop !== "collection") return Reflect.get(target, prop, target);
      return (name: string) => (name === "approvals" ? { where: () => ({ get: async () => { throw new Error("UNAVAILABLE"); } }) } : db.collection(name));
    },
  });
  await db.collection("deployments").doc("s1_uuid").set(pendingDeployment);
  assert.deepEqual(await resendAuditLogs({ db: brokenDb, log: () => {} }), [
    { collection: "approvals", docId: "*", result: "failed", reason: "query_failed", detail: "UNAVAILABLE" },
    { collection: "deployments", docId: "s1_uuid", result: "emitted" },
  ]);
});
