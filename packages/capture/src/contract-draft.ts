import { Result } from "@praha/byethrow";

export type BlockedRequest = { reason: "write" | "tracker" | "websocket"; method: string; url: string };
export type FailedResource =
  | { cause: "http_status"; method: string; url: string; resourceType: string; status: number }
  | { cause: "request_failed"; method: string; url: string; resourceType: string; errorText: string };
export type HealthIssue = FailedResource | { cause: "blocked"; reason: "write" | "websocket"; method: string; url: string };
export type IgnoreCandidate = { selector: string; region: { x: number; y: number; w: number; h: number } };


export const MAX_URLS = 5_000;
export const URL_MAX_BYTES = 2_048;

export type InvalidUrl = Readonly<{ kind: "invalid_url"; input: string }>;

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;
const normalizePercent = (s: string) => s.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) => {
  const c = String.fromCharCode(parseInt(hex, 16));
  return UNRESERVED.test(c) ? c : `%${hex.toUpperCase()}`;
});

/** URL を正規化した href にする（contract 2.1 の 6 つの手順）。 */
export function canonicalUrl(raw: string, base?: string): Result.Result<string, InvalidUrl> {
  const invalid = Result.fail({ kind: "invalid_url", input: raw } as const);
  if (!URL.canParse(raw.trim(), base)) return invalid;
  const u = new URL(raw.trim(), base);
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return invalid;
  if (/%(?![0-9A-Fa-f]{2})/.test(u.pathname + u.search)) return invalid;
  u.hash = "";
  u.pathname = normalizePercent(u.pathname);
  u.search = normalizePercent(u.search);
  return Result.succeed(u.href);
}
