import { Timestamp } from "@google-cloud/firestore";
import type { SiteInput } from "@vg/shared/config";
import { parseSite } from "@vg/shared/config";
import { Result } from "@praha/byethrow";

export const T0 = Timestamp.fromDate(new Date("2026-12-01T03:00:00+09:00"));
export const T1 = Timestamp.fromDate(new Date("2026-12-01T03:40:00+09:00"));
export const LATER = Timestamp.fromDate(new Date("2027-03-01T00:00:00+09:00"));

export const siteInput = { id: "corp", slot: "s01", name: "会社 HP", kind: "wordpress", dataClass: "public", environments: { prod: { baseUrl: "https://www.example.com" } } } as const satisfies SiteInput;
export const site = Result.unwrap(parseSite(siteInput));
export const bizInput = {
  id: "biz", slot: "s02", name: "業務システム", kind: "app", dataClass: "confidential",
  environments: { prod: { baseUrl: "https://biz.example.com" } },
  pages: { include: ["/dashboard"] },
  roles: [{ id: "admin", label: "管理者", secret: "vg-s02-{env}-admin", login: { url: "/login", username: "#u", password: "#p", submit: "button", success: "nav" } }],
} as const satisfies SiteInput;
export const biz = Result.unwrap(parseSite(bizInput));

/** runs/{runId} の文書（ingest・finalize が書く形） */
export const runDoc = (over: Record<string, unknown> = {}) => ({
  kind: "daily", env: "prod", siteIds: ["corp"], shards: ["corp_prod"], ingestShards: ["corp_prod"], workflowExecution: "exec-1",
  imageDigest: "sha256:0", configHashes: {}, configSnapshot: { corp: { dataClass: "public" } }, baselineUrlCount: {}, baselineUrlHash: {},
  fixedTime: "2026-01-01T12:00:00+09:00", startedAt: T0, completedAt: T1, triggeredBy: "system:scheduler", state: "finalized",
  ...over,
});

export const counts = (over: Record<string, number> = {}) => ({ captured: 0, unchanged: 0, changed: 0, new: 0, missing: 0, unconfirmed: 0, carried: 0, attention: 0, ...over });

export const summaryDoc = (over: Record<string, unknown> = {}) => ({
  perSite: { corp: counts() }, offOriginUrlCount: 0, skippedUrlCount: 0,
  needsDecision: { visual: [], health: [], unconfirmed: [] }, imagesExpireAt: { corp: LATER }, failedShards: [],
  ...over,
});

export const shardDoc = (over: Record<string, unknown> = {}) => ({ status: "ok", ingest: "ok", urlCount: 1, ...over });

export const PAGE_KEY = "0123456789abcdef";
export const rid = (siteId = "corp", pageKey = PAGE_KEY, env = "prod", role = "anon", viewport = "desktop") => `${siteId}_${env}_${role}_${viewport}_${pageKey}`;

/** runs/{runId}/results/{resultId} の文書（ingest が書く形） */
export const resultDoc = (over: Record<string, unknown> = {}) => ({
  url: "https://www.example.com/", siteId: "corp", env: "prod", role: "anon", viewport: "desktop", status: "unchanged",
  healthIssues: [], healthIssuesTotal: 0, blockedRequests: [], blockedRequestsTotal: 0, ignoreCandidates: [], ignoreCandidatesTotal: 0,
  consoleTotal: 0, failedResourcesTotal: 0, regions: [], baselineKey: rid(), baselineVersion: 1, images: {},
  errors: { console: [], failedResources: [] }, firstSeenAt: T0,
  ...over,
});

export const approvalDoc = (over: Record<string, unknown> = {}) => ({
  auditId: "a1", auditPending: false, runId: "daily-20261201-1", resultId: rid(), siteId: "corp", env: "prod", kind: "daily",
  scope: "visual", decision: "approve", comment: "", userSub: "accounts.google.com:1", userEmail: "dev@example.com", at: T1,
  ...over,
});

// ---- HTML の確かめ方（どの画面でも同じ決まり） ----

/** 表の値のうち、スマホでカードにしたときに見出しの出ないもの（行をまとめた「読めませんでした」は除く） */
export const unlabeledCells = (out: string): readonly string[] => [...out.matchAll(/<td(?![^>]*(?:data-label="[^"]+"|colspan))[^>]*>/g)].map((m) => m[0]);

/** 必須の欄のうち、ラベルにも、囲む fieldset の見出しにも「必須」と書いていないもの */
export const unmarkedRequired = (out: string): readonly string[] =>
  [...out.matchAll(/<(?:input|textarea)[^>]* required[^>]*>/g)].filter((m) => {
    const before = out.slice(0, m.index);
    const label = before.lastIndexOf("<label") > before.lastIndexOf("</label") ? out.slice(before.lastIndexOf("<label"), out.indexOf("</label>", m.index)) : "";
    const fieldset = before.lastIndexOf("<fieldset") > before.lastIndexOf("</fieldset") ? before.slice(before.lastIndexOf("<fieldset")) : "";
    const legend = /<legend>[\s\S]*?<\/legend>/.exec(fieldset)?.[0] ?? "";
    return !label.includes("必須") && !legend.includes("必須");
  }).map((m) => m[0]);

const buttonsWith = (cls: string) => (out: string): readonly string[] => [...out.matchAll(new RegExp(`<button[^>]* class="${cls}"[^>]*>([^<]+)</button>`, "g"))].map((m) => m[1]!);
export const primaryButtons = buttonsWith("primary");
export const dangerButtons = buttonsWith("danger");
