import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import { Readable } from "node:stream";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Timestamp } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { decisionInputSchema, type BatchReport, type DecisionError } from "@vg/shared/approvals";
import { cachedUsers, createApp, jsonLog, type AppDeps, type Decide, type DecideBatch, type Entrance } from "../src/app.ts";
import { pendingPage } from "../src/update-views.ts";
import type { ReleasePort, ReleaseView } from "../src/deploy.ts";
import {
  approvalViewSchema, resultViewSchema, runViewSchema, shardViewSchema, summaryViewSchema,
  type Blobs, type ResultView, type RunPage, type WebData,
} from "../src/data.ts";
import { IAP_ISSUER, IAP_JWT_HEADER, type Verify } from "../src/iap.ts";
import { PAGE_HEADERS } from "../src/http.ts";
import type { ExecutionState, Launcher } from "../src/launch.ts";
import type { SitesPort } from "../src/sites.ts";
import { configHash, parseSite } from "@vg/shared/config";
import type { LatestDeployment } from "@vg/shared/release";
import { prepareOutcomeDocSchema } from "@vg/shared/store";
import { approvalDoc, biz, bizInput, counts, PAGE_KEY, primaryButtons, resultDoc, rid, runDoc, shardDoc, site, summaryDoc, T0, T1, unlabeledCells, unmarkedRequired } from "./fixtures.ts";

const app = fileURLToPath(new URL("../src/app.ts", import.meta.url));
const AUDIENCE = "/projects/123/locations/asia-northeast1/services/vg-web";
const startEnv = { ...process.env, PORT: "0", GOOGLE_CLOUD_PROJECT: "demo-vg-test", VG_IAP_AUDIENCE: AUDIENCE, VG_IAP_PUBLIC_KEYS: undefined, K_SERVICE: undefined, FIRESTORE_EMULATOR_HOST: undefined };

describe("起動", () => {
  test("--self-check は @vg/shared の定数を読み、ok を出して 0 で終わる", () => {
    const r = spawnSync(process.execPath, [app, "--self-check"], { encoding: "utf8" });
    assert.equal(r.stdout, "ok desktop,mobile,tablet\n");
    assert.equal(r.status, 0);
  });

  test("SIGTERM を受けたら、待ち受けを閉じて 0 で終わる", async () => {
    const child = spawn(process.execPath, [app], { env: startEnv });
    const exited = once(child, "exit");
    await Promise.race([once(child.stdout, "data"), exited.then(() => assert.fail("待ち受ける前に終わった"))]);
    child.kill("SIGTERM");
    const [code] = await exited;
    assert.equal(code, 0);
  });

  test("引数なしでは PORT で待ち受け、IAP の JWT が無い要求には 401 を返す", async (t) => {
    const child = spawn(process.execPath, [app], { env: startEnv });
    t.after(() => child.kill());
    const [line] = await once(child.stdout, "data");
    const port = /listening on (\d+)/.exec(String(line))?.[1];
    assert.ok(port, String(line));
    for (const path of ["/", "/any/path", "/files/artifacts/a.png"]) {
      const res: Response = await fetch(`http://127.0.0.1:${port}${path}`);
      assert.equal(res.status, 401, path);
    }
  });

  test("VG_IAP_PUBLIC_KEYS の鍵で署名した、VG_IAP_AUDIENCE 宛ての JWT は、本物の入口を通って受け付けられる", async (t) => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const iat = Math.floor(Date.now() / 1000);
    const input = `${b64({ alg: "ES256", kid: "k1" })}.${b64({ iss: IAP_ISSUER, aud: AUDIENCE, iat, exp: iat + 600, sub: "accounts.google.com:1", email: "dev@example.com" })}`;
    const token = `${input}.${sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
    const keys = JSON.stringify({ k1: publicKey.export({ type: "spki", format: "pem" }).toString() });
    const child = spawn(process.execPath, [app], { env: { ...startEnv, VG_IAP_PUBLIC_KEYS: keys } });
    t.after(() => child.kill());
    const [line] = await once(child.stdout, "data");
    const port = /listening on (\d+)/.exec(String(line))?.[1];
    assert.ok(port, String(line));
    const ok: Response = await fetch(`http://127.0.0.1:${port}/static/app.css`, { headers: { [IAP_JWT_HEADER]: token } });
    assert.equal(ok.status, 200);
    const other: Response = await fetch(`http://127.0.0.1:${port}/static/app.css`, { headers: { [IAP_JWT_HEADER]: `${token}x` } });
    assert.equal(other.status, 401);
  });

  test("PORT が 0〜65535 の整数でなければ、待ち受けずに理由を出して 1 で終わる", () => {
    for (const port of ["", "abc", "70000", "8080.5"]) {
      const r = spawnSync(process.execPath, [app], { encoding: "utf8", env: { ...startEnv, PORT: port }, timeout: 10_000 });
      assert.match(r.stderr, /^PORT は 0〜65535 の整数で指定してください/, port);
      assert.equal(r.status, 1, port);
    }
  });

  test("PORT も VG_IAP_AUDIENCE も VG_PLATFORM も誤りなら、PORT の誤りを出す", () => {
    const r = spawnSync(process.execPath, [app], { encoding: "utf8", env: { ...startEnv, PORT: "abc", VG_IAP_AUDIENCE: "", VG_PLATFORM: "aws" }, timeout: 10_000 });
    assert.match(r.stderr, /^PORT は/);
    assert.equal(r.status, 1);
  });

  test("VG_IAP_AUDIENCE が無い・形が違うと、待ち受けずに理由を出して 1 で終わる", () => {
    for (const audience of [undefined, "", "vg-web", "/projects/x/locations/asia-northeast1/services/vg-web"]) {
      const r = spawnSync(process.execPath, [app], { encoding: "utf8", env: { ...startEnv, VG_IAP_AUDIENCE: audience }, timeout: 10_000 });
      assert.match(r.stderr, /VG_IAP_AUDIENCE は/, String(audience));
      assert.equal(r.status, 1, String(audience));
    }
  });

  const loginEnv = {
    VG_LOGIN_MATTERMOST_URL: "https://mattermost.example.com", VG_LOGIN_CLIENT_ID: "c".repeat(26), VG_LOGIN_CLIENT_SECRET: "s".repeat(26), VG_LOGIN_TEAM_ID: "t".repeat(26),
    VG_LOGIN_ORIGIN: "https://vg.example.com", VG_LOGIN_SESSION_KEY: "k".repeat(43),
  };

  test("ログインの方法が両方ある・設定が欠けていると、待ち受けずに 1 で終わり、値を出さない", () => {
    for (const env of [{ ...startEnv, ...loginEnv }, { ...startEnv, ...loginEnv, VG_IAP_AUDIENCE: undefined, VG_LOGIN_SESSION_KEY: undefined }]) {
      const r = spawnSync(process.execPath, [app], { encoding: "utf8", env, timeout: 10_000 });
      assert.match(r.stderr, /VG_LOGIN_/);
      assert.doesNotMatch(r.stderr, /ssssss|kkkkkk/);
      assert.equal(r.status, 1);
    }
  });

  test("VG_LOGIN_* だけなら Mattermost の方法で待ち受け、IAP のヘッダーでは入れず、画面を開くと Mattermost へ移る", async (t) => {
    const child = spawn(process.execPath, [app], { env: { ...startEnv, ...loginEnv, VG_IAP_AUDIENCE: undefined } });
    t.after(() => child.kill());
    const [line] = await once(child.stdout, "data");
    const port = Number(/listening on (\d+)/.exec(String(line))?.[1]);
    // fetch を使わないのは、差し替えた Host を捨てて送るため
    const get = (headers: Readonly<Record<string, string>>) => new Promise<Readonly<{ status: number | undefined; refresh: string | undefined }>>((done, reject) => {
      request({ host: "127.0.0.1", port, path: "/", headers: { host: "vg.example.com", ...headers } }, (res) => { res.resume(); done({ status: res.statusCode, refresh: res.headers.refresh as string | undefined }); }).on("error", reject).end();
    });
    const opened = await get({ accept: "text/html", [IAP_JWT_HEADER]: "ok" });
    assert.equal(opened.status, 200);
    assert.match(opened.refresh ?? "", /^0; url=https:\/\/mattermost\.example\.com\/oauth\/authorize\?/);
    assert.equal((await get({ accept: "*/*" })).status, 401);
  });

  test("VG_PLATFORM が知らない値なら、待ち受けずに理由を出して 1 で終わる", () => {
    const r = spawnSync(process.execPath, [app], { encoding: "utf8", env: { ...startEnv, VG_PLATFORM: "aws" }, timeout: 10_000 });
    assert.match(r.stderr, /^VG_PLATFORM に使えるのは/);
    assert.equal(r.status, 1);
  });

  test("手元でエミュレーターの指定が無ければ、待ち受けずに理由を出して 1 で終わる", () => {
    const r = spawnSync(process.execPath, [app], { encoding: "utf8", env: { ...startEnv, VG_PLATFORM: "local", VG_LOCAL_DIR: "/tmp/x" }, timeout: 10_000 });
    assert.match(r.stderr, /^GCP のプロジェクトか、手元のエミュレーターを決められません: .*FIRESTORE_EMULATOR_HOST.*\n$/);
    assert.equal(r.status, 1);
  });

  test("Cloud Run（K_SERVICE がある）で VG_IAP_PUBLIC_KEYS があると、待ち受けずに 1 で終わる", () => {
    const keys = JSON.stringify({ k: "-----BEGIN PUBLIC KEY-----\nx\n-----END PUBLIC KEY-----\n" });
    const r = spawnSync(process.execPath, [app], { encoding: "utf8", env: { ...startEnv, VG_IAP_PUBLIC_KEYS: keys, K_SERVICE: "vg-web" }, timeout: 10_000 });
    assert.match(r.stderr, /VG_IAP_PUBLIC_KEYS はテスト用です/);
    assert.equal(r.status, 1);
  });
});

// ---- 偽の data・blobs ----

const RUN = "daily-20261201-1";
const BEFORE = "ui-corp-update-before-0";
const AFTER = "ui-corp-update-after-0";
const ID = rid();

type Docs = Readonly<{
  runs: Readonly<Record<string, Readonly<{ run: Record<string, unknown>; summary?: Record<string, unknown>; shards: Record<string, Record<string, unknown>>; results: Record<string, Record<string, unknown>> }>>>;
  outcomes?: Readonly<Record<string, Record<string, unknown>>>;
}>;

function fakeData(
  docs: Docs,
  opts: Readonly<{ failSite?: string; failResults?: boolean; sites?: readonly typeof site[] | null; latest?: LatestDeployment | Error; failAfters?: boolean }> = {},
): WebData & { reads: string[] } {
  const reads: string[] = [];
  const pageOf = (id: string): RunPage | undefined => {
    const d = docs.runs[id];
    if (d === undefined) return undefined;
    return {
      id,
      run: runViewSchema.parse(d.run),
      ...(d.summary === undefined ? {} : { summary: summaryViewSchema.parse(d.summary) }),
      shards: Object.fromEntries(Object.entries(d.shards).map(([k, v]) => [k, shardViewSchema.parse(v)])),
    };
  };
  const resultOf = (runId: string, id: string): ResultView | undefined => {
    const r = docs.runs[runId]?.results[id];
    return r === undefined ? undefined : resultViewSchema.parse(r);
  };
  return {
    reads,
    recentRuns: async () => Object.keys(docs.runs).flatMap((id) => { const p = pageOf(id); return p === undefined ? [] : [{ id, run: p.run }]; }),
    latestDailyRuns: async (siteId) => {
      if (siteId === opts.failSite) throw new Error("broken run");
      return Object.keys(docs.runs).flatMap((id) => { const p = pageOf(id); return p !== undefined && p.run.kind === "daily" && p.run.siteIds.includes(siteId) ? [{ id, run: p.run }] : []; });
    },
    run: async (id) => (reads.push(`run ${id}`), pageOf(id)),
    summary: async (id) => (reads.push(`summary ${id}`), pageOf(id)?.summary),
    results: async (p) => {
      if (opts.failResults === true) throw new Error("broken list");
      return Object.entries(docs.runs[p.id]?.results ?? {}).map(([id, r]) => ({ id, result: resultViewSchema.parse(r) }));
    },
    result: async (runId, id) => (reads.push(`result ${runId} ${id}`), resultOf(runId, id)),
    // 差し戻しにするのは、確認待ちに残る判断の行で、画面の数え方を変えずに履歴を出すため
    approvals: async (runId) => (reads.push(`approvals ${runId}`), [{ ...approvalViewSchema.parse(approvalDoc({ resultId: ID, at: T1, decision: "reject" })), auditId: "a1" }]),
    sites: async () => (opts.sites === null ? undefined : (opts.sites ?? [site])),
    befores: async (kind, siteId, env, limit) => {
      reads.push(`befores ${kind} ${siteId} ${env} ${limit}`);
      // 本物と同じく、形の崩れた run は外す
      return Object.entries(docs.runs).flatMap(([id, d]) => {
        const r = runViewSchema.safeParse(d.run);
        return r.success && r.data.kind === kind && r.data.siteIds.includes(siteId) && r.data.env === env ? [{ id, run: r.data }] : [];
      }).sort((a, b) => b.run.startedAt.toMillis() - a.run.startedAt.toMillis()).slice(0, limit);
    },
    beforeDocs: async (id) => {
      reads.push(`beforeDocs ${id}`);
      const d = docs.runs[id];
      if (d === undefined) return { run: undefined, summary: undefined };
      const run = runViewSchema.safeParse(d.run);
      // 本物と同じく、組の条件に使う failedShards だけを厳しく読む
      const fs = d.summary?.["failedShards"];
      const perSite = summaryViewSchema.safeParse(d.summary).data?.perSite;
      const summary = d.summary === undefined ? undefined : Array.isArray(fs) ? { failedShards: fs.map(String), ...(perSite === undefined ? {} : { perSite }) } : "malformed";
      return { run: run.success ? run.data : "malformed", summary };
    },
    afterRunsOf: async (beforeRunId) => {
      reads.push(`afterRunsOf ${beforeRunId}`);
      return Object.entries(docs.runs).flatMap(([id, d]) => (d.run["beforeRunId"] === beforeRunId ? [{ id, kind: String(d.run["kind"]), state: String(d.run["state"]) }] : []));
    },
    latestDeployment: async (siteId) => {
      reads.push(`latestDeployment ${siteId}`);
      if (opts.latest instanceof Error) throw opts.latest;
      return opts.latest;
    },
    releaseAfters: async (siteId, limit) => {
      reads.push(`releaseAfters ${siteId} ${limit}`);
      if (opts.failAfters === true) throw new Error("afters down");
      return Object.entries(docs.runs).flatMap(([id, d]) => {
        const r = runViewSchema.safeParse(d.run);
        return r.success && r.data.kind === "release-after" && r.data.siteIds.includes(siteId) ? [{ id, run: r.data }] : [];
      }).sort((a, b) => b.run.startedAt.toMillis() - a.run.startedAt.toMillis()).slice(0, limit);
    },
    prepareOutcome: async (execId) => {
      reads.push(`prepareOutcome ${execId}`);
      const o = docs.outcomes?.[execId];
      return o === undefined ? undefined : prepareOutcomeDocSchema.parse(o);
    },
  };
}

function fakeBlobs(objects: Readonly<Record<string, string>>, failing: ReadonlySet<string> = new Set()): Blobs & { opened: string[]; streams: Readable[] } {
  const opened: string[] = [];
  const streams: Readable[] = [];
  const bucket = (of: "artifacts" | "baselines") => ({
    open: async (name: string) => {
      const key = `${of}/${name}`;
      opened.push(key);
      if (failing.has(key)) throw new Error("gcs down");
      const body = objects[key];
      if (body === undefined) return undefined;
      const stream = Readable.from([Buffer.from(body)]);
      streams.push(stream);
      return stream;
    },
  });
  return { opened, streams, artifacts: bucket("artifacts"), baselines: bucket("baselines") };
}

const verify: Verify = async (headers) => {
  const token = headers.get(IAP_JWT_HEADER);
  return token === "ok" ? Result.succeed({ sub: "s", email: "dev@example.com" })
  : token === "nokeys" ? Result.fail({ kind: "keys_unavailable" })
  : Result.fail({ kind: "unauthorized", cause: "shape" });
};

const baseDocs: Docs = {
  runs: {
    [RUN]: {
      run: runDoc(),
      summary: summaryDoc({ needsDecision: { visual: [ID], health: [], unconfirmed: [] } }),
      shards: { corp_prod: shardDoc() },
      results: { [ID]: resultDoc({ status: "changed", images: { shot: "public/runs/r/e/shot.png", base: "public/runs/r/e/base.png", diff: "public/runs/r/e/diff.png" } }) },
    },
  },
};

/** 入力の形だけを decide と同じスキーマで確かめる偽物（形が合えば記録できたとする） */
const shapeOnlyDecide: Decide = async (_by, input) =>
  decisionInputSchema.safeParse(input).success ? Result.succeed({ auditId: "new", baseline: { kind: "none" } }) : Result.fail({ kind: "invalid_input", reason: "malformed" });
const noBatch: DecideBatch = async () => { throw new Error("decideBatch は呼ばれない想定"); };
const noRelease: ReleasePort = {
  view: async () => { throw new Error("release.view は呼ばれない想定"); },
  record: async () => { throw new Error("release.record は呼ばれない想定"); },
};
const noLaunch: Launcher = async () => { throw new Error("launch は呼ばれない想定"); };
const noExecution: ExecutionState = async () => { throw new Error("executionState は呼ばれない想定"); };
const noSites: SitesPort = {
  config: { read: async () => ({ kind: "not_found" }), createOnce: async () => { throw new Error("設定は変えない想定"); }, replaceIf: async () => { throw new Error("設定は変えない想定"); } },
  changes: { find: async () => undefined, begin: async () => { throw new Error("設定は変えない想定"); }, revise: async () => {}, finish: async () => {} },
  deployLock: async () => undefined, slots: [], staticEgressSlots: [], allowPrivateHosts: false,
  secrets: { setOrigin: async () => {}, replaceValue: async () => {}, disableAll: async () => {} },
  preparations: { read: async () => undefined, begin: async () => {}, finish: async () => {} },
};
/** 判断もチェックの起動もしないテストの createApp に渡す口 */
const noDecisions = {
  decide: shapeOnlyDecide, decideBatch: noBatch, release: noRelease, launch: noLaunch, executionState: noExecution, sites: noSites, scheme: "http",
} as const satisfies Pick<AppDeps, "sites" | "decide" | "decideBatch" | "release" | "launch" | "executionState"> & Pick<Extract<Entrance, { scheme: string }>, "scheme">;

type Logged = Readonly<{ event: string; fields: Readonly<Record<string, unknown>> }>;

function harness(docs: Docs = baseDocs, over: Partial<AppDeps> = {}, dataOpts: Parameters<typeof fakeData>[1] = {}) {
  const warned: string[] = [];
  const logs: Logged[] = [];
  const data = fakeData(docs, dataOpts);
  const blobs = fakeBlobs({ "artifacts/public/a.png": "PNG", "artifacts/public/requests/corp_prod.ndjson": "{}\n", "artifacts/public/a b.png": "SP", "artifacts/public/a%20b.png": "PCT" }, new Set(["artifacts/public/down.png"]));
  const deps: AppDeps = {
    data, blobs, verify, now: () => T1.toMillis(), warn: (event, fields) => { warned.push(event); logs.push({ event, fields }); }, ...noDecisions, ...over,
  };
  const a = createApp(deps);
  const get = (path: string, token: string | null = "ok", method = "GET") => a.request(path, { method, headers: token === null ? {} : { [IAP_JWT_HEADER]: token } });
  /** 画面自身の origin（http://vg.example）からの POST。headers で Origin・Host を差し替える */
  const post = (path: string, body: BodyInit, headers: Record<string, string> = {}) =>
    a.request(path, { method: "POST", body, headers: { [IAP_JWT_HEADER]: "ok", host: "vg.example", origin: "http://vg.example", ...headers } });
  return { app: a, get, post, blobs, warned, logs, data };
}

describe("IAP", () => {
  test("JWT が無い・検証に失敗した要求は、どの経路でも 401 を返し、理由は応答に出さない", async () => {
    const h = harness();
    for (const path of ["/", `/runs/${RUN}`, `/runs/${RUN}/results/${ID}`, "/files/artifacts/public/a.png", "/static/app.css", "/nothing"]) {
      for (const token of [null, "bad"]) {
        const res = await h.get(path, token);
        assert.equal(res.status, 401, `${path} ${token}`);
        assert.equal(res.headers.get("content-security-policy"), "sandbox", `${path} ${token}`);
        assert.doesNotMatch(await res.text(), /shape/);
      }
    }
    assert.equal(h.blobs.opened.length, 0, "検証の前に GCS を読まない");
    assert.ok(h.warned.includes("iap_rejected"));
  });

  test("画面に、ログアウトとメールの欄も、ログインの経路も出さない", async () => {
    const h = harness();
    const text = await (await h.get("/")).text();
    assert.match(text, /<header><a href="\/">見た目の守り神<\/a><\/header>/);
    for (const path of ["/auth/callback", "/auth/logged-out"]) {
      assert.equal((await h.get(path, null)).status, 401, path);
      assert.equal((await h.get(path)).status, 404, path);
    }
  });

  test("IAP の鍵を得られなければ 503 を返す", async () => {
    const res = await harness().get("/files/artifacts/public/a.png", "nokeys");
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("content-security-policy"), "sandbox");
  });
});

describe("画面", () => {
  test("画面の応答に CSP（script-src・connect-src は 'self'）・nosniff・no-store・Referrer-Policy: same-origin を付ける", async () => {
    for (const path of ["/", `/runs/${RUN}`, `/runs/${RUN}/results/${ID}`, "/nothing"]) {
      const res = await harness().get(path);
      assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'", path);
      assert.equal(res.headers.get("referrer-policy"), "same-origin", path);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff", path);
      assert.equal(res.headers.get("cache-control"), "no-store", path);
      assert.match(res.headers.get("content-type") ?? "", /^text\/html; charset=utf-8$/, path);
    }
  });

  test("/static/app.css と app.js は text/css・text/javascript で返す（nosniff の下で読み込ませるため）", async () => {
    const css = await harness().get("/static/app.css");
    assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");
    const js = await harness().get("/static/app.js");
    assert.equal(js.headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.match(await js.text(), /addEventListener/);
  });

  test("トップ・チェック結果・比較の画面を出す", async () => {
    const h = harness();
    assert.match(await (await h.get("/")).text(), /会社 HP<\/strong> <a href="\/runs\/daily-20261201-1">確認待ち 1 件/);
    assert.match(await (await h.get(`/runs/${RUN}`)).text(), /<h3>変化あり（1 件）/);
    const compare = await (await h.get(`/runs/${RUN}/results/${ID}`)).text();
    assert.match(compare, /src="\/files\/artifacts\/public\/runs\/r\/e\/base\.png"/);
    assert.match(compare, /src="\/files\/artifacts\/public\/runs\/r\/e\/diff\.png"/);
    assert.match(compare, /見た目の判断/);
  });

  test("トップは、サイトごとの確認できなかったページ・撮影できなかった部分を出し、同じ run の集計は 1 回だけ読む", async () => {
    const bizId = rid("biz");
    const docs: Docs = {
      runs: {
        [RUN]: {
          run: runDoc({ siteIds: ["corp", "biz"], shards: ["corp_prod", "biz_prod"] }),
          summary: summaryDoc({ perSite: { corp: { captured: 0, unchanged: 0, changed: 0, new: 0, missing: 0, unconfirmed: 2, carried: 0, attention: 0 } }, needsDecision: { visual: [bizId], health: [], unconfirmed: [] }, failedShards: ["biz_prod"] }),
          shards: { corp_prod: shardDoc(), biz_prod: shardDoc({ status: "busy" }) },
          results: {},
        },
      },
    };
    const h = harness(docs, {}, { sites: [site, biz] });
    const out = await (await h.get("/")).text();
    assert.match(out, /会社 HP<\/strong> <a href="\/runs\/daily-20261201-1">確認できなかったページ 2 件<\/a>/);
    assert.match(out, /業務システム<\/strong> <a href="\/runs\/daily-20261201-1">確認待ち 1 件／撮影できなかった部分があります<\/a>/);
    assert.equal(h.data.reads.filter((r) => r === `summary ${RUN}`).length, 1);
  });

  test("「前」の run を読めなくても、拒否の画面は出す（「前」の版は出さない）", async () => {
    const docs: Docs = { runs: { rej: { run: runDoc({ kind: "release-after", env: "stg", shards: ["corp_stg"], state: "rejected", rejectReason: "no_valid_before", failedCondition: "same_version", beforeRunId: "bef", releaseId: "d".repeat(40) }), shards: {}, results: {} }, bef: { run: { ...runDoc(), state: "weird" }, shards: {}, results: {} } } };
    const res = await harness(docs).get("/runs/rej");
    assert.equal(res.status, 200);
    assert.match(await res.text(), /「前」の版：<code>—<\/code>/);
  });

  test("拒否された run には、STG が返した版と「前」の版を並べる", async () => {
    const docs: Docs = {
      runs: {
        rej: { run: runDoc({ kind: "release-after", env: "stg", shards: ["corp_stg"], state: "rejected", rejectReason: "no_valid_before", failedCondition: "same_version", beforeRunId: "bef", releaseId: "d".repeat(40) }), shards: { corp_stg: shardDoc({ observedVersion: "e".repeat(40) }) }, results: {} },
        bef: { run: runDoc({ kind: "release-before", env: "stg", shards: ["corp_stg"], stgVersionBefore: "f".repeat(40) }), shards: {}, results: {} },
        mis: { run: runDoc({ kind: "release-after", env: "stg", shards: ["corp_stg"], state: "rejected", rejectReason: "version_mismatch" }), shards: { corp_stg: shardDoc({ observedVersion: "e".repeat(40) }) }, results: {} },
      },
    };
    const h = harness(docs);
    assert.match(await (await h.get("/runs/rej")).text(), new RegExp(`「前」の版：<code>${"f".repeat(40)}</code>／入力した SHA：<code>${"d".repeat(40)}</code>`));
    assert.match(await (await h.get("/runs/mis")).text(), new RegExp(`STG が返した版：<code>${"e".repeat(40)}</code>`));
  });

  test("トップは、複数のサイトが同じ毎日の見守りの run を指しても、その run の集計と approvals を 1 回ずつだけ読む", async () => {
    const BIZ = rid("biz");
    const docs: Docs = {
      runs: {
        [RUN]: {
          run: runDoc({ siteIds: ["corp", "biz"], shards: ["corp_prod", "biz_prod"], ingestShards: ["corp_prod", "biz_prod"] }),
          summary: summaryDoc({ perSite: { corp: counts(), biz: counts() }, needsDecision: { visual: [ID, BIZ], health: [], unconfirmed: [] } }),
          shards: { corp_prod: shardDoc(), biz_prod: shardDoc() },
          results: {},
        },
      },
    };
    const approved = { ...approvalViewSchema.parse(approvalDoc({ resultId: ID, at: Timestamp.fromMillis(T1.toMillis() + 1) })), auditId: "a-ok" };
    const h = harness(docs, {}, { sites: [site, biz] });
    const data = h.data;
    const approvals = data.approvals;
    Object.assign(data, { approvals: async (runId: string) => [...(await approvals(runId)), approved] });
    const out = await (await h.get("/")).text();
    assert.match(out, /会社 HP<\/strong> <a href="\/runs\/daily-20261201-1">異常なし/, "承認した結果は確認待ちに数えない");
    assert.match(out, /業務システム<\/strong> <a href="\/runs\/daily-20261201-1">確認待ち 1 件/);
    assert.deepEqual(h.data.reads.filter((r) => r.startsWith("summary") || r.startsWith("approvals")), [`summary ${RUN}`, `approvals ${RUN}`]);
  });

  test("サイト設定を読めなければ、最近のチェックの run のサイトで行を作る", async () => {
    const out = await (await harness(baseDocs, {}, { sites: null }).get("/")).text();
    assert.match(out, /サイト設定を読めませんでした/);
    assert.match(out, /<strong>corp<\/strong>/);
  });

  test("毎日の見守りの run を読めないサイトは「状態を読めませんでした」とし、トップ全体は出す", async () => {
    const h = createApp({ data: fakeData(baseDocs, { failSite: "corp" }), blobs: fakeBlobs({}), verify, now: () => 0, warn: () => {}, ...noDecisions });
    const res = await h.request("/", { headers: { [IAP_JWT_HEADER]: "ok" } });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /状態を読めませんでした/);
  });

  test("比較の画面は、run の一覧を読めなくても 200 で出し、前後の代わりに読めなかったことを出して警告する", async () => {
    const h = harness(baseDocs, {}, { failResults: true });
    const res = await h.get(`/runs/${RUN}/results/${ID}`);
    assert.equal(res.status, 200);
    const out = await res.text();
    assert.match(out, /前後の結果を読めませんでした/);
    assert.match(out, /aria-labelledby="h-visual"/, "判断のフォームは出す");
    assert.deepEqual(h.logs.filter((l) => l.event === "web_result_list_failed"), [{ event: "web_result_list_failed", fields: { severity: "WARNING", runId: RUN, message: "broken list" } }]);
  });

  test("形の合わない runId・resultId（%2F を含むものなど）は、データを読まずに 404", async () => {
    const h = harness();
    for (const path of [`/runs/a%2Fshards%2Fb`, `/runs/${RUN}/results/a%2Fb`, `/runs/${"x".repeat(201)}`, `/runs/a.b`, "/runs/__x__", `/runs/${RUN}/results/__x__`]) {
      assert.equal((await h.get(path)).status, 404, path);
    }
    assert.deepEqual(h.data.reads, []);
  });

  test("集計に数えないシャードの結果、環境の違う結果、集計の前の run の結果の比較の画面は 404", async () => {
    const stg = rid("corp", "1111111111111111", "stg");
    const docs: Docs = {
      runs: {
        [RUN]: { ...baseDocs.runs[RUN]!, shards: { corp_prod: shardDoc({ ingest: "failed" }) } },
        other: { run: runDoc(), summary: summaryDoc(), shards: { corp_prod: shardDoc() }, results: { [stg]: resultDoc({ env: "stg" }) } },
        active: { run: runDoc({ state: "active" }), shards: { corp_prod: shardDoc() }, results: { [ID]: resultDoc() } },
      },
    };
    const h = harness(docs);
    assert.equal((await h.get(`/runs/${RUN}/results/${ID}`)).status, 404);
    assert.equal((await h.get(`/runs/other/results/${stg}`)).status, 404);
    assert.equal((await h.get(`/runs/active/results/${ID}`)).status, 404);
    assert.equal((await h.get(`/runs/nothing/results/${ID}`)).status, 404);
  });

  describe("見つからなくなったページの「前」の画像", () => {
    const missingAfter = (beforeShard: Record<string, unknown>): Docs => ({
      runs: {
        [AFTER]: {
          run: runDoc({ kind: "update-after", beforeRunId: BEFORE, idempotencyKey: "ui-0" }),
          summary: summaryDoc({ needsDecision: { visual: [ID], health: [], unconfirmed: [] } }),
          shards: { corp_prod: shardDoc() },
          results: { [ID]: resultDoc({ status: "missing", baselineVersion: undefined }) },
        },
        [BEFORE]: { run: runDoc({ kind: "update-before" }), summary: summaryDoc(), shards: { corp_prod: beforeShard }, results: { [ID]: resultDoc({ status: "captured", images: { shot: "public/before/shot.png" } }) } },
      },
    });

    test("「後」では、集計に数える「前」の run の同じ結果の撮影画像を出す", async () => {
      assert.match(await (await harness(missingAfter(shardDoc())).get(`/runs/${AFTER}/results/${ID}`)).text(), /src="\/files\/artifacts\/public\/before\/shot\.png"/);
    });

    test("「前」の run の結果が集計に数えないシャードのものなら出さない", async () => {
      const res = await harness(missingAfter(shardDoc({ status: "failed" }))).get(`/runs/${AFTER}/results/${ID}`);
      assert.equal(res.status, 200);
      assert.doesNotMatch(await res.text(), /before\/shot\.png/);
    });

    test("「前」の run の画像の期限を過ぎていれば出さない（「前」の画像は「後」より先に消える）", async () => {
      const docs = missingAfter(shardDoc());
      const expired: Docs = { runs: { ...docs.runs, [BEFORE]: { ...docs.runs[BEFORE]!, summary: summaryDoc({ imagesExpireAt: { corp: T0 } }) } } };
      const res = await harness(expired).get(`/runs/${AFTER}/results/${ID}`);
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.doesNotMatch(text, /before\/shot\.png/);
      assert.match(text, /画像の保存期間が過ぎています/, "保存していないとは言わない");
    });

    test("beforeRunId が ID の形でなければ「前」の run を読まない", async () => {
      const docs = missingAfter(shardDoc());
      const odd: Docs = { runs: { ...docs.runs, [AFTER]: { ...docs.runs[AFTER]!, run: runDoc({ kind: "update-after", beforeRunId: "a/b" }) } } };
      const h = harness(odd);
      assert.equal((await h.get(`/runs/${AFTER}/results/${ID}`)).status, 200);
      assert.ok(!h.data.reads.some((r) => r.includes("a/b")));
    });

    test("「前」の run を読めなくても、比較の画面は「前」の画像なしで出す", async () => {
      const docs = missingAfter(shardDoc());
      const broken: Docs = { runs: { ...docs.runs, [BEFORE]: { ...docs.runs[BEFORE]!, run: { ...runDoc(), state: "weird" } } } };
      const h = harness(broken);
      const res = await h.get(`/runs/${AFTER}/results/${ID}`);
      assert.equal(res.status, 200);
      assert.ok(h.warned.includes("web_before_unreadable"));
    });

    test("毎日の見守りでは、結果の baselineVersion の基準の画像を出す（今の baselines 文書は読まない）", async () => {
      const docs: Docs = { runs: { [RUN]: { ...baseDocs.runs[RUN]!, results: { [ID]: resultDoc({ status: "missing", baselineVersion: 3 }) } } } };
      assert.match(await (await harness(docs).get(`/runs/${RUN}/results/${ID}`)).text(), new RegExp(`src="/files/baselines/corp/prod/anon/desktop/${PAGE_KEY}/v3\\.png"`));
    });
  });
});

describe("画像の中継", () => {
  const relayHeaders = (res: Response) => ({ nosniff: res.headers.get("x-content-type-options"), csp: res.headers.get("content-security-policy") });

  test("png は GCS のメタデータを使わず image/png で、nosniff と sandbox を付けて返す", async () => {
    const res = await harness().get("/files/artifacts/public/a.png");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.deepEqual(relayHeaders(res), { nosniff: "nosniff", csp: "sandbox" });
    assert.equal(res.headers.get("cache-control"), "private, max-age=3600");
    assert.equal(await res.text(), "PNG");
  });

  test("ndjson は application/x-ndjson のダウンロード（attachment）で返す", async () => {
    const res = await harness().get("/files/artifacts/public/requests/corp_prod.ndjson");
    assert.equal(res.headers.get("content-type"), "application/x-ndjson");
    assert.equal(res.headers.get("content-disposition"), 'attachment; filename="corp_prod.ndjson"');
    assert.deepEqual(relayHeaders(res), { nosniff: "nosniff", csp: "sandbox" });
  });

  test("ほかの拡張子・ほかのバケット・区切りが空・.・.. のパスは、GCS を読まずに sandbox 付きの 404", async () => {
    const h = harness();
    for (const path of ["/files/artifacts/public/a.constructor", "/files/artifacts/public/a.__proto__", "/files/artifacts/public/a.toString", "/files/artifacts/png", "/files/artifacts/public/a.PNG", "/files/artifacts/public/a.png.html", "/files/artifacts/public/a.html", "/files/artifacts/public/a", "/files/capture/a.png", "/files/config/sites/active.png", "/files/artifacts/public/%2e%2e%2fa.png", "/files/artifacts/public/a%2f..%2fb.png", "/files/artifacts/public//a.png", "/files/artifacts/", "/files/artifacts/%ZZ.png"]) {
      const res = await h.get(path);
      assert.equal(res.status, 404, path);
      assert.deepEqual(relayHeaders(res), { nosniff: "nosniff", csp: "sandbox" }, path);
    }
    assert.deepEqual(h.blobs.opened, []);
  });

  test("HEAD はヘッダーだけを返し、本文を読まない", async () => {
    const h = harness();
    const res = await h.get("/files/artifacts/public/a.png", "ok", "HEAD");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.equal(await res.text(), "");
    assert.equal(h.blobs.streams[0]?.destroyed, true, "開いた GCS の読み出しを止める");
  });

  test("オブジェクト名は区切りごとに 1 回だけデコードし、クエリは名前にも型にも使わない", async () => {
    const h = harness();
    assert.equal(await (await h.get("/files/artifacts/public/a%20b.png")).text(), "SP");
    assert.equal(await (await h.get("/files/artifacts/public/a%2520b.png")).text(), "PCT", "%25 を 2 回デコードしない");
    const q = await h.get("/files/artifacts/public/a.png?x=.html");
    assert.equal(q.headers.get("content-type"), "image/png");
    assert.deepEqual(h.blobs.opened, ["artifacts/public/a b.png", "artifacts/public/a%20b.png", "artifacts/public/a.png"]);
  });

  test("応答の本文を読まずに取り消すと、GCS の読み出しも止める", async () => {
    const h = harness();
    const res = await h.get("/files/artifacts/public/a.png");
    await res.body?.cancel();
    assert.equal(h.blobs.streams[0]?.destroyed, true);
  });

  test("中継の読み出しの例外は 502、中継の処理の例外の 500 にも nosniff と sandbox を付ける", async () => {
    const throwing: Blobs["artifacts"] = { open: async () => { throw new Error("down"); } };
    const a = createApp({ data: fakeData(baseDocs), blobs: { artifacts: throwing, baselines: throwing }, verify, now: () => 0, warn: () => {}, ...noDecisions });
    const res = await a.request("/files/artifacts/public/a.png", { headers: { [IAP_JWT_HEADER]: "ok" } });
    assert.equal(res.status, 502);
    const crashing = createApp({ data: fakeData(baseDocs), blobs: fakeBlobs({}), verify: async () => { throw new Error("db down"); }, now: () => 0, warn: () => {}, ...noDecisions });
    for (const path of ["/files/artifacts/public/a.png", "/static/app.css", `/runs/${RUN}/decisions/batch`]) {
      const err = await crashing.request(path, { method: path.endsWith("batch") ? "POST" : "GET", headers: { [IAP_JWT_HEADER]: "ok" } });
      assert.equal(err.status, 500, path);
      assert.equal(await err.text(), "画面を表示できませんでした", path);
      assert.deepEqual(relayHeaders(err), { nosniff: "nosniff", csp: "sandbox" }, path);
    }
  });

  test("無いオブジェクトは 404、読み出しの失敗は 502 で、どちらもキャッシュさせない", async () => {
    const h = harness();
    const missing = await h.get("/files/baselines/corp/x.png");
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("cache-control"), "no-store");
    assert.deepEqual(relayHeaders(missing), { nosniff: "nosniff", csp: "sandbox" });
    const down = await h.get("/files/artifacts/public/down.png");
    assert.equal(down.status, 502);
    assert.equal(down.headers.get("cache-control"), "no-store");
    assert.deepEqual(relayHeaders(down), { nosniff: "nosniff", csp: "sandbox" });
  });
});

// ---- 判断の記録 ----

type DecideCall = Readonly<{ by: unknown; input: unknown }>;
/** 呼ばれた入力を残し、out を返す decide */
function recordingDecide(out: Awaited<ReturnType<Decide>> | (() => never) = Result.succeed({ auditId: "new", baseline: { kind: "none" } })) {
  const calls: DecideCall[] = [];
  const decide: Decide = async (by, input) => {
    calls.push({ by, input });
    return typeof out === "function" ? out() : out;
  };
  return { calls, decide };
}
const form = (fields: Record<string, string>) => new URLSearchParams(fields);
const USER = { sub: "s", email: "dev@example.com" };

describe("Origin の検査", () => {
  test("GET・HEAD 以外は、Origin が <scheme>://<Host> と一致するときだけ通し、違う・無い・Host が空か違うときは 403 と origin_rejected", async () => {
    const d = recordingDecide();
    const h = harness(baseDocs, { decide: d.decide });
    const fields = { scope: "visual", resultId: ID, decision: "approve", comment: "", expectedLatest: "" };
    assert.equal((await h.post(`/runs/${RUN}/decisions`, form(fields))).status, 303);
    for (const headers of [{ origin: "https://vg.example" }, { origin: "http://evil.example" }, { origin: "null" }, { origin: "" }, { host: "" }, { host: "evil.example" }] as Record<string, string>[]) {
      const res = await h.post(`/runs/${RUN}/decisions`, form(fields), headers);
      assert.equal(res.status, 403, JSON.stringify(headers));
      assert.equal(res.headers.get("content-security-policy"), "sandbox");
    }
    const noOrigin = await createApp({ data: fakeData(baseDocs), blobs: fakeBlobs({}), verify, now: () => 0, warn: () => {}, ...noDecisions, decide: d.decide })
      .request(`/runs/${RUN}/decisions/batch`, { method: "POST", body: "{}", headers: { [IAP_JWT_HEADER]: "ok", host: "vg.example" } });
    assert.equal(noOrigin.status, 403);
    assert.equal(d.calls.length, 1, "拒んだ要求では decide を呼ばない");
    assert.deepEqual(h.logs.find((l) => l.event === "origin_rejected")?.fields, { severity: "WARNING", origin: "https://vg.example", host: "vg.example", path: `/runs/${RUN}/decisions` });
  });

  test("GET・HEAD は Origin を見ず、PUT など POST 以外の状態を変えうるメソッドも検査する", async () => {
    const h = harness();
    assert.equal((await h.get(`/runs/${RUN}`)).status, 200);
    assert.equal((await h.get(`/runs/${RUN}`, "ok", "HEAD")).status, 200);
    const put = await createApp({ data: fakeData(baseDocs), blobs: fakeBlobs({}), verify, now: () => 0, warn: () => {}, ...noDecisions })
      .request(`/runs/${RUN}/decisions`, { method: "PUT", body: "", headers: { [IAP_JWT_HEADER]: "ok", host: "vg.example", origin: "http://evil.example" } });
    assert.equal(put.status, 403);
  });

  test("Host ヘッダーの無い POST は 403", async () => {
    const res = await createApp({ data: fakeData(baseDocs), blobs: fakeBlobs({}), verify, now: () => 0, warn: () => {}, ...noDecisions })
      .request(`/runs/${RUN}/decisions`, { method: "POST", body: form({}), headers: { [IAP_JWT_HEADER]: "ok", origin: "http://vg.example" } });
    assert.equal(res.status, 403);
  });

  test("IAP の検証が先で、検証できない JWT の POST は Origin が違っても 401", async () => {
    const h = harness();
    assert.equal((await h.post(`/runs/${RUN}/decisions`, form({}), { [IAP_JWT_HEADER]: "bad", origin: "http://evil.example" })).status, 401);
  });
});

describe("1 件の判断（フォーム）", () => {
  test("欄から decide の入力を組み、判断した人は IAP の利用者で、本文の by は入力に入れない。comment の CRLF は LF にし、空の expectedLatest は null", async () => {
    const d = recordingDecide();
    const res = await harness(baseDocs, { decide: d.decide }).post(`/runs/${RUN}/decisions`, form({
      scope: "visual", resultId: ID, decision: "approve", comment: "1 行目\r\n2 行目", expectedLatest: "", by: "someone-else@example.com",
    }));
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), `/runs/${RUN}?done=all_done`);
    assert.deepEqual(d.calls, [{ by: USER, input: { runId: RUN, target: { scope: "visual", resultId: ID }, decision: "approve", comment: "1 行目\n2 行目", expectedLatest: null } }]);
  });

  test("記録できたら、記録した後の判断を読んで行き先を決める。基準を更新しなかった理由は行き先の文に添え、行き先を読めなければ、記録できたことを同じ結果の画面で伝える", async () => {
    const other = resultDoc({ status: "changed", url: "https://www.example.com/other" });
    const OTHER = rid("corp", "c0000000000000aa");
    const base = baseDocs.runs[RUN]!;
    // 偽の data.approvals は、ID の差し戻しだけを返す
    const docs = (needs: string[]): Docs => ({
      runs: { [RUN]: { ...base, summary: summaryDoc({ needsDecision: { visual: needs, health: [], unconfirmed: [] } }), results: { ...base.results, [OTHER]: other } } },
    });
    const kept = () => recordingDecide(Result.succeed({ auditId: "new", baseline: { kind: "kept", reason: "advanced" } }));
    const go = async (d: Docs, decide = recordingDecide(), extra: Record<string, string> = {}, dataOpts: Parameters<typeof harness>[2] = {}) => {
      const h = harness(d, { decide: decide.decide }, dataOpts);
      const res = await h.post(`/runs/${RUN}/decisions`, form({ scope: "visual", resultId: ID, decision: "reject", comment: "", expectedLatest: "", ...extra }));
      return [res.headers.get("location"), h.logs.map((l) => l.event)] as const;
    };
    assert.deepEqual(await go(docs([ID, OTHER])), [`/runs/${RUN}/results/${OTHER}?done=next`, []]);
    assert.deepEqual(await go(docs([ID])), [`/runs/${RUN}?done=all_done`, []]);
    assert.deepEqual(await go(docs([ID, OTHER]), kept()), [`/runs/${RUN}/results/${OTHER}?done=next.advanced`, []]);
    assert.deepEqual(await go(docs([ID]), kept()), [`/runs/${RUN}?done=all_done.advanced`, []]);
    assert.deepEqual(await go(docs([ID, OTHER]), recordingDecide(), { stay: "1" }), [`/runs/${RUN}/results/${ID}?done=recorded`, []], "別の欄の書きかけがある");
    assert.deepEqual(await go(docs([ID, OTHER]), recordingDecide(), {}, { failResults: true }), [`/runs/${RUN}/results/${ID}?done=recorded`, ["web_next_result_failed"]]);
    // 判断を受け付けない未判断の結果だけが残るときは、全て判断したとは言わない
    const left = docs([ID, OTHER]);
    const expired = { ...left, runs: { [RUN]: { ...left.runs[RUN]!, summary: summaryDoc({ needsDecision: { visual: [ID, OTHER], health: [], unconfirmed: [] }, imagesExpireAt: {} }) } } };
    assert.deepEqual(await go(expired), [`/runs/${RUN}?done=recorded`, []]);
    // 次の結果の文書を比較の画面で開けないときは、移らない
    const h = harness(docs([ID, OTHER]), { decide: recordingDecide().decide });
    Object.assign(h.data, { result: async () => undefined });
    const res = await h.post(`/runs/${RUN}/decisions`, form({ scope: "visual", resultId: ID, decision: "reject", comment: "", expectedLatest: "" }));
    assert.equal(res.headers.get("location"), `/runs/${RUN}/results/${ID}?done=recorded`);
  });

  test("scope: run は resultId を入力に入れず、チェック結果の画面に戻す", async () => {
    const d = recordingDecide();
    const res = await harness(baseDocs, { decide: d.decide }).post(`/runs/${RUN}/decisions`, form({ scope: "run", resultId: ID, decision: "waive", comment: "C で修正済み", expectedLatest: "a1" }));
    assert.equal(res.headers.get("location"), `/runs/${RUN}?done=recorded`);
    assert.deepEqual(d.calls[0]?.input, { runId: RUN, target: { scope: "run" }, decision: "waive", comment: "C で修正済み", expectedLatest: "a1" });
  });

  test("comment の欄が無ければ空、同じ名前の欄が 2 つあれば後の値を入力にする", async () => {
    const d = recordingDecide();
    const body = new URLSearchParams([["scope", "health"], ["resultId", ID], ["decision", "reject"], ["decision", "approve"], ["expectedLatest", "a1"]]);
    await harness(baseDocs, { decide: d.decide }).post(`/runs/${RUN}/decisions`, body);
    assert.deepEqual(d.calls[0]?.input, { runId: RUN, target: { scope: "health", resultId: ID }, decision: "approve", comment: "", expectedLatest: "a1" });
  });

  test("decide の失敗ごとに done のコードを決めて戻す", async () => {
    const cases: readonly [DecisionError, string][] = [
      [{ kind: "stale", reason: "latest_changed" }, "stale_latest"],
      [{ kind: "stale", reason: "baseline_advanced" }, "stale_baseline"],
      [{ kind: "images_expired" }, "expired"],
      [{ kind: "already_baselined", retired: false }, "baselined"],
      [{ kind: "already_baselined", retired: true }, "retired"],
      [{ kind: "not_found" }, "not_found"],
      [{ kind: "not_decidable", reason: "not_in_needs_decision" }, "not_decidable"],
      [{ kind: "invalid_input", reason: "malformed" }, "malformed"],
      [{ kind: "invalid_input", reason: "comment_required" }, "comment_required"],
      [{ kind: "invalid_input", reason: "comment_too_long" }, "comment_too_long"],
      [{ kind: "invalid_input", reason: "decision_scope" }, "decision_scope"],
    ];
    for (const [error, code] of cases) {
      const d = recordingDecide(Result.fail(error));
      const res = await harness(baseDocs, { decide: d.decide }).post(`/runs/${RUN}/decisions`, form({ scope: "health", resultId: ID, decision: "approve", comment: "", expectedLatest: "" }));
      assert.equal(res.headers.get("location"), `/runs/${RUN}/results/${ID}?done=${code}`, JSON.stringify(error));
    }
  });

  test("ID の形でない resultId は Location に使わず、チェック結果の画面に戻す", async () => {
    for (const resultId of ["a/b", "x?done=recorded#", "改行\n"]) {
      const res = await harness().post(`/runs/${RUN}/decisions`, form({ scope: "visual", resultId, decision: "approve", comment: "", expectedLatest: "" }));
      assert.equal(res.headers.get("location"), `/runs/${RUN}?done=malformed`, resultId);
    }
  });

  test("読めない本文（壊れた multipart）とファイルの comment は malformed で戻す", async () => {
    const h = harness();
    const broken = await h.post(`/runs/${RUN}/decisions`, "--x\r\nbroken", { "content-type": "multipart/form-data; boundary=x" });
    assert.equal(broken.headers.get("location"), `/runs/${RUN}?done=malformed`);
    const fd = new FormData();
    for (const [k, v] of Object.entries({ scope: "visual", resultId: ID, decision: "approve", expectedLatest: "" })) fd.set(k, v);
    fd.set("comment", new File(["x"], "c.txt"));
    assert.equal((await h.post(`/runs/${RUN}/decisions`, fd)).headers.get("location"), `/runs/${RUN}/results/${ID}?done=malformed`);
  });

  test("decide の例外は、記録できたか分からない unknown で戻し、decision_failed を出す", async () => {
    const d = recordingDecide(() => { throw new Error("firestore down"); });
    const h = harness(baseDocs, { decide: d.decide });
    const res = await h.post(`/runs/${RUN}/decisions`, form({ scope: "visual", resultId: ID, decision: "approve", comment: "", expectedLatest: "" }));
    assert.equal(res.headers.get("location"), `/runs/${RUN}/results/${ID}?done=unknown`);
    assert.deepEqual(h.logs.find((l) => l.event === "decision_failed")?.fields, { severity: "ERROR", runId: RUN, scope: "visual", resultId: ID, message: "firestore down" });
  });

  test("decision_failed には、ID の形でない resultId と知らない scope を出さない", async () => {
    const d = recordingDecide(() => { throw new Error("x"); });
    const h = harness(baseDocs, { decide: d.decide });
    await h.post(`/runs/${RUN}/decisions`, form({ scope: "evil\n", resultId: "a/b", decision: "approve", comment: "", expectedLatest: "" }));
    assert.deepEqual(h.logs.find((l) => l.event === "decision_failed")?.fields, { severity: "ERROR", runId: RUN, scope: null, resultId: null, message: "x" });
  });

  test("ID の形でない runId は decide を呼ばずに 404", async () => {
    const d = recordingDecide();
    assert.equal((await harness(baseDocs, { decide: d.decide }).post("/runs/__x__/decisions", form({}))).status, 404);
    assert.equal(d.calls.length, 0);
  });
});

describe("一括承認（JSON）", () => {
  const report: BatchReport = {
    recorded: 3,
    stale: 1,
    items: [
      { index: 0, kind: "recorded", outcome: { auditId: "a", baseline: { kind: "kept", reason: "before_mismatch" } } },
      { index: 1, kind: "recorded", outcome: { auditId: "b", baseline: { kind: "kept", reason: "advanced" } } },
      { index: 2, kind: "recorded", outcome: { auditId: "c", baseline: { kind: "updated", to: 1 } } },
      { index: 3, kind: "failed", error: { kind: "stale", reason: "latest_changed" } },
      { index: 4, kind: "unknown", message: "deadline exceeded" },
    ],
  };

  test("要素から見た目の承認の入力を組み、要素のほかの欄（by など）は入れず、オブジェクトでない要素は欄を undefined にする", async () => {
    const calls: { by: unknown; inputs: readonly unknown[] }[] = [];
    const h = harness(baseDocs, { decideBatch: async (by, inputs) => (calls.push({ by, inputs }), { recorded: 0, stale: 0, items: [] }) });
    const res = await h.post(`/runs/${RUN}/decisions/batch`, JSON.stringify({ items: [{ resultId: ID, expectedLatest: null, by: "x@example.com" }, null, 3] }), { "content-type": "application/json" });
    assert.equal(res.status, 200);
    const visual = (resultId: unknown, expectedLatest: unknown) => ({ runId: RUN, target: { scope: "visual", resultId }, decision: "approve", comment: "", expectedLatest });
    assert.deepEqual(calls, [{ by: USER, inputs: [visual(ID, null), visual(undefined, undefined), visual(undefined, undefined)] }]);
    for (const input of calls[0]?.inputs.slice(1) ?? []) assert.equal(decisionInputSchema.safeParse(input).success, false, "decide が malformed にする形");
  });

  test("応答は件数と、結果ごとの文（基準を更新しなかった理由・失敗・分からない）で、分からない結果には decision_failed を出す", async () => {
    const h = harness(baseDocs, { decideBatch: async () => report });
    const items = [1, 2, 3, 4, { resultId: ID, expectedLatest: null }];
    const res = await h.post(`/runs/${RUN}/decisions/batch`, JSON.stringify({ items }), { "content-type": "application/json; charset=utf-8" });
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    assert.deepEqual(body, {
      recorded: 3,
      stale: 1,
      items: [
        { index: 0, kind: "recorded", text: "更新前の時点で基準の画像と違っていたため、基準は更新しません（次の毎日の見守りで確認してください）" },
        { index: 1, kind: "recorded", text: "「前」を撮った後に基準の画像が更新されていたため、基準は更新しません（次の毎日の見守りで確認してください）" },
        { index: 2, kind: "recorded", text: "" },
        { index: 3, kind: "failed", text: "この結果は古くなりました。先に別の判断が記録されています。最新の判断（した人と時刻）を確かめてから、もう一度操作してください" },
        { index: 4, kind: "unknown", text: "記録できたか確かめられませんでした。判断の記録を確かめてください" },
      ],
    });
    assert.deepEqual(h.logs.find((l) => l.event === "decision_failed")?.fields, { severity: "ERROR", runId: RUN, scope: "visual", resultId: ID, index: 4, message: "deadline exceeded" });
  });

  test("Content-Type が application/json でない・JSON でない・items が配列でない・0 件・101 件の本文は、decideBatch を呼ばずに 400", async () => {
    const h = harness();
    const json = { "content-type": "application/json" };
    assert.equal((await h.post(`/runs/${RUN}/decisions/batch`, JSON.stringify({ items: [{}] }), { "content-type": "text/plain" })).status, 400, "text/plain");
    for (const body of ["{", JSON.stringify({}), JSON.stringify({ items: {} }), JSON.stringify({ items: [] }), JSON.stringify({ items: Array.from({ length: 101 }, () => ({})) })]) {
      assert.equal((await h.post(`/runs/${RUN}/decisions/batch`, body, json)).status, 400, body.slice(0, 20));
    }
  });
});

describe("本番デプロイの判定と記録", () => {
  const C = "c".repeat(40);
  const emptyView: ReleaseView = { latest: undefined, invalidSha: false, sha: undefined, status: undefined, progress: [], startedAt: new Map() };
  type Recorded = { by: unknown; siteId: string; site: Readonly<{ name: string; notify: boolean }>; body: Readonly<Record<string, unknown>> };
  const releaseHarness = (record: ReleasePort["record"] = async () => "recorded", sites: readonly typeof site[] | null = [site, biz]) => {
    const views: (string | undefined)[] = [];
    const records: Recorded[] = [];
    const release: ReleasePort = {
      view: async (_siteId, rawSha) => (views.push(rawSha), emptyView),
      record: async (by, siteId, site, body) => (records.push({ by, siteId, site, body }), record(by, siteId, site, body)),
    };
    return { ...harness(baseDocs, { release }, { sites }), views, records };
  };
  const form = (o: Record<string, string>) => new URLSearchParams({ sha: C, key: "ui-00000000-0000-0000-0000-000000000000", expectedDeploymentId: "biz_00000000-0000-0000-0000-000000000000", ...o });

  test("kind: app のサイトの判定の画面を、?sha= をそのまま渡して開く", async () => {
    const h = releaseHarness();
    const res = await h.get(`/sites/biz/release?sha=%20${C.toUpperCase()}`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /リリース前チェック：本番デプロイの判定/);
    assert.deepEqual(h.views, [` ${C.toUpperCase()}`]);
  });

  test("kind: app でないサイト、知らないサイト、サイト id の書式でないものは 404 で、判定を読まない", async () => {
    const h = releaseHarness();
    for (const id of ["corp", "nosuch", "Biz", "a".repeat(21)]) {
      assert.equal((await h.get(`/sites/${id}/release`)).status, 404, id);
      assert.equal((await h.post(`/sites/${id}/deployments`, form({}))).status, 404, id);
    }
    assert.deepEqual([h.views, h.records], [[], []]);
  });

  test("判定の画面に、サイト名と done の文言を出す", async () => {
    const body = await (await releaseHarness().get("/sites/biz/release?done=recorded")).text();
    assert.match(body, /サイト：業務システム/);
    assert.match(body, /data-notice="recorded">本番デプロイを記録しました/);
  });

  test("設定を読めなければ、判定の画面はサイト id で出し、記録は 503 で受け付けない", async () => {
    const h = releaseHarness(undefined, null);
    const got = await h.get("/sites/biz/release");
    assert.equal(got.status, 200);
    assert.match(await got.text(), /サイト：biz/);
    const res = await h.post("/sites/biz/deployments", form({}));
    assert.equal(res.status, 503);
    assert.deepEqual(h.records, []);
  });

  test("記録は IAP の利用者と、サイトの名前・通知の設定で呼び、303 で正規化した SHA と done を付けて判定の画面へ戻す", async () => {
    const h = releaseHarness();
    const res = await h.post("/sites/biz/deployments", form({ sha: ` ${C.toUpperCase()} `, recordedAt: "2000-01-01T00:00:00Z" }));
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), `/sites/biz/release?sha=${C}&done=recorded`);
    assert.deepEqual(h.records.map((r) => [r.by, r.siteId, r.site]), [[{ sub: "s", email: "dev@example.com" }, "biz", { name: "業務システム", notify: true }]]);
    const muted = releaseHarness(undefined, [{ ...biz, notify: false }]);
    await muted.post("/sites/biz/deployments", form({}));
    assert.deepEqual(muted.records.map((r) => r.site), [{ name: "業務システム", notify: false }]);
    const paused = releaseHarness(undefined, [{ ...biz, state: "paused" }]);
    await paused.post("/sites/biz/deployments", form({}));
    assert.equal(paused.records[0]?.site.notify, false, "停止中のサイト");
  });

  test("導入時のフォームと、invalid_sha・malformed の戻り先には SHA を付けない", async () => {
    const initial = releaseHarness(async () => "recorded_initial");
    assert.equal((await initial.post("/sites/biz/deployments", form({ expectedDeploymentId: "" }))).headers.get("location"), "/sites/biz/release?done=recorded_initial");
    for (const done of ["invalid_sha", "malformed"] as const) {
      const h = releaseHarness(async () => done);
      assert.equal((await h.post("/sites/biz/deployments", form({}))).headers.get("location"), `/sites/biz/release?done=${done}`, done);
    }
  });

  test("記録の処理が例外になれば unknown で戻し、deployment_failed を出す", async () => {
    const h = releaseHarness(async () => { throw new Error("deadline exceeded"); });
    const res = await h.post("/sites/biz/deployments", form({}));
    assert.equal(res.headers.get("location"), `/sites/biz/release?sha=${C}&key=ui-00000000-0000-0000-0000-000000000000&done=unknown`);
    assert.deepEqual(h.logs.find((l) => l.event === "deployment_failed")?.fields, { severity: "ERROR", siteId: "biz", message: "deadline exceeded" });
  });

  test("unknown で戻った画面だけが、送ったキーを引き継いで記録のフォームに持たせ、書式の違うキーは使わない", async () => {
    const latestView: ReleaseView = {
      ...emptyView,
      latest: { id: "biz_x", doc: { auditId: "a", auditPending: false, siteId: "biz", sha: C, recordedAt: T1, recordedBy: { sub: "u", email: "dev@example.com" } } },
      sha: C,
      status: { deploymentId: "biz_x", blockers: [] },
    };
    const h = harness(baseDocs, { release: { ...noRelease, view: async () => latestView } }, { sites: [site, biz] });
    const kept = await (await h.get(`/sites/biz/release?sha=${C}&key=ui-00000000-0000-0000-0000-000000000000&done=unknown`)).text();
    assert.match(kept, /name="key" value="ui-00000000-0000-0000-0000-000000000000"/);
    assert.match(kept, /記録できたか分からなかった操作の続きです/);
    const fresh = await (await h.get(`/sites/biz/release?sha=${C}&key=ui-x&done=unknown`)).text();
    assert.doesNotMatch(fresh, /value="ui-x"/);
    assert.match(fresh, /name="key" value="ui-[0-9a-f-]{36}"/);
    const reopened = await (await h.get(`/sites/biz/release?sha=${C}&key=ui-00000000-0000-0000-0000-000000000000`)).text();
    assert.doesNotMatch(reopened, /value="ui-00000000-0000-0000-0000-000000000000"/);
  });

  test("unknown で戻っても、そのキーの記録が既にあれば、それが最新で版が画面と同じときだけキーを引き継ぎ、引き継がないときは記録済みと伝える", async () => {
    const K = "ui-00000000-0000-0000-0000-000000000000";
    const mine = { id: "biz_00000000-0000-0000-0000-000000000000", doc: { auditId: "a", auditPending: false, siteId: "biz", sha: C, recordedAt: T1, recordedBy: { sub: "u", email: "dev@example.com" } } };
    const committed: ReleaseView = { ...emptyView, latest: mine, sha: C, status: { deploymentId: mine.id, blockers: [] }, keyRecorded: true };
    const keys: (string | undefined)[] = [];
    const open = async (v: ReleaseView, query: string) => {
      const h = harness(baseDocs, { release: { ...noRelease, view: async (_siteId, _sha, key) => (keys.push(key), v) } }, { sites: [site, biz] });
      return (await h.get(`/sites/biz/release?${query}`)).text();
    };
    // 最新が自分の記録で版も同じ: 押し直しは二度押しになるだけなので引き継ぐ
    const same = await open(committed, `sha=${C}&key=${K}&done=unknown`);
    assert.match(same, new RegExp(`name="key" value="${K}"`));
    assert.match(same, /記録できたか分からなかった操作の続きです/);
    assert.match(same, /data-notice="unknown"/);
    assert.deepEqual(keys, [K]);
    // 導入時のフォームから戻り、既定の版が記録の版と違う
    const otherSha = await open({ ...committed, latest: { ...mine, doc: { ...mine.doc, initial: true } }, sha: "d".repeat(40) }, `key=${K}&done=unknown`);
    // 古い URL を後日開き、自分の記録の後に別の人が記録している
    const superseded = await open({ ...committed, latest: { ...mine, id: "biz_x" } }, `sha=${C}&key=${K}&done=unknown`);
    for (const text of [otherSha, superseded]) {
      assert.doesNotMatch(text, new RegExp(`value="${K}"`));
      assert.match(text, /name="key" value="ui-[0-9a-f-]{36}"/);
      assert.doesNotMatch(text, /記録できたか分からなかった操作の続きです/);
      assert.match(text, /data-notice="unknown_recorded">記録できたか確かめられなかった操作は、記録できていました。押し直さないでください/);
      assert.doesNotMatch(text, /自分の記録が無ければこの画面のまま押し直してください/);
    }
    // そのキーの記録がまだ無ければ、最新が別の人の記録でも引き継ぐ
    assert.match(await open({ ...committed, latest: { ...mine, id: "biz_x" }, keyRecorded: false }, `sha=${C}&key=${K}&done=unknown`), new RegExp(`name="key" value="${K}"`));
    // done=unknown でなければ、キーの記録を読みにいかない
    keys.length = 0;
    await open(committed, `sha=${C}&key=${K}`);
    assert.deepEqual(keys, [undefined]);
  });

  test("画面自身の origin でない記録の要求は 403 で、記録を呼ばない", async () => {
    const h = releaseHarness();
    assert.equal((await h.post("/sites/biz/deployments", form({}), { origin: "https://evil.example" })).status, 403);
    assert.deepEqual(h.records, []);
  });
});

describe("cachedUsers", () => {
  test("成功した対応表を 60 秒覚え、失敗は覚えずにそのまま投げる", async () => {
    let t = 0;
    let loads = 0;
    let fail = true;
    const get = cachedUsers(async () => {
      loads++;
      if (fail) throw new Error("config down");
      return { "dev@example.com": "u1" };
    }, () => t);
    await assert.rejects(get());
    fail = false;
    assert.deepEqual(await get(), { "dev@example.com": "u1" });
    t = 59_999;
    await get();
    assert.equal(loads, 2);
    t = 60_000;
    await get();
    assert.equal(loads, 3);
  });
});

// ---- チェックの起動（計画 2.3、spec §5.8） ----

test("サイトの設定を変える要求も、利用者と Origin の確かめを通る", async () => {
  const h = harness();
  for (const path of ["/sites/new", "/sites/corp/settings", "/sites/corp/state", "/sites/corp/prepare", "/sites/corp/first-capture", "/sites/corp/remove"]) {
    assert.equal((await h.post(path, new URLSearchParams(), { origin: "https://evil.example" })).status, 403, path);
    assert.equal((await h.post(path, new URLSearchParams(), { [IAP_JWT_HEADER]: "bad" })).status, 401, path);
  }
});

describe("準備中のサイトの最初の撮影", () => {
  const onboarding = { sites: [{ ...site, state: "onboarding" as const }] };
  const one = (over: Partial<Docs["runs"][string]>): Docs => ({ runs: { [RUN]: { ...baseDocs.runs[RUN], run: runDoc(), ...over } } });
  const open = async (docs: Docs) => (await harness(docs, {}, onboarding).get(`/runs/${RUN}`)).text();

  test("撮れたページがあれば、承認してからサイトの画面で見守りを始めるよう案内する", async () => {
    assert.match(await open(baseDocs), /承認したら、<a href="\/sites\/corp\/settings">サイトの画面<\/a>で「見守りを始める」/);
  });

  test("撮れなければ、承認ではなく、設定を直して撮り直すよう案内し、運用チームへの連絡を重ねない", async () => {
    const failed: [string, Docs][] = [
      ["撮影ジョブの失敗", one({ summary: summaryDoc({ failedShards: ["corp_prod"], perSite: {} }), shards: { corp_prod: shardDoc({ status: "failed", ingest: "failed", error: "no_manifest" }) }, results: {} })],
      ["サイトマップの失敗", one({ summary: summaryDoc({ failedShards: ["corp_prod"], perSite: {} }), shards: { corp_prod: shardDoc({ status: "sitemap_failed", error: "moved_origin" }) }, results: {} })],
      ["全てのページが確認できなかった", one({ results: { [ID]: resultDoc({ status: "unconfirmed", unconfirmedReason: "http_4xx" }) } })],
    ];
    for (const [label, docs] of failed) {
      const out = await open(docs);
      assert.match(out, /<a href="\/sites\/corp\/settings">サイトの画面<\/a>で URL[^<]*確かめて直し、「最初の撮影をする」/, label);
      assert.doesNotMatch(out, /「見守りを始める」/, label);
      assert.equal([...out.matchAll(/運用チームに連絡してください/g)].length, 1, label);
    }
    assert.match(await open(failed[1]?.[1] ?? assert.fail()), /別の URL へ転送されました。サイトの設定の URL/);
  });

  test("取り消し・時間切れ・取り込みの失敗では、設定の直しではなく、撮り直しを案内する", async () => {
    const failedShard = { summary: summaryDoc({ failedShards: ["corp_prod"], perSite: {} }), results: {} };
    const cases: [string, Docs][] = [
      ["取り消し", one({ run: runDoc({ state: "failed", failReason: "cancelled", ingestShards: undefined }), summary: undefined, shards: {}, results: {} })],
      ["時間切れ", one({ run: runDoc({ state: "failed", failReason: "timeout", ingestShards: undefined }), summary: undefined, shards: {}, results: {} })],
      ["取り込みの失敗", one({ ...failedShard, shards: { corp_prod: shardDoc({ status: "failed", ingest: "failed", error: "ingest_failed" }) } })],
      ["取り込みが何も書かずに落ちた", one({ ...failedShard, shards: {} })],
    ];
    for (const [label, docs] of cases) {
      const out = await open(docs);
      assert.match(out, /「最初の撮影をする」を押し直してください。続くときは運用チームに連絡してください/, label);
      assert.doesNotMatch(out, /確かめて直し|「見守りを始める」/, label);
    }
  });

  test("ほかの撮影と重なった・受け付けられなかった・担当の確認待ちのときは、設定の直しを案内しない", async () => {
    const cases: [string, Docs][] = [
      ["重なり", one({ summary: summaryDoc({ failedShards: ["corp_prod"], perSite: {} }), shards: { corp_prod: shardDoc({ status: "busy" }) }, results: {} })],
      ["拒否", one({ run: runDoc({ state: "rejected", rejectReason: "deploying" }), summary: undefined, shards: {}, results: {} })],
      ["確認待ち", one({ results: { [ID]: resultDoc({ status: "unconfirmed", unconfirmedReason: "pin_mismatch" }) } })],
    ];
    for (const [label, docs] of cases) assert.doesNotMatch(await open(docs), /確かめて直し|「見守りを始める」/, label);
  });

  test("撮影中は、どちらの案内も出さない", async () => {
    assert.doesNotMatch(await open(one({ run: runDoc({ state: "active", completedAt: undefined }), summary: undefined, results: {} })), /見守りを始める|最初の撮影をする/);
  });
});

describe("チェックの起動", () => {
  const KEY = "ui-0123abcd-0000-4000-8000-0123456789ab";
  const recordingLaunch = (out: string | Error = "exec-1") => {
    const calls: unknown[] = [];
    const launch: Launcher = async (input) => {
      calls.push(input);
      if (out instanceof Error) throw out;
      return Result.succeed(out);
    };
    return { calls, launch };
  };

  test("更新前を撮るは、IAP のメールを triggeredBy にして起動し、起動した run の画面へ 303 で移す", async () => {
    const l = recordingLaunch();
    const res = await harness(baseDocs, { launch: l.launch }).post("/sites/corp/update", form({ kind: "update-before", env: "prod", key: KEY }));
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/runs/ui-corp-update-before-0123abcd-0000-4000-8000-0123456789ab?exec=exec-1");
    assert.deepEqual(l.calls, [{ kind: "update-before", siteId: "corp", env: "prod", idempotencyKey: KEY, triggeredBy: "dev@example.com" }]);
  });

  test("更新後を撮って比べるは、選んだ「前」を beforeRunId にして起動する", async () => {
    const l = recordingLaunch();
    const res = await harness(baseDocs, { launch: l.launch }).post("/sites/corp/update", form({ kind: "update-after", env: "prod", key: KEY, beforeRunId: BEFORE }));
    assert.equal(res.headers.get("location"), "/runs/ui-corp-update-after-0123abcd-0000-4000-8000-0123456789ab?exec=exec-1");
    assert.deepEqual(l.calls, [{ kind: "update-after", siteId: "corp", env: "prod", idempotencyKey: KEY, triggeredBy: "dev@example.com", beforeRunId: BEFORE }]);
  });

  test("形の違う入力・設定に無いサイトや環境・メールでない利用者は、起動せずに 400", async () => {
    const l = recordingLaunch();
    const h = harness(baseDocs, { launch: l.launch });
    const bad: readonly (readonly [string, Record<string, string>])[] = [
      ["corp", { kind: "update-before", env: "prod", key: "ui-x" }],
      ["corp", { kind: "update-before", env: "dev", key: KEY }],
      ["corp", { kind: "update-before", env: "prod", key: KEY, beforeRunId: BEFORE }],
      ["corp", { kind: "update-after", env: "prod", key: KEY }],
      ["corp", { kind: "update-after", env: "prod", key: KEY, beforeRunId: "a/b" }],
      ["corp", { kind: "update-after", env: "prod", key: KEY, beforeRunId: "x".repeat(101) }],
      ["corp", { kind: "release-before", env: "prod", key: KEY }],
      ["corp", { kind: "daily", env: "prod", key: KEY }],
      ["corp", { kind: "update-before", env: "stg", key: KEY }],
      ["nope", { kind: "update-before", env: "prod", key: KEY }],
    ];
    for (const [siteId, fields] of bad) assert.equal((await h.post(`/sites/${siteId}/update`, form(fields))).status, 400, `${siteId} ${JSON.stringify(fields)}`);
    const odd = harness(baseDocs, { launch: l.launch, verify: async () => Result.succeed({ sub: "s", email: "no-at-sign" }) });
    assert.equal((await odd.post("/sites/corp/update", form({ kind: "update-before", env: "prod", key: KEY }))).status, 400);
    assert.deepEqual(l.calls, []);
  });

  test("サイト設定を読めなければ 503、起動に失敗すれば 502 と launch_failed", async () => {
    const l = recordingLaunch(new Error("PERMISSION_DENIED"));
    assert.equal((await harness(baseDocs, { launch: l.launch }, { sites: null }).post("/sites/corp/update", form({ kind: "update-before", env: "prod", key: KEY }))).status, 503);
    const h = harness(baseDocs, { launch: l.launch });
    assert.equal((await h.post("/sites/corp/update", form({ kind: "update-before", env: "prod", key: KEY }))).status, 502);
    assert.deepEqual(h.logs.find((x) => x.event === "launch_failed")?.fields, { severity: "ERROR", siteId: "corp", kind: "update-before", message: "PERMISSION_DENIED" });
  });

  test("別の origin からの起動は 403 で、起動しない", async () => {
    const l = recordingLaunch();
    const res = await harness(baseDocs, { launch: l.launch }).post("/sites/corp/update", form({ kind: "update-before", env: "prod", key: KEY }), { origin: "http://evil.example" });
    assert.equal(res.status, 403);
    assert.deepEqual(l.calls, []);
  });
});

describe("exec を付けて開いた run の画面", () => {
  const PENDING = "ui-corp-update-before-0123abcd-0000-4000-8000-0123456789ab";
  const outcome = (o: Record<string, unknown>) => ({ runId: PENDING, createdAt: T1, ...o });
  const withOutcome = (o?: Record<string, unknown>): Docs => ({ ...baseDocs, ...(o === undefined ? {} : { outcomes: { "exec-1": outcome(o) } }) });
  const stateOf = (s: Awaited<ReturnType<ExecutionState>> | Error): ExecutionState => async () => {
    if (s instanceof Error) throw s;
    return s;
  };

  test("exec が無いか形が違えば、今までどおり 404", async () => {
    const h = harness(withOutcome({ outcome: "created" }));
    assert.equal((await h.get(`/runs/${PENDING}`)).status, 404);
    assert.equal((await h.get(`/runs/${PENDING}?exec=a%2Fb`)).status, 404);
  });

  test("prepare が拒否していれば、拒否の文言と次にすることを出す", async () => {
    const res = await harness(withOutcome({ outcome: "rejected", rejectReason: "deploying" })).get(`/runs/${PENDING}?exec=exec-1`);
    assert.equal(res.status, 200);
    const out = await res.text();
    assert.match(out, /本システムのデプロイ中です/);
    assert.match(out, /次にすること：しばらくおいて押し直してください/);
  });

  test("run が既にあっても、この実行の prepare が拒否していれば（同じキーで環境の違う要求）拒否を出し、拒否の理由が無ければ理由なしの文", async () => {
    const docs: Docs = { runs: { [PENDING]: baseDocs.runs[RUN] ?? assert.fail() }, outcomes: { "exec-1": outcome({ outcome: "rejected", rejectReason: "key_conflict" }), "exec-2": outcome({ outcome: "rejected" }), "exec-3": outcome({ outcome: "existing" }) } };
    const h = harness(docs);
    assert.match(await (await h.get(`/runs/${PENDING}?exec=exec-1`)).text(), /同じ操作が別の内容で既に受け付けられています/);
    assert.match(await (await h.get(`/runs/${PENDING}?exec=exec-2`)).text(), /<section class="box danger"><p>受け付けられませんでした。<\/p>/);
    assert.match(await (await h.get(`/runs/${PENDING}?exec=exec-3`)).text(), /<h1>毎日の見守り<\/h1>/);
  });

  test("prepare が既にある run を返していれば（existing）、run の画面へ移す", async () => {
    const h = harness({ ...baseDocs, outcomes: { "exec-1": outcome({ outcome: "existing" }) } });
    const run = h.data.run;
    let calls = 0;
    Object.assign(h.data, { run: async (id: string) => (id === PENDING && calls++ === 0 ? undefined : run(id === PENDING ? RUN : id)) });
    assert.equal((await h.get(`/runs/${PENDING}?exec=exec-1`)).headers.get("location"), `/runs/${PENDING}`);
  });

  test("prepare の結果の runId がパスと違えば 404", async () => {
    const res = await harness({ ...baseDocs, outcomes: { "exec-1": { runId: "ui-other", outcome: "rejected", rejectReason: "deploying", createdAt: T1 } } }).get(`/runs/${PENDING}?exec=exec-1`);
    assert.equal(res.status, 404);
  });

  test("prepare が run を作っていれば、読み直して run の画面へ移し、まだ読めなければ「準備しています」", async () => {
    const h = harness(withOutcome({ outcome: "created" }));
    const first = await h.get(`/runs/${PENDING}?exec=exec-1`);
    assert.match(await first.text(), /準備しています/);
    const run = h.data.run;
    let calls = 0;
    Object.assign(h.data, { run: async (id: string) => (id === PENDING && calls++ === 0 ? undefined : run(id === PENDING ? RUN : id)) });
    const moved = await h.get(`/runs/${PENDING}?exec=exec-1`);
    assert.equal(moved.status, 303);
    assert.equal(moved.headers.get("location"), `/runs/${PENDING}`);
  });

  test("サイトを足した直後の撮影の画面は、サイトの画面へ戻るボタンの形のリンクを出す", async () => {
    for (const p of [{ kind: "preparing" }, { kind: "not_started" }, { kind: "rejected", reason: "running" }] as const) {
      assert.match(String(await pendingPage(p, "/sites/corp/settings")), /<a class="button" href="\/sites\/corp\/settings">サイトの画面を開く<\/a>/, p.kind);
    }
  });

  test("prepare の結果が無いまま実行が終わって（成功・失敗・取り消し）いれば「始められませんでした」、動いているか状態を読めなければ「準備しています」", async () => {
    const ended = [{ kind: "state", state: "SUCCEEDED" }, { kind: "state", state: "FAILED" }, { kind: "state", state: "CANCELLED" }] as const;
    for (const s of ended) {
      const out = await (await harness(withOutcome(), { executionState: stateOf(s) }).get(`/runs/${PENDING}?exec=exec-1`)).text();
      assert.match(out, /<h1>始められませんでした<\/h1><p class="box danger">/, JSON.stringify(s));
    }
    for (const s of [{ kind: "state", state: "ACTIVE" }, { kind: "state", state: "QUEUED" }] as const) {
      assert.match(await (await harness(withOutcome(), { executionState: stateOf(s) }).get(`/runs/${PENDING}?exec=exec-1`)).text(), /準備しています/);
    }
    const h = harness(withOutcome(), { executionState: stateOf(new Error("down")) });
    assert.match(await (await h.get(`/runs/${PENDING}?exec=exec-1`)).text(), /準備しています/);
    assert.ok(h.warned.includes("execution_state_failed"));
  });

  test("実行が見つからないか、prepare の結果の runId がパスと違えば、run が既にあっても 404", async () => {
    const res = await harness(withOutcome(), { executionState: stateOf({ kind: "not_found" }) }).get(`/runs/${PENDING}?exec=exec-1`);
    assert.equal(res.status, 404);
    const existing = { [PENDING]: baseDocs.runs[RUN] ?? assert.fail() };
    assert.equal((await harness({ runs: existing }, { executionState: stateOf({ kind: "not_found" }) }).get(`/runs/${PENDING}?exec=exec-1`)).status, 404);
    const other = { runs: existing, outcomes: { "exec-1": { runId: "ui-other", outcome: "created", createdAt: T1 } } };
    assert.equal((await harness(other).get(`/runs/${PENDING}?exec=exec-1`)).status, 404);
  });

  test("run が既にあっても、この実行の prepare の結果がまだ無く実行が動いていれば「準備しています」", async () => {
    const docs: Docs = { runs: { [PENDING]: baseDocs.runs[RUN] ?? assert.fail() } };
    const out = await (await harness(docs, { executionState: stateOf({ kind: "state", state: "ACTIVE" }) }).get(`/runs/${PENDING}?exec=exec-1`)).text();
    assert.match(out, /準備しています/);
    assert.doesNotMatch(out, /<h1>毎日の見守り<\/h1>/);
  });

  test("実行の状態を読むあいだに prepare が拒否を書いて終わっていれば、「始められませんでした」ではなく拒否を出す", async () => {
    const outcomes: Record<string, Record<string, unknown>> = {};
    const h = harness({ ...baseDocs, outcomes }, {
      executionState: async () => {
        outcomes["exec-1"] = outcome({ outcome: "rejected", rejectReason: "deploying" });
        return { kind: "state", state: "SUCCEEDED" };
      },
    });
    const out = await (await h.get(`/runs/${PENDING}?exec=exec-1`)).text();
    assert.match(out, /本システムのデプロイ中です/);
    assert.doesNotMatch(out, /始められませんでした/);
  });

  test("実行の状態を読むあいだに prepare が run を作って終わっていれば、run の画面を出す", async () => {
    const outcomes: Record<string, Record<string, unknown>> = {};
    const h = harness({ runs: { [PENDING]: baseDocs.runs[RUN] ?? assert.fail() }, outcomes }, {
      executionState: async () => {
        outcomes["exec-1"] = outcome({ outcome: "created" });
        return { kind: "state", state: "SUCCEEDED" };
      },
    });
    assert.match(await (await h.get(`/runs/${PENDING}?exec=exec-1`)).text(), /<h1>毎日の見守り<\/h1>/);
  });
});

// ---- 更新前後チェックの画面（spec §5.1・§5.8、計画 2.3） ----

describe("更新前後チェックの画面", () => {
  const HASH = configHash(site);
  const HOUR = 60 * 60 * 1000;
  const at = (hoursBeforeT1: number) => Timestamp.fromMillis(T1.toMillis() - hoursBeforeT1 * HOUR);
  /** T1 の hours 時間前に撮り始め、その 10 分後に集計済みになった corp・本番の「前」 */
  const before = (hours: number, over: Record<string, unknown> = {}, summary: Record<string, unknown> = {}) => ({
    run: runDoc({ kind: "update-before", configHashes: { corp: HASH }, startedAt: at(hours), completedAt: Timestamp.fromMillis(at(hours).toMillis() + 10 * 60 * 1000), triggeredBy: "dev@example.com", ...over }),
    summary: summaryDoc(summary),
    shards: { corp_prod: shardDoc() },
    results: {},
  });
  const after = (beforeRunId: string, over: Record<string, unknown> = {}) => ({ run: runDoc({ kind: "update-after", beforeRunId, ...over }), shards: {}, results: {} });
  const checked = (out: string) => [...out.matchAll(/value="([^"]+)" required checked/g)].map((m) => m[1]);
  const radios = (out: string) => [...out.matchAll(/name="beforeRunId" value="([^"]+)"/g)].map((m) => m[1]);
  const open = async (docs: Docs, query = "", dataOpts: Parameters<typeof fakeData>[1] = {}) => {
    const res = await harness(docs, {}, dataOpts).get(`/sites/corp/update?env=prod${query}`);
    return { res, out: await res.text() };
  };

  test("「前を撮る」と「後を撮って比べる」は、描くたびに別の ui- キーを持ち、既定は組にできる最新の「前」", async () => {
    const docs: Docs = { runs: { b1: before(5), b2: before(2), b3: before(1, { state: "failed" }) } };
    const { res, out } = await open(docs);
    assert.equal(res.status, 200);
    const keys = [...out.matchAll(/name="key" value="(ui-[0-9a-f-]{36})"/g)].map((m) => m[1]);
    assert.equal(keys.length, 2);
    assert.notEqual(keys[0], keys[1]);
    assert.notEqual((await open(docs)).out.match(/name="key" value="(ui-[^"]+)"/)?.[1], keys[0]);
    assert.deepEqual(radios(out), ["b2", "b1"]);
    assert.deepEqual(checked(out), ["b2"]);
    assert.match(out, /組にできません（「前」が撮影できなかった・受け付けられなかった）/);
  });

  test("表の値には全て見出しの名前が付き、必須の欄にはそう書く", async () => {
    const { out } = await open({ runs: { b1: before(3), b2: before(1, { state: "failed" }) } });
    assert.deepEqual(unlabeledCells(out), []);
    assert.deepEqual(unmarkedRequired(out), []);
  });

  test("主なボタンは、組にする「前」が選ばれて使用済みでなければ「後」、更新の始まりなら「前」。どちらとも言えなければ両方とも補助にする", async () => {
    const used = (id: string) => ({ [`after-${id}`]: after(id) });
    const cases: readonly (readonly [string, Docs, string, readonly string[]])[] = [
      ["「前」が無い", { runs: {} }, "", ["更新前を撮る"]],
      ["組にできる「前」", { runs: { b1: before(1) } }, "", ["更新後を撮って比べる"]],
      ["使用済みの「前」", { runs: { b1: before(1), ...used("b1") } }, "", []],
      ["使用済みの「前」の撮り直し", { runs: { b1: before(1), ...used("b1") } }, "&before=b1&retake=1", ["更新後を撮って比べる"]],
      ["指定した「前」が組にできない", { runs: { b1: before(1), old: before(30) } }, "&before=old", []],
      ["撮影中", { runs: { b1: before(1, { state: "active", completedAt: undefined }) } }, "", []],
      ["新しい「前」を撮影中で、組にできる古い「前」もある", { runs: { b1: before(5), b2: before(1, { state: "active", completedAt: undefined }) } }, "", []],
      ["その古い「前」を指定した", { runs: { b1: before(5), b2: before(1, { state: "active", completedAt: undefined }) } }, "&before=b1", ["更新後を撮って比べる"]],
      ["期限が切れた直後", { runs: { b1: before(30) } }, "", []],
      ["期限が切れてから 1 日より後", { runs: { b1: before(50) } }, "", ["更新前を撮る"]],
    ];
    for (const [name, docs, query, expected] of cases) assert.deepEqual(primaryButtons((await open(docs, query)).out), expected, name);
  });

  test("組にできる「前」が無ければフォームを出さず、更新の前と更新済みのそれぞれの次にすることを案内する", async () => {
    const { out } = await open({ runs: { b1: before(30), b2: before(1, {}, { failedShards: ["corp_prod"] }), b3: before(1, { configHashes: { corp: "old" } }) } });
    assert.deepEqual(radios(out), []);
    assert.match(out, /更新しないでください。終わったら知らせます（サイトや通知先の設定によっては届かないので、押した後に開く画面を開き直して確かめてください）/);
    assert.match(out, /組にできる「前」がありません。更新の前なら「更新前を撮る」から撮り直してください。更新済みなら、今から「前」を撮っても比べられません。次の毎日の見守りで確認されます<\/p>/);
    assert.match(out, /組にできません（期限切れ）/);
    assert.match(out, /組にできません（撮影できなかった部分がある）/);
    assert.match(out, /組にできません（設定の違い）/);
  });

  test("拒否で終わっていない別の update-after に使った「前」には警告を出し、拒否の「後」と別の種類の run は数えない", async () => {
    const docs: Docs = {
      runs: {
        b1: before(3), b2: before(2), b3: before(1),
        a1: after("b1"), a2: after("b2", { state: "rejected", rejectReason: "running" }), a3: after("b3", { kind: "release-after" }),
      },
    };
    const { out } = await open(docs);
    const notices = [...out.matchAll(/value="(b\d)" required(?: checked)?(?: aria-describedby="notice-\1")?><span>[^<]*<\/span><\/label>(<br><span class="warn" id="notice-\1">([^<]+)<\/span>)?/g)].map((m) => [m[1], m[3]]);
    assert.deepEqual(notices, [["b3", undefined], ["b2", undefined], ["b1", "この「前」は既に別の更新の比較に使われています。間の更新で起きた変化を見逃すおそれがあります"]]);
  });

  test("撮り直し（?retake=1）では、指定した「前」にだけ撮り直しの文を出し、ほかの選択肢には通常の警告を出す", async () => {
    const docs: Docs = { runs: { b1: before(3), b2: before(2), a1: after("b1"), a2: after("b2") } };
    const { out } = await open(docs, "&before=b1&retake=1");
    assert.deepEqual(checked(out), ["b1"]);
    assert.match(out, /value="b1" required checked aria-describedby="notice-b1"><span>[^<]*<\/span><\/label><br><span class="warn" id="notice-b1">撮り直しなら問題ありません。別の更新の後なら「更新前を撮る」から<\/span>/);
    assert.match(out, /value="b2" required aria-describedby="notice-b2"><span>[^<]*<\/span><\/label><br><span class="warn" id="notice-b2">この「前」は既に別の更新の比較に使われています/);
  });

  test("?before の「前」が組にできれば既定にし、組にできない・形が違えば既定を空にして満たさなかった条件を出す", async () => {
    const docs: Docs = { runs: { b1: before(3), b2: before(2), old: before(30) } };
    assert.deepEqual(checked((await open(docs, "&before=b1")).out), ["b1"]);
    const expired = (await open(docs, "&before=old")).out;
    assert.deepEqual(checked(expired), []);
    assert.deepEqual(radios(expired), ["b2", "b1"]);
    assert.match(expired, /指定した「前」は組にできません（満たさなかった条件：期限切れ）。更新の前なら「更新前を撮る」から撮り直してください。更新済みなら、今から「前」を撮っても比べられません。次の毎日の見守りで確認されます/);
    for (const q of ["&before=a%2Fb", "&before=gone"]) {
      const out = (await open(docs, q)).out;
      assert.match(out, /指定した「前」は組にできません（満たさなかった条件：指定した「前」が無い）/, q);
      assert.deepEqual(checked(out), [], q);
      assert.doesNotMatch(out, />gone<\/td>/, q);
    }
  });

  test("一覧の 10 件の外の「前」を ?before で指定すると、ID で読んで先頭の既定にする", async () => {
    const runs: Record<string, ReturnType<typeof before>> = {};
    for (let i = 0; i < 11; i++) runs[`b${i}`] = before(1 + i);
    const { out } = await open({ runs }, "&before=b10");
    assert.equal(radios(out)[0], "b10");
    assert.equal(radios(out).length, 11);
    assert.deepEqual(checked(out), ["b10"]);
  });

  test("形の崩れた「前」は 500 にせず、読めない行と、撮影できなかった「前」として出す", async () => {
    const docs: Docs = { runs: { b1: before(2), bad: { run: { kind: "update-before", siteIds: ["corp"], env: "prod" }, shards: {}, results: {} } } };
    const { res, out } = await open(docs, "&before=bad");
    assert.equal(res.status, 200);
    assert.match(out, /指定した「前」は組にできません（満たさなかった条件：「前」が撮影できなかった・受け付けられなかった）/);
    assert.deepEqual(radios(out), ["b1"]);
  });

  test("撮った「前」が 1 件も無ければ、撮り直しではなく「更新前を撮る」から撮るよう案内する", async () => {
    const { out } = await open({ runs: {} });
    assert.match(out, /組にできる「前」がありません。更新の前なら「更新前を撮る」から撮ってください。<\/p>/);
  });

  test("一覧の外の撮影中の「前」を ?before で指定したときも、撮り直しを案内しない", async () => {
    const runs: Record<string, ReturnType<typeof before>> = {};
    for (let i = 0; i < 10; i++) runs[`x${i}`] = before(1 + i, { state: "failed" });
    runs["cap"] = before(20, { state: "active" });
    const { out } = await open({ runs }, "&before=cap");
    assert.match(out, /満たさなかった条件：「前」がまだ撮影中）/);
    assert.doesNotMatch(out, /撮り直してください/);
  });

  test("撮影中の「前」しか無ければ、撮り直しを案内せず終わるのを待つよう案内し、?before で撮影中の「前」を指定したときは待つ案内を重ねない", async () => {
    const { out } = await open({ runs: { b1: before(1, { state: "active" }) } });
    assert.match(out, /組にできる「前」がありません。撮影中の「前」は、終わるのを待ってから開き直してください。<\/p>/);
    assert.doesNotMatch(out, /撮り直してください/);
    const requested = (await open({ runs: { b1: before(1, { state: "active" }) } }, "&before=b1")).out;
    assert.match(requested, /満たさなかった条件：「前」がまだ撮影中）。撮影が終わるのを待ってから開き直してください<\/p>/);
    assert.match(requested, /組にできる「前」がありません。<\/p>/);
    assert.equal(requested.match(/待って/g)?.length, 1);
  });

  test("一覧の外の ?before の「前」だけが組にできるときも、フォームを出してそれを既定にし、表には出さない", async () => {
    const runs: Record<string, ReturnType<typeof before>> = {};
    for (let i = 0; i < 10; i++) runs[`x${i}`] = before(1 + i, { state: "failed" });
    runs["ok"] = before(20);
    const { out } = await open({ runs }, "&before=ok");
    assert.deepEqual(radios(out), ["ok"]);
    assert.deepEqual(checked(out), ["ok"]);
    assert.doesNotMatch(out, /href="\/runs\/ok"/);
  });

  test("組にできない「前」の行には有効期限を出さない", async () => {
    const { out } = await open({ runs: { b1: before(1, {}, { failedShards: ["corp_prod"] }) } });
    assert.match(out, /組にできません（撮影できなかった部分がある）<\/td><td data-label="有効期限">—<\/td>/);
  });

  test("サイト・環境が設定に無ければ 404、設定を読めなければ 503", async () => {
    const h = harness();
    for (const path of ["/sites/nope/update?env=prod", "/sites/corp/update", "/sites/corp/update?env=stg", "/sites/corp/update?env=dev"]) assert.equal((await h.get(path)).status, 404, path);
    assert.equal((await harness(baseDocs, {}, { sites: null }).get("/sites/corp/update?env=prod")).status, 503);
  });

  test("トップに、サイトと環境ごとの更新前後チェックへのリンクを出す", async () => {
    const out = await (await harness(baseDocs, {}, { sites: [site, biz] }).get("/")).text();
    assert.match(out, /<a href="\/sites\/corp\/update\?env=prod">会社 HP（本番）<\/a>/);
    assert.match(out, /<a href="\/sites\/biz\/update\?env=prod">業務システム（本番）<\/a>/);
  });
});

describe("チェック結果の画面の更新前後チェックの表示", () => {
  const HASH = configHash(site);
  const HOUR = 60 * 60 * 1000;
  const beforeRun = (over: Record<string, unknown> = {}, summary: Record<string, unknown> = {}) => ({
    run: runDoc({ kind: "update-before", configHashes: { corp: HASH }, startedAt: Timestamp.fromMillis(T1.toMillis() - 2 * HOUR), completedAt: Timestamp.fromMillis(T1.toMillis() - HOUR), ...over }),
    summary: summaryDoc({ perSite: { corp: counts({ captured: 10, unconfirmed: 2 }) }, ...summary }),
    shards: { corp_prod: shardDoc() },
    results: {},
  });
  const U = rid("corp", "1111111111111111");
  const afterRun = (summary: Record<string, unknown>, reason = "timeout", beforeRunId = BEFORE) => ({
    run: runDoc({ kind: "update-after", beforeRunId }),
    summary: summaryDoc(summary),
    shards: { corp_prod: shardDoc() },
    results: { [U]: resultDoc({ status: "unconfirmed", unconfirmedReason: reason }) },
  });
  const view = async (docs: Docs, runId: string, dataOpts: Parameters<typeof fakeData>[1] = {}) => (await harness(docs, {}, dataOpts).get(`/runs/${runId}`)).text();

  test("撮影中の「前」には、終わるまで更新しないよう出す", async () => {
    assert.match(await view({ runs: { [BEFORE]: beforeRun({ state: "active", completedAt: undefined }) } }, BEFORE), /撮影中です。終わるまで更新しないでください/);
  });

  test("集計済みの「前」には、組にできるか・確認できなかったページ・有効期限と、「更新後を撮って比べる」へのリンクを出す", async () => {
    const out = await view({ runs: { [BEFORE]: beforeRun() } }, BEFORE);
    assert.match(out, /「後」と組にできます。/);
    assert.match(out, /確認できなかったページ：2 件／有効期限：2026\/12\/02 02:40/);
    assert.match(out, new RegExp(`<a class="button" href="/sites/corp/update\\?env=prod&amp;before=${BEFORE}">更新後を撮って比べる</a>`));
  });

  test("組にできない「前」には、使えないことと条件を出し、設定を読めなければ確かめられなかったと出す", async () => {
    const failed = await view({ runs: { [BEFORE]: beforeRun({}, { failedShards: ["corp_prod"] }) } }, BEFORE);
    assert.match(failed, /この撮影は使えません。更新せずに撮り直してください。/);
    assert.match(failed, /満たさなかった条件：撮影できなかった部分がある/);
    assert.doesNotMatch(failed, /更新後を撮って比べる<\/a>/);
    assert.match(await view({ runs: { [BEFORE]: beforeRun({ configHashes: { corp: "old" } }) } }, BEFORE), /満たさなかった条件：設定の違い/);
    assert.match(await view({ runs: { [BEFORE]: beforeRun() } }, BEFORE, { sites: null }), /サイト設定を読めないため、「後」と組にできるかを確かめられませんでした。開き直してください。/);
  });

  test("撮った後に外れる条件（期限切れ・設定の違い）の「前」には、撮り直しを言い切らず更新の前と更新済みの次にすることを先に出し、有効期限は出さない", async () => {
    const expired = await view({ runs: { [BEFORE]: beforeRun({ startedAt: Timestamp.fromMillis(T1.toMillis() - 30 * HOUR), completedAt: Timestamp.fromMillis(T1.toMillis() - 29 * HOUR) }) } }, BEFORE);
    const changed = await view({ runs: { [BEFORE]: beforeRun({ configHashes: { corp: "old" } }) } }, BEFORE);
    for (const [out, condition] of [[expired, "期限切れ"], [changed, "設定の違い"]] as const) {
      assert.match(out, new RegExp(`<p><strong>更新の前なら「更新前を撮る」から撮り直してください。更新済みなら、今から「前」を撮っても比べられません。次の毎日の見守りで確認されます</strong></p><p>満たさなかった条件：${condition}</p><p>確認できなかったページ：2 件</p>`), condition);
      assert.doesNotMatch(out, /この撮影は使えません/, condition);
      assert.doesNotMatch(out, /有効期限/, condition);
    }
  });

  test("確認できなかったページのある「後」には「同じ『前』で撮り直す」を出し、理由が全て「前」で撮れなかったなら出さない", async () => {
    const docs = (reason: string): Docs => ({ runs: { [BEFORE]: beforeRun(), [AFTER]: afterRun({ needsDecision: { visual: [], health: [], unconfirmed: [U] } }, reason) } });
    assert.match(await view(docs("timeout"), AFTER), new RegExp(`<a class="button" href="/sites/corp/update\\?env=prod&amp;before=${BEFORE}&amp;retake=1">同じ「前」で撮り直す</a>`));
    assert.doesNotMatch(await view(docs("no_before"), AFTER), /同じ「前」で撮り直す/);
  });

  test("失敗したシャードだけの「後」にも撮り直しを出す", async () => {
    const shardFailed = { failedShards: ["corp_prod"] };
    assert.match(await view({ runs: { [BEFORE]: beforeRun(), [AFTER]: afterRun(shardFailed) } }, AFTER), /同じ「前」で撮り直す<\/a>/);
  });

  test("撮り直しは、設定を読めなければ設定のせいと出し、サイトが設定に無い・「前」の設定が違う・集計が崩れていれば、条件と次にすることを出す", async () => {
    const shardFailed = { failedShards: ["corp_prod"] };
    const docs: Docs = { runs: { [BEFORE]: beforeRun(), [AFTER]: afterRun(shardFailed) } };
    assert.match(await view(docs, AFTER, { sites: null }), /サイト設定を読めないため、撮り直せるかを確かめられませんでした。開き直してください。/);
    const missing = await view(docs, AFTER, { sites: [biz] });
    assert.match(missing, /満たさなかった条件：設定の違い/);
    assert.match(missing, /次にすること：WP は更新済みなので/);
    assert.match(await view({ runs: { [BEFORE]: beforeRun({ configHashes: { corp: "old" } }), [AFTER]: afterRun(shardFailed) } }, AFTER), /満たさなかった条件：設定の違い/);
    const brokenSummary = { ...beforeRun(), summary: { failedShards: "x" } };
    assert.match(await view({ runs: { [BEFORE]: brokenSummary, [AFTER]: afterRun(shardFailed) } }, AFTER), /満たさなかった条件：撮影できなかった部分がある/);
  });

  test("「後」の beforeRunId が ID の形でなければ「前」を読まず、無い「前」として次にすることを出さない", async () => {
    const h = harness({ runs: { [AFTER]: afterRun({ failedShards: ["corp_prod"] }, "timeout", "a/b") } });
    const out = await (await h.get(`/runs/${AFTER}`)).text();
    assert.match(out, /同じ「前」では撮り直せません（満たさなかった条件：指定した「前」が無い）。/);
    assert.doesNotMatch(out, /次にすること：WP/);
    assert.deepEqual(h.data.reads.filter((r) => r.startsWith("beforeDocs")), []);
  });

  test("撮影中の「前」では、本文の「撮影中です。」を重ねて出さない", async () => {
    const out = await view({ runs: { [BEFORE]: beforeRun({ state: "active", completedAt: undefined }) } }, BEFORE);
    assert.equal(out.match(/撮影中です。/g)?.length, 1);
  });

  test("「前」が期限切れ・形が崩れている・読めないときは、ボタンを出さずにそれぞれの案内を出す", async () => {
    const shardFailed = { failedShards: ["corp_prod"] };
    const expired = await view({ runs: { [BEFORE]: beforeRun({ completedAt: Timestamp.fromMillis(T1.toMillis() - 25 * HOUR) }), [AFTER]: afterRun(shardFailed) } }, AFTER);
    assert.match(expired, /同じ「前」では撮り直せません（満たさなかった条件：期限切れ）。/);
    assert.match(expired, /次にすること：WP は更新済みなので、今から「前」を撮っても比べられません/);
    const malformed = await view({ runs: { [BEFORE]: { run: { kind: "update-before" }, shards: {}, results: {} }, [AFTER]: afterRun(shardFailed) } }, AFTER);
    assert.match(malformed, /満たさなかった条件：「前」が撮影できなかった・受け付けられなかった/);
    assert.match(malformed, /次にすること：WP は更新済みなので/);
    const h = harness({ runs: { [AFTER]: afterRun(shardFailed) } });
    Object.assign(h.data, { beforeDocs: async () => { throw new Error("down"); } });
    assert.match(await (await h.get(`/runs/${AFTER}`)).text(), /「前」の状態を確かめられませんでした。開き直してください。/);
    assert.ok(h.warned.includes("web_before_unreadable"));
  });
});

test("jsonLog は、fields の event で引数の event を上書きさせない", () => {
  const lines: string[] = [];
  const orig = process.stdout.write;
  process.stdout.write = ((chunk: string) => { lines.push(chunk); return true; }) as typeof process.stdout.write;
  try {
    jsonLog("real", { event: "forged", severity: "ERROR" });
  } finally {
    process.stdout.write = orig;
  }
  assert.deepEqual(JSON.parse(lines[0]!), { severity: "ERROR", event: "real" });
});

describe("リリース前チェックの画面と起動", () => {
  const KEY = "ui-0123abcd-0000-4000-8000-0123456789ab";
  const P = "a".repeat(40);
  const bizStg = Result.unwrap(parseSite({
    id: "biz", slot: "s02", name: "業務システム", kind: "app", dataClass: "confidential",
    environments: { stg: { baseUrl: "https://stg.biz.example.com", versionUrl: "/version.txt" } }, pages: { include: ["/dashboard"] },
  }));
  const withStg = [site, bizStg];

  test("枠の準備が済んでいないサイトでは、どのチェックも始めず、サイトの画面へ案内する", async () => {
    const h = harness(baseDocs, { launch: async () => Result.fail("not_prepared") }, { sites: withStg });
    const cases = [["corp", "update", { kind: "update-before", env: "prod", key: KEY }], ["biz", "release-check", { kind: "release-before", key: KEY }]] as const;
    for (const [siteId, path, body] of cases) {
      const res = await h.post(`/sites/${siteId}/${path}`, form(body));
      const html = await res.text();
      assert.equal(res.status, 409, path);
      assert.match(html, /準備をやり直す/);
      assert.ok(html.includes(`href="/sites/${siteId}/settings"`), path);
    }
  });
  const before = (over: Record<string, unknown> = {}) => ({
    run: runDoc({
      kind: "release-before", env: "stg", siteIds: ["biz"], shards: ["biz_stg"], configHashes: { biz: configHash(bizStg) }, stgVersionBefore: P, triggeredBy: "dev@example.com",
      startedAt: Timestamp.fromMillis(T1.toMillis() - 2 * 3_600_000), completedAt: Timestamp.fromMillis(T1.toMillis() - 3_600_000), ...over,
    }),
    summary: summaryDoc({ perSite: { biz: counts() } }),
    shards: { biz_stg: shardDoc() },
    results: {},
  });
  const launches = () => {
    const calls: unknown[] = [];
    const launch: Launcher = async (input) => (calls.push(input), Result.succeed("exec-1"));
    return { calls, launch };
  };

  test("kind: app で stg のあるサイトだけを開け、本人の「前」を既定にし、最新のデプロイ記録と「後」の一覧を読む", async () => {
    const h = harness({ runs: { rb1: before() } }, {}, { sites: withStg });
    const res = await h.get("/sites/biz/release-check?sha=" + P.toUpperCase());
    assert.equal(res.status, 200);
    const out = await res.text();
    assert.match(out, /value="rb1" required checked>/);
    assert.match(out, new RegExp(`name="releaseId" value="${P}"`));
    assert.ok(h.data.reads.includes("latestDeployment biz"));
    assert.ok(h.data.reads.includes("releaseAfters biz 30"));
    assert.equal((await h.get("/sites/corp/release-check")).status, 404, "WP のサイト");
    assert.equal((await harness(baseDocs, {}, { sites: [site, biz] }).get("/sites/biz/release-check")).status, 404, "stg の無い業務システム");
    assert.equal((await harness(baseDocs, {}, { sites: null }).get("/sites/biz/release-check")).status, 503);
  });

  test("「後」の一覧を読めなければその節だけを読めなかったと出し、一覧の外の ?before は表に出さずに既定にする", async () => {
    // old より新しい「前」を 10 件置き、old を一覧（新しい順の 10 件）の外にする
    const newer = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`rb${i}`, before({ startedAt: Timestamp.fromMillis(T1.toMillis() - 2 * 3_600_000 + i * 60_000) })]));
    const h = harness({ runs: { ...newer, old: before({ startedAt: Timestamp.fromMillis(T1.toMillis() - 3 * 3_600_000) }) } }, {}, { sites: withStg, failAfters: true });
    const out = await (await h.get("/sites/biz/release-check?before=old")).text();
    assert.match(out, /<h2>リリースごとのチェック<\/h2>\n<p class="warn">読めませんでした。開き直してください。<\/p>/);
    assert.ok(h.warned.includes("web_release_afters_unreadable"));
    assert.match(out, /value="old" required checked>/);
    assert.doesNotMatch(out, /<a href="\/runs\/old">/, "撮った「前」の表には出さない");
  });

  test("撮影ジョブのイメージダイジェストを渡すと、違うイメージで撮った「前」を候補にも結果の画面の「デプロイしてよい」にも出さない", async () => {
    const h = harness({ runs: { rb1: before() } }, { captureDigest: "sha256:new" }, { sites: withStg });
    assert.doesNotMatch(await (await h.get("/sites/biz/release-check")).text(), /name="beforeRunId"/);
    assert.match(await (await h.get("/runs/rb1")).text(), /満たさなかった条件：イメージの違い/);
  });

  test("最新のデプロイ記録を読めなければ、候補を出さずに警告を出す", async () => {
    const h = harness({ runs: { rb1: before() } }, {}, { sites: withStg, latest: new Error("guard broken") });
    const out = await (await h.get("/sites/biz/release-check")).text();
    assert.doesNotMatch(out, /name="beforeRunId"/);
    assert.ok(h.warned.includes("web_latest_deployment_unreadable"));
  });

  test("デプロイ前を撮るは stg で起動し、デプロイ後を撮って比べるは正規化したリリース ID と選んだ「前」で起動する", async () => {
    const l = launches();
    const h = harness(baseDocs, { launch: l.launch }, { sites: withStg });
    const a = await h.post("/sites/biz/release-check", form({ kind: "release-before", key: KEY }));
    assert.equal(a.status, 303);
    assert.equal(a.headers.get("location"), "/runs/ui-biz-release-before-0123abcd-0000-4000-8000-0123456789ab?exec=exec-1");
    const b = await h.post("/sites/biz/release-check", form({ kind: "release-after", key: KEY, beforeRunId: "rb1", releaseId: ` ${P.toUpperCase()} ` }));
    assert.equal(b.headers.get("location"), "/runs/ui-biz-release-after-0123abcd-0000-4000-8000-0123456789ab?exec=exec-1");
    assert.deepEqual(l.calls, [
      { kind: "release-before", siteId: "biz", env: "stg", idempotencyKey: KEY, triggeredBy: "dev@example.com" },
      { kind: "release-after", siteId: "biz", env: "stg", idempotencyKey: KEY, triggeredBy: "dev@example.com", beforeRunId: "rb1", releaseId: P },
    ]);
  });

  test("読めない SHA・形の違う本文・使えないサイトは 400、設定を読めなければ 503、起動の失敗は 502 で、どれも起動しない", async () => {
    const l = launches();
    const h = harness(baseDocs, { launch: l.launch }, { sites: withStg });
    const sha = await h.post("/sites/biz/release-check", form({ kind: "release-after", key: KEY, beforeRunId: "rb1", releaseId: "abc1234" }));
    assert.equal(sha.status, 400);
    assert.match(await sha.text(), /commit SHA は 40 桁の 16 進で入力してください/);
    assert.equal((await h.post("/sites/biz/release-check", form({ kind: "release-before", key: "ui-x" }))).status, 400);
    assert.equal((await h.post("/sites/corp/release-check", form({ kind: "release-before", key: KEY }))).status, 400);
    assert.equal((await harness(baseDocs, { launch: l.launch }, { sites: null }).post("/sites/biz/release-check", form({ kind: "release-before", key: KEY }))).status, 503);
    assert.deepEqual(l.calls, []);
    const failing = harness(baseDocs, { launch: async () => { throw new Error("PERMISSION_DENIED"); } }, { sites: withStg });
    assert.equal((await failing.post("/sites/biz/release-check", form({ kind: "release-before", key: KEY }))).status, 502);
    assert.ok(failing.warned.includes("launch_failed"));
  });

  test("リリース前チェックの run の画面は最新のデプロイ記録を読み、「前」の完了と「後」の撮り直しを出す。ほかの種類では読まない", async () => {
    const h = harness({ runs: { rb1: before(), [RUN]: baseDocs.runs[RUN]! } }, { captureDigest: "sha256:0" }, { sites: withStg });
    assert.match(await (await h.get("/runs/rb1")).text(), /STG にデプロイしてよい。/);
    assert.ok(h.data.reads.includes("latestDeployment biz"));
    const daily = harness(baseDocs, {}, { sites: withStg });
    await daily.get(`/runs/${RUN}`);
    assert.ok(!daily.data.reads.some((r) => r.startsWith("latestDeployment")));
    const unreadable = harness({ runs: { rb1: before() } }, {}, { sites: withStg, latest: new Error("down") });
    assert.match(await (await unreadable.get("/runs/rb1")).text(), /組にできるかを確かめられませんでした/);
  });

  test("拒否された「後」は、「前」の撮影の後に本番に別の版が出ていれば、期限切れが先に当たっても本番に出た版を含む版に戻す案内を出す", async () => {
    const rejected = {
      run: runDoc({ kind: "release-after", env: "stg", siteIds: ["biz"], shards: ["biz_stg"], state: "rejected", rejectReason: "no_valid_before", failedCondition: "expired", releaseId: "c".repeat(40), beforeRunId: "rb1" }),
      shards: {}, results: {},
    };
    const old = before({ startedAt: Timestamp.fromMillis(T1.toMillis() - 30 * 3_600_000), completedAt: Timestamp.fromMillis(T1.toMillis() - 29 * 3_600_000) });
    const after = { sha: "d".repeat(40), recordedAt: Timestamp.fromMillis(T1.toMillis() - 3_600_000) };
    const out = await (await harness({ runs: { rb1: old, ra1: rejected } }, {}, { sites: withStg, latest: after }).get("/runs/ra1")).text();
    assert.match(out, /満たさなかった条件：期限切れ<\/p>/);
    assert.match(out, /次にすること：STG を、本番に出た版を含む版/);
    const quiet = await (await harness({ runs: { rb1: old, ra1: rejected } }, {}, { sites: withStg }).get("/runs/ra1")).text();
    assert.match(quiet, /次にすること：STG を前の版に戻して「デプロイ前を撮る」から行ってください/, "記録が無ければ期限切れの案内のまま");
    const unreadable = await (await harness({ runs: { rb1: old, ra1: rejected } }, {}, { sites: withStg, latest: new Error("down") }).get("/runs/ra1")).text();
    assert.match(unreadable, /次にすること：STG を前の版に戻して/, "記録を読めなければ期限切れの案内のまま");
    const same = { ...rejected, run: { ...rejected.run, failedCondition: "same_version" } };
    assert.doesNotMatch(await (await harness({ runs: { rb1: old, ra1: same } }, {}, { sites: withStg, latest: after }).get("/runs/ra1")).text(), /本番に出た版を含む版/, "入力の誤り（same_version）はその案内のまま");
  });

  test("集計済みの release-after の画面は「前」を読み、撮影に失敗したシャードがあれば同じ「前」で撮り直すリンクを出す", async () => {
    const after = {
      run: runDoc({ kind: "release-after", env: "stg", siteIds: ["biz"], shards: ["biz_stg"], ingestShards: ["biz_stg"], releaseId: "c".repeat(40), beforeRunId: "rb1" }),
      summary: summaryDoc({ perSite: { biz: counts() }, failedShards: ["biz_stg"] }),
      shards: { biz_stg: shardDoc({ status: "version_changed", versionAtClose: "d".repeat(40) }) },
      results: {},
    };
    const h = harness({ runs: { rb1: before(), ra1: after } }, {}, { sites: withStg, latest: undefined as LatestDeployment });
    const out = await (await h.get("/runs/ra1")).text();
    assert.ok(h.data.reads.includes("beforeDocs rb1"));
    assert.match(out, new RegExp(`STG が今返している版：<code>${"d".repeat(40)}</code>`));
    assert.match(out, new RegExp(`<a class="button" href="/sites/biz/release-check\\?before=rb1&amp;sha=${"c".repeat(40)}">同じ「前」で撮り直す</a>`));
  });
});

// ---- エラーの画面 ----

describe("エラーの画面", () => {
  const KEY = "ui-0123abcd-0000-4000-8000-0123456789ab";
  const SHA = "b".repeat(40);
  const withStg = [site, Result.unwrap(parseSite({ ...bizInput, environments: { prod: { baseUrl: "https://biz.example.com" }, stg: { baseUrl: "https://stg.biz.example.com", versionUrl: "/version.txt" } } }))];
  const down = async (): Promise<never> => { throw new Error("secret detail"); };
  /** 画面として返したことと、見出し・枠・リンク・送った内容を確かめる */
  const errorOf = async (res: Response) => {
    const out = await res.text();
    for (const [name, value] of Object.entries(PAGE_HEADERS)) assert.equal(res.headers.get(name), value, name);
    assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
    assert.doesNotMatch(out, /secret detail/, "例外の中身を出さない");
    const main = out.slice(out.indexOf("<main>"));
    return {
      status: res.status,
      title: /<h1>([^<]*)<\/h1>/.exec(main)?.[1],
      tone: /class="box (\w+)" role="alert"/.exec(main)?.[1],
      text: /role="alert">([^<]*)</.exec(main)?.[1],
      links: [...main.matchAll(/<a class="button" href="([^"]*)">([^<]*)<\/a>/g)].map((m) => [m[2], m[1]!.replaceAll("&amp;", "&")]),
      sent: [...main.matchAll(/<dt>([^<]*)<\/dt><dd><pre class="code">([^<]*)<\/pre>/g)].map((m) => [m[1], m[2]]),
      out,
    };
  };
  const TOP = ["トップに戻る", "/"];

  test("設定を読めない画面は、同じ URL を開き直すリンクとトップへのリンクを出す", async () => {
    const h = harness(baseDocs, {}, { sites: null });
    for (const path of ["/sites/corp/update?env=prod&before=x", "/sites/biz/release-check?sha=abc"]) {
      const e = await errorOf(await h.get(path));
      assert.deepEqual([e.status, e.title, e.tone, e.links], [503, "画面を表示できませんでした", "danger", [["もう一度開く", path], TOP]], path);
      assert.match(e.text ?? "", /サイト設定を読めませんでした。しばらくしてから開き直してください/);
    }
  });

  test("予期しない例外は、画面なら開き直すリンクを、操作ならできたか分からないことを出し、送った内容は出さない", async () => {
    const crashing = harness(baseDocs, { verify: down }).app;
    const headers = { [IAP_JWT_HEADER]: "ok" };
    const got = await errorOf(await crashing.request("/runs/x?done=unknown", { headers }));
    assert.deepEqual([got.status, got.title, got.tone, got.links], [500, "画面を表示できませんでした", "danger", [["もう一度開く", "/runs/x?done=unknown"], TOP]]);
    const posted = await errorOf(await crashing.request("/sites/corp/prepare", { method: "POST", headers, body: form({ basicUser: "viewer", basicPassword: "p4ss" }) }));
    assert.deepEqual([posted.status, posted.title, posted.tone, posted.links, posted.sent], [500, "操作できたか分かりません", "warn", [TOP], []]);
    assert.match(posted.text ?? "", /押し直す前に、画面を開いて確かめてください。書いた内容は残っていないことがあります/);
    assert.doesNotMatch(posted.out, /viewer|p4ss/);
  });

  test("別の origin に読める URL で例外が起きても、開き直すリンクは自分の origin から出ない", async () => {
    const crashing = harness(baseDocs, { verify: down }).app;
    for (const path of ["//evil.example.com", "/%5Cevil.example.com", "/%09/evil.example.com", "/\\evil.example.com"]) {
      const e = await errorOf(await crashing.request(new Request(`http://localhost${path}`, { headers: { [IAP_JWT_HEADER]: "ok" } })));
      for (const [, href] of e.links) assert.equal(new URL(href ?? "", "http://localhost").origin, "http://localhost", `${path} → ${href}`);
      assert.ok(e.links.some(([text]) => text === "トップに戻る"), path);
    }
  });

  test("更新前後チェックを始められなければ、環境と選んだ「前」を引き継いで画面へ戻す。環境が分からなければトップへ戻す", async () => {
    const BACK = ["チェックの画面を開く", `/sites/corp/update?env=prod&before=${BEFORE}`];
    const body = { kind: "update-after", env: "prod", key: KEY, beforeRunId: BEFORE };
    const cases: readonly (readonly [string, ReturnType<typeof harness>, Record<string, string>, number, RegExp, readonly (string | undefined)[]])[] = [
      ["起動の失敗", harness(baseDocs, { launch: down }), body, 502, /始められませんでした。しばらくしてから押し直してください。押し直す前に、トップの「最近のチェック」/, BACK],
      ["枠の準備の前", harness(baseDocs, { launch: async () => Result.fail("not_prepared") }), body, 409, /枠の準備が済んでいません/, ["サイトの画面を開く", "/sites/corp/settings"]],
      ["設定を読めない", harness(baseDocs, {}, { sites: null }), body, 503, /しばらくしてから押し直してください/, BACK],
      ["形の違うキー", harness(), { ...body, key: "x" }, 400, /送った内容を読めませんでした/, BACK],
      ["形の違う「前」", harness(), { ...body, key: "x", beforeRunId: "../../evil" }, 400, /送った内容を読めませんでした/, ["チェックの画面を開く", "/sites/corp/update?env=prod"]],
      ["環境が無い", harness(), { kind: "update-before", key: KEY }, 400, /送った内容を読めませんでした/, TOP],
      ["使えない環境", harness(), { ...body, env: "stg" }, 400, /このサイト・環境ではこのチェックを使えません/, TOP],
    ];
    for (const [name, h, fields, status, text, link] of cases) {
      const e = await errorOf(await h.post("/sites/corp/update", form(fields)));
      assert.deepEqual([e.status, e.title, e.tone, e.links, e.sent], [status, "チェックを始められませんでした", "danger", status === 502 ? [link, TOP] : [link], []], name);
      assert.match(e.text ?? "", text, name);
      assert.ok(!e.out.includes(KEY), "隠した欄のキーを出さない");
    }
  });

  test("撮り直しを始められなければ、撮り直しのまま開き直し、使用済みの「前」の警告に変えない", async () => {
    const docs: Docs = { runs: {
      [BEFORE]: { run: runDoc({ kind: "update-before", configHashes: { corp: configHash(site) } }), summary: summaryDoc(), shards: { corp_prod: shardDoc() }, results: {} },
      [AFTER]: { run: runDoc({ kind: "update-after", beforeRunId: BEFORE }), shards: {}, results: {} },
    } };
    const h = harness(docs, { launch: down });
    const path = `/sites/corp/update?env=prod&before=${BEFORE}&retake=1`;
    const action = /<form method="post" action="([^"]*)">\n<input type="hidden" name="kind" value="update-after">/.exec(await (await h.get(path)).text())?.[1] ?? assert.fail("後のフォームが無い");
    const e = await errorOf(await h.post(action, form({ kind: "update-after", env: "prod", key: KEY, beforeRunId: BEFORE })));
    assert.deepEqual(e.links, [["チェックの画面を開く", path], TOP]);
    const again = await (await h.get(path)).text();
    assert.match(again, /撮り直しなら問題ありません/);
    assert.deepEqual(primaryButtons(again), ["更新後を撮って比べる"]);
  });

  test("リリース前チェックを始められなければ、書いたリリース ID を出し、読めるものだけをリンクに引き継ぐ", async () => {
    const body = { kind: "release-after", key: KEY, beforeRunId: "rb1", releaseId: SHA };
    const BACK = `/sites/biz/release-check?before=rb1&sha=${SHA}`;
    const noStg = harness(baseDocs, {}, { sites: [site, biz] });
    const cases: readonly (readonly [string, ReturnType<typeof harness>, Record<string, string>, number, readonly (string | undefined)[]])[] = [
      ["起動の失敗", harness(baseDocs, { launch: down }, { sites: withStg }), body, 502, ["チェックの画面を開く", BACK]],
      ["枠の準備の前", harness(baseDocs, { launch: async () => Result.fail("not_prepared") }, { sites: withStg }), body, 409, ["サイトの画面を開く", "/sites/biz/settings"]],
      ["設定を読めない", harness(baseDocs, {}, { sites: null }), body, 503, ["チェックの画面を開く", BACK]],
      ["読めない SHA", harness(baseDocs, {}, { sites: withStg }), { ...body, releaseId: "v1.2.3" }, 400, ["チェックの画面を開く", "/sites/biz/release-check?before=rb1"]],
      ["使えないサイト", noStg, body, 400, TOP],
    ];
    for (const [name, h, fields, status, link] of cases) {
      const e = await errorOf(await h.post("/sites/biz/release-check", form(fields)));
      assert.deepEqual([e.status, e.title, e.links, e.sent], [status, "チェックを始められませんでした", status === 502 ? [link, TOP] : [link], [["リリース ID", fields["releaseId"]]]], name);
      assert.match(e.out, /<h2>送った内容<\/h2>/, name);
      assert.ok(!e.out.includes(KEY), name);
    }
    const xss = await errorOf(await harness(baseDocs, {}, { sites: withStg }).post("/sites/biz/release-check", form({ ...body, releaseId: "<img src=x onerror=alert(1)>" })));
    assert.match(xss.out, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.doesNotMatch(xss.out, /<img/);
    const file = new FormData();
    file.set("releaseId", new File(["中身"], "a.txt"));
    assert.deepEqual((await errorOf(await harness(baseDocs, {}, { sites: withStg }).post("/sites/biz/release-check", file))).sent, [], "文字列でない値は出さない");
  });

  test("本番に出したことを記録できなければ、版と迂回の理由を出し、キーを引き継いで判定の画面へ戻す", async () => {
    const h = harness(baseDocs, {}, { sites: null });
    const body = { key: KEY, sha: SHA, expectedDeploymentId: "biz_00000000-0000-0000-0000-000000000000", bypassReason: "障害の修正\n2 行目" };
    const e = await errorOf(await h.post("/sites/biz/deployments", form(body)));
    assert.deepEqual([e.status, e.title, e.tone, e.links], [503, "記録できませんでした", "danger", [["判定の画面を開く", `/sites/biz/release?sha=${SHA}&key=${KEY}&done=unknown`]]]);
    assert.deepEqual(e.sent, [["commit SHA", SHA], ["迂回の理由", "障害の修正\n2 行目"]]);
    const initial = await errorOf(await h.post("/sites/biz/deployments", form({ ...body, key: "x y", expectedDeploymentId: "" })));
    assert.deepEqual(initial.links, [["判定の画面を開く", "/sites/biz/release"]], "形の違うキーと、判定の対象でない SHA は付けない");
  });

  test("利用者を確かめられない要求と、別の origin からの送信は、今までどおり文字だけで断る", async () => {
    const h = harness();
    const refusedUser = await h.get("/", "nokeys");
    assert.equal(refusedUser.status, 503);
    const crossOrigin = await h.app.request("/sites/corp/update", { method: "POST", headers: { [IAP_JWT_HEADER]: "ok", host: "localhost", origin: "https://evil.example.com" } });
    assert.equal(crossOrigin.status, 403);
    for (const res of [refusedUser, crossOrigin]) assert.match(res.headers.get("content-type") ?? "", /^text\/plain/);
  });
});
