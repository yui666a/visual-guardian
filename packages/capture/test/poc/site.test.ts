import assert from "node:assert/strict";
import { test } from "node:test";
import { Result } from "@praha/byethrow";
import { parseSite, type SiteInput } from "@vg/shared/config";
import { noProdText, pocSite } from "../../src/poc/site.ts";

const site = Result.unwrap(parseSite({
  id: "biz", slot: "s01", name: "業務システム", kind: "app", dataClass: "confidential",
  environments: { stg: { baseUrl: "https://stg.example.co.jp", versionUrl: "/version.txt" }, prod: { baseUrl: "https://www.example.co.jp" } },
  pages: { include: ["/"] },
} as const satisfies SiteInput));

test("POC は本番の baseUrl を撮り、環境の一覧は渡さない", () => {
  const s = Result.unwrap(pocSite(site));
  assert.equal(s.baseUrl, "https://www.example.co.jp");
  assert.ok(!("environments" in s));
  assert.deepEqual(s.pages, site.pages);
});

test("本番の無いサイトは、撮らずに理由を返す", () => {
  const r = pocSite({ ...site, environments: { stg: site.environments.stg } });
  assert.ok(Result.isFailure(r));
  assert.equal(noProdText(r.error), "biz の設定に environments.prod がありません。POC は本番だけを撮ります");
});
