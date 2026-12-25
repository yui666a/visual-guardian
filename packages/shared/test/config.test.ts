import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Result } from "@praha/byethrow";
import { assignSlot, configHash, credentialUseHash, loadSite, loadSiteById, parseSite, secretName, siteErrorText, type LoadSiteByIdError, type SiteConfig, type SiteInput } from "../src/config.ts";

const BASE = "https://www.example.co.jp";
const minimal = { id: "corphp", slot: "s01", name: "会社 HP", kind: "wordpress", dataClass: "public", environments: { prod: { baseUrl: BASE } } } as const satisfies SiteInput;
const STG = "https://stg.biz.example.co.jp";
const app = {
  id: "biz", slot: "s02", name: "業務システム", kind: "app", dataClass: "confidential",
  environments: { stg: { baseUrl: STG, versionUrl: "/version.txt" }, prod: { baseUrl: "https://biz.example.co.jp" } },
  pages: { include: ["/dashboard"] },
} as const satisfies SiteInput;
type Env = NonNullable<SiteInput["environments"]["prod"]>;
const withProd = (e: Partial<Env>) => ({ ...minimal, environments: { prod: { baseUrl: BASE, ...e } } }) as const satisfies SiteInput;
const withStg = (e: Partial<Env>) => ({ ...app, environments: { ...app.environments, stg: { ...app.environments.stg, ...e } } }) as const satisfies SiteInput;
const role = { id: "admin", label: "管理者", secret: "vg-s02-{env}-admin", login: { url: "/login", username: "#email", password: "#password", submit: "button", success: "nav" } } as const;
type Role = NonNullable<SiteInput["roles"]>[number];
const withRole = (r: Partial<Omit<Role, "login">> & { login?: Partial<Role["login"]> }) => ({ ...app, roles: [{ ...role, ...r, login: { ...role.login, ...r.login } }] }) as const satisfies SiteInput;

const parsed = (input: SiteInput) => Result.unwrap(parseSite(input));
const accepts = (input: SiteInput) => assert.ok(Result.isSuccess(parseSite(input)), JSON.stringify(input));
/** 失敗したことだけを見ないのは、別の規則で弾かれても通ってしまうため。弾いた項目（か、その下）の場所まで確かめる。 */
const rejectsAt = (input: unknown, path: string) => {
  const r = parseSite(input);
  assert.ok(Result.isFailure(r), JSON.stringify(input));
  assert.equal(r.error.kind, "invalid_site");
  const paths = r.error.issues.map((i) => i.path.join("."));
  assert.ok(paths.some((p) => p === path || p.startsWith(`${path}.`)), `${path} が ${JSON.stringify(paths)} にない`);
};
const failsWith = async (loaded: Result.ResultAsync<SiteConfig, LoadSiteByIdError>, kind: LoadSiteByIdError["kind"], text: RegExp, label?: string) => {
  const r = await loaded;
  assert.ok(Result.isFailure(r), label);
  assert.equal(r.error.kind, kind, label);
  assert.match(siteErrorText(r.error), text, label);
};

const specExample = {
  id: "biz", slot: "s02", name: "業務システム", kind: "app", dataClass: "confidential",
  environments: {
    stg: {
      baseUrl: STG, basicAuthSecret: "vg-s02-stg-basic", versionUrl: "/version.txt", versionHeader: "X-App-Version",
      apiOrigins: [{ origin: "https://api.stg.biz.example.co.jp", versionHeader: "X-Api-Version" }],
      expectedErrors: [{ origin: "https://api.stg.biz.example.co.jp", method: "GET", path: "/api/notifications", status: 404 }],
    },
    prod: { baseUrl: "https://biz.example.co.jp" },
  },
  pages: { include: ["/dashboard", "/customers", "/orders"], maxPages: 100 },
  viewports: ["desktop", "mobile"],
  ignore: [{ selector: ".last-login-at" }, { selector: ".news-list", mode: "remove" }],
  allowPost: [{ path: "/graphql", graphql: { operations: ["SearchCustomers", "ListOrders"] } }, { path: "/api/search", form: { field: "action", values: ["search"] } }],
  block: { hosts: ["stats.example.co.jp"], paths: ["/wp-json/analytics/"] },
  keepAllImages: false, notify: true, fixedClock: true,
  roles: [{ id: "admin", label: "管理者", secret: "vg-s02-{env}-admin", login: { url: "/login", postUrl: "/session", username: "#email", password: "#password", submit: "button[type=submit]", success: "nav .user-menu" } }],
  threshold: { minRegionPx: 400, maxHeightPx: { desktop: 27000, mobile: 60000, tablet: 48000 } },
} as const satisfies SiteInput;

test("§4.1 の例の設定が通る", () => {
  accepts(specExample);
});

test("省略した項目に既定値を補い、wordpress のサイトマップの既定は auto", () => {
  const s = parsed(minimal);
  assert.deepEqual(s.pages, { sitemap: "auto", include: [], exclude: [], maxPages: 100 });
  assert.deepEqual(s.viewports, ["desktop", "mobile"]);
  assert.deepEqual(s.ignore, []);
  assert.deepEqual(s.allowPost, []);
  assert.deepEqual(s.block, { hosts: [], paths: [] });
  assert.deepEqual(s.roles, []);
  assert.deepEqual([s.keepAllImages, s.notify, s.fixedClock], [false, true, true]);
  assert.deepEqual(s.environments.prod, { baseUrl: BASE, apiOrigins: [], expectedErrors: [] });
  assert.deepEqual(s.threshold, {
    pixelThreshold: 0.1, shiftTolerancePx: 1, dilatePx: 8, minRegionPx: 400,
    maxHeightPx: { desktop: 27000, mobile: 60000, tablet: 48000 },
  });
});

test("既定値を補った後の設定をもう一度通すと、同じ値になる", () => {
  const rich = { ...minimal, threshold: { maxHeightPx: 20000 }, environments: { prod: { baseUrl: BASE, apiOrigins: ["https://api.example.co.jp", { origin: "https://api2.example.co.jp" }] } } } as const satisfies SiteInput;
  for (const input of [minimal, app, withRole({}), specExample, rich] as const) assert.deepEqual(parsed(parsed(input)), parsed(input));
});

test("シークレット名は、サイト id ではなく枠の名前で始め、本番の Basic 認証は vg-<枠>-prod-basic に限る", () => {
  accepts(withProd({ basicAuthSecret: "vg-s01-prod-basic" }));
  for (const name of ["vg-corphp-prod-basic", "vg-s01-prod-auth"]) rejectsAt(withProd({ basicAuthSecret: name }), "environments.prod.basicAuthSecret");
});

test("枠の名前は s と 2 桁の数で、省けない", () => {
  for (const slot of ["s1", "s001", "S01", "slot1", undefined]) rejectsAt({ ...minimal, slot }, "slot");
});

test("state は onboarding・active・paused のどれかで、書かなければ active", () => {
  assert.equal(parsed(minimal).state, "active");
  for (const state of ["onboarding", "active", "paused"] as const) assert.equal(parsed({ ...minimal, state }).state, state);
  rejectsAt({ ...minimal, state: "stopped" }, "state");
});

test("止めた・枠を移しただけでは configHash は変わらず、撮り方を変えれば変わる", () => {
  assert.equal(configHash(parsed(minimal)), configHash(parsed({ ...minimal, slot: "s02", state: "paused" })));
  assert.notEqual(configHash(parsed(minimal)), configHash(parsed({ ...minimal, viewports: ["desktop"] })));
});

test("slot の無い設定に枠を割り当てると、シークレット名の接頭辞が枠に替わり、撮るサイトマップは変わらない", () => {
  const { slot: _, ...noSlot } = minimal;
  const wp = { ...noSlot, environments: { prod: { baseUrl: BASE, basicAuthSecret: "vg-corphp-prod-basic" } } };
  const site = Result.unwrap(parseSite(assignSlot(wp, "s07")));
  assert.deepEqual([site.slot, site.state, site.environments.prod?.basicAuthSecret, site.pages.sitemap], ["s07", "active", "vg-s07-prod-basic", "/wp-sitemap.xml"]);
  const { slot: _s, ...noSlotApp } = app;
  const biz = Result.unwrap(parseSite(assignSlot({ ...noSlotApp, roles: [{ ...role, secret: "vg-biz-{env}-admin" }] }, "s08")));
  assert.deepEqual([biz.roles[0]?.secret, biz.pages.sitemap], ["vg-s08-{env}-admin", undefined]);
});

test("枠の割り当ては、本番の Basic 認証だけを、枠に決まった名前にする", () => {
  const { slot: _, ...noSlot } = app;
  const environments = { stg: { ...app.environments.stg, basicAuthSecret: "vg-biz-stg-auth" }, prod: { ...app.environments.prod, basicAuthSecret: "vg-biz-prod-auth" } };
  const s = Result.unwrap(parseSite(assignSlot({ ...noSlot, environments }, "s07")));
  assert.deepEqual([s.environments.stg?.basicAuthSecret, s.environments.prod?.basicAuthSecret], ["vg-s07-stg-auth", "vg-s07-prod-basic"]);
});

test("slot のある設定と、オブジェクトでない値には、割り当ては何もしない", () => {
  for (const v of [minimal, null, "x", ["a"]]) assert.equal(assignSlot(v, "s07"), v);
});

test("slot の無い YAML も読める", async (t) => {
  const { slot: _, ...noSlot } = minimal;
  assert.equal(Result.unwrap(await loadSite(await siteFile(t, JSON.stringify({ ...noSlot, id: "corp2" })))).id, "corp2");
});

test("slot の無い YAML のシークレット名は vg-<サイト id>- で始める。枠の名前で書くと、割り当てと食い違うので拒む", async (t) => {
  const { slot: _, ...noSlot } = minimal;
  const at = async (name: string) => loadSite(await siteFile(t, JSON.stringify({ ...noSlot, id: "corp2", environments: { stg: { baseUrl: "https://stg.example.co.jp", basicAuthSecret: name } } })));
  assert.ok(Result.isSuccess(await at("vg-corp2-stg-basic")));
  for (const name of ["vg-s01-stg-basic", "vg-s03-stg-basic"]) {
    const loaded = await at(name);
    assert.ok(Result.isFailure(loaded), name);
    assert.match(siteErrorText(loaded.error), /vg-corp2-stg- で始めてください/);
  }
});

const biz = withRole({});
const useOf = (o: Partial<SiteInput>, env: "stg" | "prod" = "stg") => credentialUseHash(parsed({ ...biz, ...o }), env);

test("パスワードの使い道のハッシュは、撮り方・撮る範囲・送り先のどれを変えても変わる", () => {
  const stg = (e: Partial<Env>) => ({ environments: { ...biz.environments, stg: { ...biz.environments.stg, ...e } } });
  const login = (l: Partial<Role["login"]>) => ({ roles: [{ ...role, login: { ...role.login, ...l } }] });
  const changes: Record<string, Partial<SiteInput>> = {
    id: { id: "biz2" },
    dataClass: { dataClass: "public" },
    "slot とシークレットの枠": { slot: "s03", roles: [{ ...role, secret: "vg-s03-{env}-admin" }] },
    baseUrl: stg({ baseUrl: "https://stg2.biz.example.co.jp" }),
    basicAuthSecret: stg({ basicAuthSecret: "vg-s02-stg-basic" }),
    versionUrl: stg({ versionUrl: "/v2.txt" }),
    versionHeader: stg({ versionHeader: "X-V" }),
    apiOrigins: stg({ apiOrigins: ["https://api.example.com"] }),
    include: { pages: { include: ["/dashboard", "/orders"] } },
    exclude: { pages: { include: ["/dashboard"], exclude: ["/x"] } },
    maxPages: { pages: { include: ["/dashboard"], maxPages: 5 } },
    viewports: { viewports: ["desktop"] },
    ignore: { ignore: [{ selector: ".x" }] },
    allowPost: { allowPost: [{ path: "/api", form: { field: "a", values: ["b"] } }] },
    block: { block: { hosts: ["stats.example.com"] } },
    fixedClock: { fixedClock: false },
    maxHeightPx: { threshold: { maxHeightPx: 1000 } },
    "ロールの id": { roles: [{ ...role, id: "admin2" }] },
    "ロールの secret": { roles: [{ ...role, secret: "vg-s02-{env}-other" }] },
    "ロールを足す": { roles: [role, { ...role, id: "member", secret: "vg-s02-{env}-member" }] },
    "login.url": login({ url: "/login2" }),
    "login.postUrl": login({ postUrl: "/session" }),
    "login.username": login({ username: "#u" }),
    "login.password": login({ password: "#p" }),
    "login.submit": login({ submit: "#s" }),
    "login.success": login({ success: "#ok" }),
  };
  const hashes = Object.entries(changes).map(([what, o]) => [what, useOf(o)] as const);
  for (const [what, hash] of hashes) assert.notEqual(hash, useOf({}), what);
  assert.equal(new Set(hashes.map(([, h]) => h)).size, hashes.length, "変え方ごとに違う");
  assert.notEqual(useOf({}, "prod"), useOf({}, "stg"), "環境が違えば違う");
  const wp = (o: Partial<SiteInput>) => credentialUseHash(parsed({ ...minimal, ...o }), "prod");
  assert.notEqual(wp({ pages: { sitemap: "/a.xml" } }), wp({ pages: { sitemap: "/b.xml" } }), "sitemap");
  assert.notEqual(credentialUseHash({ ...parsed(minimal), kind: "app" }, "prod"), credentialUseHash(parsed(minimal), "prod"), "kind");
});

test("パスワードの使い道のハッシュは、表示の名前・状態・通知・比べ方・残し方と、もう片方の環境を変えても変わらない", () => {
  const unchanged: Record<string, Partial<SiteInput>> = {
    name: { name: "別の名前" },
    label: { roles: [{ ...role, label: "別の名前" }] },
    state: { state: "paused" },
    notify: { notify: false },
    "比べ方": { threshold: { pixelThreshold: 0.5, shiftTolerancePx: 3, dilatePx: 1, minRegionPx: 9 } },
    expectedErrors: { environments: { ...biz.environments, stg: { ...biz.environments.stg, expectedErrors: [{ path: "/x", status: 404 }] } } },
    "本番の環境": { environments: { ...biz.environments, prod: { baseUrl: "https://biz2.example.co.jp" } } },
  };
  for (const [what, o] of Object.entries(unchanged)) assert.equal(useOf(o), useOf({}), what);
  assert.equal(useOf({ dataClass: "public", keepAllImages: true }), useOf({ dataClass: "public" }), "keepAllImages");
});

test("パスワードの使い道のハッシュは、サイトに無い環境では作らない", () => {
  assert.throws(() => credentialUseHash(parsed(minimal), "stg"), /stg の環境がありません/);
});

// 値が変わったら、動いている環境の vg-pin が全て合わなくなる。この値を直す PR には、runbook の「使い道を確かめて vg-pin を書く」の書き直しが要ることを書く
test("パスワードの使い道のハッシュは、同じ設定なら版をまたいで同じ値になる", () => {
  assert.equal(useOf({}), "643d1ba5bd90ee07667d1588a68fd0402368ba089f201f100023340cea1f3718");
  // 省いた項目の既定値（sitemap の auto と ignore の mode など）が変わっても気づけるようにする
  const wp = { ...minimal, ignore: [{ selector: ".x" }], roles: [{ ...role, secret: "vg-s01-{env}-member" }] } as const satisfies SiteInput;
  assert.equal(credentialUseHash(parsed(wp), "prod"), "48354a1ba1908e3a8a2ee50fc5a1a1d68b5da92341ac0ce884747b56ab4344eb");
});

test("シークレット名の用途が同じなら、枠が違っても configHash は変わらず、用途が違えば変わる", () => {
  const { slot: _, ...noSlot } = withRole({ secret: "vg-biz-{env}-admin" });
  const at = (slot: string, use: string) => {
    const environments = { ...app.environments, stg: { ...app.environments.stg, basicAuthSecret: `vg-biz-stg-${use}` } };
    return configHash(Result.unwrap(parseSite(assignSlot({ ...noSlot, environments }, slot))));
  };
  assert.equal(at("s02", "basic"), at("s03", "basic"));
  assert.notEqual(at("s02", "basic"), at("s02", "other"));
});

test("枠の割り当ては、書いてある sitemap と、サイト id で始まらないシークレット名を変えない", () => {
  const { slot: _, ...noSlot } = minimal;
  const source = { ...noSlot, environments: { prod: { baseUrl: BASE, basicAuthSecret: "vg-other-prod-basic" } }, pages: { sitemap: "/sitemap_index.xml" } };
  assert.deepEqual(assignSlot(source, "s07"), { ...source, slot: "s07", state: "active" });
});

test("sitemap の auto は、環境が 2 つあっても書ける", () => {
  accepts({ ...minimal, environments: { stg: { baseUrl: "https://stg.example.co.jp" }, prod: { baseUrl: BASE } }, pages: { sitemap: "auto" } });
});

test("name は空にできない", () => {
  rejectsAt({ ...minimal, name: "" }, "name");
});

test("kind と dataClass は必須で、決まった値だけ", () => {
  rejectsAt({ ...minimal, kind: "static" }, "kind");
  rejectsAt({ ...minimal, dataClass: "secret" }, "dataClass");
  const { kind: _k, ...noKind } = minimal;
  rejectsAt(noKind, "kind");
  const { dataClass: _d, ...noClass } = minimal;
  rejectsAt(noClass, "dataClass");
});

test("environments には stg か prod が 1 つは要る", () => {
  rejectsAt({ ...minimal, environments: {} }, "environments");
  rejectsAt({ ...minimal, environments: { dev: { baseUrl: BASE } } }, "environments");
});

test("未知のキーを弾く", () => {
  rejectsAt({ ...minimal, unknown: 1 }, "");
  rejectsAt({ ...minimal, pages: { typo: 1 } }, "pages");
  rejectsAt({ ...minimal, environments: { prod: { baseUrl: BASE, typo: 1 } } }, "environments.prod");
});

test("id は英小文字と数字だけで 20 文字まで、予約語の all は使えない", () => {
  rejectsAt({ ...minimal, id: "corp-hp" }, "id");
  rejectsAt({ ...minimal, id: "Corp" }, "id");
  rejectsAt({ ...minimal, id: "a".repeat(21) }, "id");
  rejectsAt({ ...minimal, id: "all" }, "id");
  assert.equal(parsed({ ...minimal, id: "a".repeat(20) }).id, "a".repeat(20));
});

test("baseUrl が URL として読めなくても例外を投げず、正しく書いた項目には origin の誤りを出さない", () => {
  const input = {
    ...app, environments: { stg: { baseUrl: "not a url", versionUrl: "/version.txt", expectedErrors: [{ origin: "https://api.example.co.jp", path: "/a", status: 404 }] } },
    roles: [role],
  } as const satisfies SiteInput;
  const r = parseSite(input);
  assert.ok(Result.isFailure(r));
  assert.deepEqual(r.error.issues.map((i) => i.path.join(".")), ["environments.stg.baseUrl"]);
  rejectsAt(withStg({ versionUrl: "http://[" }), "environments.stg.versionUrl");
});

test("baseUrl は http(s) の origin だけ", () => {
  for (const baseUrl of ["ftp://example.co.jp", "https://example.co.jp/sub/", "https://example.co.jp/?a=1", "not a url"]) rejectsAt(withProd({ baseUrl }), "environments.prod.baseUrl");
  assert.equal(parsed(withProd({ baseUrl: "http://localhost:8080/" })).environments.prod?.baseUrl, "http://localhost:8080/");
});

test("sitemap は全ての環境の baseUrl と同じ origin で、パスでも絶対 URL でも書ける", () => {
  accepts({ ...minimal, pages: { sitemap: `${BASE}/sitemap_index.xml` } });
  for (const sitemap of ["//evil.example/s.xml", "https://evil.example/s.xml", ""]) rejectsAt({ ...minimal, pages: { sitemap } }, "pages.sitemap");
  // 絶対 URL は、その origin の環境にしか合わない
  const both = { ...minimal, environments: { stg: { baseUrl: STG }, prod: { baseUrl: BASE } } } as const satisfies SiteInput;
  rejectsAt({ ...both, pages: { sitemap: `${STG}/s.xml` } }, "pages.sitemap");
  rejectsAt({ ...both, pages: { sitemap: `${BASE}/s.xml` } }, "pages.sitemap");
  accepts({ ...both, environments: { stg: both.environments.stg }, pages: { sitemap: `${STG}/s.xml` } });
});

test("maxPages は正の整数", () => {
  for (const maxPages of [0, 1.5]) rejectsAt({ ...minimal, pages: { maxPages } }, "pages.maxPages");
});

test("kind: app はサイトマップを使わず、include を必須にする", () => {
  rejectsAt({ ...app, pages: { sitemap: "/sitemap.xml", include: ["/"] } }, "pages.sitemap");
  rejectsAt({ ...app, pages: {} }, "pages.include");
  assert.equal(parsed(app).pages.sitemap, undefined);
});

test("kind: app の stg には versionUrl が要り、ほかの環境には要らない", () => {
  rejectsAt({ ...app, environments: { stg: { baseUrl: STG } } }, "environments.stg.versionUrl");
  accepts({ ...app, environments: { prod: { baseUrl: BASE } } });
  accepts({ ...minimal, environments: { stg: { baseUrl: STG } } });
});

test("versionUrl は baseUrl と同じ origin だけ（scheme を省いた URL も別の origin として弾く）", () => {
  accepts(withStg({ versionUrl: `${STG}/v.txt` }));
  for (const versionUrl of ["//evil.example/v.txt", "https://evil.example/v.txt", "http://stg.biz.example.co.jp/v.txt", ""]) rejectsAt(withStg({ versionUrl }), "environments.stg.versionUrl");
});

test("versionHeader は kind: app の stg にだけ書ける（apiOrigins の versionHeader も同じ）", () => {
  accepts(withStg({ versionHeader: "X-App-Version", apiOrigins: [{ origin: "https://api.example.co.jp", versionHeader: "X-Api-Version" }] }));
  rejectsAt({ ...app, environments: { ...app.environments, prod: { baseUrl: BASE, versionHeader: "X-App-Version" } } }, "environments.prod.versionHeader");
  rejectsAt(withProd({ versionHeader: "X-App-Version" }), "environments.prod.versionHeader");
  rejectsAt(withProd({ apiOrigins: [{ origin: "https://api.example.co.jp", versionHeader: "X-Api-Version" }] }), "environments.prod.apiOrigins.0.versionHeader");
  rejectsAt(withStg({ versionHeader: "X App" }), "environments.stg.versionHeader");
});

test("apiOrigins は https の origin の文字列（末尾の / や大文字の host、既定のポートを書かない）", () => {
  accepts(withProd({ apiOrigins: ["https://api.example.co.jp", "https://api.example.co.jp:8443"] }));
  accepts(withProd({ apiOrigins: ["https://[::1]", "https://xn--wgv71a.jp"] }));
  for (const o of ["http://api.example.co.jp", "https://api.example.co.jp/", "https://API.example.co.jp", "https://api.example.co.jp:443", "https://api.example.co.jp/v1", "api", "https://[0:0::1]", "https://日本.jp"]) {
    rejectsAt(withProd({ apiOrigins: [o] }), "environments.prod.apiOrigins.0");
  }
});

test("expectedErrors は baseUrl か apiOrigins の origin の、HTTP メソッドとパスと 400〜599 のステータス", () => {
  const api = "https://api.example.co.jp";
  accepts(withProd({ apiOrigins: [api], expectedErrors: [{ path: "/a", status: 400 }, { origin: BASE, method: "GET", path: "/b", status: 599 }, { origin: api, path: "/c", status: 404 }] }));
  accepts(withProd({ apiOrigins: [{ origin: api }], expectedErrors: [{ origin: api, path: "/c", status: 404 }] }));
  const at = (x: unknown) => rejectsAt({ ...minimal, environments: { prod: { baseUrl: BASE, expectedErrors: [x] } } }, "environments.prod.expectedErrors.0" + (typeof x === "object" && x && "origin" in x ? ".origin" : ""));
  at({ origin: api, path: "/a", status: 404 });
  at({ origin: `${BASE}/`, path: "/a", status: 404 });
  rejectsAt(withProd({ expectedErrors: [{ path: "/a", status: 399 }] }), "environments.prod.expectedErrors.0.status");
  rejectsAt(withProd({ expectedErrors: [{ path: "/a", status: 600 }] }), "environments.prod.expectedErrors.0.status");
  rejectsAt(withProd({ expectedErrors: [{ path: "/a", status: 404.5 }] }), "environments.prod.expectedErrors.0.status");
  rejectsAt(withProd({ expectedErrors: [{ path: "a", status: 404 }] }), "environments.prod.expectedErrors.0.path");
  rejectsAt({ ...minimal, environments: { prod: { baseUrl: BASE, expectedErrors: [{ method: "get", path: "/a", status: 404 }] } } }, "environments.prod.expectedErrors.0.method");
});

test("basicAuthSecret は vg-<枠>-<環境>- で始まる", () => {
  accepts(withStg({ basicAuthSecret: "vg-s02-stg-basic" }));
  for (const name of ["vg-s02-prod-basic", "vg-s01-stg-basic", "vg-s02-stg-", "vg-s02-{env}-basic", "vg-s02-stg-Basic"]) rejectsAt(withStg({ basicAuthSecret: name }), "environments.stg.basicAuthSecret");
});

test("roles[].secret は {env} を各環境に置き換えて確かめ、{env} を書かないと別の環境で弾く", () => {
  assert.equal(secretName("vg-s02-{env}-admin", "prod"), "vg-s02-prod-admin");
  accepts(withRole({}));
  rejectsAt(withRole({ secret: "vg-s02-stg-admin" }), "roles.0.secret");
  accepts({ ...withRole({ secret: "vg-s02-stg-admin" }), environments: { stg: app.environments.stg } });
});

test("ロール id は英小文字と数字だけで 20 文字まで、予約語の anon は使えず、重複しない", () => {
  for (const id of ["Admin", "a-b", "a".repeat(21), "anon"]) rejectsAt(withRole({ id }), "roles.0.id");
  accepts(withRole({ id: "a".repeat(20) }));
  rejectsAt({ ...app, roles: [role, role] }, "roles");
  const { login: _login, ...noLogin } = role;
  rejectsAt({ ...app, roles: [noLogin] }, "roles.0.login");
});

test("login の url と postUrl は全ての環境の baseUrl と同じ origin だけ", () => {
  accepts(withRole({ login: { url: "/login", postUrl: "/session" } }));
  // 絶対 URL は、その origin の環境にしか合わない
  accepts({ ...withRole({ login: { url: `${STG}/login`, postUrl: `${STG}/session` } }), environments: { stg: app.environments.stg } });
  rejectsAt(withRole({ login: { url: `${STG}/login` } }), "roles.0.login.url");
  for (const key of ["url", "postUrl"] as const) {
    for (const v of ["//evil.example/login", "https://evil.example/login"]) rejectsAt(withRole({ login: key === "url" ? { url: v } : { postUrl: v } }), `roles.0.login.${key}`);
  }
});

test("login.success を画面幅ごとに書くときは、viewports の全てに要る", () => {
  accepts(withRole({ login: { success: { desktop: "nav", mobile: ".menu" } } }));
  rejectsAt(withRole({ login: { success: { desktop: "nav" } } }), "roles.0.login.success.mobile");
});

test("allowPost は graphql か form のどちらか 1 つで、パスは / で始まる", () => {
  const at = (x: unknown, path = "allowPost.0") => rejectsAt({ ...app, allowPost: [x] }, path);
  at({ path: "/g" });
  at({ path: "/g", graphql: { operations: ["A"] }, form: { field: "a", values: ["b"] } });
  at({ path: "g", graphql: { operations: ["A"] } });
  at({ path: "/g", graphql: { operations: [] } });
  at({ path: "/f", form: { field: "a", values: [] } });
});

test("block の hosts と paths は文字列の配列", () => {
  rejectsAt({ ...minimal, block: { hosts: "x" } }, "block.hosts");
  rejectsAt({ ...minimal, block: { paths: [1] } }, "block.paths.0");
});

test("ignore の selector は空にできず、mode は mask（既定）か remove", () => {
  assert.deepEqual(parsed({ ...minimal, ignore: [{ selector: ".a" }] }).ignore, [{ selector: ".a", mode: "mask" }]);
  rejectsAt({ ...minimal, ignore: [{ selector: "" }] }, "ignore.0.selector");
  rejectsAt({ ...minimal, ignore: [{ selector: ".a", mode: "hide" }] }, "ignore.0.mode");
});

test("keepAllImages は dataClass: public のサイトだけ", () => {
  accepts({ ...minimal, keepAllImages: true });
  rejectsAt({ ...app, keepAllImages: true }, "keepAllImages");
});

test("notify と fixedClock は真偽値", () => {
  assert.deepEqual([parsed({ ...minimal, notify: false }).notify, parsed({ ...minimal, fixedClock: false }).fixedClock], [false, false]);
  rejectsAt({ ...minimal, notify: "no" }, "notify");
  rejectsAt({ ...minimal, fixedClock: 0 }, "fixedClock");
});

test("viewports は 1 つ以上で重複しない", () => {
  rejectsAt({ ...minimal, viewports: [] }, "viewports");
  rejectsAt({ ...minimal, viewports: ["desktop", "desktop"] }, "viewports");
  rejectsAt({ ...minimal, viewports: ["watch"] }, "viewports.0");
});

test("maxPages × 画面幅の数 × ロールの数（ログインしないサイトは 1）は 600 まで", () => {
  accepts({ ...minimal, pages: { maxPages: 300 } });
  rejectsAt({ ...minimal, pages: { maxPages: 301 } }, "pages.maxPages");
  accepts({ ...minimal, pages: { maxPages: 200 }, viewports: ["desktop", "mobile", "tablet"] });
  rejectsAt({ ...minimal, pages: { maxPages: 201 }, viewports: ["desktop", "mobile", "tablet"] }, "pages.maxPages");
  const roles = [role, { ...role, id: "staff" }];
  accepts({ ...app, pages: { include: ["/"], maxPages: 150 }, roles });
  rejectsAt({ ...app, pages: { include: ["/"], maxPages: 151 }, roles }, "pages.maxPages");
});

test("threshold の値の範囲と、サイト設定で変えられない撮影の上限", () => {
  for (const pixelThreshold of [-0.1, 1.1]) rejectsAt({ ...minimal, threshold: { pixelThreshold } }, "threshold.pixelThreshold");
  for (const key of ["shiftTolerancePx", "dilatePx"] as const) for (const v of [-1, 0.5]) rejectsAt({ ...minimal, threshold: { [key]: v } }, `threshold.${key}`);
  for (const minRegionPx of [0, 1.5]) rejectsAt({ ...minimal, threshold: { minRegionPx } }, "threshold.minRegionPx");
  // 幅の倍率と画素数は 1 task のメモリから決めた共通の定数で、サイトごとに変えない（§4.1）
  rejectsAt({ ...minimal, threshold: { maxWidthFactor: 8 } }, "threshold");
  rejectsAt({ ...minimal, threshold: { maxPixels: 80_000_000 } }, "threshold");
});

test("maxHeightPx は書かれていない画面幅にだけ既定値を補い、数値 1 つなら全画面幅に使う", () => {
  assert.deepEqual(parsed({ ...minimal, threshold: { maxHeightPx: { mobile: 1000 } } }).threshold.maxHeightPx, { desktop: 27000, mobile: 1000, tablet: 48000 });
  assert.deepEqual(parsed({ ...minimal, threshold: { maxHeightPx: { desktop: undefined, mobile: 1000 } } }).threshold.maxHeightPx, { desktop: 27000, mobile: 1000, tablet: 48000 });
  assert.deepEqual(parsed({ ...minimal, threshold: { maxHeightPx: 20000 } }).threshold.maxHeightPx, { desktop: 20000, mobile: 20000, tablet: 20000 });
});

test("画面幅 × maxHeightPx は MAX_PIXELS まで（viewports に無い画面幅も確かめる）で、maxHeightPx は正の整数", () => {
  // desktop 1440 × 27777 = 39,998,880、× 27778 = 40,000,320
  accepts({ ...minimal, threshold: { maxHeightPx: { desktop: 27777 } } });
  rejectsAt({ ...minimal, threshold: { maxHeightPx: { desktop: 27778 } } }, "threshold.maxHeightPx.desktop");
  // mobile 390 × 102564 = 39,999,960、× 102565 = 40,000,350
  accepts({ ...minimal, threshold: { maxHeightPx: { mobile: 102_564 } } });
  rejectsAt({ ...minimal, threshold: { maxHeightPx: { mobile: 102_565 } } }, "threshold.maxHeightPx.mobile");
  // tablet 820 × 48780 = 39,999,600、× 48781 = 40,000,420
  accepts({ ...minimal, threshold: { maxHeightPx: { tablet: 48_780 } } });
  rejectsAt({ ...minimal, threshold: { maxHeightPx: { tablet: 48_781 } } }, "threshold.maxHeightPx.tablet");
  rejectsAt({ ...minimal, threshold: { maxHeightPx: 27778 } }, "threshold.maxHeightPx.desktop");
  // オブジェクトの画面幅の位置か、（どちらの書き方にも合わないときは）maxHeightPx の位置で弾く
  rejectsAt({ ...minimal, threshold: { maxHeightPx: { desktop: 0 } } }, "threshold.maxHeightPx");
  rejectsAt({ ...minimal, threshold: { maxHeightPx: { desktop: 1.5 } } }, "threshold.maxHeightPx");
  rejectsAt({ ...minimal, threshold: { maxHeightPx: 0 } }, "threshold.maxHeightPx");
  rejectsAt({ ...minimal, threshold: { maxHeightPx: 1.5 } }, "threshold.maxHeightPx");
});

test("設定ファイルが無いときは、置き場所を確かめるよう案内する", async () => {
  await failsWith(loadSiteById("/nonexistent-vg-sites", "abc"), "site_not_found", /^\/nonexistent-vg-sites\/abc\.yaml がありません。サイト設定は config\/sites\/<id>\.yaml に置いてください$/);
});

async function sitesWithOutsider(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "vg-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "sites");
  await mkdir(dir);
  await writeFile(join(dir, "corp1.yaml"), JSON.stringify({ ...minimal, id: "corp1" } as const satisfies SiteInput));
  await writeFile(join(root, "x.yaml"), JSON.stringify({ ...minimal, id: "x" } as const satisfies SiteInput));
  return dir;
}

test("id と同じ名前の設定を置き場所から読む", async (t) => {
  assert.equal(Result.unwrap(await loadSiteById(await sitesWithOutsider(t), "corp1")).id, "corp1");
});

test("置き場所の外の設定を指す id を弾く", async (t) => {
  const dir = await sitesWithOutsider(t);
  for (const id of ["../x", "x/../../x"]) await failsWith(loadSiteById(dir, id), "invalid_site_id", /^サイト id が不正です/, id);
});

test("空の id と、英小文字と数字以外を含む id を弾く", async (t) => {
  const dir = await sitesWithOutsider(t);
  // 失敗したことだけを見ないのは、id の検証が消えても「ファイルが無い」で失敗する id があるため
  for (const id of ["Corp", "corp-hp", "/corp1", "", "corp1\n"]) {
    await failsWith(loadSiteById(dir, id), "invalid_site_id", /^サイト id が不正です/, JSON.stringify(id));
  }
});

async function siteFile(t: TestContext, body: string): Promise<string> {
  const path = join(await sitesWithOutsider(t), "corp2.yaml");
  await writeFile(path, body);
  return path;
}

test("YAML として読めない設定は、構文の誤りも、引用符なしの *.html（未定義の別名）も、失敗を返す", async (t) => {
  await failsWith(loadSite(await siteFile(t, "id: [")), "broken_yaml", /Flow sequence/);
  await failsWith(loadSite(await siteFile(t, "id: corp2\npages:\n  exclude:\n    - *.html\n")), "broken_yaml", /alias/i);
});

test("id とファイル名が違う設定は、どちらの名前も伝える", async (t) => {
  await failsWith(loadSite(await siteFile(t, JSON.stringify({ ...minimal, id: "corp1" } as const satisfies SiteInput))), "site_id_mismatch", /^corp2\.yaml の id が corp1 になっています$/);
});

test("規則に合わない設定は、合わない項目と理由を伝える", async (t) => {
  await failsWith(loadSite(await siteFile(t, JSON.stringify({ ...minimal, id: "corp2", environments: { prod: { baseUrl: "https://www.example.co.jp/sub/" } } } as const satisfies SiteInput))), "invalid_site", /"baseUrl"[\s\S]*http\(s\) の origin/);
});

test("設定ファイルの場所がフォルダのときなど、ファイルが無いこと以外で読めないときは例外のまま投げる", async (t) => {
  const dir = await sitesWithOutsider(t);
  await mkdir(join(dir, "corp3.yaml"));
  await assert.rejects(loadSiteById(dir, "corp3"), /EISDIR/);
});

test("規則に合わない設定の文は、zod の誤りの一覧の JSON", () => {
  const r = parseSite({ ...minimal, viewports: ["desktop", "desktop"] } as const satisfies SiteInput);
  assert.ok(Result.isFailure(r));
  assert.deepEqual(JSON.parse(siteErrorText(r.error)), [{ code: "custom", path: ["viewports"], message: "viewports が重複しています" }]);
});
