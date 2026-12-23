// 拒む入力の表。YAML の全ての拒む文がこの表にあることを、scripts/test/vg-run.test.ts でも確かめる

export const UUID = "123e4567-e89b-12d3-a456-426614174000";
export const SHA = "0123456789abcdef0123456789abcdef01234567";
export const OPS = { idempotencyKey: "ops-onboard-1", triggeredBy: "ops:dev@example.com" };
export const UI = { idempotencyKey: `ui-${UUID}`, triggeredBy: "dev@example.com" };

const before = { kind: "release-before", siteId: "biz", env: "stg", ...UI };
const after = { ...before, kind: "release-after", releaseId: SHA, beforeRunId: "b-1" };
const daily = { kind: "daily", env: "prod" };
const SITE = "siteId は英小文字と数字の 1〜20 文字（all を除く）にしてください";
const SITES = "siteIds の要素は英小文字と数字の 1〜20 文字（all を除く）にしてください";
const KEY = "idempotencyKey は ops-<英数字とハイフン 66 文字まで> か、daily 以外では ui-<uuid> にしてください";
const TRIGGER = "triggeredBy は、ops- のキーなら ops:<メール>、ui- のキーなら <メール> にしてください";
const TARGET = "unlock は runId か、siteIds と env の組のどちらか一方を指定してください";

/** 受け付けない入力と、最初に見つかる誤りの文 */
export const rejected: readonly Readonly<[input: unknown, message: string]>[] = [
  [[], "入力は JSON のオブジェクトにしてください"],
  [null, "入力は JSON のオブジェクトにしてください"],
  ["daily", "入力は JSON のオブジェクトにしてください"],
  [{}, "kind を指定してください"],
  [{ kind: 1 }, "kind を指定してください"],
  [{ kind: "weekly" }, "kind は daily・release-before・release-after・update-before・update-after・check-daily・unlock のどれかにしてください: weekly"],
  [{ ...daily, siteId: "corp" }, "kind daily では受け付けないキーです: siteId"],
  [{ ...before, releaseId: null }, "kind release-before では受け付けないキーです: releaseId"],
  [{ kind: "check-daily", constructor: 1 }, "kind check-daily では受け付けないキーです: constructor"],
  [{ kind: "daily" }, "kind daily では必須のキーです: env"],
  [{ ...daily, idempotencyKey: "ops-1" }, "kind daily では必須のキーです: triggeredBy"],
  [{ kind: "release-after", env: "stg" }, "kind release-after では必須のキーです: siteId"],
  [{ ...before, siteId: 1 }, "siteId は文字列にしてください"],
  ...["all", "Corp", "a/b", "a".repeat(21), "corp\n"].map((siteId) => [{ ...before, siteId }, `${SITE}: ${siteId}`] as const),
  [{ kind: "unlock", siteIds: "corp", env: "prod" }, "siteIds はサイト id の配列にしてください"],
  [{ kind: "unlock", siteIds: [], env: "prod" }, "siteIds は 1 件以上にしてください"],
  [{ kind: "unlock", siteIds: ["corp", 1], env: "prod" }, "siteIds の要素は文字列にしてください"],
  [{ kind: "unlock", siteIds: ["corp", "all"], env: "prod" }, `${SITES}: all`],
  [{ kind: "unlock", siteIds: ["a/b"], env: "prod" }, `${SITES}: a/b`],
  [{ ...daily, env: 1 }, "env は文字列にしてください"],
  [{ ...daily, env: "dev" }, "env は prod か stg にしてください: dev"],
  [{ ...daily, env: "stg" }, "daily は env prod だけを受け付けます"],
  [{ ...before, env: "prod" }, "release-before と release-after は env stg だけを受け付けます"],
  [{ ...after, env: "prod" }, "release-before と release-after は env stg だけを受け付けます"],
  [{ ...before, idempotencyKey: 1 }, "idempotencyKey は文字列にしてください"],
  [{ ...daily, ...UI }, `${KEY}: ui-${UUID}`],
  [{ ...before, idempotencyKey: `ops-${"a".repeat(67)}` }, `${KEY}: ops-${"a".repeat(67)}`],
  [{ ...before, idempotencyKey: "ops-a/../b" }, `${KEY}: ops-a/../b`],
  [{ ...before, triggeredBy: 1 }, "triggeredBy は文字列にしてください"],
  [{ ...before, triggeredBy: OPS.triggeredBy.slice(0, 4) }, TRIGGER],
  [{ ...before, ...OPS, triggeredBy: UI.triggeredBy }, TRIGGER],
  [{ ...after, releaseId: 1 }, "releaseId は文字列にしてください"],
  [{ ...after, releaseId: SHA.toUpperCase() }, `releaseId の書式が違います: ${SHA.toUpperCase()}`],
  [{ ...after, beforeRunId: "a/b" }, "beforeRunId の書式が違います: a/b"],
  [{ kind: "unlock", runId: "../x" }, "runId の書式が違います: ../x"],
  [{ ...daily, ...OPS, siteId: "corp", acceptShrink: "true" }, "acceptShrink は true か false にしてください"],
  [{ kind: "unlock", runId: "r", assumeNotFoundEnded: 1 }, "assumeNotFoundEnded は true か false にしてください"],
  [{ ...daily, ...OPS, acceptShrink: true }, "acceptShrink は siteId を指定した daily だけで受け付けます"],
  [{ kind: "unlock" }, TARGET],
  [{ kind: "unlock", runId: "r", env: "prod" }, TARGET],
  [{ kind: "unlock", siteIds: ["corp"] }, TARGET],
  [{ kind: "unlock", runId: "r", siteIds: ["corp"] }, TARGET],
  [{ kind: "unlock", runId: "r", siteIds: ["corp"], env: "prod" }, TARGET],
  [{ ...before, idempotencyKey: UI.idempotencyKey.toUpperCase() }, `${KEY}: ${UI.idempotencyKey.toUpperCase()}`],
  [{ ...after, beforeRunId: 1 }, "beforeRunId は文字列にしてください"],
  [{ ...daily, ...OPS, acceptShrink: "true" }, "acceptShrink は true か false にしてください"],
  // 誤りが 2 つある入力。判定の順が先のものの文になる
  [{ kind: "daily", siteId: "corp" }, "kind daily では受け付けないキーです: siteId"],
  [{ kind: "release-before", siteId: 1 }, "kind release-before では必須のキーです: env"],
  [{ ...before, siteId: "all", env: "prod" }, `${SITE}: all`],
  [{ kind: "unlock", siteIds: [], env: "dev" }, "siteIds は 1 件以上にしてください"],
  [{ ...before, env: "prod", idempotencyKey: 1 }, "release-before と release-after は env stg だけを受け付けます"],
  [{ ...before, idempotencyKey: 1, triggeredBy: 1 }, "idempotencyKey は文字列にしてください"],
  [{ ...after, triggeredBy: 1, releaseId: 1 }, "triggeredBy は文字列にしてください"],
  [{ ...after, releaseId: 1, beforeRunId: 1 }, "releaseId は文字列にしてください"],
  [{ kind: "unlock", runId: "../x", env: "dev" }, "env は prod か stg にしてください: dev"],
  [{ kind: "unlock", runId: 1, assumeNotFoundEnded: 1 }, "runId は文字列にしてください"],
  [{ kind: "unlock", assumeNotFoundEnded: 1 }, "assumeNotFoundEnded は true か false にしてください"],
  [{ ...daily, ...OPS, triggeredBy: "dev", acceptShrink: "true" }, TRIGGER],
];
