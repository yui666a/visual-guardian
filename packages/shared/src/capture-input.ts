import { Result } from "@praha/byethrow";
import { z } from "zod";
import { canonicalJson, envSchema, siteSchema } from "./config.ts";
import { RELEASE_SHA } from "./manifest.ts";
import type { RunKind } from "./models.ts";

export const FIXED_TIME = "2026-01-01T12:00:00+09:00";

export const runKindSchema = z.enum(["daily", "release-before", "release-after", "update-before", "update-after"] as const satisfies readonly RunKind[]);
// satisfies は要素が RunKind に入ることしか確かめないので、RunKind に種類が増えたときの漏れはこの向きの制約で捕まえる
type Covers<Schema, T extends Schema> = T;
type CoveredRunKind = Covers<z.infer<typeof runKindSchema>, RunKind>;

export const captureInputSchema = z.strictObject({
  runId: z.string().min(1),
  kind: runKindSchema,
  env: envSchema,
  imageDigest: z.string().min(1),
  fixedTime: z.string().min(1),
  site: siteSchema,
  baselineUrls: z.array(z.string()).refine((urls) => urls.every((u, i) => i === 0 || urls[i - 1] < u), "重複の無い辞書順"),
  // update-after が持たないのは、WP の更新前後チェックは版を確かめないため（§5.1）
  releaseId: z.string().regex(RELEASE_SHA).optional(),
  stgVersionBefore: z.string().regex(RELEASE_SHA).optional(),
}).refine((c) => (c.kind === "release-after") === (c.releaseId !== undefined) && (c.kind === "release-after") === (c.stgVersionBefore !== undefined), {
  message: "releaseId と stgVersionBefore は release-after だけが持ち、release-after では必須",
});
export type CaptureInput = z.output<typeof captureInputSchema>;

export type InvalidCaptureInput = Readonly<{ kind: "invalid_capture_input"; message: string }>;

export const captureInputBytes = (input: CaptureInput): Buffer => Buffer.from(canonicalJson(input), "utf8");

export function parseCaptureInput(bytes: Uint8Array): Result.Result<CaptureInput, InvalidCaptureInput> {
  const json = Result.try({
    try: (): unknown => JSON.parse(Buffer.from(bytes).toString("utf8")),
    catch: (e): InvalidCaptureInput => ({ kind: "invalid_capture_input", message: e instanceof Error ? e.message : String(e) }),
  });
  if (Result.isFailure(json)) return json;
  const parsed = captureInputSchema.safeParse(json.value);
  return parsed.success ? Result.succeed(parsed.data) : Result.fail({ kind: "invalid_capture_input", message: z.prettifyError(parsed.error) });
}
