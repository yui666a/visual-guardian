// scripts/deploy.sh が使う Firestore の操作（docs/implementation-plan.md 10.2-2）。
// 使い方: node scripts/deploy-firestore.ts <project> <acquire|release|show|delete-if|check|active-slots|wait-idle> [引数]
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { RunKind } from "../packages/shared/src/models.ts";

export const EXIT = { ok: 0, failed: 1, held: 2, absent: 3, found: 4, timeout: 5, changed: 6 } as const;

// models.ts の DEPLOY_LOCK_PATH を実行時に import しないのは、ルートの scripts が @vg/shared に依存せず、デプロイの道具を
// packages の変更から切り離すため。値の一致は scripts/test/deploy-firestore.test.ts で確かめる（BEFORE_TTL_MS と release.ts の BEFORE_VALID_MS も）
export const LOCK = "systemLocks/deploy";
const BEFORE_KINDS = ["release-before", "update-before"] as const satisfies readonly RunKind[];
export const BEFORE_TTL_MS = 24 * 60 * 60 * 1000;
const IDLE_LIMIT_MS = 60 * 60 * 1000;
const IDLE_POLL_MS = 30 * 1000;
const RELEASE_ATTEMPTS = 3;
const RELEASE_RETRY_MS = 2 * 1000;

export type Deps = {
  project: string;
  fetch: typeof fetch;
  // 値で受け取らないのは、impersonate のトークンが 1 時間で切れ、wait-idle の途中で使い回すと失敗するため
  token: () => string;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  out: (line: string) => void;
};

type Value =
  | { stringValue: string }
  | { doubleValue: number }
  | { integerValue: string }
  | { booleanValue: boolean }
  | { timestampValue: string }
  | { nullValue: null }
  | { arrayValue: { values?: Value[] } }
  | { mapValue: { fields?: Record<string, Value> } };

type Doc = { name: string; fields?: Record<string, Value>; updateTime: string };

export type Fields = Record<string, unknown>;

// bytesValue・referenceValue・geoPointValue は使わないので読まない（undefined にする）。例外にすると、run に 1 つあるだけで check が確かめられなくなるため
export const decode = (v: Value): unknown => {
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("timestampValue" in v) return v.timestampValue;
  if ("nullValue" in v) return null;
  if ("arrayValue" in v) return (v.arrayValue.values ?? []).map(decode);
  if ("mapValue" in v) return decodeFields(v.mapValue.fields);
  return undefined;
};

const decodeFields = (fields: Record<string, Value> | undefined): Fields =>
  Object.fromEntries(Object.entries(fields ?? {}).map(([k, v]) => [k, decode(v)]));

class FirestoreError extends Error {
  readonly status: string;
  constructor(status: string, message: string) {
    super(message);
    this.status = status;
  }
}

const client = (deps: Deps) => {
  const root = `projects/${deps.project}/databases/(default)/documents`;
  const base = `https://firestore.googleapis.com/v1/${root}`;

  const call = async (method: string, url: string, body?: unknown): Promise<unknown> => {
    const res = await deps.fetch(url, {
      method,
      headers: { authorization: `Bearer ${deps.token()}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json: unknown = await res.json().catch(() => ({}));
    // runQuery は配列で応答し、途中で失敗するとその要素に error が入る。読み飛ばすと一覧が欠けたまま「無い」になるので例外にする
    const err = (Array.isArray(json) ? json.find((e) => e?.error)?.error : (json as { error?: unknown }).error) as
      | { status?: string; message?: string }
      | undefined;
    if (res.ok && !err) return json;
    throw new FirestoreError(err?.status ?? String(res.status), `${method} ${url}: ${res.status} ${err?.message ?? ""}`);
  };

  const get = async (path: string): Promise<Doc | null> => {
    try {
      return (await call("GET", `${base}/${path}`)) as Doc;
    } catch (e) {
      if (e instanceof FirestoreError && e.status === "NOT_FOUND") return null;
      throw e;
    }
  };

  type Filter = { field: string; op: string; value: Value };
  const query = async (collection: string, filters: Filter[]): Promise<Doc[]> => {
    const fieldFilters = filters.map((f) => ({ fieldFilter: { field: { fieldPath: f.field }, op: f.op, value: f.value } }));
    const where = fieldFilters.length === 1 ? fieldFilters[0] : { compositeFilter: { op: "AND", filters: fieldFilters } };
    const rows = (await call("POST", `${base}:runQuery`, {
      structuredQuery: { from: [{ collectionId: collection }], where },
    })) as { document?: Doc }[];
    return rows.flatMap((r) => (r.document ? [r.document] : []));
  };

  const commit = (write: unknown) => call("POST", `${base}:commit`, { writes: [write] });

  return { root, get, query, commit };
};

export const isPreconditionFailure = (e: unknown): boolean =>
  e instanceof FirestoreError && (e.status === "FAILED_PRECONDITION" || e.status === "ALREADY_EXISTS");

const describeLock = (doc: Doc): string => {
  const f = decodeFields(doc.fields);
  return `持ち主: ${String(f.holder)}  取得時刻: ${String(f.acquiredAt)}  token: ${String(f.token)}`;
};

export const acquire = async (deps: Deps, token: string, holder: string): Promise<number> => {
  const fs = client(deps);
  try {
    await fs.commit({
      update: {
        name: `${fs.root}/${LOCK}`,
        fields: { token: { stringValue: token }, holder: { stringValue: holder } },
      },
      updateTransforms: [{ fieldPath: "acquiredAt", setToServerValue: "REQUEST_TIME" }],
      currentDocument: { exists: false },
    });
    return EXIT.ok;
  } catch (e) {
    if (!isPreconditionFailure(e)) throw e;
    const held = await fs.get(LOCK);
    deps.out(held ? `デプロイのロックが既にあります。${describeLock(held)}` : "デプロイのロックを取れませんでした（直後に外れました）。");
    return EXIT.held;
  }
};

// 1 回の失敗で諦めないのは、残ったロックが --unlock まで全ての撮影を断り続けるため。やり直すたびに読み直すので、
// 削除がサーバーでは成功して応答だけ失われた場合や、--unlock の後に別の人が取り直した場合に、他人のロックを消さない
export const release = async (deps: Deps, token: string): Promise<number> => {
  const fs = client(deps);
  for (let attempt = 1; ; attempt++) {
    try {
      const held = await fs.get(LOCK);
      if (!held || decodeFields(held.fields).token !== token) return EXIT.ok;
      await fs.commit({ delete: `${fs.root}/${LOCK}`, currentDocument: { updateTime: held.updateTime } });
      return EXIT.ok;
    } catch (e) {
      if (attempt >= RELEASE_ATTEMPTS) throw e;
      await deps.sleep(RELEASE_RETRY_MS);
    }
  }
};

export const show = async (deps: Deps): Promise<number> => {
  const held = await client(deps).get(LOCK);
  if (!held) {
    deps.out("デプロイのロックはありません。");
    return EXIT.absent;
  }
  deps.out(describeLock(held));
  deps.out(held.updateTime);
  return EXIT.ok;
};

export const deleteIf = async (deps: Deps, updateTime: string): Promise<number> => {
  const fs = client(deps);
  try {
    await fs.commit({ delete: `${fs.root}/${LOCK}`, currentDocument: { updateTime } });
    return EXIT.ok;
  } catch (e) {
    if (!isPreconditionFailure(e) && !(e instanceof FirestoreError && e.status === "NOT_FOUND")) throw e;
    deps.out("ロックが、読んだ後に変わりました。もう一度 --unlock で確かめてください。");
    return EXIT.changed;
  }
};

export type Before = { runId: string; fields: Fields };
export type Deployment = { recordedAt: string; sha: string };

// packages/shared/src/release.ts の deployedSinceBefore と同じ条件（一致は scripts/test/deploy-firestore.test.ts で確かめる）
export const deployedSinceBefore = (before: Fields, latest: Deployment | null): boolean =>
  latest !== null &&
  Date.parse(latest.recordedAt) >= Date.parse(String(before.startedAt)) &&
  latest.sha !== before.stgVersionBefore;

// failedShards が読めない「前」を外さないのは、組になるかを確かめられないものを黙って通さず、止まる側に倒すため
export const isPairable = (before: Fields, summary: Fields | null, latestDeployments: (Deployment | null)[]): boolean => {
  if (before.state !== "finalized" && before.state !== "notified") return false;
  if (summary && Array.isArray(summary.failedShards) && summary.failedShards.length > 0) return false;
  // 一部のサイトだけで当たる「前」を外さないのは、当たらないサイトでは組にできうるため（止まる側に倒す）
  if (before.kind === "release-before" && latestDeployments.length > 0 && latestDeployments.every((d) => deployedSinceBefore(before, d))) return false;
  return true;
};

export const latestAfter = (afters: Fields[]): Fields | null =>
  afters.reduce<Fields | null>(
    (best, a) => (best === null || Date.parse(String(a.startedAt)) > Date.parse(String(best.startedAt)) ? a : best),
    null,
  );

const runId = (doc: Doc): string => doc.name.slice(doc.name.lastIndexOf("/") + 1);

const activeRuns = (deps: Deps) =>
  client(deps).query("runs", [{ field: "state", op: "EQUAL", value: { stringValue: "active" } }]);

export const check = async (deps: Deps): Promise<number> => {
  const fs = client(deps);
  const lines: string[] = [];

  for (const doc of await activeRuns(deps)) {
    const f = decodeFields(doc.fields);
    lines.push(`実行中  ${runId(doc)}  ${String(f.kind)}  ${(f.siteIds as string[] | undefined)?.join(",") ?? ""}  ${String(f.env)}  ${String(f.triggeredBy)}`);
  }

  const since = new Date(deps.now().getTime() - BEFORE_TTL_MS).toISOString();
  for (const kind of BEFORE_KINDS) {
    const docs = await fs.query("runs", [
      { field: "kind", op: "EQUAL", value: { stringValue: kind } },
      { field: "completedAt", op: "GREATER_THAN_OR_EQUAL", value: { timestampValue: since } },
    ]);
    for (const doc of docs) {
      const id = runId(doc);
      const before = decodeFields(doc.fields);
      const summaryDoc = await fs.get(`runSummaries/${id}`);
      const latestDeployments =
        kind === "release-before"
          ? await Promise.all(((before.siteIds as string[] | undefined) ?? []).map((site) => latestDeployment(deps, site)))
          : [];
      if (!isPairable(before, summaryDoc ? decodeFields(summaryDoc.fields) : null, latestDeployments)) continue;
      const afters = await fs.query("runs", [{ field: "beforeRunId", op: "EQUAL", value: { stringValue: id } }]);
      const after = latestAfter(afters.map((d) => ({ ...decodeFields(d.fields), runId: runId(d) })));
      lines.push(
        `前  ${id}  ${kind}  ${(before.siteIds as string[] | undefined)?.join(",") ?? ""}  ${String(before.env)}  ${String(before.triggeredBy)}  完了 ${String(before.completedAt)}  最新の後 ${after ? `${String(after.runId)}（${String(after.state)}）` : "無し"}`,
      );
    }
  }

  if (lines.length === 0) return EXIT.ok;
  deps.out("デプロイの前に確かめる run があります（docs/runbook.md）。");
  for (const line of lines) deps.out(line);
  return EXIT.found;
};

const latestDeployment = async (deps: Deps, siteId: string): Promise<Deployment | null> => {
  const fs = client(deps);
  const guard = await fs.get(`deploymentGuards/${siteId}`);
  const id = guard ? decodeFields(guard.fields).latestDeploymentId : undefined;
  if (typeof id !== "string") return null;
  const dep = await fs.get(`deployments/${id}`);
  if (!dep) return null;
  const f = decodeFields(dep.fields);
  return { recordedAt: String(f.recordedAt), sha: String(f.sha) };
};

/** run の値は画面も書くので、制御文字と書式文字を端末に出さない */
export const visible = (line: string): string => line.replace(/[\p{Cc}\p{Cf}]/gu, "\ufffd");

const activeSlots = async (deps: Deps): Promise<number> => {
  const slots = (await activeRuns(deps)).flatMap((doc) => Object.values((decodeFields(doc.fields).slots as Record<string, string> | undefined) ?? {}));
  for (const slot of [...new Set(slots)].filter((s) => /^s[0-9]{2}$/.test(s)).sort()) deps.out(slot);
  return EXIT.ok;
};

export const waitIdle = async (deps: Deps): Promise<number> => {
  const start = deps.now().getTime();
  for (;;) {
    const active = await activeRuns(deps);
    if (active.length === 0) return EXIT.ok;
    if (deps.now().getTime() - start >= IDLE_LIMIT_MS) {
      deps.out(`${IDLE_LIMIT_MS / 60_000} 分待っても実行中の run が残っています: ${active.map(runId).join(", ")}`);
      return EXIT.timeout;
    }
    deps.out(`実行中の run が終わるのを待っています: ${active.map(runId).join(", ")}`);
    await deps.sleep(IDLE_POLL_MS);
  }
};

const once = (get: () => string): (() => string) => {
  let value: string | undefined;
  return () => (value ??= get());
};

export const main = async (argv: string[], deps: Omit<Deps, "project">): Promise<number> => {
  const [project, command, ...args] = argv;
  if (!project || !command) throw new Error("使い方: deploy-firestore.ts <project> <subcommand> [引数]");
  // wait-idle を once にしないのは、最大 60 分動き、1 時間で切れるトークンを使い回すと途中で失敗するため
  const d = { ...deps, project, token: command === "wait-idle" ? deps.token : once(deps.token) };
  const need = (n: number): string[] => {
    if (args.length !== n) throw new Error(`${command} の引数は ${n} 個です`);
    return args;
  };
  switch (command) {
    case "acquire": {
      const [token, holder] = need(2);
      return acquire(d, token!, holder!);
    }
    case "release":
      return release(d, need(1)[0]!);
    case "show":
      need(0);
      return show(d);
    case "delete-if":
      return deleteIf(d, need(1)[0]!);
    case "check":
      need(0);
      return check(d);
    case "active-slots":
      need(0);
      return activeSlots(d);
    case "wait-idle":
      need(0);
      return waitIdle(d);
    default:
      throw new Error(`知らないサブコマンドです: ${command}`);
  }
};

// import.meta.main の無い Node（24.2 より前）で、何もせずに 0 で終わってロックを取らないまま進まないよう、undefined も実行する側に倒す
if (import.meta.main !== false) {
  try {
    process.exitCode = await main(process.argv.slice(2), {
      fetch,
      token: () => execFileSync("gcloud", ["auth", "print-access-token"], { encoding: "utf8" }).trim(),
      now: () => new Date(),
      sleep: (ms) => delay(ms),
      out: (line) => console.log(visible(line)),
    });
  } catch (e) {
    console.error((e instanceof Error ? e.message : String(e)).split("\n").map(visible).join("\n"));
    process.exitCode = EXIT.failed;
  }
}
