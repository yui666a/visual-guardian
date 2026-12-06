export type BlockedRequest = { reason: "write" | "tracker" | "websocket"; method: string; url: string };
export type FailedResource =
  | { cause: "http_status"; method: string; url: string; resourceType: string; status: number }
  | { cause: "request_failed"; method: string; url: string; resourceType: string; errorText: string };
export type HealthIssue = FailedResource | { cause: "blocked"; reason: "write" | "websocket"; method: string; url: string };
export type IgnoreCandidate = { selector: string; region: { x: number; y: number; w: number; h: number } };

