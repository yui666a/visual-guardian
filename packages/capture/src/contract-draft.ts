import { Result } from "@praha/byethrow";
import { z } from "zod";
import { parseSite, type SiteConfig } from "@vg/shared/config";

const captureInputSchema = z.strictObject({
  runId: z.string().min(1),
  kind: z.enum(["daily", "release-before", "release-after", "update-before", "update-after"]),
  env: z.enum(["stg", "prod"]),
  imageDigest: z.string().min(1),
  fixedTime: z.string().min(1),
  site: z.unknown(),
  baselineUrls: z.array(z.string()),
});
export type CaptureInput = Omit<z.output<typeof captureInputSchema>, "site"> & { site: SiteConfig };
export type InvalidCaptureInput = Readonly<{ kind: "invalid_capture_input"; message: string }>;

export function parseCaptureInput(bytes: Uint8Array): Result.Result<CaptureInput, InvalidCaptureInput> {
  const fail = (message: string) => Result.fail({ kind: "invalid_capture_input", message } as const);
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
  const parsed = captureInputSchema.safeParse(json);
  if (!parsed.success) return fail(z.prettifyError(parsed.error));
  const site = parseSite(parsed.data.site);
  if (Result.isFailure(site)) return fail(JSON.stringify(site.error.issues));
  return Result.succeed({ ...parsed.data, site: site.value });
}
