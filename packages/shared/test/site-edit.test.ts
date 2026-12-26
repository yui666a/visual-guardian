import assert from "node:assert/strict";
import { test } from "node:test";
import { Result } from "@praha/byethrow";
import { parseSite } from "../src/config.ts";
import {
  addSite, withoutUserinfo, formOf, freeSlots, privateHosts, recordStraySecrets, removeSite, replaceSite, restoreSources, setSiteState, siteIdFromUrl, SOURCE_MAX_BYTES, sourceHash, sourceOf,
  type EditResult, type SiteForm,
} from "../src/site-edit.ts";
import { buildGeneration, type Generation, type Retired } from "../src/site-generation.ts";

const SLOTS = ["s01", "s02", "s03"];
const NOW = new Date("2026-02-01T00:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000).toISOString();
const prod = (id: string) => ({ prod: { baseUrl: `https://${id}.example.com` } });
const source = (id: string, slot: string, over: Readonly<Record<string, unknown>> = {}) => ({ id, slot, name: id, kind: "wordpress", dataClass: "public", environments: prod(id), ...over });
const role = (slot: string) => ({
  id: "admin", label: "管理者", secret: `vg-${slot}-{env}-admin`,
  login: { url: "/login", username: "#u", password: "#p", submit: "#s", success: "#ok" },
});
const app = (id: string, slot: string, over: Readonly<Record<string, unknown>> = {}) => source(id, slot, {
  kind: "app",
  environments: { stg: { baseUrl: `https://stg.${id}.example.com`, versionUrl: "/version", basicAuthSecret: `vg-${slot}-stg-basic` }, prod: { baseUrl: `https://${id}.example.com`, basicAuthSecret: `vg-${slot}-prod-basic`, versionUrl: "/v" } },
  pages: { include: ["/"] }, ignore: [{ selector: ".ad" }], roles: [role(slot)], ...over,
});
const generation = (sources: readonly unknown[], over: Partial<Pick<Generation, "retired" | "activated">> = {}): Generation =>
  Result.unwrap(buildGeneration({ sources, mattermostUsers: {}, retired: [], activated: {}, slots: SLOTS, ...over }));
const apply = (g: Generation, e: EditResult): Generation => Result.unwrap(buildGeneration({ ...e, mattermostUsers: g.mattermostUsers, slots: SLOTS }));
const gone = (slot: string, over: Partial<Retired> = {}): Retired => ({ siteId: "old", slot, reason: "removed", removedAt: daysAgo(30), cleanupRequired: false, ...over });
const free = (g: Pick<Generation, "sites" | "retired">, staticEgressSlots: readonly string[] = []) => freeSlots({ slots: SLOTS, staticEgressSlots, generation: g, now: NOW });

// ---- 空き枠 ----

test("使っていない枠を、番号の順に返す", () => assert.deepEqual(free(generation([source("corp", "s02")])), ["s01", "s03"]));
test("固定の IP の枠は、サイトが離れて 9 日たっていても、自動で割り当てない", () => assert.deepEqual(free(generation([], { retired: [gone("s01")] }), ["s01"]), ["s02", "s03"]));
test("外して 9 日たたない枠を割り当てない", () => {
  assert.deepEqual(free(generation([], { retired: [gone("s01", { removedAt: daysAgo(8.9) }), gone("s02", { removedAt: daysAgo(9) })] })), ["s02", "s03"]);
});
test("片付けが要って済んでいない枠を割り当てない", () => {
  const retired = [gone("s01", { cleanupRequired: true }), gone("s02", { cleanupRequired: true, cleanedAt: daysAgo(1), cleanedBy: "dev@example.com" })];
  assert.deepEqual(free(generation([], { retired })), ["s02", "s03"]);
});
test("空きが無ければ空の一覧", () => assert.deepEqual(free(generation([source("a", "s01"), source("b", "s02"), source("c", "s03")])), []));

// ---- 足す・直す・外す・状態 ----

test("足すと、ほかのサイトを変えずに載る", () => {
  const g = generation([source("corp", "s01")]);
  assert.deepEqual(apply(g, addSite(g, source("shop", "s02"))).sites.map((s) => s.id), ["corp", "shop"]);
});

test("見守りを始めると日時が残り、外すと消える", () => {
  const g = generation([source("corp", "s01", { state: "onboarding" })]);
  const started = apply(g, Result.unwrap(setSiteState(g, "corp", "active", NOW)));
  assert.deepEqual([started.sites[0]?.state, started.activated], ["active", { corp: NOW.toISOString() }]);
  const removed = apply(started, removeSite(started, "corp", NOW));
  assert.deepEqual([removed.sites, removed.activated], [[], {}]);
  assert.deepEqual(removed.retired, [{ siteId: "corp", slot: "s01", reason: "removed", removedAt: NOW.toISOString(), cleanupRequired: false }]);
});

test("見守り中のサイトでもう一度始めても、始めた日時は変わらない", () => {
  const g = generation([source("corp", "s01")], { activated: { corp: daysAgo(5) } });
  assert.deepEqual(Result.unwrap(setSiteState(g, "corp", "active", NOW)).activated, { corp: daysAgo(5) });
});

test("onboarding からは止められず、見守り中なら止められる", () => {
  const g = generation([source("corp", "s01", { state: "onboarding" }), source("shop", "s02")]);
  assert.deepEqual(setSiteState(g, "corp", "paused", NOW), Result.fail("onboarding_cannot_pause"));
  assert.equal(apply(g, Result.unwrap(setSiteState(g, "shop", "paused", NOW))).sites[1]?.state, "paused");
});

test("本番の無い見守り中のサイトに本番を足すと、準備中に戻る", () => {
  const stgOnly = { stg: { baseUrl: "https://stg.example.com" } };
  const g = generation([source("corp", "s01", { environments: stgOnly })]);
  const added = apply(g, replaceSite(g, "corp", source("corp", "s01", { environments: { ...stgOnly, ...prod("corp") } }), NOW));
  assert.equal(added.sites[0]?.state, "onboarding");
  assert.equal(apply(g, replaceSite(g, "corp", source("corp", "s01", { environments: stgOnly, name: "別の名前" }), NOW)).sites[0]?.state, "active");
});

test("ロールのあったサイトを外すと、片付けが要る", () => {
  const g = generation([app("corp", "s01")]);
  assert.equal(removeSite(g, "corp", NOW).retired[0]?.cleanupRequired, true);
});

test("本番の Basic 認証だけのサイトを外しても、片付けは要らない", () => {
  const g = generation([{ ...source("a", "s01"), environments: { prod: { baseUrl: "https://a.example.com", basicAuthSecret: "vg-s01-prod-basic" } } }]);
  assert.equal(removeSite(g, "a", NOW).retired[0]?.cleanupRequired, false);
});
test("先にロールと STG の Basic 認証を消して保存し、後で外しても、片付けるまで枠は空きにならない", () => {
  const g = generation([app("corp", "s01")]);
  const dropped = apply(g, replaceSite(g, "corp", source("corp", "s01"), NOW));
  assert.deepEqual(dropped.retired.map((r) => [r.slot, r.reason, r.cleanupRequired]), [["s01", "secrets_dropped", true]]);
  const removed = apply(dropped, removeSite(dropped, "corp", NOW));
  const later = new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000);
  assert.deepEqual(freeSlots({ slots: SLOTS, staticEgressSlots: [], generation: removed, now: later }), ["s02", "s03"]);
});

test("シークレットを減らさない保存では、片付けを記録しない", () => {
  const g = generation([app("corp", "s01")]);
  assert.deepEqual(replaceSite(g, "corp", app("corp", "s01", { name: "別の名前" }), NOW).retired, []);
});

// ---- 片付けの確認 ----

test("離れた枠にシークレットが残っていれば片付けが要るとし、無ければ片付け済みにする", () => {
  const cleaned = { cleanedAt: daysAgo(3), cleanedBy: "x@example.com" };
  const g = generation([], { retired: [gone("s01"), gone("s02", { cleanupRequired: true }), gone("s03", { cleanupRequired: true, ...cleaned })] });
  const by = "dev@example.com";
  assert.deepEqual(recordStraySecrets(g, new Set(["s01", "s03"]), NOW, by), [
    gone("s01", { cleanupRequired: true }), gone("s02", { cleanupRequired: true, cleanedAt: NOW.toISOString(), cleanedBy: by }), gone("s03", { cleanupRequired: true }),
  ]);
});

test("使用中の枠の記録には触らず、2 回続けて当てても変わらない", () => {
  const using = gone("s01", { siteId: "corp", reason: "secrets_dropped", cleanupRequired: true });
  const g = generation([source("corp", "s01")], { retired: [using, gone("s02", { cleanupRequired: true })] });
  const once = recordStraySecrets(g, new Set(), NOW, "dev@example.com");
  assert.deepEqual(once[0], using);
  assert.deepEqual(recordStraySecrets({ ...g, retired: once }, new Set(), new Date(NOW.getTime() + 1000), "other@example.com"), once);
});

// ---- 前の世代に戻す ----

test("戻すと、state・外した記録・見守りを始めた日時は今のまま、ほかは前の世代の設定になる", () => {
  const now = generation([source("corp", "s01", { state: "paused", name: "誤った名前" })], { retired: [gone("s02")], activated: { corp: daysAgo(2) } });
  const back = Result.unwrap(restoreSources(now, { sources: [source("corp", "s01", { state: "onboarding", name: "前の名前" })] }, NOW));
  assert.deepEqual(back, { sources: [source("corp", "s01", { state: "paused", name: "前の名前" })], retired: [gone("s02")], activated: { corp: daysAgo(2) } });
});

test("サイトの一覧・枠・本番の URL・Basic 認証の要否のどれかが違えば、戻さない", () => {
  const now = generation([source("corp", "s01")]);
  const basic = { prod: { baseUrl: "https://corp.example.com", basicAuthSecret: "vg-s01-prod-basic" } };
  const cases: readonly (readonly [readonly unknown[], string])[] = [
    [[], "sites_differ"], [[source("corp", "s01"), source("shop", "s02")], "sites_differ"], [[source("corp", "s02")], "slot_differs"],
    [[source("corp", "s01", { environments: prod("other") })], "url_differs"], [[source("corp", "s01", { environments: basic })], "basic_auth_differs"],
  ];
  for (const [old, kind] of cases) {
    const r = restoreSources(now, { sources: old }, NOW);
    assert.ok(Result.isFailure(r) && r.error.kind === kind, kind);
  }
});

test("本番の URL は、書き方が違うだけなら同じとみなして戻す", () => {
  const now = generation([source("corp", "s01")]);
  assert.ok(Result.isSuccess(restoreSources(now, { sources: [source("corp", "s01", { environments: { prod: { baseUrl: "https://CORP.example.com/" } } })] }, NOW)));
});

test("戻すとロールが減るなら、片付けを記録する", () => {
  const now = generation([source("corp", "s01", { roles: [role("s01")] })]);
  assert.deepEqual(Result.unwrap(restoreSources(now, { sources: [source("corp", "s01")] }, NOW)).retired.map((r) => r.reason), ["secrets_dropped"]);
});

// ---- フォーム ----

const fixedOf = (g: Generation) => {
  const s = g.sites[0];
  assert.ok(s !== undefined);
  return { id: s.id, dataClass: s.dataClass, state: s.state, slot: s.slot };
};

test("開いてそのまま送ると、sources は変わらない", () => {
  for (const s of [
    app("corp", "s01"), source("corp", "s01"), source("corp", "s01", { viewports: ["mobile", "desktop"] }), source("corp", "s01", { state: "paused" }),
    source("corp", "s01", { environments: { stg: { baseUrl: "https://stg.example.com" } } }), source("corp", "s01", { ignore: [{ selector: "yes: #a", mode: "remove" }], pages: { include: ["/a?b=1"], maxPages: 5 } }),
    source("corp", "s01", { ignore: [{ selector: "//button[@type='submit']" }, { selector: "//*[@id=\"x\"]/@href" }, { selector: "//a[contains(@href,'http://')][@rel]" }, { selector: 'a[href="https://x.example"]:not([data-mail="a@b.example"])' }] }),
  ]) {
    const g = generation([s]);
    assert.deepEqual(Result.unwrap(sourceOf(formOf(s), fixedOf(g), s)), s);
  }
});

const blank: SiteForm = { name: "新しいサイト", url: "https://new.example.com", basicAuth: false, viewports: ["desktop", "mobile"], details: "" };
const fixed = { id: "new", dataClass: "public", state: "onboarding", slot: "s01" } as const;

test("足すときは、空の詳細で WordPress のサイトになり、Basic 認証は枠のシークレットを指す", () => {
  const made = Result.unwrap(sourceOf({ ...blank, basicAuth: true }, fixed, undefined));
  const site = Result.unwrap(parseSite(made));
  assert.deepEqual([site.kind, site.state, site.environments.prod?.basicAuthSecret, site.pages.sitemap], ["wordpress", "onboarding", "vg-s01-prod-basic", "auto"]);
});

test("画面の幅を変えると、変えた値になる", () => {
  const s = source("corp", "s01");
  assert.deepEqual(Result.unwrap(sourceOf({ ...formOf(s), viewports: ["desktop"] }, fixedOf(generation([s])), s)), { ...s, viewports: ["desktop"] });
});

test("上の欄の項目と画面が決める項目を詳細に書くと断る", () => {
  for (const [details, path] of [
    ["state: active", "state"], ["slot: s02", "slot"], ["id: x", "id"], ["name: x", "name"], ["dataClass: public", "dataClass"], ["viewports: [desktop]", "viewports"],
    ["environments: { prod: { baseUrl: https://a.example.com } }", "environments.prod.baseUrl"], ["environments: { prod: { basicAuthSecret: x } }", "environments.prod.basicAuthSecret"],
  ] as const) {
    assert.deepEqual(sourceOf({ ...blank, details }, fixed, undefined), Result.fail({ kind: "field_in_details", path }));
  }
});

test("詳細の壊れた YAML と、一覧や文字だけの YAML を断る", () => {
  for (const [details, kind] of [["a: [", "broken_yaml"], ["- *x", "broken_yaml"], ["- a", "not_a_mapping"], ["文字", "not_a_mapping"]] as const) {
    const r = sourceOf({ ...blank, details }, fixed, undefined);
    assert.ok(Result.isFailure(r) && r.error.kind === kind, details);
  }
});

test("詳細の環境の形が違うときは、書いた内容を捨てずに、スキーマの検査に落とす", () => {
  for (const details of ["environments: { prod: [https://api.example.com] }", "environments: { prod: 文字 }", "environments: [prod]"]) {
    const made = Result.unwrap(sourceOf({ ...blank, details }, fixed, undefined));
    assert.ok(Result.isFailure(parseSite(made)), details);
  }
  assert.ok(Result.isSuccess(parseSite(Result.unwrap(sourceOf({ ...blank, details: "environments:\n  prod:\n" }, fixed, undefined)))), "中身を消しただけの欄");
});

test("大きすぎる詳細は、解析せずに断る", () => {
  const many = Array.from({ length: 200_000 }, (_, i) => `a${i}: 1`).join("\n");
  const started = Date.now();
  assert.deepEqual(sourceOf({ ...formOf(source("corp", "s01")), details: many }, fixed, undefined), Result.fail({ kind: "too_large" }));
  assert.ok(Date.now() - started < 1_000);
});
test("詰めて書いて上限の近くまで大きくした設定も、開いてそのまま送れる", () => {
  const include = Array.from({ length: 6_000 }, (_, i) => `/${i}`);
  const s = Result.unwrap(sourceOf({ ...blank, details: JSON.stringify({ pages: { include } }) }, fixed, undefined));
  assert.ok(Buffer.byteLength(JSON.stringify(s)) < SOURCE_MAX_BYTES && Buffer.byteLength(formOf(s).details) > SOURCE_MAX_BYTES);
  assert.ok(Result.isSuccess(sourceOf(formOf(s), fixed, s)));
});
test("URL の欄に @ があれば断り、スキームの後から最後の @ までを消す", () => {
  for (const [url, shown] of [
    ["https://user:SECRET@new.example.com", "https://new.example.com"],
    ["https://user:SECRET/ss@new.example.com", "https://new.example.com"],
    ["https://user:123/SECRET@new.example.com", "https://new.example.com"],
    ["https://user:SECRET?a#b@c@new.example.com", "https://new.example.com"],
    ["https:/user:SECRET@new.example.com", "https:/new.example.com"],
    ["user:SECRET@new.example.com", "new.example.com"],
    ["https://www.example.com/@shop", "https://shop"],
  ] as const) {
    assert.deepEqual(sourceOf({ ...blank, url }, fixed, undefined), Result.fail({ kind: "credentials_in_url", path: "url" }), url);
    assert.equal(withoutUserinfo(url), shown);
  }
  for (const url of ["https://www.example.com", "", "example.com"]) assert.equal(withoutUserinfo(url), url);
  const long = `https:${"/".repeat(200_000)}`;
  const started = Date.now();
  assert.equal(withoutUserinfo(long), long);
  assert.equal(withoutUserinfo(`${long}user:SECRET@new.example.com`), `${long}new.example.com`);
  assert.ok(Date.now() - started < 1_000, "長い URL で、画面のほかの要求まで止めない");
});
test("ユーザー名やパスワードを含む URL を断り、誤りに値を入れない", () => {
  for (const [form, path] of [
    [{ ...blank, details: "pages: { include: ['https://user:hunter2@new.example.com/'] }" }, "pages.include.0"],
    [{ ...blank, details: "pages: { sitemap: '//user:hunter2@new.example.com/s.xml' }" }, "pages.sitemap"],
    [{ ...blank, details: `pages: { include: ["https://user:hun'ter[2@new.example.com/"] }` }, "pages.include.0"],
    [{ ...blank, url: "https://user:hunter2@new.example.com" }, "url"],
    [{ ...blank, details: "pages: { include: ['https://user:hunter2 x@new.example.com/'] }" }, "pages.include.0"],
  ] as const) {
    assert.deepEqual(sourceOf(form, fixed, undefined), Result.fail({ kind: "credentials_in_url", path }));
  }
  assert.ok(Result.isSuccess(sourceOf({ ...blank, details: "pages: { include: ['/a@b', 'https://new.example.com/@user'] }" }, fixed, undefined)));
});

test("ハッシュは、キーの順に左右されず、中身が違えば変わる", () => {
  const { name, ...rest } = source("corp", "s01");
  assert.equal(sourceHash({ ...rest, name }), sourceHash(source("corp", "s01")));
  assert.notEqual(sourceHash(source("corp", "s01")), sourceHash(source("corp", "s01", { name: "x" })));
});

// ---- 公開でない宛先 ----

test("IP アドレス・localhost・内部の名前を見つけ、公開の名前は見つけない", () => {
  const at = (baseUrl: string) => privateHosts(Result.unwrap(parseSite(source("corp", "s01", { environments: { prod: { baseUrl } } }))));
  for (const url of ["http://169.254.169.254", "http://0x7f.1", "http://2130706433", "http://[::1]", "http://localhost:8080", "http://a.localhost", "http://metadata.google.internal", "http://metadata.google.internal.", "http://nas.local", "http://intranet",
    "http://localhost..", "http://localhost...", "http://a.localhost..", "http://metadata.google.internal..", "http://metadata.google.internal...", "http://127.0.0.1..", "https://example.com..", "https://a..example.com", "http://.intranet",
    "http://nas.lan", "http://nas.home.arpa", "http://wiki.corp", "http://wiki.corp."]) {
    assert.equal(at(url).length, 1, url);
  }
  for (const url of ["https://example.com", "https://1.example.com", "https://internal.example.com", "https://example.com.", "https://corp.example.com", "https://examplecorp.com", "https://xn--eckwd4c7c.example.jp"]) assert.deepEqual(at(url), [], url);
  const api = source("corp", "s01", { environments: { prod: { baseUrl: "https://example.com", apiOrigins: ["https://10.0.0.1", { origin: "https://api.internal" }, "https://api.example.com"] } } });
  assert.deepEqual(privateHosts(Result.unwrap(parseSite(api))), ["10.0.0.1", "api.internal"]);
});

// ---- サイト id ----

test("www. と公開サフィックスと記号を除き、20 文字に切る", () => {
  for (const [url, id] of [
    ["https://www.example-shop.co.jp/", "exampleshop"], ["https://example.com", "example"], ["https://example.co.jp./", "example"], ["https://shop.example.com", "shopexample"], ["https://a-very-long-name-of-a-company.example.jp", "averylongnameofacomp"],
  ] as const) assert.equal(siteIdFromUrl(url, new Set()), id);
});

test("使われている id には数字を足し、20 文字を超えない", () => {
  assert.equal(siteIdFromUrl("https://example.com", new Set(["example"])), "example2");
  assert.equal(siteIdFromUrl("https://example.com", new Set(["example", "example2"])), "example3");
  assert.equal(siteIdFromUrl("https://a-very-long-name-of-a-company.example.jp", new Set(["averylongnameofacomp"])), "averylongnameofacom2");
  assert.equal(siteIdFromUrl("https://all.com", new Set()), "all2");
});

test("日本語のドメインでも英小文字と数字だけになり、作れなければ undefined", () => {
  assert.match(siteIdFromUrl("https://日本語.jp", new Set()) ?? "", /^[a-z0-9]{1,20}$/);
  for (const url of ["", "例", "https://-.com"]) assert.equal(siteIdFromUrl(url, new Set()), undefined, url);
});
