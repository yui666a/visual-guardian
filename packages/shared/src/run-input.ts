import { Result } from "@praha/byethrow";
import { runKindSchema } from "./capture-input.ts";
import { ALL_SITES, envSchema, type Env } from "./config.ts";
import { RELEASE_SHA } from "./manifest.ts";
import type { RunKind } from "./models.ts";
import { BEFORE_RUN_ID_PATTERN, type PrepareRequest } from "./store.ts";

// vg-run.yaml の validate_input と同じ検証。Workflows を通らない実行役のためのもので、vg-ops は Workflows を通った値しか受けないので使わない。
// 名前・順・文言を YAML に合わせるのは、片方だけを直したときに scripts/test/vg-run.test.ts と run-input.test.ts で気づけるようにするため

export const RUN_INPUT_PATTERNS = {
  sitePattern: /^[a-z0-9]{1,20}$/,
  opsKeyPattern: /^ops-[A-Za-z0-9-]{1,66}$/,
  uiKeyPattern: /^ui-[0-9a-f-]{36}$/,
  releasePattern: RELEASE_SHA,
  runIdPattern: BEFORE_RUN_ID_PATTERN,
  opsTriggeredPattern: /^ops:[^@ \t\n\r\f]+@[^@ \t\n\r\f]+$/,
  uiTriggeredPattern: /^[^@ \t\n\r\f]+@[^@ \t\n\r\f]+$/,
} as const;

const KINDS = ["daily", "release-before", "release-after", "update-before", "update-after", "check-daily", "unlock"] as const;
type InputKind = (typeof KINDS)[number];

/** 種類ごとに受け付けるキーと必須のキー。daily-ops は、キーを付けた daily */
export const RUN_INPUT_KEYS = {
  daily: { allowed: ["kind", "env"], required: ["kind", "env"] },
  "daily-ops": { allowed: ["kind", "env", "idempotencyKey", "triggeredBy", "siteId", "acceptShrink"], required: ["kind", "env", "idempotencyKey", "triggeredBy"] },
  "release-before": { allowed: ["kind", "siteId", "env", "idempotencyKey", "triggeredBy"], required: ["kind", "siteId", "env", "idempotencyKey", "triggeredBy"] },
  "release-after": {
    allowed: ["kind", "siteId", "env", "idempotencyKey", "triggeredBy", "releaseId", "beforeRunId"],
    required: ["kind", "siteId", "env", "idempotencyKey", "triggeredBy", "releaseId", "beforeRunId"],
  },
  "update-before": { allowed: ["kind", "siteId", "env", "idempotencyKey", "triggeredBy"], required: ["kind", "siteId", "env", "idempotencyKey", "triggeredBy"] },
  "update-after": {
    allowed: ["kind", "siteId", "env", "idempotencyKey", "triggeredBy", "beforeRunId"],
    required: ["kind", "siteId", "env", "idempotencyKey", "triggeredBy", "beforeRunId"],
  },
  "check-daily": { allowed: ["kind", "env"], required: ["kind"] },
  unlock: { allowed: ["kind", "runId", "siteIds", "env", "assumeNotFoundEnded"], required: ["kind"] },
} as const satisfies Record<InputKind | "daily-ops", Readonly<{ allowed: readonly string[]; required: readonly string[] }>>;

// ---- runId の組み立て（計画 3.1 の表） ----

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
export const dailyRunId = (now: Date): string => `daily-${new Date(now.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10).replaceAll("-", "")}-1`;
export const opsRunId = (siteId: string | undefined, opsKey: string): string => `ops-${siteId ?? ALL_SITES}-${opsKey.slice("ops-".length)}`;
export const uiRunId = (siteId: string, kind: RunKind, uiKey: string): string => `ui-${siteId}-${kind}-${uiKey.slice("ui-".length)}`;

// ---- 検証 ----

export type CaptureRunInput = Omit<PrepareRequest, "execId">;
export type RunInput = Readonly<
  | CaptureRunInput
  | { kind: "check-daily" }
  | { kind: "unlock"; target: Readonly<{ kind: "run"; runId: string } | { kind: "sites"; siteIds: readonly string[]; env: Env }>; assumeNotFoundEnded: boolean }
>;
export type InvalidRunInput = Readonly<{ kind: "invalid_input"; message: string }>;

const { sitePattern, opsKeyPattern, uiKeyPattern, releasePattern, runIdPattern, opsTriggeredPattern, uiTriggeredPattern } = RUN_INPUT_PATTERNS;
const isSite = (v: string): boolean => sitePattern.test(v) && v !== ALL_SITES;
const isKind = (v: string): v is InputKind => KINDS.some((k) => k === v);

function patternError(name: string, value: unknown, pattern: RegExp): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return `${name} は文字列にしてください`;
  return pattern.test(value) ? undefined : `${name} の書式が違います: ${value}`;
}

function siteIdsError(siteIds: unknown): string | undefined {
  if (siteIds === undefined) return undefined;
  if (!Array.isArray(siteIds)) return "siteIds はサイト id の配列にしてください";
  if (siteIds.length === 0) return "siteIds は 1 件以上にしてください";
  for (const s of siteIds) {
    if (typeof s !== "string") return "siteIds の要素は文字列にしてください";
    if (!isSite(s)) return `siteIds の要素は英小文字と数字の 1〜20 文字（all を除く）にしてください: ${s}`;
  }
  return undefined;
}

function envError(kind: InputKind, env: unknown): string | undefined {
  if (env === undefined) return undefined;
  if (typeof env !== "string") return "env は文字列にしてください";
  if (!envSchema.safeParse(env).success) return `env は prod か stg にしてください: ${env}`;
  if (kind === "daily" && env !== "prod") return "daily は env prod だけを受け付けます";
  if ((kind === "release-before" || kind === "release-after") && env !== "stg") return "release-before と release-after は env stg だけを受け付けます";
  return undefined;
}

function keyError(kind: InputKind, key: unknown): string | undefined {
  if (key === undefined) return undefined;
  if (typeof key !== "string") return "idempotencyKey は文字列にしてください";
  if (opsKeyPattern.test(key) || (kind !== "daily" && uiKeyPattern.test(key))) return undefined;
  return `idempotencyKey は ops-<英数字とハイフン 66 文字まで> か、daily 以外では ui-<uuid> にしてください: ${key}`;
}

function triggeredByError(key: unknown, triggeredBy: unknown): string | undefined {
  if (triggeredBy === undefined) return undefined;
  if (typeof triggeredBy !== "string") return "triggeredBy は文字列にしてください";
  const pattern = typeof key === "string" && opsKeyPattern.test(key) ? opsTriggeredPattern : uiTriggeredPattern;
  return pattern.test(triggeredBy) ? undefined : "triggeredBy は、ops- のキーなら ops:<メール>、ui- のキーなら <メール> にしてください";
}

type Get = (name: string) => unknown;

function firstError(kind: InputKind, keys: readonly string[], get: Get): string | undefined {
  const table = RUN_INPUT_KEYS[kind === "daily" && get("idempotencyKey") !== undefined ? "daily-ops" : kind];
  const allowed: readonly string[] = table.allowed;
  const unknownKey = keys.find((k) => !allowed.includes(k));
  if (unknownKey !== undefined) return `kind ${kind} では受け付けないキーです: ${unknownKey}`;
  const missing = table.required.find((k) => get(k) === undefined);
  if (missing !== undefined) return `kind ${kind} では必須のキーです: ${missing}`;
  const siteId = get("siteId");
  if (siteId !== undefined && typeof siteId !== "string") return "siteId は文字列にしてください";
  if (siteId !== undefined && !isSite(siteId)) return `siteId は英小文字と数字の 1〜20 文字（all を除く）にしてください: ${siteId}`;
  const error =
    siteIdsError(get("siteIds")) ?? envError(kind, get("env")) ?? keyError(kind, get("idempotencyKey")) ?? triggeredByError(get("idempotencyKey"), get("triggeredBy"))
    ?? patternError("releaseId", get("releaseId"), releasePattern) ?? patternError("beforeRunId", get("beforeRunId"), runIdPattern) ?? patternError("runId", get("runId"), runIdPattern);
  if (error !== undefined) return error;
  for (const name of ["acceptShrink", "assumeNotFoundEnded"]) if (typeof (get(name) ?? false) !== "boolean") return `${name} は true か false にしてください`;
  if (get("acceptShrink") === true && siteId === undefined) return "acceptShrink は siteId を指定した daily だけで受け付けます";
  if (kind === "unlock") {
    const byRun = get("runId") !== undefined && get("siteIds") === undefined && get("env") === undefined;
    const bySites = get("runId") === undefined && get("siteIds") !== undefined && get("env") !== undefined;
    if (!byRun && !bySites) return "unlock は runId か、siteIds と env の組のどちらか一方を指定してください";
  }
  return undefined;
}

/** now は、キーの無い daily の runId に入れる日付（JST）を決める */
export function validateRunInput(input: unknown, now: Date): Result.Result<RunInput, InvalidRunInput> {
  const fail = (message: string) => Result.fail({ kind: "invalid_input", message } as const);
  if (typeof input !== "object" || input === null || Array.isArray(input)) return fail("入力は JSON のオブジェクトにしてください");
  // input[name] で引かないのは、constructor などの名前を継承した値で「ある」とみなさないため。null は YAML と同じく無いものとして扱う
  const values = new Map<string, unknown>(Object.entries(input));
  const get: Get = (name) => values.get(name) ?? undefined;
  const kind = get("kind");
  if (typeof kind !== "string") return fail("kind を指定してください");
  if (!isKind(kind)) return fail(`kind は ${KINDS.join("・")} のどれかにしてください: ${kind}`);
  const error = firstError(kind, [...values.keys()], get);
  return error === undefined ? Result.succeed(normalize(kind, get, now)) : fail(error);
}

/** firstError を通った値だけを受ける */
function normalize(kind: InputKind, get: Get, now: Date): RunInput {
  const text = (name: string): string | undefined => {
    const v = get(name);
    return typeof v === "string" ? v : undefined;
  };
  if (kind === "check-daily") return { kind };
  if (kind === "unlock") {
    const runId = text("runId");
    const siteIds = get("siteIds");
    const target = runId !== undefined
      ? ({ kind: "run", runId } as const)
      : ({ kind: "sites", siteIds: Array.isArray(siteIds) ? siteIds.map(String) : [], env: envSchema.parse(get("env")) } as const);
    return { kind, target, assumeNotFoundEnded: get("assumeNotFoundEnded") === true };
  }
  const [siteId, key, releaseId, beforeRunId] = ["siteId", "idempotencyKey", "releaseId", "beforeRunId"].map(text);
  const runKind = runKindSchema.parse(kind);
  // siteId === undefined は型を絞るための条件（ui- のキーを受け付ける種類は、どれも siteId が必須）
  const runId = key === undefined ? dailyRunId(now) : siteId === undefined || opsKeyPattern.test(key) ? opsRunId(siteId, key) : uiRunId(siteId, runKind, key);
  return {
    kind: runKind,
    runId,
    env: envSchema.parse(get("env")),
    triggeredBy: text("triggeredBy") ?? "system:scheduler",
    ...(siteId === undefined ? {} : { siteId }),
    ...(get("acceptShrink") === true ? { acceptShrink: true } : {}),
    ...(releaseId === undefined ? {} : { releaseId }),
    ...(beforeRunId === undefined ? {} : { beforeRunId }),
  };
}
