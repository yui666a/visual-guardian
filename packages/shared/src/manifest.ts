import { Result } from "@praha/byethrow";
import { z } from "zod";
import { MAX_PIXELS, MAX_SHOTS_PER_SHARD, MAX_WIDTH_FACTOR, VIEWPORTS, viewportSchema, type Viewport } from "./config.ts";
import { isCanonicalUrl, pageKey, UNCONFIRMED_REASONS, URL_MAX_BYTES, type RunKind, type UnconfirmedReason } from "./models.ts";

export { URL_MAX_BYTES } from "./models.ts";

const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;

export const MANIFEST_MAX_BYTES = 20 * MiB;
export const IMAGE_MAX_BYTES = 50 * MiB;
export const SHARD_IMAGES_MAX_BYTES = 6 * GiB;
export const MAX_URLS = 5_000;
export const LIST_MAX_ITEMS = 50;
export const LIST_MAX_BYTES = 64 * KiB;
export const MANIFEST_LISTS_MAX_BYTES = 7.5 * MiB;

export const TEXT_MAX = {
  id: 200,
  version: 200,
  method: 16,
  resourceType: 32,
  errorText: 200,
  selector: 1_024,
  console: 500,
  pageError: 200,
} as const;

// ignore の候補のセレクタの形。撮影ジョブが候補を作るときと、画面が候補の広さを見るときに同じ形を使う。
// 作ったセレクタの形（#id か tag.class:nth-of-type(n) を " > " でつないだもの、5 段まで）だけを受け付ける。ページの JS が evaluate の結果を
// 差し替えて、html・body・* のような全体に当たる値を候補に出し、人が ignore に採ると以後の改ざんが写らなくなるため
// 識別子は、CSS.escape がそのまま出す文字（英数字・_・-・U+0080 以上）と、逃がした列（\ と 16 進 1〜6 桁と空白 1 つ、または \ と 1 文字）だけ。
// 16 進の後の空白を省けるようにしないのは、CSS.escape が必ず付けるのに加え、省けると 16 進と英数字の読み分けが何通りにもなり、
// ページの JS が細工した長い文字列で照合が指数的に遅くなり（ReDoS）、期限ごと Node が止まるため
const SELECTOR_IDENT = String.raw`(?:\\[0-9a-fA-F]{1,6} |\\[^0-9a-fA-F\n\r\f]|[A-Za-z0-9_\u0080-\uFFFF-])+`;
const SELECTOR_PART = String.raw`(?:#${SELECTOR_IDENT}|(?![hH][tT][mM][lL]\b|[bB][oO][dD][yY]\b)[A-Za-z][A-Za-z0-9-]*(?:\.${SELECTOR_IDENT})*(?::nth-of-type\([1-9][0-9]*\))?)`;
const SELECTOR_SHAPE = new RegExp(String.raw`^${SELECTOR_PART}(?: > ${SELECTOR_PART}){0,4}$`, "s");
export const isCandidateSelector = (s: string): boolean => s.length <= TEXT_MAX.selector && SELECTOR_SHAPE.test(s);

export const RELEASE_SHA = /^[0-9a-f]{40}$/;
/** versionUrl などから読んだ版の値。前後の空白を除いて 40 桁の 16 進なら返す */
export const releaseVersion = (raw: string): string | undefined => {
  const v = raw.trim();
  return RELEASE_SHA.test(v) ? v : undefined;
};
const ISSUES_MAX = 20;
const ISSUE_TEXT_MAX = 200;

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff;

export const truncateText = (s: string, max: number): string => {
  const splitsPair = s.length > max && isHighSurrogate(s.charCodeAt(max - 1)) && isLowSurrogate(s.charCodeAt(max));
  return s.slice(0, splitsPair ? max - 1 : max).toWellFormed();
};

const LIST_URL_PROTOCOLS: readonly string[] = ["http:", "https:", "ws:", "wss:"];
const SCHEME_ONLY = /^[a-z][a-z0-9+.-]*:$/;
const PRINTABLE_ASCII = /^[\x21-\x7e]*$/;

const isListUrl = (s: string): boolean => {
  if (s === "" || SCHEME_ONLY.test(s)) return true;
  const u = URL.parse(s);
  return u !== null && u.href === s && PRINTABLE_ASCII.test(s) && !/[?#]/.test(s) && LIST_URL_PROTOCOLS.includes(u.protocol) && u.username === "" && u.password === "";
};

// http(s)・ws(s) 以外の URL の本体（data: の中身、blob: の内側）を残さないのは、トークンや任意のスクリプトを results に残さないため。
// scheme だけの値（javascript: を含む）は残るので、画面はこの値をリンクにせず文字列として出す（spec §5.8）
export const listUrl = (href: string): string => {
  const u = URL.parse(href);
  if (!u) return "";
  if (!LIST_URL_PROTOCOLS.includes(u.protocol)) return u.protocol.length <= URL_MAX_BYTES ? u.protocol : "";
  u.search = "";
  u.hash = "";
  u.username = "";
  u.password = "";
  const full = u.href;
  const cut = truncateText(full, URL_MAX_BYTES);
  if (cut.length === full.length) return cut;
  const pct = cut.lastIndexOf("%");
  const cleanCut = pct >= cut.length - 2 ? cut.slice(0, pct) : cut;
  if (isListUrl(cleanCut)) return cleanCut;
  // 切った値をすぐ scheme だけにしないのは、切った位置が . の区切りに当たっただけの値（解析し直すと区切りが消える）でも、パスを残せるため
  const reparsed = URL.parse(cleanCut);
  const ok = reparsed !== null && reparsed.origin === u.origin && reparsed.href.length <= URL_MAX_BYTES && isListUrl(reparsed.href);
  return ok ? reparsed.href : u.protocol;
};

export const listItemBytes = (item: unknown): number => Buffer.byteLength(JSON.stringify(item));
const listBytes = (items: readonly unknown[]): number => items.reduce<number>((n, item) => n + listItemBytes(item), 0);

export type Capped<T> = { items: T[]; total: number };

/** budget は manifest の一覧の予算の残り。1 つの一覧は LIST_MAX_BYTES を超えない */
export function capList<T>(items: readonly T[], budget: number = Number.POSITIVE_INFINITY): Readonly<{ capped: Capped<T>; bytes: number }> {
  const maxBytes = Math.min(budget, LIST_MAX_BYTES);
  const taken: T[] = [];
  let bytes = 0;
  for (const item of items) {
    if (taken.length === LIST_MAX_ITEMS) break;
    const size = listItemBytes(item);
    if (bytes + size > maxBytes) break;
    taken.push(item);
    bytes += size;
  }
  return { capped: { items: taken, total: items.length }, bytes };
}

const text = (max: number) => z.string().max(max).refine((s) => s.isWellFormed(), "ペアになっていないサロゲートがあります");
const count = z.number().int().nonnegative();
const method = text(TEXT_MAX.method);
const url = z.string().max(URL_MAX_BYTES).refine(isListUrl, "listUrl の形ではない URL");
const resourceType = text(TEXT_MAX.resourceType);

const blockedRequestSchema = z.strictObject({ reason: z.enum(["write", "tracker", "websocket", "internal", "navigation"]), method, url });
const httpStatusFailure = (maxStatus: number) =>
  z.strictObject({ cause: z.literal("http_status"), method, url, resourceType, status: z.number().int().min(400).max(maxStatus) });
const requestFailure = z.strictObject({ cause: z.literal("request_failed"), method, url, resourceType, errorText: text(TEXT_MAX.errorText) });
const failedResourceSchema = z.discriminatedUnion("cause", [httpStatusFailure(999), requestFailure]);
const healthIssueSchema = z.discriminatedUnion("cause", [
  httpStatusFailure(599),
  requestFailure,
  z.strictObject({ cause: z.literal("blocked"), reason: z.enum(["write", "websocket", "internal", "navigation"]), method, url }),
]);
const ignoreCandidateSchema = z.strictObject({
  selector: text(TEXT_MAX.selector),
  region: z.strictObject({ x: count, y: count, w: count, h: count }),
});

export type BlockedRequest = z.output<typeof blockedRequestSchema>;
export type FailedResource = z.output<typeof failedResourceSchema>;
export type HealthIssue = z.output<typeof healthIssueSchema>;
export type IgnoreCandidate = z.output<typeof ignoreCandidateSchema>;

const capped = <T extends z.ZodType>(item: T) =>
  z.strictObject({ items: z.array(item).max(LIST_MAX_ITEMS), total: count })
    .refine((c) => c.total >= c.items.length, "total が items の件数より少ない")
    .refine((c) => listBytes(c.items) <= LIST_MAX_BYTES, `一覧が ${LIST_MAX_BYTES} バイトを超えています`);

const captureUnconfirmedReasonSchema = z.enum(UNCONFIRMED_REASONS).exclude(["no_before"]);
export type CaptureUnconfirmedReason = z.output<typeof captureUnconfirmedReasonSchema>;

/** ページの一覧の名前。撮影ジョブは、この順に manifest の一覧の予算（MANIFEST_LISTS_MAX_BYTES）を使う */
export const LIST_KEYS = ["healthIssues", "blockedRequests", "failedResources", "console", "ignoreCandidates"] as const;

const canonicalUrlSchema = z.string().refine(isCanonicalUrl, "正規化されていない URL");

const pageSchema = z.strictObject({
  url: canonicalUrlSchema,
  role: z.string().max(TEXT_MAX.id),
  viewport: viewportSchema,
  httpStatus: z.number().int().min(100).max(999).optional(),
  error: text(TEXT_MAX.pageError).optional(),
  unconfirmedReason: captureUnconfirmedReasonSchema.optional(),
  healthIssues: capped(healthIssueSchema),
  blockedRequests: capped(blockedRequestSchema),
  failedResources: capped(failedResourceSchema),
  console: capped(text(TEXT_MAX.console)),
  ignoreCandidates: capped(ignoreCandidateSchema),
});
export type ManifestPage = z.output<typeof pageSchema>;

const id = z.string().max(TEXT_MAX.id);
const version = z.string().max(TEXT_MAX.version);
const common = { runId: id, shardId: id, imageDigest: id };
const shot = {
  ...common,
  urls: z.array(canonicalUrlSchema).max(MAX_URLS),
  urlCount: count,
  offOriginUrlCount: count,
  skippedUrlCount: count,
  shootSeconds: z.number().nonnegative(),
  pages: z.array(pageSchema).max(MAX_SHOTS_PER_SHARD),
  stgVersionBefore: version.optional(),
};

type Shot = z.output<z.ZodObject<typeof shot>>;

// pageKey・new URL を直接呼ばないのは、URL の refine が失敗しても zod が外側の superRefine を続けて呼び、正規化できない URL で例外になって parse ごと落ちるため
const keyOf = (url: string): string | undefined => (isCanonicalUrl(url) ? pageKey(url) : undefined);
const originOf = (url: string): string | undefined => URL.parse(url)?.origin;

const checkShot = (m: Shot, ctx: z.RefinementCtx): void => {
  if (m.urlCount !== m.urls.length) ctx.addIssue({ code: "custom", path: ["urlCount"], message: "urls の件数と違います" });
  if (m.skippedUrlCount > m.urlCount) ctx.addIssue({ code: "custom", path: ["skippedUrlCount"], message: "urlCount より多い" });
  const keys = new Set<string>();
  m.urls.forEach((u, i) => {
    const key = keyOf(u);
    if (key === undefined) return;
    if (keys.has(key)) ctx.addIssue({ code: "custom", path: ["urls", i], message: "同じ pageKey の URL が 2 回以上ある" });
    keys.add(key);
  });
  const shots = new Set<string>();
  let lists = 0;
  m.pages.forEach((p, i) => {
    for (const k of LIST_KEYS) lists += listBytes(p[k].items);
    const key = keyOf(p.url);
    if (key === undefined) return;
    if (!keys.has(key)) ctx.addIssue({ code: "custom", path: ["pages", i, "url"], message: "urls に無いページ" });
    const shotKey = `${key} ${p.role} ${p.viewport}`;
    if (shots.has(shotKey)) ctx.addIssue({ code: "custom", path: ["pages", i], message: "同じページ・ロール・画面幅の組が 2 回以上ある" });
    shots.add(shotKey);
  });
  if (lists > MANIFEST_LISTS_MAX_BYTES) ctx.addIssue({ code: "custom", path: ["pages"], message: `全ページの一覧の合計が ${MANIFEST_LISTS_MAX_BYTES} バイトを超えています` });
};

export const manifestSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ok"), ...shot }).superRefine(checkShot),
  z.strictObject({ status: z.literal("version_changed"), ...shot, versionAtClose: version.optional() }).superRefine(checkShot),
  z.discriminatedUnion("error", [
    z.strictObject({ status: z.literal("sitemap_failed"), ...common, error: z.literal("fetch_failed") }),
    z.strictObject({ status: z.literal("sitemap_failed"), ...common, error: z.literal("too_many_urls"), urlCount: z.number().int().min(MAX_URLS + 1) }),
  ]),
  z.strictObject({
    status: z.literal("prereject"),
    ...common,
    error: z.enum(["version_mismatch", "bad_version"]),
    observedVersion: version.optional(),
  }),
]);
export type Manifest = z.output<typeof manifestSchema>;

export type InvalidManifest = Readonly<{ kind: "invalid_manifest"; issues: readonly string[] }>;

const invalid = (issues: readonly string[]): Result.Result<never, InvalidManifest> =>
  Result.fail({ kind: "invalid_manifest", issues: issues.slice(0, ISSUES_MAX).map((i) => truncateText(i, ISSUE_TEXT_MAX)) });
const issueTexts = (error: z.ZodError): string[] => error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);

export function encodeManifest(m: Manifest): Result.Result<string, InvalidManifest> {
  const json = JSON.stringify(m);
  const bytes = Buffer.byteLength(json);
  if (bytes > MANIFEST_MAX_BYTES) return invalid([`manifest: ${bytes} バイトで、${MANIFEST_MAX_BYTES} バイトを超えています`]);
  const parsed = manifestSchema.safeParse(m);
  return parsed.success ? Result.succeed(json) : invalid(issueTexts(parsed.error));
}

export type ManifestExpect = Readonly<{
  runId: string;
  shardId: string;
  imageDigest: string;
  baseUrl: string;
  /** 設定のロール id。ログインの無いサイトは [ANON_ROLE] */
  roles: readonly string[];
  viewports: readonly Viewport[];
  kind: RunKind;
  /** `runs/{runId}.shards` の件数 */
  shardCount: number;
  /** 設定の `pages.maxPages` */
  maxPages: number;
}>;

const checkExpect = (m: Manifest, e: ManifestExpect, ctx: z.RefinementCtx): void => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  for (const k of ["runId", "shardId", "imageDigest"] as const) if (m[k] !== e[k]) issue([k], "実行の記録と違います");
  const isRelease = e.kind === "release-before" || e.kind === "release-after";
  switch (m.status) {
    case "sitemap_failed":
      return;
    case "prereject":
      if (!isRelease || e.shardCount !== 1) issue(["status"], "prereject は、シャードが 1 つのリリース前チェックでだけ受け付けます");
      else if (m.error !== (e.kind === "release-before" ? "bad_version" : "version_mismatch")) issue(["error"], `${e.kind} では起きない理由です`);
      if (m.observedVersion !== undefined && m.error !== "version_mismatch") issue(["observedVersion"], "version_mismatch でだけ持てます");
      return;
    case "ok":
    case "version_changed": {
      if (m.status === "version_changed" && !isRelease) issue(["status"], "version_changed はリリース前チェックでだけ受け付けます");
      if (m.stgVersionBefore === undefined) {
        if (e.kind === "release-before") issue(["stgVersionBefore"], "release-before では必須です");
      } else if (e.kind !== "release-before") issue(["stgVersionBefore"], "release-before でだけ持てます");
      else if (!RELEASE_SHA.test(m.stgVersionBefore)) issue(["stgVersionBefore"], "40 桁の 16 進ではありません");
      const origin = new URL(e.baseUrl).origin;
      m.urls.forEach((u, i) => { if (originOf(u) !== origin) issue(["urls", i], "baseUrl と origin が違います"); });
      const shots = new Map<string, number>();
      m.pages.forEach((p, i) => {
        if (originOf(p.url) !== origin) issue(["pages", i, "url"], "baseUrl と origin が違います");
        if (!e.roles.includes(p.role)) issue(["pages", i, "role"], "設定に無いロール");
        if (!e.viewports.includes(p.viewport)) issue(["pages", i, "viewport"], "設定に無い画面幅");
        const k = `${p.role} ${p.viewport}`;
        shots.set(k, (shots.get(k) ?? 0) + 1);
      });
      if (m.skippedUrlCount !== Math.max(0, m.urlCount - e.maxPages)) issue(["skippedUrlCount"], `maxPages ${e.maxPages} で省く件数と合いません`);
      const expected = m.urlCount - m.skippedUrlCount;
      const shotUrls = new Set(m.pages.map((p) => keyOf(p.url)));
      if (m.status === "ok" && shotUrls.size !== expected) issue(["pages"], `撮った URL が ${shotUrls.size} 件で、${expected} 件と合いません`);
      for (const role of e.roles) {
        for (const viewport of e.viewports) {
          const n = shots.get(`${role} ${viewport}`) ?? 0;
          if (m.status === "ok" ? n !== expected : n > expected) issue(["pages"], `${role} ${viewport} のページが ${n} 件で、${expected} 件と合いません`);
        }
      }
      return;
    }
  }
};

export function parseManifest(raw: unknown, expect: ManifestExpect): Result.Result<Manifest, InvalidManifest> {
  const parsed = manifestSchema.superRefine((m, ctx) => checkExpect(m, expect, ctx)).safeParse(raw);
  return parsed.success ? Result.succeed(parsed.data) : invalid(issueTexts(parsed.error));
}

const IMAGE_REASONS: readonly (UnconfirmedReason | undefined)[] = [undefined, "unstable", "too_tall", "too_large"];
export const pageHasImage = (reason: UnconfirmedReason | undefined): boolean => IMAGE_REASONS.includes(reason);

export const fitsImageLimits = (size: Readonly<{ width: number; height: number }>, viewport: Viewport, maxHeightPx: number): boolean =>
  size.width <= MAX_WIDTH_FACTOR * VIEWPORTS[viewport].width && size.height <= maxHeightPx && size.width * size.height <= MAX_PIXELS;
