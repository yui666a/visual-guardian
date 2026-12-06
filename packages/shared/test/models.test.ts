import assert from "node:assert/strict";
import { test } from "node:test";
import {
  artifactImagePath, artifactRequestsPath, baselineKey, baselineObjectPath, captureConfigPath, captureOutDir, DEPLOY_LOCK_PATH, resultId,
  CONFIG_ACTIVE_PATH, configGenerationPath, pageKey, type PageRef,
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
