import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DEPLOY_LOCK_PATH } from "../../packages/shared/src/models.ts";
import { BEFORE_VALID_MS, deployedSinceBefore as sharedDeployedSinceBefore } from "../../packages/shared/src/release.ts";
import {
  BEFORE_TTL_MS,
  EXIT,
  LOCK,
  acquire,
  check,
  deleteIf,
  deployedSinceBefore,
  isPairable,
  latestAfter,
  main,
  release,
  show,
  visible,
  waitIdle,
  type Deps,
} from "../deploy-firestore.ts";

const ROOT = "projects/p/databases/(default)/documents";
const BASE = `https://firestore.googleapis.com/v1/${ROOT}`;

type Stored = { fields: Record<string, unknown>; updateTime: string };
type Call = { method: string; url: string; body: unknown; auth: string | null };

const encode = (v: unknown): unknown => {
  if (v === null) return { nullValue: null };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encode) } };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v)) return { timestampValue: v };
  if (typeof v === "string") return { stringValue: v };
  return { mapValue: { fields: Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, encode(x)])) } };
};
const raw = (v: Record<string, unknown>): unknown => Object.values(v)[0];

// Firestore の REST のうち、deploy-firestore.ts が使う部分だけを真似る
type FakeOptions = { now?: string; preconditionStatus?: "ALREADY_EXISTS" | "FAILED_PRECONDITION"; beforeCommit?: (body: { writes: Record<string, unknown>[] }) => Response | undefined };
const fakeFirestore = (docs: Record<string, Record<string, unknown>>, { now = "2026-12-07T00:00:00Z", preconditionStatus = "ALREADY_EXISTS", beforeCommit }: FakeOptions = {}) => {
  const store = new Map<string, Stored>(Object.entries(docs).map(([k, f]) => [k, { fields: f, updateTime: `${k}@1` }]));
  const calls: Call[] = [];
  let tick = 1;
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const error = (status: number, s: string) => reply(status, { error: { status: s, message: s } });
  const toDoc = (path: string, d: Stored) => ({
    name: `${ROOT}/${path}`,
    fields: Object.fromEntries(Object.entries(d.fields).map(([k, v]) => [k, encode(v)])),
    updateTime: d.updateTime,
  });

  const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? "GET", url, body, auth: new Headers(init?.headers).get("authorization") });
    if (!url.startsWith(BASE)) return error(400, "WRONG_HOST");
    const rest = url.slice(BASE.length);
    if (init?.method === "GET") {
      const d = store.get(rest.slice(1));
      return d ? reply(200, toDoc(rest.slice(1), d)) : error(404, "NOT_FOUND");
    }
    if (rest === ":commit") {
      const injected = beforeCommit?.(body);
      if (injected) return injected;
      const w = body.writes[0];
      if (w.delete) {
        const path = String(w.delete).slice(ROOT.length + 1);
        const d = store.get(path);
        if (!d) return error(404, "NOT_FOUND");
        if (d.updateTime !== w.currentDocument.updateTime) return error(400, "FAILED_PRECONDITION");
        store.delete(path);
        return reply(200, {});
      }
      const path = String(w.update.name).slice(ROOT.length + 1);
      if (w.currentDocument?.exists === false && store.has(path)) return error(preconditionStatus === "ALREADY_EXISTS" ? 409 : 400, preconditionStatus);
      const fields = Object.fromEntries(Object.entries(w.update.fields).map(([k, v]) => [k, raw(v as Record<string, unknown>)]));
      for (const t of w.updateTransforms ?? []) fields[t.fieldPath] = now;
      store.set(path, { fields, updateTime: `${path}@${++tick}` });
      return reply(200, {});
    }
    if (rest === ":runQuery") {
      const q = body.structuredQuery;
      const filters = q.where.compositeFilter ? q.where.compositeFilter.filters : [q.where];
      const rows = [...store.entries()]
        .filter(([k]) => k.startsWith(`${q.from[0].collectionId}/`))
        .filter(([, d]) =>
          filters.every(({ fieldFilter: f }: { fieldFilter: { field: { fieldPath: string }; op: string; value: Record<string, unknown> } }) => {
            const actual = d.fields[f.field.fieldPath];
            const expected = raw(f.value);
            if (f.op === "EQUAL") return actual === expected;
            if (f.op === "GREATER_THAN_OR_EQUAL") return typeof actual === "string" && Date.parse(actual) >= Date.parse(String(expected));
            throw new Error(`op ${f.op}`);
          }),
        )
        .map(([k, d]) => ({ document: toDoc(k, d) }));
      return reply(200, rows.length ? rows : [{ readTime: now }]);
    }
    return error(400, "UNKNOWN");
  }) as typeof fetch;

  return { store, calls, fetch: fetchFake };
};

const deps = (fake: ReturnType<typeof fakeFirestore>, over: Partial<Deps> = {}) => {
  const out: string[] = [];
  let tokens = 0;
  const d: Deps & { out: (l: string) => void } = {
    project: "p",
    fetch: fake.fetch,
    token: () => `t${++tokens}`,
    now: () => new Date("2026-12-07T00:00:00Z"),
    sleep: async () => {},
    out: (l) => out.push(l),
    ...over,
  };
  return { d, out, tokens: () => tokens };
};

test("acquire はロックが無ければ exists=false の前提条件と REQUEST_TIME で作り、0 を返す", async () => {
  const fake = fakeFirestore({});
  const { d } = deps(fake);
  assert.equal(await acquire(d, "u1", "a@example.com"), EXIT.ok);
  const w = (fake.calls[0]!.body as { writes: Record<string, unknown>[] }).writes[0]!;
  assert.deepEqual(w.currentDocument, { exists: false });
  assert.deepEqual(w.updateTransforms, [{ fieldPath: "acquiredAt", setToServerValue: "REQUEST_TIME" }]);
  assert.equal(fake.store.get("systemLocks/deploy")?.fields.token, "u1");
  assert.equal(fake.calls[0]!.url, `${BASE}:commit`);
  assert.equal(fake.calls[0]!.auth, "Bearer t1");
});

test("acquire は既にロックがあれば持ち主と取得時刻を出し、2 を返す", async () => {
  const fake = fakeFirestore({ "systemLocks/deploy": { token: "other", holder: "b@example.com", acquiredAt: "2026-12-06T10:00:00Z" } });
  const { d, out } = deps(fake);
  assert.equal(await acquire(d, "u1", "a@example.com"), EXIT.held);
  assert.match(out.join("\n"), /b@example\.com.*2026-12-06T10:00:00Z/);
  assert.equal(fake.store.get("systemLocks/deploy")?.fields.token, "other");
});

test("acquire は FAILED_PRECONDITION で返っても、既にあるとして 2 を返す", async () => {
  const fake = fakeFirestore({ "systemLocks/deploy": { token: "other", holder: "b@example.com" } }, { preconditionStatus: "FAILED_PRECONDITION" });
  assert.equal(await acquire(deps(fake).d, "u1", "a@example.com"), EXIT.held);
});

test("acquire は前提条件以外の失敗を例外にする", async () => {
  const fail = (async () => new Response(JSON.stringify({ error: { status: "PERMISSION_DENIED" } }), { status: 403 })) as typeof fetch;
  const { d } = deps(fakeFirestore({}), { fetch: fail });
  await assert.rejects(acquire(d, "u1", "a@example.com"), /403/);
});

test("release は token が一致するときだけ、読んだ updateTime を前提条件にして消す", async () => {
  const fake = fakeFirestore({ "systemLocks/deploy": { token: "u1", holder: "a@example.com" } });
  const { d } = deps(fake);
  assert.equal(await release(d, "u1"), EXIT.ok);
  const w = (fake.calls[1]!.body as { writes: Record<string, unknown>[] }).writes[0]!;
  assert.deepEqual(w.currentDocument, { updateTime: "systemLocks/deploy@1" });
  assert.equal(fake.store.has("systemLocks/deploy"), false);
});

test("release は、削除の応答が失われても、読み直して自分のロックが無ければ 0 を返す", async () => {
  const fake = fakeFirestore({ "systemLocks/deploy": { token: "u1" } }, {
    beforeCommit: () => {
      fake.store.delete("systemLocks/deploy");
      return new Response(JSON.stringify({ error: { status: "UNAVAILABLE" } }), { status: 503 });
    },
  });
  assert.equal(await release(deps(fake).d, "u1"), EXIT.ok);
});

test("release は、読んだ後に外されて別の人が取り直していれば、その人のロックを消さずに 0 を返す", async () => {
  const fake = fakeFirestore({ "systemLocks/deploy": { token: "u1" } }, {
    beforeCommit: () => {
      fake.store.set("systemLocks/deploy", { fields: { token: "other" }, updateTime: "x@9" });
      return undefined;
    },
  });
  assert.equal(await release(deps(fake).d, "u1"), EXIT.ok);
  assert.equal(fake.store.get("systemLocks/deploy")?.fields.token, "other");
});

test("release は、削除の一時的な失敗を 2 秒おきに 3 回までやり直し、それでも自分のロックが残っていれば例外にする", async () => {
  const fake = fakeFirestore({ "systemLocks/deploy": { token: "u1" } }, {
    beforeCommit: () => new Response(JSON.stringify({ error: { status: "UNAVAILABLE" } }), { status: 503 }),
  });
  const sleeps: number[] = [];
  await assert.rejects(release(deps(fake, { sleep: async (ms) => void sleeps.push(ms) }).d, "u1"), /503/);
  assert.deepEqual(sleeps, [2000, 2000]);
  assert.equal(fake.calls.filter((c) => c.url.endsWith(":commit")).length, 3);
});

test("release は、読み取りの一時的な失敗もやり直す", async () => {
  const fake = fakeFirestore({ "systemLocks/deploy": { token: "u1" } });
  let failures = 1;
  const flaky = (async (input: string | URL | Request, init?: RequestInit) =>
    (init?.method ?? "GET") === "GET" && failures-- > 0
      ? new Response(JSON.stringify({ error: { status: "UNAVAILABLE" } }), { status: 503 })
      : fake.fetch(input, init)) as typeof fetch;
  assert.equal(await release(deps(fake, { fetch: flaky }).d, "u1"), EXIT.ok);
  assert.equal(fake.store.has("systemLocks/deploy"), false);
});

test("release は、2 回目のやり直しで消せれば 0 を返す", async () => {
  let failures = 1;
  const fake = fakeFirestore({ "systemLocks/deploy": { token: "u1" } }, {
    beforeCommit: () => (failures-- > 0 ? new Response(JSON.stringify({ error: { status: "ABORTED" } }), { status: 409 }) : undefined),
  });
  assert.equal(await release(deps(fake).d, "u1"), EXIT.ok);
  assert.equal(fake.store.has("systemLocks/deploy"), false);
});

test("release は token が違うロックも、無いロックも消さずに 0 を返す", async () => {
  const fake = fakeFirestore({ "systemLocks/deploy": { token: "other" } });
  assert.equal(await release(deps(fake).d, "u1"), EXIT.ok);
  assert.equal(fake.store.has("systemLocks/deploy"), true);
  assert.equal(await release(deps(fakeFirestore({})).d, "u1"), EXIT.ok);
});

test("show はロックを token: <値> の形で出して最後の行に updateTime を出し、無ければ 3 を返す", async () => {
  const fake = fakeFirestore({ "systemLocks/deploy": { token: "u1", holder: "a@example.com", acquiredAt: "2026-12-06T10:00:00Z" } });
  const { d, out } = deps(fake);
  assert.equal(await show(d), EXIT.ok);
  assert.ok(out[0]!.includes("token: u1"), "deploy.sh の still_mine がこの形で自分のロックかを見分ける");
  assert.equal(out.at(-1), "systemLocks/deploy@1");
  assert.equal(await show(deps(fakeFirestore({})).d), EXIT.absent);
});

test("delete-if は updateTime が一致すれば消して 0、変わっていれば消さずに 6、既に無ければ 6 を返す", async () => {
  const fake = fakeFirestore({ "systemLocks/deploy": { token: "u1" } });
  assert.equal(await deleteIf(deps(fake).d, "systemLocks/deploy@0"), EXIT.changed);
  assert.equal(fake.store.has("systemLocks/deploy"), true);
  assert.equal(await deleteIf(deps(fake).d, "systemLocks/deploy@1"), EXIT.ok);
  assert.equal(fake.store.has("systemLocks/deploy"), false);
  assert.equal(await deleteIf(deps(fake).d, "systemLocks/deploy@1"), EXIT.changed);
});

test("deployedSinceBefore は「前」の撮影の開始以後に別の版が本番に出たときだけ真", () => {
  const before = { startedAt: "2026-12-06T10:00:00Z", stgVersionBefore: "a".repeat(40) };
  assert.equal(deployedSinceBefore(before, null), false);
  assert.equal(deployedSinceBefore(before, { recordedAt: "2026-12-06T09:59:59Z", sha: "b".repeat(40) }), false);
  assert.equal(deployedSinceBefore(before, { recordedAt: "2026-12-06T10:00:00Z", sha: "a".repeat(40) }), false);
  assert.equal(deployedSinceBefore(before, { recordedAt: "2026-12-06T10:00:00Z", sha: "b".repeat(40) }), true);
});

test("isPairable は集計済みで、撮影に失敗したシャードが無く、release-before なら deployed_since_before に当たらないものだけ真", () => {
  const ok = { kind: "release-before", state: "notified", startedAt: "2026-12-06T10:00:00Z", stgVersionBefore: "a".repeat(40) };
  assert.equal(isPairable(ok, { failedShards: [] }, [null]), true);
  assert.equal(isPairable({ ...ok, state: "finalized" }, { failedShards: [] }, []), true);
  for (const state of ["active", "failed", "rejected"]) assert.equal(isPairable({ ...ok, state }, { failedShards: [] }, []), false, state);
  assert.equal(isPairable(ok, { failedShards: ["s_prod"] }, []), false);
  assert.equal(isPairable(ok, null, []), true, "failedShards を読めない「前」は一覧に残す");
  const later = { recordedAt: "2026-12-06T11:00:00Z", sha: "b".repeat(40) };
  assert.equal(isPairable(ok, { failedShards: [] }, [later]), false);
  assert.equal(isPairable(ok, { failedShards: [] }, [later, later]), false);
  assert.equal(isPairable(ok, { failedShards: [] }, [null, later]), true, "一部のサイトだけで当たる「前」は一覧に残す");
  assert.equal(isPairable({ ...ok, kind: "update-before" }, { failedShards: [] }, [later]), true);
});

test("latestAfter は startedAt が最も新しい「後」を返し、無ければ null", () => {
  assert.equal(latestAfter([]), null);
  const a = { runId: "a", startedAt: "2026-12-06T10:00:00Z" };
  const b = { runId: "b", startedAt: "2026-12-06T12:00:00Z" };
  assert.equal(latestAfter([a, b, { runId: "c", startedAt: "2026-12-06T11:00:00Z" }]), b);
});

test("check は実行中の run と、24 時間以内に集計済みになった組にできる「前」を、撮った人と最新の「後」と一緒に出して 4 を返す", async () => {
  const fake = fakeFirestore({
    "runs/act": { state: "active", kind: "daily", siteIds: ["s"], env: "prod", triggeredBy: "system:scheduler", configSnapshot: { threshold: { pixelThreshold: 0.1 } } },
    "runs/rb": { state: "notified", kind: "release-before", siteIds: ["s"], env: "stg", triggeredBy: "dev@example.com", completedAt: "2026-12-06T12:00:00Z", startedAt: "2026-12-06T11:00:00Z", stgVersionBefore: "a".repeat(40) },
    "runSummaries/rb": { failedShards: [] },
    "runs/ra1": { state: "notified", kind: "release-after", beforeRunId: "rb", startedAt: "2026-12-06T13:00:00Z" },
    "runs/ra2": { state: "failed", kind: "release-after", beforeRunId: "rb", startedAt: "2026-12-06T14:00:00Z" },
    "runs/ub-edge": { state: "finalized", kind: "update-before", siteIds: ["s"], env: "prod", triggeredBy: "ops:z@example.com", completedAt: "2026-12-06T00:00:00.000Z", configSnapshot: { threshold: { pixelThreshold: 0.25 } } },
    "runSummaries/ub-edge": { failedShards: [] },
    "runs/ub-old": { state: "notified", kind: "update-before", siteIds: ["s"], env: "prod", triggeredBy: "x@example.com", completedAt: "2026-12-05T23:59:59.999Z" },
    "runSummaries/ub-old": { failedShards: [] },
    "runs/ub-failed": { state: "finalized", kind: "update-before", siteIds: ["s"], env: "prod", triggeredBy: "y@example.com", completedAt: "2026-12-06T20:00:00Z" },
    "runSummaries/ub-failed": { failedShards: ["s_prod"] },
  });
  const { d, out } = deps(fake);
  assert.equal(await check(d), EXIT.found);
  const text = out.join("\n");
  assert.match(text, /実行中 {2}act/);
  assert.doesNotMatch(out[0] ?? "", /^(実行中|前)/, "手順書は行の始まりで見分けるので、見出しは run の行と紛れない");
  assert.match(text, /前 {2}rb .*dev@example\.com.*最新の後 ra2（failed）/);
  assert.match(text, /前 {2}ub-edge {2}update-before .*ops:z@example\.com.*最新の後 無し/, "ちょうど 24 時間前に集計済みになった「前」は一覧に入る");
  assert.doesNotMatch(text, /ub-old|ub-failed/);
  const range = fake.calls
    .map((c) => (c.body as { structuredQuery?: { where: { compositeFilter?: { filters: { fieldFilter: { field: { fieldPath: string }; value: unknown } }[] } } } })?.structuredQuery?.where.compositeFilter)
    .flatMap((f) => f?.filters ?? [])
    .find((f) => f.fieldFilter.field.fieldPath === "completedAt");
  assert.deepEqual(range?.fieldFilter.value, { timestampValue: "2026-12-06T00:00:00.000Z" });
});

test("check は release-before の撮影の後に本番に別の版が出ていれば、その「前」を出さない", async () => {
  const fake = fakeFirestore({
    "runs/rb": { state: "notified", kind: "release-before", siteIds: ["s"], env: "stg", completedAt: "2026-12-06T12:00:00Z", startedAt: "2026-12-06T11:00:00Z", stgVersionBefore: "a".repeat(40) },
    "runSummaries/rb": { failedShards: [] },
    "deploymentGuards/s": { latestDeploymentId: "s_1" },
    "deployments/s_1": { recordedAt: "2026-12-06T11:30:00Z", sha: "b".repeat(40) },
  });
  assert.equal(await check(deps(fake).d), EXIT.ok);
});

test("check は、deploymentGuards に記録が無いか、指すデプロイ記録が無い release-before を一覧に残す", async () => {
  const base = { state: "notified", kind: "release-before", siteIds: ["s"], env: "stg", completedAt: "2026-12-06T12:00:00Z", startedAt: "2026-12-06T11:00:00Z", stgVersionBefore: "a".repeat(40) };
  for (const guard of [{}, { latestDeploymentId: "s_missing" }]) {
    const fake = fakeFirestore({ "runs/rb": base, "runSummaries/rb": { failedShards: [] }, "deploymentGuards/s": guard });
    assert.equal(await check(deps(fake).d), EXIT.found, JSON.stringify(guard));
  }
});

test("acquire は、前提条件で失敗して読み直したらロックが既に消えていても、取れなかったとして 2 を返す", async () => {
  const fake = fakeFirestore({ "systemLocks/deploy": { token: "other" } }, {
    beforeCommit: () => {
      fake.store.delete("systemLocks/deploy");
      return new Response(JSON.stringify({ error: { status: "ALREADY_EXISTS" } }), { status: 409 });
    },
  });
  const { d, out } = deps(fake);
  assert.equal(await acquire(d, "u1", "a@example.com"), EXIT.held);
  assert.match(out.join("\n"), /直後に外れました/);
});

test("check は何も無ければ何も出さずに 0 を返す", async () => {
  const { d, out } = deps(fakeFirestore({}));
  assert.equal(await check(d), EXIT.ok);
  assert.deepEqual(out, []);
});

test("run の値の制御文字と書式文字は、そのまま端末に出さない", () => {
  assert.equal(visible("ops:a\u001b[31m\u202e\u009b\n会社"), "ops:a\ufffd[31m\ufffd\ufffd\ufffd会社");
});

test("active-slots は、動いている run の枠を、重ねずに 1 行ずつ出す。枠の記録の無い run と、枠の形でない値は飛ばす", async () => {
  const fake = fakeFirestore({
    "runs/a": { state: "active", slots: { corp: "s02", shop: "s01" } },
    "runs/b": { state: "active", slots: { corp: "s02", odd: "s01\u001b[31m" } },
    "runs/old": { state: "active" },
    "runs/done": { state: "finalized", slots: { corp: "s03" } },
  });
  const { d, out } = deps(fake);
  assert.equal(await main(["p", "active-slots"], d), EXIT.ok);
  assert.deepEqual(out, ["s01", "s02"]);
});

test("wait-idle は実行中の run が無くなれば 0 を返し、確認のたびにトークンを取り直す", async () => {
  const fake = fakeFirestore({ "runs/act": { state: "active" } });
  let polls = 0;
  const { d, tokens } = deps(fake, {
    sleep: async () => {
      if (++polls === 2) fake.store.delete("runs/act");
    },
  });
  assert.equal(await waitIdle(d), EXIT.ok);
  assert.equal(tokens(), 3);
});

test("wait-idle は 30 秒おきに確かめ、60 分たっても実行中の run が残っていれば 5 を返す", async () => {
  const start = Date.parse("2026-12-07T00:00:00Z");
  let t = start;
  const sleeps: number[] = [];
  const fake = fakeFirestore({ "runs/act": { state: "active" } });
  const { d, out } = deps(fake, {
    now: () => new Date(t),
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
  });
  assert.equal(await waitIdle(d), EXIT.timeout);
  assert.equal(t - start, 60 * 60 * 1000);
  assert.ok(sleeps.every((ms) => ms === 30_000));
  assert.equal(fake.calls.length, 121);
  assert.match(out.at(-1)!, /60 分/);
});

test("runQuery の応答の途中に error があれば、一覧が欠けたまま無いとせず例外にする", async () => {
  const partial = (async () => new Response(JSON.stringify([{ document: { name: `${ROOT}/runs/a`, fields: {}, updateTime: "t" } }, { error: { status: "INTERNAL", message: "boom" } }]), { status: 200 })) as typeof fetch;
  await assert.rejects(check(deps(fakeFirestore({}), { fetch: partial }).d), /INTERNAL|boom/);
});

test("main の wait-idle は、確認のたびにトークンを取り直す", async () => {
  const fake = fakeFirestore({ "runs/act": { state: "active" } });
  let polls = 0;
  const { d, tokens } = deps(fake, {
    sleep: async () => {
      if (++polls === 2) fake.store.delete("runs/act");
    },
  });
  assert.equal(await main(["p", "wait-idle"], d), EXIT.ok);
  assert.equal(tokens(), 3);
});

test("check は、読まない型（referenceValue など）のフィールドがある run も一覧に出す", async () => {
  const fake = fakeFirestore({ "runs/act": { state: "active", kind: "daily" } });
  fake.store.get("runs/act")!.fields.ref = "placeholder";
  const real = fake.fetch;
  const withReference = (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await real(input, init);
    if (!String(input).endsWith(":runQuery")) return res;
    const rows = (await res.json()) as { document?: { fields: Record<string, unknown> } }[];
    for (const row of rows) if (row.document) row.document.fields.ref = { referenceValue: `${ROOT}/x/y` };
    return new Response(JSON.stringify(rows), { status: 200 });
  }) as typeof fetch;
  const { d, out } = deps(fake, { fetch: withReference });
  assert.equal(await check(d), EXIT.found);
  assert.match(out.join("\n"), /実行中 {2}act/);
});

test("main は wait-idle 以外ではトークンを 1 回だけ取る", async () => {
  const fake = fakeFirestore({ "runs/rb": { state: "notified", kind: "release-before", siteIds: ["s"], completedAt: "2026-12-06T12:00:00Z" } });
  const { d, tokens } = deps(fake);
  assert.equal(await main(["p", "check"], d), EXIT.found);
  assert.ok(fake.calls.length > 1);
  assert.equal(tokens(), 1);
});

test("送り先は FIRESTORE_EMULATOR_HOST があっても firestore.googleapis.com のまま", async () => {
  process.env.FIRESTORE_EMULATOR_HOST = "localhost:8080";
  try {
    const fake = fakeFirestore({});
    await show(deps(fake).d);
    assert.ok(fake.calls[0]!.url.startsWith("https://firestore.googleapis.com/v1/"));
  } finally {
    delete process.env.FIRESTORE_EMULATOR_HOST;
  }
});

test("main はサブコマンドの引数の数が違えば例外にする", async () => {
  const { d } = deps(fakeFirestore({}));
  await assert.rejects(main(["p", "release"], d), /引数は 1 個/);
  await assert.rejects(main(["p", "nope"], d), /知らないサブコマンド/);
  await assert.rejects(main([], d), /使い方/);
  assert.equal(await main(["p", "show"], d), EXIT.absent);
});

test("デプロイのロックの文書は、prepare が読む models.ts の DEPLOY_LOCK_PATH と同じ", () => {
  assert.equal(LOCK, DEPLOY_LOCK_PATH);
});

test("デプロイの前に探す期限内の「前」の期限は、組の条件の「前」の有効期限と同じ", () => {
  assert.equal(BEFORE_TTL_MS, BEFORE_VALID_MS);
});

test("deployedSinceBefore は、組の条件の deployedSinceBefore と同じ入力で同じ値を返す", () => {
  const at = (iso: string) => ({ seconds: Math.floor(Date.parse(iso) / 1000), nanoseconds: (Date.parse(iso) % 1000) * 1_000_000, toMillis: () => Date.parse(iso) });
  const befores = [{ startedAt: "2026-12-06T10:00:00Z", stgVersionBefore: "a".repeat(40) }, { startedAt: "2026-12-06T10:00:00Z" }];
  const latests = [null, ...["2026-12-06T09:59:59.999Z", "2026-12-06T10:00:00Z", "2026-12-06T10:00:00.001Z"].flatMap((recordedAt) => ["a", "b"].map((c) => ({ recordedAt, sha: c.repeat(40) })))];
  for (const b of befores) {
    for (const l of latests) {
      const shared = sharedDeployedSinceBefore({ startedAt: at(b.startedAt), ...(b.stgVersionBefore === undefined ? {} : { stgVersionBefore: b.stgVersionBefore }) }, l === null ? undefined : { sha: l.sha, recordedAt: at(l.recordedAt) });
      assert.equal(deployedSinceBefore(b, l), shared, JSON.stringify({ b, l }));
    }
  }
});
