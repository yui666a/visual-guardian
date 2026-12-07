import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { Readable } from "node:stream";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Result } from "@praha/byethrow";
import { createApp, type AppDeps, type Verify } from "../src/app.ts";
import {
  approvalViewSchema, resultViewSchema, runViewSchema, shardViewSchema, summaryViewSchema,
  type Blobs, type ResultView, type RunPage, type WebData,
} from "../src/data.ts";
import { IAP_ISSUER, IAP_JWT_HEADER } from "../src/iap.ts";
import { approvalDoc, biz, PAGE_KEY, resultDoc, rid, runDoc, shardDoc, site, summaryDoc, T0, T1 } from "./fixtures.ts";

const app = fileURLToPath(new URL("../src/app.ts", import.meta.url));
const AUDIENCE = "/projects/123/locations/asia-northeast1/services/vg-web";
const startEnv = { ...process.env, PORT: "0", GOOGLE_CLOUD_PROJECT: "demo-vg-test", VG_IAP_AUDIENCE: AUDIENCE, VG_IAP_PUBLIC_KEYS: undefined, K_SERVICE: undefined };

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

  test("VG_IAP_AUDIENCE が無い・形が違うと、待ち受けずに理由を出して 1 で終わる", () => {
    for (const audience of [undefined, "", "vg-web", "/projects/x/locations/asia-northeast1/services/vg-web"]) {
      const r = spawnSync(process.execPath, [app], { encoding: "utf8", env: { ...startEnv, VG_IAP_AUDIENCE: audience }, timeout: 10_000 });
      assert.match(r.stderr, /VG_IAP_AUDIENCE は/, String(audience));
      assert.equal(r.status, 1, String(audience));
    }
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
}>;

function fakeData(docs: Docs, opts: Readonly<{ failSite?: string; sites?: readonly typeof site[] | null }> = {}): WebData & { reads: string[] } {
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
    results: async (p) => Object.entries(docs.runs[p.id]?.results ?? {}).map(([id, r]) => ({ id, result: resultViewSchema.parse(r) })),
    result: async (runId, id) => (reads.push(`result ${runId} ${id}`), resultOf(runId, id)),
    approvals: async () => [approvalViewSchema.parse(approvalDoc({ resultId: ID, at: T1 }))],
    sites: async () => (opts.sites === null ? undefined : (opts.sites ?? [site])),
  };
}

function fakeBlobs(objects: Readonly<Record<string, string>>, failing: ReadonlySet<string> = new Set()): Blobs & { opened: string[]; streams: Readable[] } {
  const opened: string[] = [];
  const streams: Readable[] = [];
  return {
    opened,
    streams,
    open: async (bucket, name) => {
      const key = `${bucket}/${name}`;
      opened.push(key);
      if (failing.has(key)) throw new Error("gcs down");
      const body = objects[key];
      if (body === undefined) return undefined;
      const stream = Readable.from([Buffer.from(body)]);
      streams.push(stream);
      return stream;
    },
  };
}

const verify: Verify = async (token) =>
  token === "ok" ? Result.succeed({ sub: "s", email: "dev@example.com" })
  : token === "nokeys" ? Result.fail({ kind: "keys_unavailable" })
  : Result.fail({ kind: "unauthorized", cause: "shape" });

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

function harness(docs: Docs = baseDocs, over: Partial<AppDeps> = {}, dataOpts: Parameters<typeof fakeData>[1] = {}) {
  const warned: string[] = [];
  const data = fakeData(docs, dataOpts);
  const blobs = fakeBlobs({ "artifacts/public/a.png": "PNG", "artifacts/public/requests/corp_prod.ndjson": "{}\n", "artifacts/public/a b.png": "SP", "artifacts/public/a%20b.png": "PCT" }, new Set(["artifacts/public/down.png"]));
  const deps: AppDeps = { data, blobs, verify, now: () => T1.toMillis(), warn: (e) => void warned.push(e), ...over };
  const a = createApp(deps);
  const get = (path: string, token: string | null = "ok", method = "GET") => a.request(path, { method, headers: token === null ? {} : { [IAP_JWT_HEADER]: token } });
  return { get, blobs, warned, data };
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

  test("IAP の鍵を得られなければ 503 を返す", async () => {
    const res = await harness().get("/files/artifacts/public/a.png", "nokeys");
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("content-security-policy"), "sandbox");
  });
});

describe("画面", () => {
  test("画面の応答に CSP（script-src 'self'）・nosniff・no-store を付ける", async () => {
    for (const path of ["/", `/runs/${RUN}`, `/runs/${RUN}/results/${ID}`, "/nothing"]) {
      const res = await harness().get(path);
      assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'", path);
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
    assert.match(await (await h.get("/")).text(), /会社 HP<\/strong>：<a href="\/runs\/daily-20261201-1">確認待ち 1 件/);
    assert.match(await (await h.get(`/runs/${RUN}`)).text(), /<h3>変化あり（1 件）<\/h3>/);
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
    assert.match(out, /会社 HP<\/strong>：<a href="\/runs\/daily-20261201-1">確認できなかったページ 2 件<\/a>/);
    assert.match(out, /業務システム<\/strong>：<a href="\/runs\/daily-20261201-1">確認待ち 1 件／撮影できなかった部分があります<\/a>/);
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

  test("サイト設定を読めなければ、最近のチェックの run のサイトで行を作る", async () => {
    const out = await (await harness(baseDocs, {}, { sites: null }).get("/")).text();
    assert.match(out, /サイト設定を読めませんでした/);
    assert.match(out, /<strong>corp<\/strong>/);
  });

  test("毎日の見守りの run を読めないサイトは「状態を読めませんでした」とし、トップ全体は出す", async () => {
    const h = createApp({ data: fakeData(baseDocs, { failSite: "corp" }), blobs: fakeBlobs({}), verify, now: () => 0, warn: () => {} });
    const res = await h.request("/", { headers: { [IAP_JWT_HEADER]: "ok" } });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /状態を読めませんでした/);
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

  test("中継の読み出しの例外は 502、処理の例外の 500 にも nosniff と sandbox を付ける", async () => {
    const throwing: Blobs = { open: () => { throw new Error("sync"); } };
    const a = createApp({ data: fakeData(baseDocs), blobs: { open: async (b, n) => throwing.open(b, n) }, verify, now: () => 0, warn: () => {} });
    const res = await a.request("/files/artifacts/public/a.png", { headers: { [IAP_JWT_HEADER]: "ok" } });
    assert.equal(res.status, 502);
    const crashing = createApp({ data: { ...fakeData(baseDocs), recentRuns: async () => { throw new Error("db down"); } }, blobs: fakeBlobs({}), verify, now: () => 0, warn: () => {} });
    const err = await crashing.request("/", { headers: { [IAP_JWT_HEADER]: "ok" } });
    assert.equal(err.status, 500);
    assert.deepEqual(relayHeaders(err), { nosniff: "nosniff", csp: "sandbox" });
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
