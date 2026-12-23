import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { z } from "zod";
import {
  artifactImagePath, artifactRequestsPath, baselineKey, baselineObjectPath, canonicalUrl, captureConfigPath, captureOutDir, dateOf, DEPLOY_LOCK_PATH,
  isCanonicalUrl, resultId, timestampSchema, CONFIG_ACTIVE_PATH, configGenerationPath, pageKey, type PageRef,
} from "../src/models.ts";

// 期待値は shasum で別に求めた値（printf '/a?x=1' | shasum）
test("pageKey は、パスとクエリの sha1 の先頭 16 桁で、origin とフラグメントを含めない", () => {
  assert.equal(pageKey("https://www.example.co.jp/a?x=1"), "d411d9e0f86ee17c");
  assert.equal(pageKey("http://other.example/a?x=1#top"), "d411d9e0f86ee17c");
  assert.equal(pageKey("https://www.example.co.jp"), "42099b4af021e53f");
  assert.equal(pageKey("https://www.example.co.jp/a?"), pageKey("https://www.example.co.jp/a"));
});

test("pageKey は、非 ASCII のパスをパーセントエンコードした形で数える", () => {
  assert.equal(pageKey("https://www.example.co.jp/会"), "f28514e29b5f5b13");
  assert.equal(pageKey("https://www.example.co.jp/%E4%BC%9A"), "f28514e29b5f5b13");
});

const canonical = (raw: string, base?: string) => Result.unwrap(canonicalUrl(raw, base));

const BASE = "https://a.example/sitemap.xml";
// [入力, base, 正規化した値]
const canonicalCases: readonly (readonly [string, string | undefined, string])[] = [
  ["https://a.example/%e4%bc%9a?q=%e4%bc%9a", undefined, "https://a.example/%E4%BC%9A?q=%E4%BC%9A"],
  ["https://a.example/%7Euser/%41%2d%2E%5f?k=%7e%30", undefined, "https://a.example/~user/A-._?k=~0"],
  ["https://a.example/a%2fb?x=%26y%3d", undefined, "https://a.example/a%2Fb?x=%26y%3D"],
  ["https://A.Example:443/a?#top", undefined, "https://a.example/a"],
  ["https://a.example/a?x=1#top", undefined, "https://a.example/a?x=1"],
  ["https://a.example/会?q=会", undefined, "https://a.example/%E4%BC%9A?q=%E4%BC%9A"],
  ["  /a/../b?x=1\n", BASE, "https://a.example/b?x=1"],
  ["\u3000\u00a0/a\ufeff", BASE, "https://a.example/a"],
  ["https://a.example/%25%34%31", undefined, "https://a.example/%2541"],
  ["https://a.example/a/%2e%2E/b", undefined, "https://a.example/b"],
  ["https://a.example/a?x=\\y", undefined, "https://a.example/a?x=\\y"],
  ["https://bücher.example/ü", undefined, "https://xn--bcher-kva.example/%C3%BC"],
];

test("canonicalUrl は、%xx の 16 進を大文字にそろえ、非予約文字を表す %xx は戻し、予約文字の %xx は戻さず、フラグメントと空のクエリを落とし、前後の空白を落として base で解決する", () => {
  for (const [raw, base, expected] of canonicalCases) assert.equal(canonical(raw, base), expected, raw);
});

test("canonicalUrl は、後ろに 16 進 2 桁が続かない % を含む URL を失敗にする", () => {
  for (const raw of ["https://a.example/%4%31", "https://a.example/%%61b", "https://a.example/a%zz", "https://a.example/a?q=50%", "https://a.example/a%"]) {
    assert.deepEqual(canonicalUrl(raw), Result.fail({ kind: "invalid_url" }), raw);
  }
});

test("canonicalUrl は、http(s) 以外・利用者名かパスワードを持つ・解析できない URL を失敗にする", () => {
  for (const raw of ["ftp://a.example/a", "javascript:alert(1)", "https://u:p@a.example/a", "https://u@a.example/a", "https://:p@a.example/a", "/relative", "https://"]) {
    assert.equal(Result.isFailure(canonicalUrl(raw)), true, raw);
  }
});

test("canonicalUrl は冪等で、返す値は ASCII だけからなる", () => {
  for (const [raw, base] of canonicalCases) {
    const once = canonical(raw, base);
    assert.equal(canonical(once), once, raw);
    assert.match(once, /^[\x21-\x7e]+$/, raw);
  }
});

test("canonicalUrl は、正規化した後に 2,048 文字を超える URL を失敗にし、2,048 文字ちょうどまでを受け付ける", () => {
  const prefix = "https://a.example/";
  assert.equal(canonical(prefix + "x".repeat(2_048 - prefix.length)).length, 2_048);
  assert.equal(Result.isFailure(canonicalUrl(prefix + "x".repeat(2_049 - prefix.length))), true);
  assert.equal(Result.isFailure(canonicalUrl(prefix + "会".repeat(300))), true);
});

test("isCanonicalUrl は、正規化しても変わらない URL だけを真にする", () => {
  assert.equal(isCanonicalUrl("https://a.example/%E4%BC%9A?q=~"), true);
  assert.equal(isCanonicalUrl("https://a.example/%e4%bc%9a"), false);
  assert.equal(isCanonicalUrl("https://a.example/%7E"), false);
  assert.equal(isCanonicalUrl("https://a.example/a?"), false);
  assert.equal(isCanonicalUrl("https://a.example/a#x"), false);
  assert.equal(isCanonicalUrl("https://a.example/a%zz"), false);
  assert.equal(isCanonicalUrl(" https://a.example/a"), false);
  assert.equal(isCanonicalUrl("https://a.example/a\n"), false);
});

test("pageKey は、書き方の違う同じ URL で一致する", () => {
  assert.equal(pageKey("https://a.example/%e4%bc%9a"), pageKey("https://a.example/%E4%BC%9A"));
  assert.equal(pageKey("https://a.example/%7Euser"), pageKey("https://a.example/~user"));
  assert.equal(pageKey("https://a.example/a?q=%7e"), pageKey("https://a.example/a?q=~"));
});

test("pageKey は、正規化できない URL で例外を投げる", () => {
  assert.throws(() => pageKey("https://a.example/a%zz"), /正規化できない URL/);
  assert.throws(() => pageKey("/relative"), /正規化できない URL/);
});

const page = { siteId: "corphp", env: "prod", role: "anon", viewport: "desktop", pageKey: "0123456789abcdef" } as const satisfies PageRef;

// infra の managed folder（{siteId}/in/・{siteId}/out/）と、vg-cap-<siteId> への付与が、この形を前提にしている
test("capture バケットは、入力を {siteId}/in/ に、撮影ジョブの出力を {siteId}/out/ の実行名とシャードの下に置く", () => {
  assert.equal(captureConfigPath("corphp", "daily-20261207-1"), "corphp/in/runs/daily-20261207-1/config.json");
  const out = captureOutDir("corphp", "daily-20261207-1", "vg-cap-corphp-abc12", "prod");
  assert.equal(out, "corphp/out/runs/daily-20261207-1/vg-cap-corphp-abc12/corphp_prod/");
});

// infra の lifecycle が、先頭の public/（90 日）と confidential/（30 日）で保存期間を分けている
test("artifacts バケットは、dataClass を先頭に置く", () => {
  assert.equal(
    artifactImagePath("confidential", "daily-20261207-1", "exec1", page, "diff"),
    "confidential/runs/daily-20261207-1/exec1/corphp/prod/anon/desktop/0123456789abcdef/diff.png",
  );
  assert.equal(
    artifactImagePath("public", "daily-20261207-1", "exec1", page, "notify"),
    "public/runs/daily-20261207-1/exec1/corphp/prod/anon/desktop/0123456789abcdef/notify.png",
  );
  assert.equal(
    artifactRequestsPath("public", "daily-20261207-1", "exec1", "corphp", "prod"),
    "public/runs/daily-20261207-1/exec1/corphp/prod/requests/corphp_prod.ndjson",
  );
});

// scripts/deploy.sh が、世代のファイルと active をこの名前で置き換える
test("config バケットは、世代を sites/{世代}.json に、今の世代を sites/active に置く", () => {
  assert.equal(configGenerationPath("0f8e"), "sites/0f8e.json");
  assert.equal(CONFIG_ACTIVE_PATH, "sites/active");
});

// baselines と承認は消えないので、この形が変わると、全ての基準画像が「新しいページ」と「見つからなくなったページ」に分かれる
test("resultId と baselineKey は {siteId}_{env}_{role}_{viewport}_{pageKey}、基準画像は {siteId}/{env}/{role}/{viewport}/{pageKey}/v{版}.png", () => {
  assert.equal(resultId(page), "corphp_prod_anon_desktop_0123456789abcdef");
  assert.equal(baselineKey(page), resultId(page));
  assert.equal(baselineObjectPath(page, 3), "corphp/prod/anon/desktop/0123456789abcdef/v3.png");
});

// scripts/deploy.sh がこの文書でデプロイのロックを取り、prepare が読む
test("デプロイのロックは systemLocks/deploy", () => {
  assert.equal(DEPLOY_LOCK_PATH, "systemLocks/deploy");
});

test("時刻のスキーマは、Firestore の Timestamp を写しにせず同じ実体のまま返す", () => {
  const at = new Timestamp(1_767_225_600, 123_456_789);
  assert.equal(timestampSchema.parse(at), at);
  assert.equal(z.object({ at: timestampSchema.optional() }).parse({ at }).at, at);
});

test("時刻のスキーマは、時刻でない値を拒み、Firestore の Timestamp の実体を求めるスキーマと同じ誤りにする", () => {
  const shape = (s: z.ZodType) => z.object({ at: s, later: s.optional(), bySite: z.record(z.string(), s) });
  const [ours, firestore] = [shape(timestampSchema), shape(z.instanceof(Timestamp))];
  const at = Timestamp.now();
  for (const bad of [undefined, null, 1, "昨日", new Date(0), { seconds: 1, nanoseconds: 2 }, []]) {
    for (const doc of [{ at: bad, bySite: {} }, { at, bySite: { corp: bad } }, ...(bad === undefined ? [] : [{ at, later: bad, bySite: {} }])]) {
      const got = ours.safeParse(doc);
      assert.equal(got.success, false, JSON.stringify(doc));
      assert.equal(got.error?.message, firestore.safeParse(doc).error?.message);
    }
  }
});

test("dateOf は、ミリ秒の切り捨てと四捨五入が違う時刻でも、1970 年より前でも、Firestore の toDate と同じ時刻にする", () => {
  for (const seconds of [1_767_225_600, 0, -1]) {
    for (const nanoseconds of [0, 499_999, 500_000, 1_499_999, 1_500_000, 123_456_789, 999_499_999, 999_600_000, 999_999_999]) {
      const at = new Timestamp(seconds, nanoseconds);
      assert.equal(dateOf(at).getTime(), at.toDate().getTime(), `${seconds}.${nanoseconds}`);
    }
  }
  const rounded = new Timestamp(1_767_225_600, 999_600_000);
  assert.equal(dateOf(rounded).getTime(), rounded.toMillis() + 1);
});
