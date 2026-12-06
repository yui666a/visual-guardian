import assert from "node:assert/strict";
import { test } from "node:test";
import { Result } from "@praha/byethrow";
import {
  capList, encodeManifest, releaseVersion, TEXT_MAX, fitsImageLimits, LIST_MAX_BYTES, listItemBytes, listUrl, MANIFEST_LISTS_MAX_BYTES, MANIFEST_MAX_BYTES, manifestSchema,
  pageHasImage, parseManifest, truncateText, type HealthIssue, type Manifest, type ManifestExpect, type ManifestPage,
} from "../src/manifest.ts";
import { UNCONFIRMED_REASONS } from "../src/models.ts";

const BASE = "https://www.example.com";
const SHA = "0123456789abcdef0123456789abcdef01234567";

const page = (path: string, extra: Partial<ManifestPage> = {}): ManifestPage => ({
  url: `${BASE}${path}`, role: "anon", viewport: "desktop",
  healthIssues: { items: [], total: 0 },
  blockedRequests: { items: [], total: 0 },
  failedResources: { items: [], total: 0 },
  console: { items: [], total: 0 },
  ignoreCandidates: { items: [], total: 0 },
  ...extra,
});

const ok = (extra: Partial<Extract<Manifest, { status: "ok" }>> = {}): Manifest => ({
  status: "ok",
  runId: "daily-20261207-1",
  shardId: "corphp_prod",
  imageDigest: "sha256:abc",
  urls: [`${BASE}/`, `${BASE}/a`, `${BASE}/b`],
  urlCount: 3,
  offOriginUrlCount: 1,
  skippedUrlCount: 1,
  shootSeconds: 12.5,
  pages: [page("/"), page("/a", { httpStatus: 500, unconfirmedReason: "http_5xx", error: "HTTP 500" })],
  ...extra,
});

const expect: ManifestExpect = {
  runId: "daily-20261207-1", shardId: "corphp_prod", imageDigest: "sha256:abc", baseUrl: `${BASE}/`,
  roles: ["anon"], viewports: ["desktop"], kind: "daily", shardCount: 3, maxPages: 2,
};

const releaseBefore: ManifestExpect = { ...expect, kind: "release-before", shardCount: 1 };
const releaseAfter: ManifestExpect = { ...expect, kind: "release-after", shardCount: 1 };

const issuesOf = (raw: unknown, e: ManifestExpect = expect): readonly string[] => {
  const r = parseManifest(raw, e);
  assert.ok(Result.isFailure(r), "取り込みで拒否されるはずの manifest が通った");
  return r.error.issues;
};
const assertRejected = (raw: unknown, pattern: RegExp, e: ManifestExpect = expect) => {
  const issues = issuesOf(raw, e);
  assert.ok(issues.some((i) => pattern.test(i)), `${pattern} に当たる issue がありません: ${JSON.stringify(issues)}`);
};
const assertAccepted = (raw: unknown, e: ManifestExpect = expect) => {
  const r = parseManifest(raw, e);
  assert.ok(Result.isSuccess(r), Result.isFailure(r) ? JSON.stringify(r.error.issues) : "");
};

test("4 つの status の正しい manifest は、取り込みで受け付けられる", () => {
  assertAccepted(ok());
  assertAccepted(ok({ stgVersionBefore: SHA }), releaseBefore);
  assertAccepted({ ...ok({ stgVersionBefore: SHA }), status: "version_changed", pages: [page("/")], versionAtClose: "garbage" }, releaseBefore);
  assertAccepted({ status: "sitemap_failed", runId: expect.runId, shardId: expect.shardId, imageDigest: expect.imageDigest, error: "fetch_failed" });
  assertAccepted({ status: "sitemap_failed", runId: expect.runId, shardId: expect.shardId, imageDigest: expect.imageDigest, error: "too_many_urls", urlCount: 5_001 });
  assertAccepted({ status: "prereject", runId: expect.runId, shardId: expect.shardId, imageDigest: expect.imageDigest, error: "bad_version" }, releaseBefore);
  assertAccepted({ status: "prereject", runId: expect.runId, shardId: expect.shardId, imageDigest: expect.imageDigest, error: "version_mismatch", observedVersion: "not-a-sha" }, releaseAfter);
});

test("取り込みは、型の合わない入力を、例外を投げずに失敗として返す", () => {
  for (const raw of [null, "{}", 1, [], { status: "ok" }, { ...ok(), urls: "https://www.example.com/" }, { ...ok(), pages: [null] }]) assert.ok(Result.isFailure(parseManifest(raw, expect)));
});

test("取り込みは、sitemap_failed と prereject に urls・pages があれば拒否する", () => {
  const common = { runId: expect.runId, shardId: expect.shardId, imageDigest: expect.imageDigest };
  assertRejected({ status: "sitemap_failed", ...common, error: "fetch_failed", urls: [] }, /Unrecognized key.*urls/);
  assertRejected({ status: "prereject", ...common, error: "bad_version", pages: [] }, /Unrecognized key.*pages/, releaseBefore);
});

test("取り込みは、要素の型（止めた通信・読み込めなかったリソース・注意ありの原因・ignore の候補）を持つページを受け付ける", () => {
  const healthIssues: HealthIssue[] = [
    { cause: "http_status", method: "GET", url: `${BASE}/api/list`, resourceType: "fetch", status: 500 },
    { cause: "request_failed", method: "GET", url: `${BASE}/main.css`, resourceType: "stylesheet", errorText: "net::ERR_FAILED" },
    { cause: "blocked", reason: "write", method: "POST", url: `${BASE}/api/save` },
  ];
  assertAccepted(ok({
    pages: [
      page("/", {
        healthIssues: { items: healthIssues, total: 3 },
        blockedRequests: { items: [{ reason: "tracker", method: "GET", url: "https://www.google-analytics.com/g/collect" }], total: 4 },
        failedResources: { items: [healthIssues[0], healthIssues[1]] as ManifestPage["failedResources"]["items"], total: 2 },
        console: { items: ["Uncaught TypeError: x is undefined"], total: 1 },
        ignoreCandidates: { items: [{ selector: "#slider", region: { x: 0, y: 100, w: 1440, h: 400 } }], total: 1 },
      }),
      page("/a", { unconfirmedReason: "unstable" }),
    ],
  }));
});

test("スキーマは、知らない項目を外側・ページ・要素のどこにあっても拒否する", () => {
  assertRejected({ ...ok(), extra: 1 }, /Unrecognized key/);
  assertRejected(ok({ pages: [{ ...page("/"), path: "x" } as ManifestPage, page("/a")] }), /pages\.0: Unrecognized key/);
  assertRejected(ok({
    pages: [page("/", { blockedRequests: { items: [{ reason: "write", method: "POST", url: `${BASE}/x`, body: "p" } as never], total: 1 } }), page("/a")],
  }), /pages\.0\.blockedRequests\.items\.0: Unrecognized key/);
});

test("スキーマは、ID が 200 文字を超えるものと、範囲の外の数を拒否する", () => {
  const longId = "r".repeat(201);
  assertRejected(ok({ runId: longId }), /^runId: Too big/, { ...expect, runId: longId });
  assertRejected(ok({ pages: [page("/", { httpStatus: 99 }), page("/a")] }), /pages\.0\.httpStatus/);
  assertRejected(ok({
    pages: [page("/", { failedResources: { items: [{ cause: "http_status", method: "GET", url: `${BASE}/x`, resourceType: "image", status: 399 }], total: 1 } }), page("/a")],
  }), /failedResources\.items\.0\.status/);
  assertRejected({ status: "sitemap_failed", runId: expect.runId, shardId: expect.shardId, imageDigest: expect.imageDigest, error: "too_many_urls", urlCount: 5_000 }, /urlCount/);
});

test("スキーマは、URL が 5,000 件を超えるものと、ページが 600 件を超えるものを拒否する", () => {
  const urls = Array.from({ length: 5_001 }, (_, i) => `${BASE}/p${i}`);
  assertRejected(ok({ urls, urlCount: urls.length, skippedUrlCount: 4_999 }), /^urls:/);
  const pages = Array.from({ length: 601 }, (_, i) => page(`/p${i}`));
  const shotUrls = pages.map((p) => p.url);
  assertRejected(ok({ urls: shotUrls, urlCount: 601, skippedUrlCount: 0, pages }), /^pages:.*600/);
});

test("スキーマは、正規化されていない URL と、2,048 文字を超える URL を拒否する", () => {
  assertRejected(ok({ urls: [`${BASE}/`, `${BASE}/%7Ea`, `${BASE}/b`] }), /urls\.1: 正規化されていない URL/);
  assertRejected(ok({ urls: [`${BASE}/`, `${BASE}/a?`, `${BASE}/b`] }), /urls\.1: 正規化されていない URL/);
  assertRejected(ok({ urls: [`${BASE}/`, `${BASE}/a%zz`, `${BASE}/b`], pages: [page("/"), page("/a%zz")] }), /pages\.1\.url: 正規化されていない URL/);
  assertRejected(ok({ urls: [`${BASE}/`, "not a url", `${BASE}/b`] }), /urls\.1: 正規化されていない URL/);
  const long = `${BASE}/${"x".repeat(2_048)}`;
  assertRejected(ok({ urls: [`${BASE}/`, `${BASE}/a`, long] }), /urls\.2:/);
});

test("スキーマは、URL の件数の食い違い・同じページの重複・urls に無いページを拒否する", () => {
  assertRejected(ok({ urlCount: 4 }), /urlCount: urls の件数と違います/);
  assertRejected(ok({ skippedUrlCount: 4 }), /skippedUrlCount: urlCount より多い/);
  const sameKey = ok({ urls: [`${BASE}/`, `${BASE}/a`, `http://www.example.com/a`] });
  const parsed = manifestSchema.safeParse(sameKey);
  assert.ok(!parsed.success && parsed.error.issues.some((i) => i.path.join(".") === "urls.2" && /同じ pageKey/.test(i.message)));
  assertRejected(ok({ pages: [page("/"), page("/c")] }), /pages\.1\.url: urls に無いページ/);
  assertRejected(ok({ pages: [page("/"), page("/")] }), /pages\.1: 同じページ・ロール・画面幅の組/);
});

test("スキーマは、一覧が 50 件を超えるもの・64 KiB を超えるもの・total が件数より少ないものを拒否する", () => {
  const blocked = (n: number, len = 10) => Array.from({ length: n }, (_, i) => ({ reason: "tracker" as const, method: "GET", url: `${BASE}/${"x".repeat(len)}${i}` }));
  assertRejected(ok({ pages: [page("/", { blockedRequests: { items: blocked(51), total: 51 } }), page("/a")] }), /blockedRequests\.items/);
  assertRejected(ok({ pages: [page("/", { blockedRequests: { items: blocked(40, 2_000), total: 40 } }), page("/a")] }), /blockedRequests: 一覧が 65536 バイトを超えています/);
  assertRejected(ok({ pages: [page("/", { blockedRequests: { items: blocked(2), total: 1 } }), page("/a")] }), /blockedRequests: total が items の件数より少ない/);
  const exact = [...blocked(31, 2_000)];
  const rest = LIST_MAX_BYTES - exact.reduce((n, i) => n + listItemBytes(i), 0);
  const filler = { reason: "tracker" as const, method: "GET", url: "" };
  exact.push({ ...filler, url: `${BASE}/${"y".repeat(rest - listItemBytes(filler) - BASE.length - 1)}` });
  assert.equal(exact.reduce((n, i) => n + listItemBytes(i), 0), LIST_MAX_BYTES);
  assertAccepted(ok({ pages: [page("/", { blockedRequests: { items: exact, total: 32 } }), page("/a")] }));
});

test("スキーマは、一覧の URL のうち listUrl の形（http(s)・ws(s) でクエリ・フラグメント・利用者名が無い、scheme だけ、空）でないものを拒否する", () => {
  const blockedUrl = (u: string) => ok({ pages: [page("/", { blockedRequests: { items: [{ reason: "write", method: "POST", url: u }], total: 1 } }), page("/a")] });
  for (const u of ["javascript:alert(1)", `${BASE}/x?token=secret`, `${BASE}/x#frag`, "https://u:p@www.example.com/x", `${BASE}/\u202ex`, "data:image/png;base64,AAAA", "not a url"]) {
    assertRejected(blockedUrl(u), /blockedRequests\.items\.0\.url: listUrl の形ではない URL/);
  }
  for (const u of [
    `${BASE}/<svg/onload=alert(1)>`, `${BASE}/"onclick="alert(1)`, "HTTPS://EVIL.EXAMPLE/", `${BASE}:443/`, "https://evil.example\\@good.example/", `${BASE}/a/../../b`, `${BASE}`,
  ]) {
    assertRejected(blockedUrl(u), /blockedRequests\.items\.0\.url: listUrl の形ではない URL/);
  }
  for (const u of [`${BASE}/x`, "wss://www.example.com/socket", "data:", "blob:", ""]) assertAccepted(blockedUrl(u));
});

test("listUrl の出力は、どんな入力でも、取り込みのスキーマが一覧の URL として受け付ける形になる", () => {
  const blockedUrl = (u: string) => ok({ pages: [page("/", { blockedRequests: { items: [{ reason: "write", method: "POST", url: u }], total: 1 } }), page("/a")] });
  const inputs = [
    "https://u:p@cdn.example.com/a.png?token=secret#x", "data:image/png;base64,AAAA", "not a url", `${BASE}/会?q=1`, `${BASE}/${"x".repeat(3_000)}`,
    `https://${"a".repeat(2_100)}.example/x`, `${"a".repeat(2_048)}:x`, `https://${"bücher".repeat(400)}.example/x`, "wss://www.example.com/s#f", "javascript:alert(1)",
  ];
  for (const u of inputs) assertAccepted(blockedUrl(listUrl(u)));
});

test("スキーマは、長さの上限を超える文字列と、ペアになっていないサロゲートを含む文字列を拒否する", () => {
  assertRejected(ok({ pages: [page("/", { error: "e".repeat(201) }), page("/a")] }), /pages\.0\.error/);
  assertRejected(ok({ pages: [page("/", { console: { items: ["c".repeat(501)], total: 1 } }), page("/a")] }), /console\.items\.0: Too big/);
  const failure = (extra: Record<string, unknown>) =>
    ok({ pages: [page("/", { failedResources: { items: [{ cause: "request_failed", method: "GET", url: `${BASE}/x`, resourceType: "image", errorText: "e", ...extra } as never], total: 1 } }), page("/a")] });
  assertRejected(failure({ method: "M".repeat(TEXT_MAX.method + 1) }), /failedResources\.items\.0\.method: Too big/);
  assertRejected(failure({ resourceType: "r".repeat(TEXT_MAX.resourceType + 1) }), /failedResources\.items\.0\.resourceType: Too big/);
  assertRejected(failure({ errorText: "e".repeat(TEXT_MAX.errorText + 1) }), /failedResources\.items\.0\.errorText: Too big/);
  assertAccepted(failure({ method: "M".repeat(TEXT_MAX.method), resourceType: "r".repeat(TEXT_MAX.resourceType), errorText: "e".repeat(TEXT_MAX.errorText) }));
  const candidate = (selector: string) => ok({ pages: [page("/", { ignoreCandidates: { items: [{ selector, region: { x: 0, y: 0, w: 1, h: 1 } }], total: 1 } }), page("/a")] });
  assertRejected(candidate("s".repeat(TEXT_MAX.selector + 1)), /ignoreCandidates\.items\.0\.selector: Too big/);
  assertAccepted(candidate("s".repeat(TEXT_MAX.selector)));
  assertRejected(ok({ pages: [page("/", { console: { items: ["broken \ud800 text"], total: 1 } }), page("/a")] }), /console\.items\.0: ペアになっていないサロゲート/);
});

test("capList で上限ちょうどまで切った一覧と、使い切った 7.5 MiB の予算で切った manifest は、スキーマを通る", () => {
  const item = { reason: "tracker" as const, method: "GET", url: `${BASE}/${"x".repeat(1_990)}` };
  const pageCount = 600;
  const urls = Array.from({ length: pageCount }, (_, i) => `${BASE}/p${i}`);
  let budget = MANIFEST_LISTS_MAX_BYTES;
  const pages = urls.map((u, i) => {
    const { capped, bytes } = capList(Array.from({ length: 50 }, () => item), budget);
    budget -= bytes;
    return page(`/p${i}`, { blockedRequests: capped });
  });
  assert.equal(budget < listItemBytes(item), true, "予算を使い切っていない");
  assert.ok(pages.some((p) => p.blockedRequests.items.length === 0 && p.blockedRequests.total === 50), "予算を使い切った後のページが無い");
  const m = ok({ urls, urlCount: pageCount, skippedUrlCount: 0, pages });
  assert.equal(manifestSchema.safeParse(m).success, true);
  assertAccepted(m, { ...expect, maxPages: pageCount });
});

test("スキーマは、全ページの一覧の合計が 7.5 MiB を超える manifest を拒否する", () => {
  const item = { reason: "tracker" as const, method: "GET", url: `${BASE}/${"x".repeat(1_990)}` };
  const { capped } = capList(Array.from({ length: 50 }, () => item));
  const urls = Array.from({ length: 200 }, (_, i) => `${BASE}/p${i}`);
  const pages = urls.map((_, i) => page(`/p${i}`, { blockedRequests: capped }));
  assertRejected(ok({ urls, urlCount: 200, skippedUrlCount: 0, pages }), /^pages: 全ページの一覧の合計が 7864320 バイトを超えています/);
});

test("取り込みは、runId・shardId・imageDigest が実行の記録と違う manifest を拒否する", () => {
  assertRejected(ok({ runId: "daily-20261207-2" }), /runId: 実行の記録と違います/);
  assertRejected(ok({ shardId: "other_prod" }), /shardId: 実行の記録と違います/);
  assertRejected(ok({ imageDigest: "sha256:other" }), /imageDigest: 実行の記録と違います/);
});

test("取り込みは、baseUrl と origin が違う URL と、設定に無いロール・画面幅のページを拒否する", () => {
  assertRejected(ok({ urls: [`${BASE}/`, `${BASE}/a`, "https://other.example.com/b"] }), /urls\.2: baseUrl と origin が違います/);
  assertRejected(ok({ urls: [`${BASE}/`, "https://other.example.com/a", `${BASE}/b`], pages: [page("/"), { ...page("/a"), url: "https://other.example.com/a" }] }), /pages\.1\.url: baseUrl と origin が違います/);
  assertRejected(ok({ pages: [page("/"), page("/a", { role: "admin" })] }), /pages\.1\.role: 設定に無いロール/);
  assertRejected(ok({ pages: [page("/"), page("/a", { viewport: "mobile" })] }), /pages\.1\.viewport: 設定に無い画面幅/);
});

test("取り込みは、ok でロールと画面幅の組ごとのページの数が、撮った URL の数と合わない manifest を拒否する", () => {
  assertRejected(ok({ pages: [page("/")] }), /anon desktop のページが 1 件で、2 件と合いません/);
  const twoRoles: ManifestExpect = { ...expect, roles: ["a", "b"] };
  // 組ごとの数が合っていても、組によって撮った URL が違えば、撮った URL の数で見つける
  assertRejected(ok({ pages: [page("/", { role: "a" }), page("/a", { role: "a" }), page("/", { role: "b" }), page("/b", { role: "b" })] }), /^pages: 撮った URL が 3 件で、2 件と合いません/, twoRoles);
  // 組の間の過不足は、合計が合っていても見逃さない
  assertRejected(ok({ pages: [page("/", { role: "a" }), page("/a", { role: "a" }), page("/", { role: "b" }), page("/a", { role: "a", viewport: "desktop", url: `${BASE}/b` })] }), /b desktop のページが 1 件で、2 件と合いません/, twoRoles);
});

test("取り込みは、ロールと画面幅が複数あっても、全ての組を撮った ok を受け付ける", () => {
  const roles = ["a", "b"];
  const viewports = ["desktop", "mobile"] as const;
  const pages = roles.flatMap((role) => viewports.flatMap((viewport) => ["/", "/a"].map((p) => page(p, { role, viewport }))));
  assertAccepted(ok({ pages }), { ...expect, roles, viewports: [...viewports] });
});

test("取り込みは、maxPages で省く件数と合わない skippedUrlCount を拒否する", () => {
  assertRejected(ok({ skippedUrlCount: 3, pages: [] }), /skippedUrlCount: maxPages 2 で省く件数と合いません/);
  assertAccepted(ok({ skippedUrlCount: 0, pages: [page("/"), page("/a"), page("/b")] }), { ...expect, maxPages: 5 });
});

test("取り込みは、読み込めなかったリソースの HTTP ステータスを 400〜999 で受け付け、注意ありの原因は 4xx・5xx だけを受け付ける", () => {
  const failure = (status: number) => ({ cause: "http_status" as const, method: "GET", url: `${BASE}/x`, resourceType: "image", status });
  assertAccepted(ok({ pages: [page("/", { failedResources: { items: [failure(999)], total: 1 } }), page("/a")] }));
  assertRejected(ok({ pages: [page("/", { healthIssues: { items: [failure(600)], total: 1 } }), page("/a")] }), /healthIssues\.items\.0\.status/);
});

test("取り込みは、ページの HTTP ステータスを 100〜999 で受け付ける", () => {
  assertRejected(ok({ pages: [page("/", { httpStatus: 0 }), page("/a")] }), /pages\.0\.httpStatus/);
  assertAccepted(ok({ pages: [page("/", { httpStatus: 999 }), page("/a")] }));
});

test("取り込みは、version_changed では撮った分だけのページを受け付け、撮った URL の数を超えるものを拒否する", () => {
  const vc = { ...ok({ stgVersionBefore: SHA }), status: "version_changed" as const };
  assertAccepted({ ...vc, pages: [] }, releaseBefore);
  assertRejected({ ...vc, pages: [page("/"), page("/a"), page("/b")] }, /anon desktop のページが 3 件で、2 件と合いません/, releaseBefore);
});

test("取り込みは、prereject をシャードが 1 つのリリース前チェックでだけ、種類に合う理由でだけ受け付ける", () => {
  const prereject = { status: "prereject", runId: expect.runId, shardId: expect.shardId, imageDigest: expect.imageDigest, error: "bad_version" } as const;
  assertRejected(prereject, /status: prereject は/);
  assertRejected(prereject, /status: prereject は/, { ...releaseBefore, shardCount: 2 });
  assertRejected(prereject, /error: release-after では起きない理由です/, releaseAfter);
  assertRejected({ ...prereject, error: "version_mismatch" }, /error: release-before では起きない理由です/, releaseBefore);
  for (const kind of ["update-before", "update-after"] as const) {
    assertRejected(prereject, /status: prereject は/, { ...expect, kind, shardCount: 1 });
    assertRejected({ ...ok(), status: "version_changed", pages: [page("/")] }, /status: version_changed はリリース前チェックでだけ/, { ...expect, kind, shardCount: 1 });
  }
  assertRejected({ ...prereject, observedVersion: SHA }, /observedVersion: version_mismatch でだけ持てます/, releaseBefore);
  assertRejected({ ...prereject, error: "version_mismatch", observedVersion: "v".repeat(TEXT_MAX.version + 1) }, /^observedVersion: Too big/, releaseAfter);
  assertRejected({ ...ok(), versionAtClose: SHA }, /Unrecognized key.*versionAtClose/);
});

test("取り込みは、シャードの状態の version_changed をリリース前チェックでだけ受け付けるが、ページの理由の version_changed は種類で絞らない", () => {
  assertRejected({ ...ok(), status: "version_changed", pages: [page("/")] }, /status: version_changed はリリース前チェックでだけ/);
  assertAccepted(ok({ pages: [page("/"), page("/a", { unconfirmedReason: "version_changed" })] }));
});

test("取り込みは、stgVersionBefore を release-before でだけ、40 桁の 16 進で受け付け、ok では必須にする", () => {
  assertRejected(ok(), /stgVersionBefore: release-before では必須です/, releaseBefore);
  assertRejected(ok({ stgVersionBefore: "ABC" }), /stgVersionBefore: 40 桁の 16 進ではありません/, releaseBefore);
  assertRejected(ok({ stgVersionBefore: SHA }), /stgVersionBefore: release-before でだけ持てます/);
  assertRejected({ ...ok(), status: "version_changed", pages: [page("/")] }, /stgVersionBefore: release-before では必須です/, releaseBefore);
  assertRejected({ status: "prereject", runId: expect.runId, shardId: expect.shardId, imageDigest: expect.imageDigest, error: "bad_version", stgVersionBefore: SHA }, /Unrecognized key.*stgVersionBefore/, releaseBefore);
});

test("取り込みの issues は、先頭 20 件・1 件 200 文字までに切られる", () => {
  const unknownKeys = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`${"k".repeat(300)}${i}`, 1]));
  const issues = issuesOf({ ...ok(), ...unknownKeys });
  assert.ok(issues.length <= 20);
  assert.ok(issues.some((i) => i.length === 200), "長い issue が 200 文字に切られていない");
  const many = issuesOf(ok({ urls: Array.from({ length: 30 }, (_, i) => `${BASE}/%7E${i}`), urlCount: 30 }));
  assert.equal(many.length, 20);
});

test("capList は、残りの予算が 64 KiB より大きくても、1 つの一覧を 64 KiB までにする", () => {
  const item = { reason: "tracker" as const, method: "GET", url: `${BASE}/${"x".repeat(1_990)}` };
  const { capped, bytes } = capList(Array.from({ length: 50 }, () => item), MANIFEST_LISTS_MAX_BYTES);
  assert.ok(bytes <= LIST_MAX_BYTES && capped.items.length < 50);
});

test("capList は、50 件か残りの予算のどちらかに達したところで止め、後ろの小さい要素で埋めない", () => {
  const items = Array.from({ length: 60 }, (_, i) => i);
  assert.deepEqual(capList(items).capped, { items: items.slice(0, 50), total: 60 });
  const sized = ["a".repeat(10), "b".repeat(30), "c"];
  const r = capList(sized, listItemBytes(sized[0]) + 5);
  assert.deepEqual(r, { capped: { items: [sized[0]], total: 3 }, bytes: listItemBytes(sized[0]) });
});

test("truncateText は、切れたサロゲートペアの片方を落とし、もとからペアになっていないサロゲートを U+FFFD にする", () => {
  assert.equal(truncateText("ab😀", 3), "ab");
  assert.equal(truncateText("ab😀", 4), "ab😀");
  assert.equal(truncateText("ab\ud800c", 3), "ab\ufffd");
  assert.equal(truncateText("ab\ud800", 10), "ab\ufffd");
  assert.equal(truncateText("a\udc00b", 10), "a�b");
  assert.equal(truncateText("abc", 10), "abc");
});

test("listUrl は、クエリ・フラグメント・利用者名・パスワードを落とし、2,048 文字で切るときは %xx の途中で切らない", () => {
  assert.equal(listUrl("https://u:p@cdn.example.com/a.png?token=secret#x"), "https://cdn.example.com/a.png");
  const prefix = `${BASE}/`;
  const pad = "x".repeat(2_048 - prefix.length - 1);
  assert.equal(listUrl(`${prefix}${pad}%E4%BC%9A`), `${prefix}${pad}`);
  assert.equal(listUrl(`${prefix}${pad}y%E4`), `${prefix}${pad}y`);
  assert.equal(listUrl(`${prefix}${pad}%25`), `${prefix}${pad}`);
  assert.equal(listUrl(`${prefix}${pad.slice(1)}%E4%BC`), `${prefix}${pad.slice(1)}`);
  assert.equal(listUrl("not a url?token=secret#x"), "");
  assert.equal(listUrl("data:image/png;base64,AAAA"), "data:");
  assert.equal(listUrl("blob:https://www.example.com/0f8e"), "blob:");
  assert.equal(listUrl("wss://www.example.com/socket?t=1"), "wss://www.example.com/socket");
  assert.equal(listUrl(`${"a".repeat(2_048)}:x`), "");
  assert.equal(listUrl(`${prefix}${pad}yz`).length, 2_048);
  assert.equal(listUrl(`${BASE}/${"x".repeat(3_000)}`).length, 2_048);
  const dots = listUrl(`${BASE}${"/.x".repeat(700)}`);
  assert.ok(dots.startsWith(`${BASE}/.x`) && dots.length <= 2_048, "切った位置が . の区切りに当たっても、URL が scheme だけにならない");
  assert.equal(listUrl(`https://${"a".repeat(2_039)}:8443/x`), "https:");
});

test("encodeManifest は、正しい manifest を、取り込みで同じ値に戻る文字列にする", () => {
  const m = ok();
  const json = Result.unwrap(encodeManifest(m));
  assert.deepEqual(Result.unwrap(parseManifest(JSON.parse(json), expect)), m);
});

test("encodeManifest は、20 MiB を超える manifest を、大きさの issue で失敗にする", () => {
  const big = ok({ runId: "r".repeat(MANIFEST_MAX_BYTES) });
  const r = encodeManifest(big);
  assert.ok(Result.isFailure(r));
  assert.match(r.error.issues[0], /バイトで、20971520 バイトを超えています/);
});

test("encodeManifest は、撮影ジョブが書きうる最大の manifest（URL・ページ・文字列・一覧の予算を上限まで埋めたもの）も 20 MiB に収めて受け付ける", () => {
  const prefix = `${BASE}/`;
  const longUrl = (i: number) => `${prefix}${String(i).padStart(4, "0")}${"x".repeat(2_048 - prefix.length - 4)}`;
  const urls = Array.from({ length: 5_000 }, (_, i) => longUrl(i));
  const control = (n: number) => "\u0001".repeat(n);
  let budget = MANIFEST_LISTS_MAX_BYTES;
  const pages = urls.slice(0, 600).map((url) => {
    const { capped, bytes } = capList(Array.from({ length: 50 }, () => control(TEXT_MAX.console)), budget);
    budget -= bytes;
    return { ...page("/"), url, error: control(TEXT_MAX.pageError), console: capped };
  });
  const m = ok({ runId: control(TEXT_MAX.id), shardId: control(TEXT_MAX.id), imageDigest: control(TEXT_MAX.id), urls, urlCount: 5_000, skippedUrlCount: 4_400, pages });
  const json = Result.unwrap(encodeManifest(m));
  assert.ok(Buffer.byteLength(json) > 19 * 1024 * 1024, "上限まで埋まっていない");
});

test("encodeManifest は、スキーマに合わない manifest を失敗にする", () => {
  assert.ok(Result.isFailure(encodeManifest(ok({ urlCount: 9 }))));
});

test("fitsImageLimits は、幅（画面幅の 4 倍）・高さ（maxHeightPx）・画素数（40MP）の上限ちょうどまでを受け付ける", () => {
  assert.equal(fitsImageLimits({ width: 1440, height: 27_000 }, "desktop", 27_000), true);
  assert.equal(fitsImageLimits({ width: 1440, height: 27_001 }, "desktop", 27_000), false);
  assert.equal(fitsImageLimits({ width: 5760, height: 6944 }, "desktop", 27_000), true);
  assert.equal(fitsImageLimits({ width: 5761, height: 100 }, "desktop", 27_000), false);
  assert.equal(fitsImageLimits({ width: 4000, height: 10_000 }, "desktop", 27_000), true);
  assert.equal(fitsImageLimits({ width: 4000, height: 10_001 }, "desktop", 27_000), false);
});

test("releaseVersion は、前後の空白を除いて 40 桁の 16 進なら返し、それ以外は undefined を返す", () => {
  assert.equal(releaseVersion(` ${SHA}\n`), SHA);
  assert.equal(releaseVersion(SHA.toUpperCase()), undefined);
  assert.equal(releaseVersion("<html>"), undefined);
});

test("pageHasImage は、理由が無いページと unstable・too_tall・too_large のページでだけ真", () => {
  assert.equal(pageHasImage(undefined), true);
  for (const r of ["unstable", "too_tall", "too_large"] as const) assert.equal(pageHasImage(r), true);
  for (const r of UNCONFIRMED_REASONS.filter((r) => !["unstable", "too_tall", "too_large"].includes(r))) assert.equal(pageHasImage(r), false, r);
});
