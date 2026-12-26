import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, test } from "node:test";
import { Timestamp } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { gcsBlobStore } from "@vg/shared/blob-gcs";
import { configHash, parseSite, prodBasicSecret } from "@vg/shared/config";
import { readActiveGeneration } from "@vg/shared/config-store";
import type { LatestDeployment } from "@vg/shared/release";
import { sourceFor, sourceHash } from "@vg/shared/site-edit";
import type { SiteChangeContent, SiteChangeOutcome, SiteChanges } from "@vg/shared/site-changes";
import { buildGeneration, type Generation } from "@vg/shared/site-generation";
import { Hono } from "hono";
import { FakeBucket } from "../../shared/test/gcs-fake.ts";
import type { WebEnv } from "../src/http.ts";
import { runViewSchema, summaryViewSchema, type RunRow, type RunView } from "../src/data.ts";
import type { LaunchInput } from "../src/launch.ts";
import { launchable, slotPrepared, type Preparation } from "../src/site-secrets.ts";
import { siteRoutes, type SitesPort } from "../src/sites.ts";
import { newSitePage, refusedPage, removePage, sitePage, type SitePageInput } from "../src/site-views.ts";
import { notFoundPage } from "../src/views.ts";
import { bizInput, dangerButtons, primaryButtons, runDoc, siteInput, summaryDoc, unmarkedRequired } from "./fixtures.ts";

const NOW = Date.parse("2026-12-10T03:00:00Z");
const SLOTS = ["s01", "s02", "s03", "s04"];
const USERS = { "dev@example.com": "a".repeat(26) };
const generation = (sources: readonly unknown[], over: Partial<Pick<Generation, "retired" | "activated">> = {}): Generation =>
  Result.unwrap(buildGeneration({ sources, mattermostUsers: USERS, retired: [], activated: {}, slots: SLOTS, ...over }));

type Change = { action: string; by: string; outcome: SiteChangeOutcome; generation?: string } & SiteChangeContent;

/** 「前」の run と、その「前」と比べた「後」 */
type Before = Readonly<{ kind: "release-before" | "update-before"; env: "stg" | "prod"; run?: Partial<RunView>; failedShards?: readonly string[]; after?: Readonly<{ state: string; failedShards?: readonly string[]; unconfirmed?: readonly string[]; visual?: readonly string[] }> }>;

function world(initial: unknown = generation([siteInput, bizInput]), over: Partial<SitesPort> & { lastRunFails?: boolean; lastRunState?: string; launchFails?: boolean; secretFails?: string; befores?: readonly Before[] | "unreadable"; latest?: LatestDeployment | Error } = {}) {
  const bucket = new FakeBucket();
  bucket.put("sites/active", "g-0");
  bucket.put("sites/g-0.json", JSON.stringify(initial));
  const config = gcsBlobStore(bucket);
  const records = new Map<string, Change>();
  const changes: SiteChanges = {
    find: async (key) => records.get(key),
    begin: async (key, action, by, content) => {
      if (records.has(key)) return "exists";
      records.set(key, { action, by: by.email, outcome: "unknown", ...content });
      return "created";
    },
    revise: async (key, content) => void records.set(key, { ...(records.get(key) ?? assert.fail(key)), ...content }),
    finish: async (key, outcome, name) => void records.set(key, { ...(records.get(key) ?? assert.fail(key)), outcome, ...(name === undefined ? {} : { generation: name }) }),
  };
  const launched: LaunchInput[] = [];
  const logs: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  const { lastRunFails, lastRunState = "finalized", launchFails, secretFails, befores = [], latest, ...port } = over;
  // 失敗の文に値を入れるのは、画面・ログ・記録に例外の文が漏れないことを確かめるため
  const failing = (step: string, detail: unknown) => {
    if (box.secretFails === step) throw Object.assign(new Error(`${step} ${String(detail)}`), { code: 7 });
  };
  const box = { secretFails };
  /** 枠のシークレットの中身。disabled は、無効にした回数 */
  const stored = new Map<string, { origin?: string; value?: string; disabled: number }>();
  const secret = (name: string) => stored.get(name) ?? (stored.set(name, { disabled: 0 }), stored.get(name) ?? assert.fail());
  const secrets: SitesPort["secrets"] = {
    setOrigin: async (name, origin) => {
      failing("setOrigin", origin);
      const { origin: _old, ...rest } = secret(name);
      stored.set(name, { ...rest, ...(origin === null ? {} : { origin }) });
    },
    replaceValue: async (name, value) => {
      failing("replaceValue", value);
      secret(name).value = value;
    },
    disableAll: async (name) => {
      failing("disableAll", "");
      const { value: _value, ...rest } = secret(name);
      stored.set(name, { ...rest, disabled: rest.disabled + 1 });
    },
  };
  const prepared = new Map<string, Preparation>();
  const preparations: SitesPort["preparations"] = {
    read: async (slot) => prepared.get(slot),
    begin: async (slot, siteId) => {
      failing("begin", slot);
      prepared.set(slot, { state: "pending", siteId });
    },
    finish: async (slot, record) => {
      failing("finish", slot);
      prepared.set(slot, { ...record, state: "ready", preparedAt: new Date(NOW) });
    },
  };
  const beforeAt = (id: string): Before => (befores === "unreadable" ? assert.fail(id) : befores[Number(id.replace(/^\w+-/, ""))] ?? assert.fail(id));
  const beforeRows = async (kind: string, siteId: string, env: string): Promise<readonly RunRow[]> => {
    if (befores === "unreadable") throw new Error("firestore down");
    const site = (await readActiveGeneration(config)).generation.sites.find((s) => s.id === siteId) ?? assert.fail(siteId);
    return befores.flatMap((b, i) => b.kind === kind && b.env === env ? [{ id: `before-${i}`, run: runViewSchema.parse(runDoc({
      kind: b.kind, env: b.env, siteIds: [siteId], state: "notified", triggeredBy: "taker@example.com", configHashes: { [siteId]: configHash(site) },
      startedAt: Timestamp.fromMillis(NOW - 3_600_000), completedAt: Timestamp.fromMillis(NOW - 3_000_000), ...b.run,
    })) }] : []);
  };
  const app = new Hono<WebEnv>();
  app.use("*", async (c, next) => {
    c.set("user", { sub: "s", email: "dev@example.com" });
    await next();
  });
  app.route("/", siteRoutes({
    config, changes, secrets, preparations, deployLock: async () => undefined, slots: SLOTS, staticEgressSlots: [], allowPrivateHosts: false,
    now: () => NOW, warn: (event, fields) => void logs.push({ event, fields }),
    data: {
      befores: beforeRows,
      beforeDocs: async (id) => {
        const b = beforeAt(id);
        const rows = (await Promise.all(["corp", "biz"].map((s) => beforeRows(b.kind, s, b.env)))).flat();
        return { run: rows.find((r) => r.id === id)?.run, summary: { failedShards: b.failedShards ?? [] } };
      },
      afterRunsOf: async (id) => {
        const { after } = beforeAt(id);
        return after === undefined ? [] : [{ id: id.replace("before", "after"), kind: "update-after", state: after.state }];
      },
      summary: async (id) => {
        const { after } = beforeAt(id);
        return summaryViewSchema.parse(summaryDoc({ failedShards: after?.failedShards ?? [], needsDecision: { visual: after?.visual ?? [], health: [], unconfirmed: after?.unconfirmed ?? [] } }));
      },
      latestDailyRuns: async (siteId) => lastRunFails === true ? Promise.reject(new Error("firestore down")) : lastRunState === "none" ? [] : [{ id: `ops-${siteId}-1`, run: runViewSchema.parse(runDoc({ siteIds: [siteId], state: lastRunState })) }],
      latestDeployment: async () => {
        if (latest instanceof Error) throw latest;
        return latest;
      },
    },
    launch: async (input) => {
      if (launchFails === true) throw new Error("workflows down");
      if (!(await launchable(config, preparations)(input.siteId))) return Result.fail("not_prepared");
      launched.push(input);
      return Result.succeed("exec-1");
    },
    ...port,
  }));
  const get = async (path: string) => {
    const res = await app.request(path);
    return { status: res.status, html: await res.text() };
  };
  const post = async (path: string, fields: Readonly<Record<string, string | readonly string[]>>) => {
    const body = new URLSearchParams(Object.entries(fields).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : v.map((x) => [k, x]))));
    const res = await app.request(path, { method: "POST", body });
    return { status: res.status, location: res.headers.get("location"), html: await res.text() };
  };
  const active = async () => (await readActiveGeneration(config)).generation;
  const generations = () => [...bucket.objects.keys()].filter((k) => k.endsWith(".json")).length;
  const hashOf = async (siteId: string) => sourceHash(sourceFor(await active(), siteId));
  return { get, post, active, generations, hashOf, records, launched, logs, config, bucket, changes, secrets, preparations, stored, prepared, box };
}

const newKey = () => `ui-${randomUUID()}`;
const adding = (over: Readonly<Record<string, string | readonly string[]>> = {}) =>
  ({ key: newKey(), name: "新しい店", url: "https://www.new-shop.example.com", viewports: ["desktop", "mobile"], dataClass: "public", siteId: "", details: "", ...over });
/** 画面のフォームの値を、出した HTML から読む */
const valueOf = (html: string, name: string): string => {
  const area = new RegExp(`<textarea name="${name}"[^>]*>([\\s\\S]*?)</textarea>`).exec(html)?.[1];
  const raw = area ?? new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? assert.fail(name);
  return raw.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
};
const editing = (html: string, over: Readonly<Record<string, string | readonly string[]>> = {}) => ({
  hash: valueOf(html, "hash"), name: valueOf(html, "name"), url: valueOf(html, "url"), details: valueOf(html, "details"),
  ...(/name="basicAuth" value="on" checked/.test(html) ? { basicAuth: "on" } : {}),
  viewports: [...html.matchAll(/name="viewports" value="(\w+)" checked/g)].map((m) => m[1] ?? ""), ...over,
});

let w = world();
beforeEach(() => {
  w = world();
});

describe("足す", () => {
  test("足すと準備中で空き枠に載り、続けて最初の撮影を始めて、その run の画面へ移る", async () => {
    const form = adding();
    const r = await w.post("/sites/new", form);
    const uuid = form.key.slice(3);
    assert.deepEqual([r.status, r.location], [303, `/runs/ops-newshopexample-${uuid}?exec=exec-1`]);
    const added = (await w.active()).sites.find((s) => s.id === "newshopexample");
    assert.deepEqual([added?.slot, added?.state, added?.name], ["s03", "onboarding", "新しい店"]);
    assert.deepEqual(w.launched, [{ kind: "daily", siteId: "newshopexample", env: "prod", idempotencyKey: `ops-${uuid}`, triggeredBy: "ops:dev@example.com" }]);
    const record = w.records.get(form.key);
    assert.deepEqual([record?.action, record?.by, record?.outcome, record?.siteId], ["add", "dev@example.com", "applied", "newshopexample"]);
    assert.ok(record?.generation !== undefined && w.bucket.objects.has(`sites/${record.generation}.json`), "戻すときに指す世代の名前");
  });

  test("同じキーの 2 回目は、1 回目が済んだ後でも、そのサイトの画面へ移り、サイトも撮影も増やさない", async () => {
    const form = adding();
    await w.post("/sites/new", form);
    const r = await w.post("/sites/new", form);
    assert.deepEqual([r.status, r.location], [303, "/sites/newshopexample/settings?done=already_added"]);
    assert.deepEqual([(await w.active()).sites.length, w.launched.length, w.generations()], [3, 1, 2]);
  });

  test("同じキーの 2 つが同時に届いても、1 つだけ足す", async () => {
    const form = adding();
    const both = await Promise.all([w.post("/sites/new", form), w.post("/sites/new", form)]);
    assert.deepEqual(both.map((r) => r.status), [303, 303]);
    assert.deepEqual([(await w.active()).sites.length, w.launched.length], [3, 1]);
  });

  test("反映されなかったキーを送り直すと、足せていないかもしれないと出す", async () => {
    const form = adding();
    w.records.set(form.key, { action: "add", by: "x", outcome: "unknown", siteId: "newshopexample" });
    const r = await w.post("/sites/new", form);
    assert.equal(r.location, "/sites?done=not_added");
    assert.match((await w.get("/sites?done=not_added")).html, /足せていないか、処理の途中です/);
    assert.equal(w.launched.length, 0);
  });

  test("形の違うキーと、読めない本文を断る", async () => {
    for (const key of ["x", "ui-../../runs/a", ""]) assert.equal((await w.post("/sites/new", adding({ key }))).status, 400, key);
    assert.equal(w.records.size, 0);
  });

  test("別の人の追加と重なって枠が変わっても、両方が残り、監査の記録は実際の枠になる", async () => {
    const other = { ...siteInput, id: "other", slot: "s03", environments: { prod: { baseUrl: "https://other.example.com" } } };
    let raced = false;
    const racing: SitesPort["config"] = {
      ...w.config,
      createOnce: async (...args) => {
        if (!raced) {
          raced = true;
          w.bucket.put("sites/g-other.json", JSON.stringify(generation([siteInput, bizInput, other])));
          w.bucket.put("sites/active", "g-other");
        }
        return w.config.createOnce(...args);
      },
    };
    const app = siteRoutes({
      config: racing, changes: w.changes, secrets: w.secrets, preparations: w.preparations, deployLock: async () => undefined, slots: SLOTS, staticEgressSlots: [], allowPrivateHosts: false,
      now: () => NOW, warn: () => {}, launch: async () => Result.succeed("e"), data: { befores: async () => [], beforeDocs: async () => ({ run: undefined, summary: undefined }), afterRunsOf: async () => [], summary: async () => undefined, latestDeployment: async () => undefined, latestDailyRuns: async () => [] },
    });
    const host = new Hono<WebEnv>();
    host.use("*", async (c, next) => (c.set("user", { sub: "s", email: "dev@example.com" }), next()));
    host.route("/", app);
    const form = adding();
    const body = new URLSearchParams(Object.entries(form).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : v.map((x) => [k, x]))));
    assert.equal((await host.request("/sites/new", { method: "POST", body })).status, 303);
    assert.deepEqual((await w.active()).sites.map((s) => [s.id, s.slot]), [["corp", "s01"], ["biz", "s02"], ["other", "s03"], ["newshopexample", "s04"]]);
    const after = w.records.get(form.key)?.after;
    assert.equal(typeof after === "object" && after !== null && "slot" in after ? after.slot : undefined, "s04");
  });

  test("id が空で同じ URL のサイトがあれば、足さずにそのサイトへ案内する。id を書けば足せる", async () => {
    const same = adding({ url: "https://www.example.com" });
    const r = await w.post("/sites/new", same);
    assert.equal(r.status, 400);
    assert.match(r.html, /もうあります（会社 HP）/);
    assert.match(r.html, /href="\/sites\/corp\/settings"/);
    assert.notEqual(valueOf(r.html, "key"), same.key, "出し直したフォームは新しいキーを持つ");
    assert.equal((await w.post("/sites/new", adding({ url: "https://www.example.com", siteId: "corp2" }))).status, 303);
  });

  test("撮影の起動に失敗しても足せていて、サイトの画面からやり直せる", async () => {
    w = world(undefined, { launchFails: true });
    const r = await w.post("/sites/new", adding());
    assert.equal(r.location, "/sites/newshopexample/settings?done=added.capture_failed");
    const screen = await w.get(r.location ?? "");
    assert.match(screen.html, /足しました。/);
    assert.match(screen.html, /「最初の撮影をする」を押してください/);
    assert.match(screen.html, /action="\/sites\/newshopexample\/first-capture"/);
  });

  test("本番の無いサイトは、撮影を始めずにサイトの画面へ移り、使うチェックへ案内する", async () => {
    const r = await w.post("/sites/new", adding({ url: "", siteId: "stgonly", details: "environments: { stg: { baseUrl: https://stg.example.com } }" }));
    assert.equal(r.location, "/sites/stgonly/settings?done=added");
    assert.equal(w.launched.length, 0);
    const { html } = await w.get("/sites/stgonly/settings");
    assert.match(html, /href="\/sites\/stgonly\/update\?env=stg"/);
    assert.match(html, /使い始める/);
    assert.doesNotMatch(html, /最初の撮影をする|見守りを始める<\/button>/);
  });

  test("空き枠が無ければ足すボタンを出さず、送っても足さない", async () => {
    w = world(undefined, { slots: ["s01", "s02"] });
    const list = await w.get("/sites");
    assert.match(list.html, /空き枠：0 \/ 2/);
    assert.match(list.html, /エンジニアに枠の追加を頼んでください/);
    assert.doesNotMatch(list.html, /href="\/sites\/new"/);
    assert.doesNotMatch((await w.get("/sites/new")).html, /<form/);
    assert.equal((await w.post("/sites/new", adding())).status, 409);
  });

  test("ロールと STG の Basic 認証は断り、枠の名前を見て書くよう案内する", async () => {
    for (const details of [
      "roles: [{ id: a, label: a, secret: 'vg-s03-{env}-a', login: { url: /l, username: a, password: b, submit: c, success: d } }]",
      "environments: { stg: { baseUrl: https://stg.example.com, basicAuthSecret: vg-s03-stg-basic } }",
    ]) {
      const r = await w.post("/sites/new", adding({ details }));
      assert.equal(r.status, 400);
      assert.match(r.html, /足した後に、サイトの画面に出る枠の名前で/);
    }
  });

  test("公開でない宛先を断る。手元では受ける", async () => {
    const r = await w.post("/sites/new", adding({ url: "http://10.0.0.1", siteId: "inner" }));
    assert.equal(r.status, 400);
    assert.match(r.html, /公開されていない宛先は撮れません：10\.0\.0\.1/);
    w = world(undefined, { allowPrivateHosts: true });
    assert.equal((await w.post("/sites/new", adding({ url: "http://site", siteId: "inner" }))).status, 303);
  });

  test("誤りは、項目の名前と一緒に先頭に出し、送った内容を残し、詳細の誤りなら詳細を開く", async () => {
    const top = await w.post("/sites/new", adding({ name: "", details: "ignore: []" }));
    assert.equal(top.status, 400);
    assert.match(top.html, /role="alert"[^>]*data-problems/);
    assert.match(top.html, /<li class="comment">名前：/);
    assert.equal(valueOf(top.html, "url"), "https://www.new-shop.example.com");
    const detail = await w.post("/sites/new", adding({ details: "pages: { maxPages: たくさん }" }));
    assert.match(detail.html, /詳細の pages\.maxPages：/);
    assert.match(detail.html, /<details open>/);
    assert.match(valueOf(detail.html, "details"), /たくさん/);
  });

  test("URL の欄は、@ までを消して断る。区切りの文字を含むパスワードもスラッシュの足りない URL も、どのエラーの画面にも残さない", async () => {
    const urls = ["https://user:SECRET/ss@new.example.com", "https://user:SECRET?ss@new.example.com", "https://user:SECRET#ss@new.example.com", "https:/user:SECRET@new.example.com"];
    const lock = { holder: "d@example.com", acquiredAt: new Date(NOW) };
    const worlds: readonly (readonly [number, Partial<SitesPort>])[] = [
      [400, {}], [409, { deployLock: async () => lock }], [500, { deployLock: async () => { throw new Error("down"); } }],
    ];
    for (const [status, over] of worlds) {
      for (const url of urls) {
        w = world(undefined, over);
        const added = await w.post("/sites/new", adding({ url }));
        const edited = await w.post("/sites/corp/settings", editing((await w.get("/sites/corp/settings")).html, { url }));
        for (const r of [added, edited]) {
          assert.equal(r.status, status, url);
          assert.doesNotMatch(r.html, /SECRET|user:/, `${status} ${url}`);
          assert.match(r.html, /https:\/\/?new\.example\.com/, "ドメインは残す");
          if (status !== 400) assert.match(r.html, /<dt>URL（@ までを消しました。ユーザー名やパスワードかもしれないため）<\/dt>/, "消したことを書く");
        }
        if (status === 400) assert.match(added.html, /URL に @ は書けません。ユーザー名やパスワードかもしれないので、その部分を消しました/, url);
      }
    }
    w = world();
    const path = await w.post("/sites/new", adding({ url: "https://www.example.com/@shop" }));
    assert.equal(path.status, 400);
    assert.match(path.html, /URL に @ は書けません。ユーザー名やパスワードかもしれないので、その部分を消しました/, "パスの @ も、パスワードと見分けられないので同じに扱う");
    assert.doesNotMatch(path.html, /詳細の、認証情報のように見える部分/);
    const NOTE = /詳細の、認証情報のように見える部分も消しました。保存する前に、詳細を確かめてください/;
    const selector = { url: "https://www.example.com/@shop", details: "ignore:\n  - selector: //button[@type='submit']" };
    for (const r of [await w.post("/sites/new", adding(selector)), await w.post("/sites/corp/settings", editing((await w.get("/sites/corp/settings")).html, selector))]) {
      assert.match(r.html, NOTE, "セレクタの一部が消えることがあるので、気づかずに保存させない");
      assert.match(r.html, /<details open>/);
    }
  });

  test("URL の中の認証情報は、断ったうえで、画面にも監査の記録にも残さない", async () => {
    const cases: Readonly<Record<string, string>>[] = [{ url: "https://user:hunter2@new.example.com" }, { details: "pages: { include: ['https://user:hunter2@new.example.com/'] }" }, { details: "pages: { include: ['https://user:x hunter2@new.example.com/'] }" }, { details: "a: [\n- https://user:hunter2@new.example.com/" }];
    for (const over of cases) {
      const r = await w.post("/sites/new", adding(over));
      assert.equal(r.status, 400, JSON.stringify(over));
      assert.doesNotMatch(r.html, /hunter2/, JSON.stringify(over));
    }
    w = world(undefined, { deployLock: async () => ({ holder: "d@example.com", acquiredAt: new Date(NOW) }) });
    const busy = await w.post("/sites/new", adding({ details: "pages: { include: ['https://user:hunter2@new.example.com/'] }" }));
    assert.deepEqual([busy.status, /hunter2/.test(busy.html), w.records.size], [409, false, 0]);
  });
});

describe("直す", () => {
  test("開いてそのまま保存すると、世代も記録も作らない", async () => {
    for (const id of ["corp", "biz"]) {
      const screen = await w.get(`/sites/${id}/settings`);
      const r = await w.post(`/sites/${id}/settings`, editing(screen.html));
      assert.equal(r.location, `/sites/${id}/settings?done=unchanged`, id);
    }
    assert.deepEqual([w.generations(), w.records.size], [1, 0]);
  });

  test("保存は状態と枠を変えず、前後の設定を記録に残し、対応表をそのまま写す", async () => {
    w = world(generation([{ ...siteInput, state: "paused" }]));
    const r = await w.post("/sites/corp/settings", { ...editing((await w.get("/sites/corp/settings")).html, { name: "別の名前" }), state: "active", slot: "s04", id: "x", dataClass: "confidential" });
    assert.equal(r.location, "/sites/corp/settings?done=saved");
    const g = await w.active();
    assert.deepEqual(g.sources, [{ ...siteInput, state: "paused", name: "別の名前" }]);
    assert.deepEqual(g.mattermostUsers, USERS);
    const [record] = [...w.records.values()];
    assert.deepEqual([record?.action, record?.before, record?.after, record?.outcome], ["edit", { ...siteInput, state: "paused" }, g.sources[0], "applied"]);
  });

  test("Basic 認証のあるサイトは、名前を直しても認証の設定が残る", async () => {
    const basic = { ...siteInput, environments: { prod: { baseUrl: "https://www.example.com", basicAuthSecret: "vg-s01-prod-basic" } } };
    w = world(generation([basic]));
    const { html } = await w.get("/sites/corp/settings");
    assert.equal((await w.post("/sites/corp/settings", editing(html, { name: "別の名前" }))).status, 303);
    assert.equal((await w.active()).sites[0]?.environments.prod?.basicAuthSecret, "vg-s01-prod-basic");
  });

  test("画面を開いた後に同じサイトが変わっていれば 409 で、送った内容を読めて、設定は変わらない", async () => {
    const old = editing((await w.get("/sites/corp/settings")).html, { name: "後の人" });
    await w.post("/sites/corp/settings", editing((await w.get("/sites/corp/settings")).html, { name: "先の人" }));
    const r = await w.post("/sites/corp/settings", old);
    assert.equal(r.status, 409);
    assert.match(r.html, /先に別の変更が入りました/);
    assert.match(r.html, /後の人/);
    assert.doesNotMatch(r.html, /<form/);
    assert.equal((await w.active()).sites[0]?.name, "先の人");
  });

  test("別のサイトの変更が間に入っても、両方が残る", async () => {
    const corp = editing((await w.get("/sites/corp/settings")).html, { name: "会社" });
    await w.post("/sites/biz/settings", editing((await w.get("/sites/biz/settings")).html, { name: "業務" }));
    assert.equal((await w.post("/sites/corp/settings", corp)).status, 303);
    assert.deepEqual((await w.active()).sites.map((s) => s.name), ["会社", "業務"]);
  });

  test("詳細に状態や枠を書くと断る", async () => {
    const { html } = await w.get("/sites/corp/settings");
    for (const line of ["state: active", "slot: s03"]) {
      const r = await w.post("/sites/corp/settings", editing(html, { details: `${valueOf(html, "details")}\n${line}\n` }));
      assert.equal(r.status, 400, line);
      assert.match(r.html, /詳細に書けません/);
    }
  });

  const needs = () => w.logs.filter((l) => l.event === "site_needs_deployer").map((l) => l.fields["reason"]);

  test("ロールのあるサイトで、パスワードの使い道を決める項目を変えると、デプロイ担当の確認が要ることを画面とログに出す", async () => {
    const { html } = await w.get("/sites/biz/settings");
    const r = await w.post("/sites/biz/settings", editing(html, { viewports: ["tablet"] }));
    assert.equal(r.location, "/sites/biz/settings?done=saved.pin");
    assert.match((await w.get(r.location ?? "")).html, /デプロイ担当が確かめるまで、そのロール/);
    assert.deepEqual(needs(), ["pin"]);
  });

  test("初めてロールを足しても、確認が要ることを出す", async () => {
    const { html } = await w.get("/sites/biz/settings");
    const details = valueOf(html, "details");
    w = world(generation([siteInput, { ...bizInput, roles: [] }]));
    const without = (await w.get("/sites/biz/settings")).html;
    assert.equal((await w.post("/sites/biz/settings", editing(without, { details }))).location, "/sites/biz/settings?done=saved.pin");
    assert.deepEqual(needs(), ["pin"]);
  });

  test("使い道に関わらない項目だけの変更と、手で作るシークレットの無いサイトの変更では、確認を求めない", async () => {
    await w.post("/sites/biz/settings", editing((await w.get("/sites/biz/settings")).html, { name: "業務" }));
    await w.post("/sites/corp/settings", editing((await w.get("/sites/corp/settings")).html, { viewports: ["tablet"] }));
    assert.deepEqual([(await w.active()).sites.map((s) => s.name).includes("業務"), needs()], [true, []]);
  });

  test("固定の IP の枠のサイトの URL を変えると、デプロイ担当が許すまで撮れないことを画面とログに出し、ほかの枠では出さない", async () => {
    const move = async () => w.post("/sites/corp/settings", editing((await w.get("/sites/corp/settings")).html, { url: "https://moved.example.com" }));
    assert.equal((await move()).location, "/sites/corp/settings?done=saved");
    w = world(undefined, { staticEgressSlots: ["s01"] });
    const r = await move();
    assert.equal(r.location, "/sites/corp/settings?done=saved.egress");
    assert.match((await w.get(r.location ?? "")).html, /デプロイ担当が新しい URL を許すまで/);
    assert.deepEqual(needs(), ["egress"]);
  });

  test("ロールを消すと片付けが要ることを記録し、担当には、サイトが枠を離れたときに知らせる", async () => {
    const { html } = await w.get("/sites/biz/settings");
    const details = valueOf(html, "details").replace(/^roles:[\s\S]*?(?=^\w|(?![\s\S]))/m, "");
    assert.equal((await w.post("/sites/biz/settings", editing(html, { details }))).status, 303);
    assert.deepEqual((await w.active()).retired.map((r) => [r.slot, r.reason, r.cleanupRequired]), [["s02", "secrets_dropped", true]]);
    assert.ok(!needs().includes("cleanup"), "使っている枠では求めない");
    w.logs.length = 0;
    await w.post("/sites/biz/remove", { hash: await w.hashOf("biz") });
    assert.deepEqual(w.logs.filter((l) => l.event === "site_needs_deployer").map((l) => l.fields), [{ severity: "WARNING", siteId: "biz", reason: "cleanup" }]);
  });

  test("「後」を撮っていない「前」が使えなくなる変更は、撮った人を出して止まり、承知すれば保存する", async () => {
    w = world(undefined, { befores: [{ kind: "update-before", env: "prod" }] });
    const form = editing((await w.get("/sites/corp/settings")).html, { name: "改名" });
    const stopped = await w.post("/sites/corp/settings", form);
    assert.equal(stopped.status, 409);
    assert.match(stopped.html, /href="\/runs\/before-0"[\s\S]*taker@example\.com[\s\S]*name="dropBefores"/);
    assert.equal(valueOf(stopped.html, "name"), "改名");
    assert.deepEqual([w.generations(), w.records.size], [1, 0]);
    assert.equal((await w.post("/sites/corp/settings", { ...form, dropBefores: "yes", shownBefores: valueOf(stopped.html, "shownBefores") })).location, "/sites/corp/settings?done=saved");
  });

  test("確かめているあいだに別の「前」が撮られたら、承知していても、増えた分を出してもう一度止まる", async () => {
    w = world(undefined, { befores: [{ kind: "update-before", env: "prod" }, { kind: "update-before", env: "prod" }] });
    const form = { ...editing((await w.get("/sites/corp/settings")).html, { name: "改名" }), dropBefores: "yes" };
    const again = await w.post("/sites/corp/settings", { ...form, shownBefores: ["before-0"] });
    assert.deepEqual([again.status, w.generations()], [409, 1]);
    assert.match(again.html, /href="\/runs\/before-1"/);
    assert.equal((await w.post("/sites/corp/settings", { ...form, shownBefores: ["before-0", "before-1"] })).status, 303);
  });

  test("名前の前後の空白だけが違う保存は、設定を変えない", async () => {
    w = world(generation([{ ...siteInput, name: "会社 \n" }]));
    const { html } = await w.get("/sites/corp/settings");
    assert.equal((await w.post("/sites/corp/settings", editing(html, { name: "会社" }))).location, "/sites/corp/settings?done=unchanged");
  });

  test("全てのサイトを合わせて大きくなりすぎる保存は断る", async () => {
    const big = (id: string, slot: string) => ({ ...siteInput, id, slot, environments: { prod: { baseUrl: `https://${id}.example.com` } }, ignore: [{ selector: `.${"a".repeat(240_000)}` }] });
    w = world(generation([siteInput, big("b1", "s02"), big("b2", "s03"), big("b3", "s04")]));
    const r = await w.post("/sites/corp/settings", editing((await w.get("/sites/corp/settings")).html, { name: "元より長い名前にして大きくする" }));
    assert.deepEqual([r.status, w.generations()], [409, 1]);
    assert.match(r.html, /合わせた大きさが上限/);
    assert.equal((await w.post("/sites/b1/state", { hash: await w.hashOf("b1"), state: "paused" })).status, 303, "上限を超えていても、止められる");
    assert.equal((await w.post("/sites/corp/remove", { hash: await w.hashOf("corp") })).location, "/sites?done=removed", "減らす操作は、まだ上限を超えていても通す");
  });

  test("外すときも、使えなくなる「前」を出して止まる", async () => {
    w = world(undefined, { befores: [{ kind: "update-before", env: "prod" }] });
    const form = { hash: await w.hashOf("corp") };
    const stopped = await w.post("/sites/corp/remove", form);
    assert.deepEqual([stopped.status, /taker@example\.com/.test(stopped.html), (await w.active()).sites.length], [409, true, 2]);
    assert.equal((await w.post("/sites/corp/remove", { ...form, dropBefores: "yes", shownBefores: valueOf(stopped.html, "shownBefores") })).location, "/sites?done=removed");
  });

  test("撮影中の「前」と、撮り直しや直した版の確かめ直しに使う「前」でも止まる。比べ終えた・期限の切れた・前から組にできない「前」と、見守りの停止では止まらない", async () => {
    const rename = async () => (await w.post("/sites/corp/settings", editing((await w.get("/sites/corp/settings")).html, { name: "改名" }))).status;
    const one = (over: Partial<Before>) => ({ befores: [{ kind: "release-before", env: "stg", run: { stgVersionBefore: "v1" }, ...over } as const] });
    for (const over of [{ run: { state: "active" as const, completedAt: undefined } }, { after: { state: "active" } }, { after: { state: "rejected" } }, { after: { state: "notified", failedShards: ["corp_stg"] } }, { after: { state: "notified", unconfirmed: ["r1"] } }, { after: { state: "notified", visual: ["r1"] } }]) {
      w = world(undefined, one(over));
      assert.equal(await rename(), 409, JSON.stringify(over));
    }
    w = world(undefined, { ...one({}), latest: new Error("崩れた記録") });
    assert.equal(await rename(), 409, "デプロイの記録を読めない");
    w = world(undefined, { ...one({}), latest: { sha: "v2", recordedAt: Timestamp.fromMillis(NOW) } });
    assert.equal(await rename(), 303, "撮った後に本番に別の版が出た");
    for (const over of [{ after: { state: "notified" } }, { failedShards: ["corp_stg"] }, { run: { completedAt: Timestamp.fromMillis(NOW - 25 * 3_600_000) } }, { run: { configHashes: { corp: "old" } } }, { run: { state: "failed" as const } }]) {
      w = world(undefined, one(over));
      assert.equal(await rename(), 303, JSON.stringify(over));
    }
    w = world(undefined, one({}));
    assert.equal((await w.post("/sites/corp/state", { hash: await w.hashOf("corp"), state: "paused" })).status, 303);
  });

  test("「前」が残っているかを読めなければ、何も変えない", async () => {
    w = world(undefined, { befores: "unreadable" });
    assert.equal((await w.post("/sites/corp/settings", editing((await w.get("/sites/corp/settings")).html, { name: "改名" }))).status, 503);
    assert.equal(w.generations(), 1);
  });

  test("大きすぎる設定と長すぎる名前は、送った内容を残して断り、輪になった YAML は誤りとして出す", async () => {
    const { html } = await w.get("/sites/corp/settings");
    for (const [over, text] of [[{ details: `ignore: [{ selector: "${"あ".repeat(20_000)}" }]` }, /設定が大きすぎます/], [{ name: "あ".repeat(201) }, /名前：200 文字まで/], [{ details: "a: &a [*a]" }, /YAML として読めません/]] as const) {
      const r = await w.post("/sites/corp/settings", editing(html, over));
      assert.equal(r.status, 400, String(text));
      assert.match(r.html, text);
      for (const [name, value] of Object.entries(over)) assert.equal(valueOf(r.html, name), value);
    }
  });

  test("本番の無いサイトに本番を足すと準備中に戻り、そのことを出す", async () => {
    w = world(generation([{ ...siteInput, environments: { stg: { baseUrl: "https://stg.example.com" } } }]));
    const r = await w.post("/sites/corp/settings", editing((await w.get("/sites/corp/settings")).html, { url: "https://www.example.com" }));
    assert.equal(r.location, "/sites/corp/settings?done=saved.prod_added");
    assert.match((await w.get(r.location ?? "")).html, /準備中に戻りました/);
    assert.equal((await w.active()).sites[0]?.state, "onboarding");
  });

  test("本番の URL を消すと、毎朝の撮影が無くなったことを出す", async () => {
    w = world(generation([{ ...siteInput, environments: { prod: { baseUrl: "https://www.example.com" }, stg: { baseUrl: "https://stg.example.com" } } }]));
    const r = await w.post("/sites/corp/settings", editing((await w.get("/sites/corp/settings")).html, { url: "" }));
    assert.equal(r.location, "/sites/corp/settings?done=saved.prod_removed");
    assert.match((await w.get(r.location ?? "")).html, /毎朝の撮影は無くなりました/);
  });

  test("準備中のサイトの画面から、一番新しい撮影の結果へ移れる", async () => {
    w = world(generation([{ ...siteInput, state: "onboarding" }, bizInput]));
    w.prepared.set("s01", { state: "ready", siteId: "corp", preparedAt: new Date(NOW) });
    assert.match((await w.get("/sites/corp/settings")).html, /<a href="\/runs\/ops-corp-1">一番新しい撮影の結果<\/a>/);
    assert.doesNotMatch((await w.get("/sites/biz/settings")).html, /一番新しい撮影の結果/);
  });

  test("準備中のサイトの一番新しい撮影が失敗か拒否なら、案内のとおり「最初の撮影をする」を主なボタンにする", async () => {
    for (const [state, primary] of [["failed", true], ["rejected", true], ["active", false], ["finalized", false], [undefined, true]] as const) {
      w = world(generation([{ ...siteInput, state: "onboarding" }]), { lastRunState: state ?? "none" });
      w.prepared.set("s01", { state: "ready", siteId: "corp", preparedAt: new Date(NOW) });
      assert.equal(primaryButtons((await w.get("/sites/corp/settings")).html).includes("最初の撮影をする"), primary, String(state));
    }
  });

  test("準備中のサイトの一番新しい撮影を読めなくても画面を出し、撮り直しを勧めない", async () => {
    w = world(generation([{ ...siteInput, state: "onboarding" }]), { lastRunFails: true });
    w.prepared.set("s01", { state: "ready", siteId: "corp", preparedAt: new Date(NOW) });
    const { status, html } = await w.get("/sites/corp/settings");
    assert.equal(status, 200);
    assert.deepEqual(primaryButtons(html), ["保存する"]);
  });

  test("無いサイトは 404", async () => {
    assert.equal((await w.get("/sites/none/settings")).status, 404);
    assert.equal((await w.post("/sites/none/state", { hash: "0".repeat(64), state: "active" })).status, 404);
  });
});

describe("状態・最初の撮影・外す", () => {
  test("見守りを始めると日時が残り、止めても残る。もう一度止めても世代を作らない", async () => {
    w = world(generation([{ ...siteInput, state: "onboarding" }]));
    w.prepared.set("s01", { state: "ready", siteId: "corp", preparedAt: new Date(NOW) });
    assert.equal((await w.post("/sites/corp/state", { hash: await w.hashOf("corp"), state: "active" })).location, "/sites/corp/settings?done=started");
    assert.deepEqual([(await w.active()).sites[0]?.state, (await w.active()).activated], ["active", { corp: new Date(NOW).toISOString() }]);
    assert.equal((await w.post("/sites/corp/state", { hash: await w.hashOf("corp"), state: "paused" })).location, "/sites/corp/settings?done=paused");
    const before = w.generations();
    assert.equal((await w.post("/sites/corp/state", { hash: await w.hashOf("corp"), state: "paused" })).location, "/sites/corp/settings?done=unchanged");
    assert.equal(w.generations(), before);
  });

  test("準備中のサイトは止められない", async () => {
    w = world(generation([{ ...siteInput, state: "onboarding" }]));
    const r = await w.post("/sites/corp/state", { hash: await w.hashOf("corp"), state: "paused" });
    assert.equal(r.status, 409);
    assert.match(r.html, /準備中のサイトは止められません/);
    assert.doesNotMatch((await w.get("/sites/corp/settings")).html, /見守りを止める/);
  });

  test("最初の撮影は準備中のサイトだけで、同じ画面からの押し直しは同じ run になる", async () => {
    w = world(generation([{ ...siteInput, state: "onboarding" }, bizInput]));
    w.prepared.set("s01", { state: "ready", siteId: "corp", preparedAt: new Date(NOW) });
    const key = valueOf((await w.get("/sites/corp/settings")).html, "key");
    const [a, b] = [await w.post("/sites/corp/first-capture", { key }), await w.post("/sites/corp/first-capture", { key })];
    assert.deepEqual([a.status, a.location], [303, `/runs/ops-corp-${key.slice(4)}?exec=exec-1`]);
    assert.equal(a.location, b.location);
    assert.equal((await w.post("/sites/biz/first-capture", { key })).status, 409);
    assert.equal((await w.post("/sites/corp/first-capture", { key: "ops-x/../y" })).status, 400);
  });

  test("外すのは確認の画面を挟み、外した id では足せず、枠は空きに戻るまで一覧に出る", async () => {
    const confirm = await w.get("/sites/biz/remove");
    assert.match(confirm.html, /戻せません/);
    assert.match(confirm.html, /同じサイト id（biz）では、もう足せません/);
    const form = { hash: valueOf(confirm.html, "hash") };
    assert.equal((await w.post("/sites/biz/remove", form)).location, "/sites?done=removed");
    assert.equal((await w.post("/sites/biz/remove", form)).location, "/sites?done=gone", "送り直しを失敗に見せない");
    assert.deepEqual((await w.active()).sites.map((s) => s.id), ["corp"]);
    const list = await w.get("/sites");
    assert.match(list.html, /空き枠：2 \/ 4/);
    assert.match(list.html, /<strong>s02<\/strong>（biz：2026\/12\/10）[\s\S]*2026\/12\/19 までは使いません[\s\S]*vg-s02-[\s\S]*デプロイした後に、空きに戻ります/);
    const again = await w.post("/sites/new", adding({ siteId: "biz" }));
    assert.equal(again.status, 400);
    assert.match(again.html, /外したサイトが使っていました/);
  });

  test("外す画面は、止められるサイトにだけ、画面にあるボタンの名前で止めることを案内する", async () => {
    const stg = { environments: { stg: { baseUrl: "https://stg.example.com" } } };
    for (const [over, text] of [[{}, "見守りを止める"], [stg, "使うのを止める"], [{ state: "onboarding" }, undefined], [{ state: "paused" }, undefined]] as const) {
      w = world(generation([{ ...siteInput, ...over }]));
      assert.equal(/しばらく止めたいだけなら.*「(.+?)」/.exec((await w.get("/sites/corp/remove")).html)?.[1], text, JSON.stringify(over));
    }
  });

  test("固定の IP の枠は、一覧から外すまで使わないと出す", async () => {
    w = world(undefined, { staticEgressSlots: ["s03"] });
    const { html } = await w.get("/sites");
    assert.match(html, /空き枠：1 \/ 4/);
    assert.match(html, /<strong>s03<\/strong>[\s\S]*static_egress_slots/);
  });
});

describe("断る条件", () => {
  const posts = async () => [
    await w.post("/sites/new", adding()),
    await w.post("/sites/corp/settings", { hash: "0".repeat(64), name: "a", url: "https://www.example.com", viewports: "desktop", details: "" }),
    await w.post("/sites/corp/state", { hash: "0".repeat(64), state: "paused" }),
    await w.post("/sites/corp/remove", { hash: "0".repeat(64) }),
  ];

  test("移行の前の世代では、どの変更も断り、足す・直すフォームを出さない", async () => {
    const { slot: _s, ...old } = siteInput;
    w = world({ sites: [old], mattermostUsers: {} });
    for (const r of await posts()) {
      assert.equal(r.status, 409);
      assert.match(r.html, /移行が済むまで変更できません/);
    }
    for (const path of ["/sites", "/sites/new", "/sites/corp/settings"]) {
      const { html } = await w.get(path);
      assert.match(html, /移行が済むまで変更できません/, path);
      assert.doesNotMatch(html, /<form/, path);
    }
    assert.deepEqual([w.generations(), w.records.size], [1, 0]);
  });

  test("足すのを断ったときも、後から変えられない項目を含めて、送った内容を画面の言葉で出す", async () => {
    w = world(undefined, { deployLock: async () => ({ holder: "d@example.com", acquiredAt: new Date(NOW) }) });
    const { html } = await w.post("/sites/new", adding({ siteId: "myshop", dataClass: "confidential" }));
    for (const v of ["myshop", "写る", "PC、スマホ"]) assert.ok(html.includes(`<pre class="code">${v}</pre>`), v);
  });

  test("デプロイ中は 409 で、持ち主と始めた時刻を出す", async () => {
    w = world(undefined, { deployLock: async () => ({ holder: "deployer@example.com", acquiredAt: new Date("2026-12-10T02:30:00Z") }) });
    for (const r of await posts()) {
      assert.equal(r.status, 409);
      assert.match(r.html, /デプロイ中です。[\s\S]*deployer@example\.com が 2026\/12\/10 11:30/);
    }
    assert.equal(w.generations(), 1);
  });

  test("監査の記録を書けなければ、設定を変えない", async () => {
    w = world(undefined, { changes: { ...w.changes, begin: async () => { throw new Error("firestore down"); } } });
    const r = await w.post("/sites/new", adding());
    assert.equal(r.status, 503);
    assert.match(r.html, /何も変えていません/);
    assert.deepEqual([w.generations(), w.launched.length], [1, 0]);
  });

  test("切り替わったか分からなければ、成功とも失敗とも出さず、記録も不明のまま残す", async () => {
    const down = world();
    w = world(undefined, { config: { ...down.config, replaceIf: async () => { throw new Error("timeout"); } }, changes: down.changes });
    const form = adding();
    const r = await w.post("/sites/new", form);
    assert.equal(r.status, 502);
    assert.match(r.html, /確かめられませんでした/);
    assert.doesNotMatch(r.html, /変更できませんでした|保存していません/);
    assert.equal(down.records.get(form.key)?.outcome, "unknown");
  });

  test("設定を読めなければ 503", async () => {
    w = world(undefined, { config: { ...w.config, read: async () => ({ kind: "not_found" }) } });
    for (const path of ["/sites", "/sites/corp/settings"]) assert.equal((await w.get(path)).status, 503, path);
    assert.match((await w.get("/sites/new")).html, /サイト設定を読めませんでした/);
  });

  test("設定を読めない画面は、変更に失敗したとは言わず、同じ URL を開き直すリンクを出す", async () => {
    w = world(undefined, { config: { ...w.config, read: async () => ({ kind: "not_found" }) } });
    for (const [path, expected] of [["/sites?done=saved", 503], ["/sites/new", 200], ["/sites/corp/settings", 503], ["/sites/corp/remove", 503]] as const) {
      const { status, html } = await w.get(path);
      assert.equal(status, expected, path);
      assert.match(html, /<h1>画面を表示できませんでした<\/h1>\n<p class="box danger" role="alert">サイト設定を読めませんでした。しばらくしてから開き直してください。</, path);
      assert.ok(html.includes(`<a class="button" href="${path}">もう一度開く</a><a class="button" href="/">トップに戻る</a>`), path);
    }
    const { slot: _s, ...old } = siteInput;
    w = world({ sites: [old], mattermostUsers: {} });
    const moving = await w.get("/sites/corp/remove");
    assert.equal(moving.status, 409);
    assert.match(moving.html, /<h1>画面を表示できませんでした<\/h1>[\s\S]*<a class="button" href="\/sites">サイトの一覧を開く<\/a>/);
  });

  test("最初の撮影を始められなければ、変更に失敗したとは言わず、起動の失敗では始まっていないかを確かめさせる", async () => {
    const onboarding = generation([{ ...siteInput, state: "onboarding" }]);
    const TITLE = /<h1>チェックを始められませんでした<\/h1>/;
    w = world(onboarding);
    const unprepared = await w.post("/sites/corp/first-capture", { key: `ops-${randomUUID()}` });
    assert.equal(unprepared.status, 409);
    assert.match(unprepared.html, TITLE);
    assert.match(unprepared.html, /枠の準備が済んでいません/);
    w = world(onboarding, { launchFails: true });
    w.prepared.set("s01", { state: "ready", siteId: "corp", preparedAt: new Date(NOW) });
    const failed = await w.post("/sites/corp/first-capture", { key: `ops-${randomUUID()}` });
    assert.equal(failed.status, 502);
    assert.match(failed.html, TITLE);
    assert.match(failed.html, /押し直す前に、トップの「最近のチェック」に出ていないか確かめてください/);
    assert.match(failed.html, /<a class="button" href="\/">トップに戻る<\/a>/);
    assert.match((await w.get("/sites/corp/settings?done=capture_failed")).html, /押す前に、トップの「最近のチェック」に出ていないか確かめてください/);
  });

  test("誤りを直させるあいだに空き枠が無くなったら、送った内容を残して、枠が無いことを出す", async () => {
    w = world(undefined, { slots: ["s01", "s02"] });
    const r = await w.post("/sites/new", adding({ basicAuth: "on", basicUser: "viewer-name", name: "書いた名前" }));
    assert.equal(r.status, 400);
    assert.match(r.html, /空いている枠がありません/);
    assert.match(r.html, /<h2>送った内容（保存していません）<\/h2>[\s\S]*書いた名前/);
    assert.doesNotMatch(r.html, /viewer-name/);
  });

  test("画面の幅は 1 つ以上要ることを、欄の見出しに書く", async () => {
    for (const path of ["/sites/new", "/sites/corp/settings"]) assert.match((await w.get(path)).html, /<legend>画面の幅（1 つ以上） <span class="req">必須<\/span><\/legend>/, path);
  });

  test("消した部分が無ければ、詳細の見出しに消したことを書かない", async () => {
    w = world(undefined, { deployLock: async (): Promise<never> => { throw new Error("down"); } });
    assert.match((await w.post("/sites/new", adding({ details: "pages:\n  exclude: [/a]" }))).html, /<dt>詳細<\/dt>/);
  });

  test("誤りを直させる画面を出す途中で設定を読めなくなったら、送った内容を、認証情報を消して、消したことと一緒に出す", async () => {
    const details = "ignore:\n  - selector: //button[@type='submit']\n# https://user:pa ss@api.example.com/";
    /** 送った後、変更の検査までは読めて、出し直すときに読めなくなる */
    const failing = async (path: string, fieldsOf: (html: string) => Record<string, string | readonly string[]>) => {
      const ok = world();
      const { html } = await ok.get(path);
      let failed = false;
      let reads = 0;
      const readsForPlan = await (async () => {
        const counted = world(undefined, { config: { ...ok.config, read: async (...a: Parameters<typeof ok.config.read>) => (reads++, ok.config.read(...a)) } });
        await counted.post(path, fieldsOf(html));
        return reads / 2;
      })();
      reads = 0;
      w = world(undefined, { config: { ...ok.config, read: async (...a: Parameters<typeof ok.config.read>) => {
        failed ||= ++reads > readsForPlan;
        return failed ? { kind: "not_found" } : ok.config.read(...a);
      } } });
      return w.post(path, fieldsOf(html));
    };
    const half = { basicAuth: "on", basicUser: "viewer-name", details };
    for (const [r, status] of [[await failing("/sites/new", () => adding(half)), 400], [await failing("/sites/corp/settings", (html) => editing(html, half)), 503]] as const) {
      assert.equal(r.status, status);
      assert.match(r.html, /<h2>送った内容（保存していません）<\/h2>/);
      assert.doesNotMatch(r.html, /pa ss|viewer-name/);
      assert.match(r.html, /<dt>詳細（認証情報のように見える部分を消しました。写す前に確かめてください）<\/dt>/);
    }
  });

  test("足す・直す途中で予期しない例外が起きたら、できたか分からないことと、送った内容を認証情報を消して出す", async () => {
    const lock = { deployLock: async (): Promise<never> => { throw new Error("secret detail"); } };
    const secrets = { basicAuth: "on", basicUser: "viewer-name", basicPassword: "p4ss-word" };
    const details = "pages:\n  exclude: [/a]\n# https://user:pa ss@api.example.com/";
    w = world(undefined, lock);
    const added = await w.post("/sites/new", adding({ ...secrets, name: "書いた名前", url: "https://user:url-pass@www.new-shop.example.com", details }));
    w = world(undefined, lock);
    const edited = await w.post("/sites/corp/settings", editing((await w.get("/sites/corp/settings")).html, { ...secrets, name: "書いた名前", details }));
    for (const r of [added, edited]) {
      assert.equal(r.status, 500);
      assert.match(r.html, /<h1>変更できたか分かりません<\/h1>\n<p class="box warn"/);
      assert.match(r.html, /<h2>送った内容<\/h2>/);
      assert.match(r.html, /書いた名前/);
      assert.match(r.html, /exclude: \[\/a\]/);
      assert.match(r.html, /<a class="button" href="\/sites">サイトの一覧を開く<\/a>/);
      assert.doesNotMatch(r.html, /viewer-name|p4ss-word|url-pass|pa ss|secret detail/);
      assert.match(r.html, /<dt>詳細（認証情報のように見える部分を消しました。写す前に確かめてください）<\/dt>/);
      assert.ok(w.logs.some((l) => l.event === "web_error"));
    }
  });
});

describe("Basic 認証のパスワード", () => {
  const USER = "viewer";
  const PASS = "hunter2-secret";
  const basic = { basicAuth: "on", basicUser: USER, basicPassword: PASS };
  const S = prodBasicSecret("s01");
  const protectedSite = (over: Record<string, unknown> = {}) => ({ ...siteInput, environments: { prod: { baseUrl: "https://www.example.com", basicAuthSecret: S } }, ...over });
  const save = async (over: Readonly<Record<string, string | readonly string[]>>) => w.post("/sites/corp/settings", editing((await w.get("/sites/corp/settings")).html, over));
  const valueIn = (name = S) => JSON.parse(w.stored.get(name)?.value ?? "null") as unknown;
  const audits = () => [...w.records.values()].map((r) => `${r.action}:${r.outcome}`);

  test("足すと、送り先と値を枠のシークレットに書き、準備を済ませてから最初の撮影を始める", async () => {
    const r = await w.post("/sites/new", adding(basic));
    assert.match(r.location ?? "", /^\/runs\//);
    const name = prodBasicSecret("s03");
    assert.equal(w.stored.get(name)?.origin, "https://www.new-shop.example.com");
    assert.deepEqual(valueIn(name), { username: USER, password: PASS, origin: "https://www.new-shop.example.com" });
    assert.deepEqual(audits(), ["add:applied", "basic_auth:applied"]);
    assert.equal((await w.active()).sites[2]?.environments.prod?.basicAuthSecret, name);
  });

  test("Basic 認証の無いサイトも、足すと枠の古い値を使えなくして準備が済み、そのまま最初の撮影が始まる", async () => {
    w.stored.set(prodBasicSecret("s03"), { origin: "https://old.example.com", value: "{}", disabled: 0 });
    await w.post("/sites/new", adding());
    assert.deepEqual([w.stored.get(prodBasicSecret("s03")), w.launched.length, audits()], [{ disabled: 1 }, 1, ["add:applied"]]);
  });

  test("ユーザー名だけ・パスワードだけ・「要る」のない値・値の無い「要る」・本番の無い「要る」を断り、パスワードを画面に戻さない", async () => {
    const wrong: Readonly<Record<string, string>>[] = [{ ...basic, basicUser: "" }, { ...basic, basicPassword: "" }, { basicUser: USER, basicPassword: PASS }, { basicAuth: "on" }, { ...basic, url: "", siteId: "x", details: "environments: { stg: { baseUrl: https://stg.example.com } }" }];
    for (const over of wrong) {
      const r = await w.post("/sites/new", adding(over));
      assert.equal(r.status, 400, JSON.stringify(over));
      assert.match(r.html, /Basic 認証/);
      assert.ok(!r.html.includes(PASS));
    }
    assert.equal(w.stored.size, 0);
  });

  test("準備に失敗したサイトは、撮影も見守りも始められず、やり直すと始められる", async () => {
    for (const step of ["setOrigin", "replaceValue", "begin", "finish"]) {
      w = world(undefined, { secretFails: step });
      const r = await w.post("/sites/new", adding({ ...basic, siteId: "shop" }));
      assert.equal(r.location, "/sites/shop/settings?done=added.prepare_failed", step);
      const screen = (await w.get("/sites/shop/settings")).html;
      assert.match(screen, /準備をやり直す/);
      assert.match(screen, /まだ入れられていません/);
      assert.doesNotMatch(screen, /見守りを始める<\/button>|最初の撮影をする<\/button>/);
      const hash = await w.hashOf("shop");
      assert.equal((await w.post("/sites/shop/state", { hash, state: "active" })).status, 409);
      const refusedCapture = await w.post("/sites/shop/first-capture", { key: `ops-${randomUUID()}` });
      assert.deepEqual([refusedCapture.status, /準備をやり直す/.test(refusedCapture.html), w.launched.length], [409, true, 0]);
      w.box.secretFails = undefined;
      assert.equal((await w.post("/sites/shop/prepare", { hash })).status, 400, "値が要る");
      assert.equal((await w.post("/sites/shop/prepare", { hash, basicUser: USER, basicPassword: PASS })).location, "/sites/shop/settings?done=prepared");
      assert.equal((await w.post("/sites/shop/first-capture", { key: `ops-${randomUUID()}` })).status, 303);
      assert.equal((await w.post("/sites/shop/state", { hash, state: "active" })).status, 303);
    }
  });

  test("準備のやり直しは、画面を開いた後に設定が変わっていれば断り、準備中のサイトだけで使える", async () => {
    w = world(generation([protectedSite({ state: "onboarding" }), bizInput]));
    const old = await w.hashOf("corp");
    await save({ ...basic, url: "https://moved.example.com" });
    const values = { basicUser: USER, basicPassword: PASS };
    assert.equal((await w.post("/sites/corp/prepare", { hash: old, ...values })).status, 409);
    assert.equal((await w.post("/sites/biz/prepare", { hash: await w.hashOf("biz"), ...values })).status, 409);
  });

  test("設定を変えずにパスワードだけを入れ直せて、世代は増えず、入れた日時と人が出る", async () => {
    w = world(generation([protectedSite()]));
    const r = await save(basic);
    assert.equal(r.location, "/sites/corp/settings?done=secret_saved");
    assert.deepEqual([w.generations(), valueIn(), audits()], [1, { username: USER, password: PASS, origin: "https://www.example.com" }, ["basic_auth:applied"]]);
    assert.match((await w.get(r.location ?? "")).html, /数分おいて撮り直してください[\s\S]*設定済み（2026\/12\/10 12:00、dev@example\.com）/);
  });

  test("値を手で入れたサイトは「設定済み」だけを出し、パスワードの無い保存ではシークレットに触らない", async () => {
    w = world(generation([protectedSite()]));
    assert.match((await w.get("/sites/corp/settings")).html, /設定済み。/);
    assert.equal((await save({ name: "改名" })).location, "/sites/corp/settings?done=saved");
    assert.equal(w.stored.size, 0);
  });

  test("URL のドメインを変える保存は、パスワードが無ければ断り、あれば新しい送り先と一緒に書く", async () => {
    w = world(generation([protectedSite()]));
    const moved = { url: "https://moved.example.com" };
    assert.equal((await save(moved)).status, 400);
    assert.deepEqual([w.generations(), w.stored.size], [1, 0]);
    assert.equal((await save({ ...moved, ...basic })).location, "/sites/corp/settings?done=saved.secret_saved");
    assert.deepEqual([w.stored.get(S)?.origin, valueIn()], ["https://moved.example.com", { username: USER, password: PASS, origin: "https://moved.example.com" }]);
  });

  test("暗号化されない URL の準備中のサイトでは、準備のやり直しでも値を書かない", async () => {
    w = world(generation([{ ...siteInput, state: "onboarding", environments: { prod: { baseUrl: "http://www.example.com", basicAuthSecret: S } } }]));
    const r = await w.post("/sites/corp/prepare", { hash: await w.hashOf("corp"), basicUser: USER, basicPassword: PASS });
    assert.deepEqual([r.status, w.stored.size], [400, 0]);
  });

  test("暗号化されない URL では、Basic 認証を使わせない。手元では使える", async () => {
    const http = { ...basic, url: "http://www.new-shop.example.com" };
    const r = await w.post("/sites/new", adding(http));
    assert.deepEqual([r.status, w.stored.size], [400, 0]);
    assert.match(r.html, /https:\/\/ で始めてください/);
    assert.equal((await w.post("/sites/new", adding({ url: http.url }))).status, 303, "Basic 認証が無ければ足せる");
    w = world(undefined, { allowPrivateHosts: true });
    assert.equal((await w.post("/sites/new", adding(http))).status, 303);
  });

  test("値の操作を監査に残せなければ、入れる方は止め、使えなくする方は続けて、どちらだったかをログに残す", async () => {
    const refusing = (over: Parameters<typeof world>[1] = {}) => {
      const base = world(generation([protectedSite()]));
      return world(generation([protectedSite()]), { ...over, changes: { ...base.changes, begin: async (key, action, by, content) => {
        if (action === "basic_auth") throw new Error("firestore down");
        return base.changes.begin(key, action, by, content);
      } } });
    };
    w = refusing();
    assert.equal((await save(basic)).location, "/sites/corp/settings?done=secret_failed");
    assert.equal(w.stored.size, 0);
    await w.post("/sites/corp/remove", { hash: await w.hashOf("corp") });
    assert.deepEqual(w.stored.get(S), { disabled: 1 });
    assert.deepEqual(w.logs.filter((l) => l.event === "site_secret_record_failed").map((l) => l.fields["continued"]), [false, true]);
  });

  test("Basic 認証を外すと、値を使えなくして送り先を消し、監査に残す", async () => {
    w = world(generation([protectedSite()]));
    await save(basic);
    const { basicAuth: _on, ...form } = editing((await w.get("/sites/corp/settings")).html) as Record<string, string | string[]>;
    assert.equal((await w.post("/sites/corp/settings", form)).location, "/sites/corp/settings?done=saved.secret_cleared");
    assert.deepEqual([w.stored.get(S), (await w.active()).sites[0]?.environments.prod?.basicAuthSecret], [{ disabled: 1 }, undefined]);
    assert.deepEqual(audits(), ["basic_auth:applied", "edit:applied", "basic_auth:applied"]);
  });

  test("値を使えなくする操作に失敗すると、そのことを出し続け、保存し直すとやり直す", async () => {
    w = world(generation([protectedSite()]));
    await save(basic);
    w.box.secretFails = "disableAll";
    const { basicAuth: _on, ...form } = editing((await w.get("/sites/corp/settings")).html) as Record<string, string | string[]>;
    assert.equal((await w.post("/sites/corp/settings", form)).location, "/sites/corp/settings?done=saved.clear_failed");
    assert.match((await w.get("/sites/corp/settings")).html, /まだ使えなくできていません/);
    assert.equal((await save({})).location, "/sites/corp/settings?done=clear_failed");
    w.box.secretFails = undefined;
    assert.equal((await save({})).location, "/sites/corp/settings?done=secret_cleared");
    assert.deepEqual(w.stored.get(S), { disabled: 1 });
    assert.doesNotMatch((await w.get("/sites/corp/settings")).html, /まだ使えなくできていません/);
  });

  test("見守り中のサイトで書き込みに失敗すると、設定は変わったことと入れ直しが要ることを出し、監査で分かる", async () => {
    w = world(generation([protectedSite()]), { secretFails: "replaceValue" });
    const r = await save({ ...basic, name: "改名" });
    assert.equal(r.location, "/sites/corp/settings?done=saved.secret_failed");
    assert.match((await w.get(r.location ?? "")).html, /入れ直すまで、撮影が Basic 認証で失敗することがあります/);
    assert.match((await w.get("/sites/corp/settings")).html, /まだ入れられていません/, "開き直しても分かる");
    assert.deepEqual(audits(), ["edit:applied", "basic_auth:unknown"], "版を足した後の失敗かもしれない");
    assert.deepEqual(w.logs.filter((l) => l.event === "site_secret_failed").map((l) => l.fields), [{ severity: "ERROR", siteId: "corp", step: "replace_value", code: 7 }]);
  });

  test("一度準備の済んだ準備中のサイトでも、入れ直しが途中で失敗すると、また撮影を止める", async () => {
    w = world(generation([protectedSite({ state: "onboarding" })]));
    await save(basic);
    w.box.secretFails = "replaceValue";
    assert.equal((await save(basic)).location, "/sites/corp/settings?done=prepare_failed");
    assert.equal((await w.post("/sites/corp/first-capture", { key: `ops-${randomUUID()}` })).status, 409);
  });

  test("値を使えなくできないままのサイトを外すと、もう一度使えなくし、監査に残す。使っていなかったサイトでも枠を空にする", async () => {
    w = world(generation([protectedSite()]));
    await save(basic);
    w.box.secretFails = "disableAll";
    const { basicAuth: _on, ...form } = editing((await w.get("/sites/corp/settings")).html) as Record<string, string | string[]>;
    await w.post("/sites/corp/settings", form);
    w.box.secretFails = undefined;
    assert.equal((await w.post("/sites/corp/remove", { hash: await w.hashOf("corp") })).location, "/sites?done=removed");
    assert.deepEqual([w.stored.get(S), audits().slice(-2)], [{ disabled: 1 }, ["remove:applied", "basic_auth:applied"]]);
    w = world();
    w.stored.set(S, { value: "{}", origin: "https://www.example.com", disabled: 0 });
    await w.post("/sites/corp/remove", { hash: await w.hashOf("corp") });
    assert.deepEqual([w.stored.get(S), audits()], [{ disabled: 1 }, ["remove:applied"]]);
  });

  test("途中の印を書けなくても、使えなくする操作は行う", async () => {
    w = world(generation([protectedSite()]), { secretFails: "begin" });
    w.stored.set(S, { value: "{}", origin: "https://www.example.com", disabled: 0 });
    const { basicAuth: _on, ...form } = editing((await w.get("/sites/corp/settings")).html) as Record<string, string | string[]>;
    assert.equal((await w.post("/sites/corp/settings", form)).location, "/sites/corp/settings?done=saved.secret_cleared");
    assert.deepEqual(w.stored.get(S), { disabled: 1 });
  });

  test("何も書かずに失敗した入れ直しは、監査で「反映しなかった」と分かり、準備の済んだサイトでは保存し直すよう出す", async () => {
    w = world(generation([protectedSite({ state: "onboarding" })]));
    await save(basic);
    w.box.secretFails = "begin";
    assert.equal((await save(basic)).location, "/sites/corp/settings?done=secret_failed");
    assert.deepEqual(audits(), ["basic_auth:applied", "basic_auth:not_applied"]);
  });

  test("「:」を含むユーザー名を断る", async () => {
    w = world(generation([protectedSite()]));
    assert.match((await save({ ...basic, basicUser: "a:b" })).html, /「:」は使えません/);
  });

  test("設定を読めなければ、準備を確かめずに見守りを始めない", async () => {
    const base = world(generation([protectedSite({ state: "onboarding" })]));
    let reads = 0;
    w = world(undefined, { config: { ...base.config, read: async (...a) => (reads++ === 0 ? { kind: "not_found" } : base.config.read(...a)) } });
    assert.equal((await w.post("/sites/corp/state", { hash: "0".repeat(64), state: "active" })).status, 503);
  });

  test("設定を切り替えられなかった保存は、シークレットに触らない", async () => {
    w = world(generation([protectedSite()]), { deployLock: async () => ({ holder: "d@example.com", acquiredAt: new Date(NOW) }) });
    const r = await save({ ...basic, name: "改名" });
    assert.deepEqual([r.status, w.stored.size, r.html.includes(PASS)], [409, 0, false]);
  });

  test("サイトを外すと値を使えなくし、本番の Basic 認証だけなら担当の片付けを求めない。失敗しても外れて、そのことを出す", async () => {
    for (const [secretFails, done] of [[undefined, "removed"], ["disableAll", "removed_secret_left"]] as const) {
      w = world(generation([protectedSite()]), secretFails === undefined ? {} : { secretFails });
      assert.equal((await w.post("/sites/corp/remove", { hash: await w.hashOf("corp") })).location, `/sites?done=${done}`);
      assert.deepEqual((await w.active()).retired.map((r) => r.cleanupRequired), [false]);
      assert.deepEqual(audits(), ["remove:applied", secretFails === undefined ? "basic_auth:applied" : "basic_auth:unknown"]);
    }
    assert.match((await w.get("/sites?done=removed_secret_left")).html, /無効にできませんでした/);
  });

  test("画面・記録・ログ・世代のどこにも、パスワードを残さない", async () => {
    const seen: string[] = [];
    for (const secretFails of [undefined, "replaceValue"]) {
      w = world(undefined, secretFails === undefined ? {} : { secretFails });
      const forms: Readonly<Record<string, string>>[] = [{}, { name: "" }, { details: "a: [" }];
      for (const over of forms) seen.push((await w.post("/sites/new", adding({ ...basic, siteId: "shop", ...over }))).html);
      seen.push((await w.get("/sites/shop/settings")).html, JSON.stringify([...w.records]), JSON.stringify(w.logs), JSON.stringify([...w.prepared]), JSON.stringify([...w.bucket.objects.values()].map((o) => Buffer.from(o.bytes).toString())));
    }
    assert.ok(seen.every((text) => !text.includes(PASS)));
  });

  test("前のサイトの準備の記録と、別の送り先に入れた値の記録では、準備済みにしない", async () => {
    const [site] = (await world(generation([protectedSite()])).active()).sites;
    assert.ok(site);
    const at = { state: "ready", preparedAt: new Date(NOW) } as const;
    const cases: [Preparation | undefined, boolean][] = [[undefined, false], [{ state: "pending", siteId: "corp" }, false], [{ siteId: "other", origin: "https://www.example.com", ...at }, false], [{ siteId: "corp", origin: "https://old.example.com", ...at }, false], [{ siteId: "corp", ...at }, false], [{ siteId: "corp", origin: "https://www.example.com", ...at }, true]];
    for (const [record, ok] of cases) assert.equal(slotPrepared(record, site), ok, JSON.stringify(record));
  });
});

describe("操作の後の文と状態の見た目", () => {
  test("操作の後の文は、済んだこと・注意・失敗を枠の種類で分ける", async () => {
    const tones = {
      "/sites": { ok: ["removed"], warn: ["removed_secret_left", "not_added"], info: ["gone"], danger: [] },
      "/sites/corp/settings": {
        ok: ["saved", "added", "prepared", "secret_saved", "secret_cleared", "started", "used", "paused"],
        warn: ["already_added", "prod_added", "prod_removed", "pin", "egress"],
        info: ["unchanged"],
        danger: ["prepare_failed", "secret_failed", "clear_failed", "capture_failed"],
      },
    } as const;
    for (const [path, byTone] of Object.entries(tones)) {
      for (const [tone, codes] of Object.entries(byTone)) {
        for (const code of codes) assert.match((await w.get(`${path}?done=${code}`)).html, new RegExp(`<p class="${tone === "info" ? "box" : `box ${tone}`}" role="status">`), code);
      }
    }
  });

  test("サイトの一覧は、状態を言葉と印で出し、値に見出しの名前を付ける。サイトが無ければそう書く", async () => {
    const stg = { environments: { stg: { baseUrl: "https://stg.example.com" } } };
    w = world(generation([
      siteInput, { ...siteInput, id: "stgonly", slot: "s02", ...stg }, { ...siteInput, id: "ready", slot: "s03", state: "onboarding" }, { ...siteInput, id: "off", slot: "s04", state: "paused" },
    ]), { slots: ["s01", "s02", "s03", "s04"] });
    const { html } = await w.get("/sites");
    assert.deepEqual([...html.matchAll(/data-label="状態"><span class="([^"]+)">([^<]+)</g)].map((m) => [m[1], m[2]]), [
      ["badge ok", "見守り中"], ["badge", "使用中（毎朝の撮影はありません）"], ["badge warn", "準備中（毎朝は撮りません）"], ["badge warn", "停止中（毎朝は撮りません）"],
    ]);
    assert.doesNotMatch(html, /<td(?![^>]*data-label)/);
    w = world(generation([]));
    assert.match((await w.get("/sites")).html, /サイトはまだありません/);
  });
});

describe("サイトの画面のボタン・枠・必須の印", () => {
  const site = Result.unwrap(parseSite(siteInput));
  const withPassword = Result.unwrap(parseSite({ ...siteInput, environments: { prod: { baseUrl: "https://www.example.com", basicAuthSecret: "vg-s01-prod-basic" } } }));
  const form = { name: "会社 HP", url: "https://www.example.com", basicAuth: false, viewports: ["desktop"], details: "" };
  const problems = { texts: ["URL：https:// から書いてください"], detailsOpen: false };
  const befores = [{ runId: "b1", kind: "update-before", startedAt: new Date(NOW), by: "dev@example.com" }] as const;
  const screen = async (over: Partial<SitePageInput> = {}) => String(await sitePage({
    site, form, hash: "h", captureKey: "k", beforeSlots: false, notices: [], prepared: true, basic: { kind: "unused" }, shootNext: true, ...over,
  }));

  test("主なボタンは「保存する」と、準備中に次に押すものだけ。撮った後の「見守りを始める」は、結果を承認する前に押させないよう主にしない", async () => {
    const onboarding = { ...site, state: "onboarding" } as const;
    const cases: readonly (readonly [string, Partial<SitePageInput>, readonly string[]])[] = [
      ["見守り中", {}, ["保存する"]],
      ["停止中", { site: { ...site, state: "paused" } }, ["保存する"]],
      ["準備中で撮影の前", { site: onboarding }, ["最初の撮影をする", "保存する"]],
      ["準備中で撮影の後", { site: onboarding, lastRunId: "r1", shootNext: false }, ["保存する"]],
      ["準備中で撮影の失敗の後", { site: onboarding, lastRunId: "r1" }, ["最初の撮影をする", "保存する"]],
      ["枠の準備の前", { site: { ...withPassword, state: "onboarding" }, prepared: false }, ["準備をやり直す", "保存する"]],
    ];
    for (const [name, over, expected] of cases) {
      const out = await screen(over);
      assert.deepEqual(primaryButtons(out), expected, name);
      assert.deepEqual(dangerButtons(out), [], name);
      assert.deepEqual(unmarkedRequired(out), [], name);
    }
  });

  test("足す画面の主なボタンは 1 つで、足せないときは一覧へ戻るボタンの形のリンクだけを出す", async () => {
    const blank = { ...form, siteId: "", dataClass: "public" };
    const out = String(await newSitePage({ form: blank, key: "k", free: 1 }));
    assert.deepEqual(primaryButtons(out), ["足して最初の撮影をする"]);
    assert.match(out, /「要る」にしたら、両方を書いてください/);
    assert.deepEqual(unmarkedRequired(out), []);
    for (const over of [{ free: 0 }, { free: 1, blocked: "移行中です" }]) {
      const blocked = String(await newSitePage({ form: blank, key: "k", ...over }));
      assert.doesNotMatch(blocked, /<form|<button/);
      assert.match(blocked, /<a class="button" href="\/sites">サイトの一覧に戻る<\/a>/);
    }
  });

  test("「外す」だけを戻せない操作のボタンにし、戻るリンクを別に置く", async () => {
    for (const over of [{}, { befores }]) {
      const out = String(await removePage({ site, hash: "h", ...over }));
      assert.deepEqual([dangerButtons(out), primaryButtons(out)], [["外す"], []]);
      assert.match(out, /<\/section>\n<p><a class="button" href="\/sites\/corp\/settings">外さずに戻る<\/a><\/p>/);
      assert.deepEqual(unmarkedRequired(out), []);
    }
  });

  test("保存できなかったこと・断ったことは失敗の枠、変更できたか分からないことは注意の枠で出す", async () => {
    assert.match(await screen({ problems, befores }), /<section class="box danger" role="alert"[^>]*data-problems>\n<h2>保存できませんでした/);
    assert.deepEqual(unmarkedRequired(await screen({ problems, befores })), [], "「使えなくなってよい」にも必須と書く");
    const next = { href: "/sites", text: "サイトの一覧を開く" };
    assert.match(String(await refusedPage({ text: "断りました", next })), /<p class="box danger" role="alert">断りました<\/p>\n<p class="buttons"><a class="button" href="\/sites">/);
    assert.match(String(await refusedPage({ text: "分かりません", next, uncertain: true })), /<p class="box warn" role="alert">分かりません<\/p>/);
    assert.match(String(await notFoundPage()), /<a class="button" href="\/">トップに戻る<\/a>/);
  });
});
