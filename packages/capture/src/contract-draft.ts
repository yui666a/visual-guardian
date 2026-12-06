import { createHash } from "node:crypto";
import { Result } from "@praha/byethrow";
import { z } from "zod";
import { parseSite, type SiteConfig } from "@vg/shared/config";

export type { RunKind } from "@vg/shared/models";

export const UNCONFIRMED_REASONS = [
  "timeout", "denied", "http_4xx", "http_5xx", "page_error", "login_failed", "logged_out", "unstable",
  "no_before", "off_origin", "version_changed", "too_tall", "too_large",
] as const;
export type UnconfirmedReason = (typeof UNCONFIRMED_REASONS)[number];

export const URL_MAX_BYTES = 2_048;

export type InvalidUrl = Readonly<{ kind: "invalid_url" }>;

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;
const normalizePercent = (s: string) => s.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) => {
  const c = String.fromCharCode(parseInt(hex, 16));
  return UNRESERVED.test(c) ? c : `%${hex.toUpperCase()}`;
});

/** URL を正規化した href にする（contract 2.1 の 6 つの手順）。 */
export function canonicalUrl(raw: string, base?: string): Result.Result<string, InvalidUrl> {
  const invalid = Result.fail({ kind: "invalid_url" } as const);
  if (!URL.canParse(raw.trim(), base)) return invalid;
  const u = new URL(raw.trim(), base);
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return invalid;
  if (/%(?![0-9A-Fa-f]{2})/.test(u.pathname + u.search)) return invalid;
  u.hash = "";
  u.pathname = normalizePercent(u.pathname);
  u.search = normalizePercent(u.search);
  return u.href.length > URL_MAX_BYTES ? invalid : Result.succeed(u.href);
}

export const isCanonicalUrl = (url: string): boolean => {
  const c = canonicalUrl(url);
  return Result.isSuccess(c) && c.value === url;
};

export const pageKey = (url: string): string => {
  const c = canonicalUrl(url);
  if (Result.isFailure(c)) throw new Error("pageKey に正規化できない URL が渡されました");
  const u = new URL(c.value);
  return createHash("sha1").update(u.pathname + u.search).digest("hex").slice(0, 16);
};

export const FIXED_TIME = "2026-01-01T12:00:00+09:00";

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
