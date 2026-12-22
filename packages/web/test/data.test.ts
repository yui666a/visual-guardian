import assert from "node:assert/strict";
import { PassThrough, Readable } from "node:stream";
import { describe, test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Timestamp, type Firestore } from "@google-cloud/firestore";
import { emulatorTest } from "../../shared/test/emulator.ts";
import { cachedSites, firestoreData, gcsBlobs, loadActiveBundle, loadActiveSites, streamBlobs, type ConfigBucket, type StorageLike, type Warn } from "../src/data.ts";
import { approvalDoc, LATER, resultDoc, rid, runDoc, shardDoc, site, siteInput, summaryDoc, T0, T1 } from "./fixtures.ts";

const warnings = () => {
  const seen: string[] = [];
  const warn: Warn = (event) => void seen.push(event);
  return { seen, warn };
};

describe("cachedSites", () => {
  test("成功した結果を 60 秒覚え、過ぎたら読み直す", async () => {
    let t = 0;
    let loads = 0;
    const get = cachedSites(async () => (loads++, [site]), warnings().warn, () => t);
    assert.deepEqual(await get(), [site]);
    t = 59_999;
    await get();
    assert.equal(loads, 1);
    t = 60_000;
    await get();
    assert.equal(loads, 2);
  });

  test("読めなければ undefined を返して警告を出し、失敗を覚えない", async () => {
    let fail = true;
    const w = warnings();
    const get = cachedSites(async () => {
      if (fail) throw new Error("down");
      return [site];
    }, w.warn, () => 0);
    assert.equal(await get(), undefined);
    assert.deepEqual(w.seen, ["web_config_unreadable"]);
    fail = false;
    assert.deepEqual(await get(), [site], "同じ時刻でも読み直す");
  });
});

describe("loadActiveSites", () => {
  const bucket = (files: Record<string, string>): ConfigBucket & { read: string[] } => {
    const read: string[] = [];
    return {
      read,
      file: (path) => ({
        download: async () => {
          read.push(path);
          const body = files[path];
          if (body === undefined) throw new Error(`no ${path}`);
          return [Buffer.from(body)] as const;
        },
      }),
    };
  };

  test("sites/active が指す世代のファイルを読み、サイト設定として検証する", async () => {
    const b = bucket({ "sites/active": "g-1\n", "sites/g-1.json": JSON.stringify({ sites: [siteInput], mattermostUsers: {} }) });
    assert.deepEqual(await loadActiveSites(b), [site]);
    assert.deepEqual(b.read, ["sites/active", "sites/g-1.json"]);
  });

  test("loadActiveBundle は、同じ世代のサイト設定と Mattermost の対応表を返す", async () => {
    const b = bucket({ "sites/active": "g-1", "sites/g-1.json": JSON.stringify({ sites: [siteInput], mattermostUsers: { "dev@example.com": "u1" } }) });
    assert.deepEqual(await loadActiveBundle(b), { sites: [site], mattermostUsers: { "dev@example.com": "u1" } });
  });

  test("世代の名前が英数字・_・- でなければ、その名前でパスを組み立てずに失敗する", async () => {
    for (const name of ["../x", "a/b", "", "a.json"]) {
      const b = bucket({ "sites/active": name });
      await assert.rejects(loadActiveSites(b), Error, name);
      assert.deepEqual(b.read, ["sites/active"], name);
    }
  });

  test("サイト設定が規則に合わない、または vg-ops と同じ形（mattermostUsers を含む）でなければ失敗する", async () => {
    const bad = bucket({ "sites/active": "g", "sites/g.json": JSON.stringify({ sites: [{ ...siteInput, id: "Bad" }], mattermostUsers: {} }) });
    await assert.rejects(loadActiveSites(bad));
    const noUsers = bucket({ "sites/active": "g", "sites/g.json": JSON.stringify({ sites: [siteInput] }) });
    await assert.rejects(loadActiveSites(noUsers));
  });
});

/** 読まれるまで response も error も出さない、GCS の createReadStream と同じ順のストリーム */
function lazySource(outcome: Readonly<{ kind: "ok"; body: string } | { kind: "error"; code: number }>) {
  const state = { requested: false, destroyed: false };
  const src = new Readable({
    read() {
      if (state.requested) return;
      state.requested = true;
      setImmediate(() => {
        if (outcome.kind === "error") {
          this.destroy(Object.assign(new Error(`status ${outcome.code}`), { code: outcome.code }));
          return;
        }
        this.emit("response", {});
        this.push(outcome.body);
      });
    },
    destroy(err, cb) {
      state.destroyed = true;
      cb(err);
    },
  });
  return { src, state };
}

const readAll = async (r: Readable) => {
  let s = "";
  for await (const chunk of r) s += String(chunk);
  return s;
};

describe("streamBlobs", () => {
  test("読み出しを始めてから response を待ち、本文を流すストリームで解決する", async () => {
    const { src, state } = lazySource({ kind: "ok", body: "png-bytes" });
    const opened = streamBlobs(() => src).open("artifacts", "a.png");
    const out = await opened;
    assert.ok(state.requested, "要求を送っている");
    assert.ok(out !== undefined);
    src.push(null);
    assert.equal(await readAll(out), "png-bytes");
  });

  test("オブジェクトが無い（code 404）なら undefined で解決する", async () => {
    const { src } = lazySource({ kind: "error", code: 404 });
    assert.equal(await streamBlobs(() => src).open("baselines", "x.png"), undefined);
  });

  test("404 以外の失敗は reject する", async () => {
    const { src } = lazySource({ kind: "error", code: 403 });
    await assert.rejects(streamBlobs(() => src).open("artifacts", "x.png"), /403/);
  });

  test("解決した後に元のストリームが失敗しても、プロセスは落ちず、返したストリームがエラーで壊れる", async () => {
    const { src } = lazySource({ kind: "ok", body: "partial" });
    const out = await streamBlobs(() => src).open("artifacts", "a.png");
    assert.ok(out instanceof PassThrough);
    const errored = new Promise<unknown>((resolve) => out.once("error", resolve));
    src.destroy(new Error("reset"));
    assert.match(String(await errored), /reset/);
  });

  test("response を出さずに正常に終わったストリームも、その本文で解決する", async () => {
    const out = await streamBlobs(() => Readable.from(["x"])).open("artifacts", "a.png");
    assert.ok(out !== undefined);
    assert.equal(await readAll(out), "x");
  });

  test("gcsBlobs は artifacts・baselines を <プロジェクト>-artifacts・-baselines のバケットに対応させる", async () => {
    const seen: string[] = [];
    const storage: StorageLike = { bucket: (b) => ({ file: (n) => ({ createReadStream: () => (seen.push(`${b}/${n}`), Readable.from(["x"])) }) }) };
    const blobs = gcsBlobs(storage, "demo");
    await blobs.open("artifacts", "public/a.png");
    await blobs.open("baselines", "corp/prod/anon/desktop/k/v1.png");
    assert.deepEqual(seen, ["demo-artifacts/public/a.png", "demo-baselines/corp/prod/anon/desktop/k/v1.png"]);
  });

  test("返したストリームを壊すと、元のストリーム（GCS への要求）も壊れる", async () => {
    const { src, state } = lazySource({ kind: "ok", body: "x" });
    const out = await streamBlobs(() => src).open("artifacts", "a.png");
    out?.destroy();
    await tick();
    assert.ok(state.destroyed);
  });
});

const RUN = "daily-20261201-1";
const seed = async (db: Firestore, docs: Readonly<Record<string, Record<string, unknown>>>) => {
  for (const [path, data] of Object.entries(docs)) await db.doc(path).set(data);
};
/** scope: run の判断は resultId を持たない（Firestore は undefined の値を書けないので、キーごと落とす） */
const withoutResultId = (doc: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(doc).filter(([k]) => k !== "resultId"));
const data = (db: Firestore, warn: Warn = () => {}) => firestoreData(db, async () => [site], warn);

emulatorTest("run は run・集計・シャードをまとめて読み、無い run は undefined", async (db) => {
  await seed(db, { [`runs/${RUN}`]: runDoc({ afterDeployment: { corp: "a".repeat(40) } }), [`runSummaries/${RUN}`]: summaryDoc(), [`runs/${RUN}/shards/corp_prod`]: shardDoc({ requestLogPath: "public/runs/x.ndjson" }) });
  const page = await data(db).run(RUN);
  assert.deepEqual(page?.run.afterDeployment, { corp: "a".repeat(40) });
  assert.equal(page?.summary?.imagesExpireAt["corp"]?.toMillis(), LATER.toMillis());
  assert.equal(page?.shards["corp_prod"]?.requestLogPath, "public/runs/x.ndjson");
  assert.equal(await data(db).run("nothing"), undefined);
});

emulatorTest("形の崩れた run・集計は例外にし、latestDailyRuns も形の崩れた run があれば例外にする", async (db) => {
  await seed(db, {
    "runs/broken": { ...runDoc(), state: "weird" },
    "runs/ok": runDoc(),
    "runSummaries/ok": { ...summaryDoc(), failedShards: "x" },
  });
  await assert.rejects(data(db).run("broken"));
  await assert.rejects(data(db).run("ok"));
  await assert.rejects(data(db).latestDailyRuns("corp", 5));
});

emulatorTest("results は集計に数えるシャードの、run と同じ環境の結果だけを返し、形の崩れた文書は外して警告を出す", async (db) => {
  const w = warnings();
  await seed(db, {
    [`runs/${RUN}`]: runDoc({ siteIds: ["corp", "biz"], shards: ["corp_prod", "biz_prod"], ingestShards: ["corp_prod", "biz_prod"] }),
    [`runs/${RUN}/shards/corp_prod`]: shardDoc(),
    [`runs/${RUN}/shards/biz_prod`]: shardDoc({ ingest: "failed" }),
    [`runs/${RUN}/results/${rid()}`]: resultDoc({ status: "changed" }),
    [`runs/${RUN}/results/${rid("corp", "1111111111111111", "stg")}`]: resultDoc({ env: "stg" }),
    [`runs/${RUN}/results/${rid("corp", "2222222222222222")}`]: { ...resultDoc(), status: "weird" },
    [`runs/${RUN}/results/${rid("biz")}`]: resultDoc({ siteId: "biz" }),
  });
  const d = data(db, w.warn);
  const page = await d.run(RUN);
  assert.ok(page !== undefined);
  const rows = await d.results(page);
  assert.deepEqual(rows.map((r) => r.id), [rid()]);
  assert.deepEqual(w.seen, ["web_malformed_doc"]);
});

emulatorTest("latestDailyRuns はそのサイトを含む毎日の見守りを新しい順に、recentRuns は種類を問わず新しい順に返す", async (db) => {
  const at = (h: number) => ({ startedAt: T0.toMillis() + h * 3_600_000 });
  const { Timestamp } = await import("@google-cloud/firestore");
  const ts = (h: number) => Timestamp.fromMillis(at(h).startedAt);
  await seed(db, {
    "runs/d1": runDoc({ startedAt: ts(0) }),
    "runs/d2": runDoc({ startedAt: ts(24) }),
    "runs/other-site": runDoc({ siteIds: ["biz"], shards: ["biz_prod"], startedAt: ts(30) }),
    "runs/release": runDoc({ kind: "release-before", env: "stg", shards: ["corp_stg"], startedAt: ts(36) }),
  });
  const w = warnings();
  const d = data(db, w.warn);
  assert.deepEqual((await d.latestDailyRuns("corp", 5)).map((r) => r.id), ["d2", "d1"]);
  await db.doc("runs/broken").set({ kind: "release-before", siteIds: ["corp"], startedAt: ts(40) });
  assert.deepEqual((await d.recentRuns(3)).map((r) => r.id), ["release", "other-site"], "形の崩れた run は外す");
  assert.ok(w.seen.includes("web_malformed_doc"));
});

emulatorTest("approvals は run の判断を at の新しい順に返し、形の崩れた文書は外し、知らない baselineKept の値も通す", async (db) => {
  const { Timestamp } = await import("@google-cloud/firestore");
  await seed(db, {
    "approvals/a1": approvalDoc({ auditId: "a1", at: T0 }),
    "approvals/a2": approvalDoc({ auditId: "a2", at: T1, baselineKept: "something_new" }),
    "approvals/a3": approvalDoc({ auditId: "a3", runId: "other" }),
    "approvals/bad": { ...approvalDoc({ auditId: "bad", at: Timestamp.fromMillis(T1.toMillis() + 1) }), scope: "nope" },
  });
  const w = warnings();
  const rows = await data(db, w.warn).approvals(RUN);
  assert.deepEqual(rows.map((r) => r.auditId), ["a2", "a1"]);
  assert.equal(rows[0]?.baselineKept, "something_new");
  assert.deepEqual(w.seen, ["web_malformed_doc"]);
});

emulatorTest("approvals の行の auditId は、文書の欄ではなく文書 ID", async (db) => {
  await seed(db, { "approvals/doc-id": approvalDoc({ auditId: "forged" }) });
  assert.deepEqual((await data(db).approvals(RUN)).map((r) => r.auditId), ["doc-id"]);
});

emulatorTest("decide が数える欄（scope・resultId・at・baselineVersionTo）が読めれば、表示の欄が読めない文書も行にする", async (db) => {
  const { auditId: _a, userEmail: _u, ...noEmail } = approvalDoc();
  await seed(db, {
    "approvals/no-email": noEmail,
    "approvals/odd": approvalDoc({ decision: "escalate", comment: 1, at: T0 }),
  });
  const w = warnings();
  const rows = await data(db, w.warn).approvals(RUN);
  assert.deepEqual(rows.map((r) => [r.auditId, r.userEmail, r.decision, r.comment]), [["no-email", "", "approve", ""], ["odd", "dev@example.com", undefined, ""]]);
  assert.deepEqual(w.seen, []);
});

emulatorTest("result は 1 件の結果を返し、無ければ undefined、形が崩れていれば警告を出して undefined", async (db) => {
  const w = warnings();
  await seed(db, {
    [`runs/${RUN}/results/${rid()}`]: resultDoc({ errors: { console: ["<script>x</script>"], failedResources: [] } }),
    [`runs/${RUN}/results/${rid("corp", "eeeeeeeeeeeeeeee")}`]: resultDoc({ healthIssues: [{ cause: "new_kind", method: "GET", url: "" }] }),
  });
  const d = data(db, w.warn);
  assert.deepEqual((await d.result(RUN, rid()))?.errors.console, ["<script>x</script>"]);
  assert.equal(await d.result(RUN, rid("corp", "ffffffffffffffff")), undefined);
  assert.equal(await d.result(RUN, rid("corp", "eeeeeeeeeeeeeeee")), undefined);
  assert.deepEqual(w.seen, ["web_malformed_doc"]);
});

emulatorTest("取り込みが書く missing の結果（一覧の Total が無い形）、busy だけのシャード、resultId の無い run の判断を受け付ける", async (db) => {
  const missingId = rid("corp", "dddddddddddddddd");
  await seed(db, {
    [`runs/${RUN}`]: runDoc({ siteIds: ["corp", "biz"], shards: ["corp_prod", "biz_prod"], ingestShards: ["corp_prod"] }),
    [`runs/${RUN}/shards/corp_prod`]: shardDoc(),
    [`runs/${RUN}/shards/biz_prod`]: { status: "busy" },
    // ingest.ts の missing の書き方（emptyResultLists と images: {}。Total の欄は書かない）
    [`runs/${RUN}/results/${missingId}`]: {
      url: "https://www.example.com/gone", siteId: "corp", env: "prod", role: "anon", viewport: "desktop", status: "missing",
      healthIssues: [], blockedRequests: [], ignoreCandidates: [], regions: [], baselineKey: missingId, baselineVersion: 2, images: {},
      errors: { console: [], failedResources: [] }, firstSeenAt: T0,
    },
    "approvals/r1": withoutResultId(approvalDoc({ auditId: "r1", scope: "run", decision: "waive", comment: "C で修正済み" })),
  });
  const d = data(db);
  const page = await d.run(RUN);
  assert.ok(page !== undefined);
  assert.equal(page.shards["biz_prod"]?.status, "busy");
  assert.deepEqual((await d.results(page)).map((r) => r.id), [missingId]);
  assert.equal((await d.result(RUN, missingId))?.status, "missing");
  assert.deepEqual((await d.approvals(RUN)).map((a) => [a.auditId, a.scope, a.resultId]), [["r1", "run", undefined]]);
});

emulatorTest("prepareOutcome は prepare の結果を読み、無ければ undefined、形が崩れていれば例外", async (db) => {
  await seed(db, { "prepareOutcomes/exec-1": { runId: "ui-x", outcome: "rejected", rejectReason: "deploying", createdAt: T1 }, "prepareOutcomes/exec-2": { runId: "ui-x", outcome: "maybe", createdAt: T1 } });
  assert.deepEqual(await data(db).prepareOutcome("exec-1"), { runId: "ui-x", outcome: "rejected", rejectReason: "deploying", createdAt: T1 });
  assert.equal(await data(db).prepareOutcome("nothing"), undefined);
  await assert.rejects(data(db).prepareOutcome("exec-2"));
});

emulatorTest("befores はそのサイト・環境・種類の「前」を新しい順に limit 件まで読み、形の崩れた run は外して警告を出す", async (db) => {
  const at = (h: number) => Timestamp.fromMillis(T0.toMillis() + h * 3600_000);
  await seed(db, {
    "runs/b1": runDoc({ kind: "update-before", startedAt: at(1) }),
    "runs/b2": runDoc({ kind: "update-before", startedAt: at(3) }),
    "runs/b3": runDoc({ kind: "update-before", startedAt: at(2) }),
    "runs/stg": runDoc({ kind: "update-before", env: "stg", startedAt: at(4) }),
    "runs/other": runDoc({ kind: "update-before", siteIds: ["biz"], startedAt: at(5) }),
    "runs/rel": runDoc({ kind: "release-before", startedAt: at(6) }),
    "runs/bad": { kind: "update-before", siteIds: ["corp"], env: "prod", startedAt: at(7) },
  });
  const w = warnings();
  assert.deepEqual((await data(db, w.warn).befores("update-before", "corp", "prod", 10)).map((r) => r.id), ["b2", "b3", "b1"]);
  assert.deepEqual(w.seen, ["web_malformed_doc"]);
  // limit は外す前の件数（新しい順の bad・b2 を読み、bad を外す）
  assert.deepEqual((await data(db).befores("update-before", "corp", "prod", 2)).map((r) => r.id), ["b2"]);
});

emulatorTest("beforeDocs は run と集計を読み、無ければ undefined、形が崩れていれば malformed（集計は failedShards が読めれば件数を省いて読む）", async (db) => {
  await seed(db, { "runs/ok": runDoc({ kind: "update-before" }), "runSummaries/ok": summaryDoc(), "runs/bad": { kind: "update-before" }, "runSummaries/bad": { failedShards: "x" } });
  const ok = await data(db).beforeDocs("ok");
  assert.equal(typeof ok.run === "object" && ok.run.kind, "update-before");
  assert.deepEqual(typeof ok.summary === "object" && ok.summary.failedShards, []);
  assert.deepEqual(await data(db).beforeDocs("bad"), { run: "malformed", summary: "malformed" });
  assert.deepEqual(await data(db).beforeDocs("none"), { run: undefined, summary: undefined });
  await seed(db, { "runs/old": runDoc({ kind: "update-before" }), "runSummaries/old": { failedShards: [], perSite: "古い形" } });
  assert.deepEqual((await data(db).beforeDocs("old")).summary, { failedShards: [] });
});

emulatorTest("afterRunsOf はその「前」を比較元にした run の種類と状態を返す", async (db) => {
  await seed(db, {
    "runs/a1": runDoc({ kind: "update-after", beforeRunId: "b1", state: "finalized" }),
    "runs/a2": runDoc({ kind: "update-after", beforeRunId: "b1", state: "rejected" }),
    "runs/a3": runDoc({ kind: "update-after", beforeRunId: "b2" }),
  });
  assert.deepEqual((await data(db).afterRunsOf("b1")).map((r) => `${r.kind}:${r.state}`).sort(), ["update-after:finalized", "update-after:rejected"]);
});

emulatorTest("releaseAfters はそのサイトの release-after を新しい順に読み、形の崩れた run は外して警告を出す", async (db) => {
  const at = (h: number) => Timestamp.fromMillis(T0.toMillis() + h * 3_600_000);
  await seed(db, {
    "runs/a1": runDoc({ kind: "release-after", siteIds: ["biz"], env: "stg", releaseId: "a".repeat(40), startedAt: at(1) }),
    "runs/a2": runDoc({ kind: "release-after", siteIds: ["biz"], env: "stg", releaseId: "b".repeat(40), startedAt: at(3) }),
    "runs/other": runDoc({ kind: "release-after", siteIds: ["shop"], env: "stg", startedAt: at(4) }),
    "runs/before": runDoc({ kind: "release-before", siteIds: ["biz"], env: "stg", startedAt: at(5) }),
    "runs/bad": { kind: "release-after", siteIds: ["biz"], startedAt: at(2) },
  });
  const w = warnings();
  assert.deepEqual((await data(db, w.warn).releaseAfters("biz", 10)).map((r) => r.id), ["a2", "a1"]);
  assert.deepEqual(w.seen, ["web_malformed_doc"]);
});

emulatorTest("latestDeployment は guard が指す最新の記録を読み、記録が無ければ undefined、指す記録が無ければ例外にする", async (db) => {
  assert.equal(await data(db).latestDeployment("biz"), undefined);
  await seed(db, { "deployments/d1": { sha: "a".repeat(40), recordedAt: T1 }, "deploymentGuards/biz": { latestDeploymentId: "d1" }, "deploymentGuards/gone": { latestDeploymentId: "nowhere" } });
  assert.equal((await data(db).latestDeployment("biz"))?.sha, "a".repeat(40));
  await assert.rejects(data(db).latestDeployment("gone"));
});
