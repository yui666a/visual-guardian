import { Timestamp, type Firestore } from "@google-cloud/firestore";
import type { Deps, JobExecution, JobsApi, RunDoc, WorkflowExecutionState, WorkflowsApi } from "../src/store.ts";
import { shortExecutionName } from "../src/store.ts";

/** テストのサイトの枠。末尾の数字を番号にし（s1 → s01）、無ければ s09 */
export const testSlot = (siteId: string): string => `s0${/[0-9]$/.exec(siteId)?.[0] ?? "9"}`;

export const STARTED_AT = new Date("2026-01-01T00:00:00Z");

export type FakeJobs = Readonly<{
  api: JobsApi;
  cancelled: string[];
  executions: Map<string, JobExecution[]>;
}>;

export const running = (name: string, args?: readonly string[], createTime = "2026-01-01T00:00:01Z"): JobExecution => ({
  name: `projects/p/locations/asia-northeast1/jobs/x/executions/${name}`,
  createTime,
  ...(args === undefined ? {} : { template: { containers: [{ args: [...args] }] } }),
});

/** 取り消すと終わった状態になる Cloud Run。stopsAfterCancel を false にすると取り消しても終わらない */
export function fakeJobs(initial: Readonly<Record<string, readonly JobExecution[]>>, stopsAfterCancel = true): FakeJobs {
  const executions = new Map(Object.entries(initial).map(([job, list]) => [job, [...list]]));
  const cancelled: string[] = [];
  const find = (job: string, name: string) => executions.get(job)?.find((e) => shortExecutionName(e.name) === name);
  const api: JobsApi = {
    get: async (job, name) => {
      const e = find(job, name);
      return e === undefined ? { kind: "not_found" } : { kind: "found", execution: e };
    },
    list: async (job) => {
      const list = executions.get(job);
      return list === undefined ? { kind: "job_not_found" } : { kind: "found", executions: list };
    },
    cancel: async (job, name) => {
      cancelled.push(`${job}/${name}`);
      const list = executions.get(job) ?? [];
      const i = list.findIndex((e) => shortExecutionName(e.name) === name);
      const e = list[i];
      if (e === undefined) throw new Error("not found");
      if (stopsAfterCancel) list[i] = { ...e, completionTime: "2026-01-01T02:00:00Z" };
    },
  };
  return { api, cancelled, executions };
}

export function fakeWorkflows(states: Readonly<Record<string, WorkflowExecutionState | Error>>): WorkflowsApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    executionState: async (execId) => {
      calls.push(execId);
      const s = states[execId];
      if (s === undefined) throw new Error(`想定していない Workflows の呼び出し: ${execId}`);
      if (s instanceof Error) throw s;
      return s;
    },
  };
}

export function fakeCapture(objects: Readonly<Record<string, string>> = {}): Deps["capture"] & { objects: Map<string, { bytes: Buffer; version: string }> } {
  const stored = new Map<string, { bytes: Buffer; version: string }>(Object.entries(objects).map(([path, text]) => [path, { bytes: Buffer.from(text), version: "1" }]));
  let version = 100;
  return {
    objects: stored,
    createOnce: async (path, bytes) => {
      const existing = stored.get(path);
      if (existing !== undefined) return { kind: "exists", version: existing.version, bytes: existing.bytes };
      const created = { bytes: Buffer.from(bytes), version: String(version++) };
      stored.set(path, created);
      return { kind: "created", version: created.version };
    },
    read: async (path, maxBytes) => {
      const o = stored.get(path);
      if (o === undefined) return { kind: "not_found" };
      return o.bytes.length > maxBytes ? { kind: "too_large" } : { kind: "found", bytes: o.bytes, version: o.version };
    },
  };
}

export function testDeps(db: Firestore, over: Partial<Omit<Deps, "db">> = {}): Deps & { warnings: string[] } {
  const warnings: string[] = [];
  return {
    db,
    workflows: fakeWorkflows({}),
    jobs: fakeJobs({}).api,
    capture: fakeCapture(),
    now: () => new Date("2026-01-02T00:00:00Z"),
    sleep: async () => {},
    warn: (event) => void warnings.push(event),
    warnings,
    ...over,
  };
}

export type RunSeed = Omit<RunDoc, "startedAt" | "completedAt"> & Readonly<{ startedAt: Timestamp; completedAt?: Timestamp }>;

export const runSeed = (over: Partial<RunSeed> = {}): RunSeed => ({
  kind: "daily",
  env: "prod",
  siteIds: ["s1"],
  slots: Object.fromEntries((over.siteIds ?? ["s1"]).map((id) => [id, testSlot(id)])),
  shards: ["s1_prod"],
  workflowExecution: "exec-run",
  imageDigest: "sha256:0",
  configHashes: { s1: "h" },
  configSnapshot: {},
  baselineUrlCount: { s1: 0 },
  baselineUrlHash: { s1: "h" },
  fixedTime: "2026-01-01T12:00:00+09:00",
  startedAt: Timestamp.fromDate(STARTED_AT),
  triggeredBy: "system:scheduler",
  state: "active",
  ...over,
});

export async function seedRun(db: Firestore, runId: string, over: Partial<RunSeed> = {}): Promise<void> {
  await db.collection("runs").doc(runId).set(runSeed(over));
}

export async function seedLock(db: Firestore, shard: string, runId: string, workflowExecution = "exec-run", jobExecution?: string): Promise<void> {
  await db.collection("locks").doc(shard).set({ runId, workflowExecution, ...(jobExecution === undefined ? {} : { jobExecution }) });
}
