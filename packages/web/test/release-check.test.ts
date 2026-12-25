import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Timestamp } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import { configHash, parseSite, type SiteConfig } from "@vg/shared/config";
import type { LatestDeployment } from "@vg/shared/release";
import { runViewSchema, shardViewSchema, summaryViewSchema, type BeforeDocsView, type RunPage } from "../src/data.ts";
import {
  releaseAfterBlock, releaseBeforeBlock, releaseCheckPage, releaseLaunchInput, releasePairing, type ReleaseCheckInput, type ReleaseExtrasInput,
} from "../src/release-check.ts";
import { counts, primaryButtons, runDoc, summaryDoc, T1, unlabeledCells, unmarkedRequired } from "./fixtures.ts";

const render = async (h: unknown): Promise<string> => String(await h);
const HOUR = 60 * 60 * 1000;
const NOW = T1.toMillis();
const P = "a".repeat(40);
const A = "b".repeat(40);
const DIGEST = "sha256:cap";
const KEY = "ui-0123abcd-0000-4000-8000-0123456789ab";

const site: SiteConfig = Result.unwrap(parseSite({
  id: "biz", slot: "s02", name: "業務システム", kind: "app", dataClass: "confidential",
  environments: { stg: { baseUrl: "https://stg.biz.example.com", versionUrl: "/version.txt" }, prod: { baseUrl: "https://biz.example.com" } },
  pages: { include: ["/dashboard"] },
}));

/** 「前」の run の文書。既定は、組にできる集計済みの「前」（撮影の開始は 2 時間前、集計は 1 時間前） */
const beforeDoc = (over: Record<string, unknown> = {}) => runDoc({
  kind: "release-before", env: "stg", siteIds: ["biz"], shards: ["biz_stg"], ingestShards: ["biz_stg"], configHashes: { biz: configHash(site) }, imageDigest: DIGEST,
  stgVersionBefore: P, triggeredBy: "dev@example.com", startedAt: Timestamp.fromMillis(NOW - 2 * HOUR), completedAt: Timestamp.fromMillis(NOW - HOUR), ...over,
});
const docsOf = (run: Record<string, unknown>, summary: Record<string, unknown> = {}): BeforeDocsView => ({
  run: runViewSchema.parse(run),
  summary: { failedShards: [], perSite: { biz: counts({ captured: 3, unconfirmed: 1 }) }, ...summary } as BeforeDocsView["summary"],
});
const deployed = (sha: string, at: number): LatestDeployment => ({ sha, recordedAt: Timestamp.fromMillis(at) });

describe("releasePairing（「後」と組にできるか）", () => {
  test("組の条件を満たす「前」は組にでき、ダイジェストが無ければ「前」自身の値で比べて確かめない", () => {
    assert.equal(releasePairing(site, docsOf(beforeDoc()), undefined, DIGEST, NOW), undefined);
    assert.equal(releasePairing(site, docsOf(beforeDoc()), undefined, undefined, NOW), undefined);
  });

  test("満たさない条件を返す", () => {
    const cases: [string, BeforeDocsView, LatestDeployment, string][] = [
      ["撮影の失敗", docsOf(beforeDoc(), { failedShards: ["biz_stg"] }), undefined, "failed_shards"],
      ["失敗した「前」", docsOf(beforeDoc({ state: "failed" })), undefined, "before_failed"],
      ["撮影中", docsOf(beforeDoc({ state: "active", completedAt: undefined })), undefined, "not_finished"],
      ["期限切れ", docsOf(beforeDoc({ completedAt: Timestamp.fromMillis(NOW - 25 * HOUR) })), undefined, "expired"],
      ["設定の違い", docsOf(beforeDoc({ configHashes: { biz: "old" } })), undefined, "config_mismatch"],
      ["イメージの違い", docsOf(beforeDoc({ imageDigest: "sha256:old" })), undefined, "digest_mismatch"],
      ["撮った後に本番に別の版", docsOf(beforeDoc()), deployed(A, NOW - 90 * 60 * 1000), "deployed_since_before"],
      ["読めない run", { run: "malformed", summary: undefined }, undefined, "before_failed"],
      ["無い「前」", { run: undefined, summary: undefined }, undefined, "not_found"],
    ];
    for (const [name, docs, latest, expected] of cases) assert.equal(releasePairing(site, docs, latest, DIGEST, NOW), expected, name);
  });

  test("撮影の前の記録と、撮影の後でも「前」と同じ版の記録では組にできる", () => {
    assert.equal(releasePairing(site, docsOf(beforeDoc()), deployed(A, NOW - 3 * HOUR), DIGEST, NOW), undefined);
    assert.equal(releasePairing(site, docsOf(beforeDoc()), deployed(P, NOW - 90 * 60 * 1000), DIGEST, NOW), undefined);
  });
});

describe("releaseLaunchInput（起動の本文）", () => {
  test("「前」は kind と key だけ、「後」は beforeRunId と正規化したリリース ID を付け、環境は常に stg", () => {
    assert.deepEqual(releaseLaunchInput("biz", { kind: "release-before", key: KEY }, "dev@example.com"),
      { kind: "release-before", siteId: "biz", env: "stg", idempotencyKey: KEY, triggeredBy: "dev@example.com" });
    assert.deepEqual(releaseLaunchInput("biz", { kind: "release-after", key: KEY, beforeRunId: "ui-biz-release-before-x", releaseId: ` ${P.toUpperCase()}\n`, env: "prod" }, "dev@example.com"),
      { kind: "release-after", siteId: "biz", env: "stg", idempotencyKey: KEY, triggeredBy: "dev@example.com", beforeRunId: "ui-biz-release-before-x", releaseId: P });
  });

  test("形の違う本文は undefined、リリース ID だけが読めなければ invalid_sha", () => {
    const bad: Record<string, unknown>[] = [
      { kind: "release-before", key: "ui-x" },
      { kind: "release-before", key: KEY, beforeRunId: "b1" },
      { kind: "release-before", key: KEY, releaseId: P },
      { kind: "release-after", key: KEY, releaseId: P },
      { kind: "release-after", key: KEY, beforeRunId: "a/b", releaseId: P },
      { kind: "update-before", key: KEY },
    ];
    for (const body of bad) assert.equal(releaseLaunchInput("biz", body, "dev@example.com"), undefined, JSON.stringify(body));
    assert.equal(releaseLaunchInput("biz", { kind: "release-before", key: KEY }, "no-at-sign"), undefined);
    assert.equal(releaseLaunchInput("biz", { kind: "release-after", key: KEY, beforeRunId: "b1", releaseId: "abc1234" }, "dev@example.com"), "invalid_sha");
  });
});

describe("リリース前チェックの画面", () => {
  const base = (over: Partial<ReleaseCheckInput> = {}): ReleaseCheckInput => ({
    site, befores: [], latest: undefined, afters: [], requested: undefined, requestedInvalid: false, sha: undefined,
    keys: { before: "ui-11111111-1111-4111-8111-111111111111", after: "ui-22222222-2222-4222-8222-222222222222" }, viewer: "Dev@example.com", digest: DIGEST, now: NOW, ...over,
  });
  const entry = (id: string, run: Record<string, unknown>, summary: Record<string, unknown> = {}) => ({ id, listed: true, docs: docsOf(run, summary) });
  const checkedId = (out: string) => /<input type="radio" name="beforeRunId" value="([^"]+)" required checked>/.exec(out)?.[1];

  test("デプロイ前を撮るのフォームと、判定の画面へのリンクを出す", async () => {
    const out = await render(releaseCheckPage(base()));
    assert.match(out, /<h1>リリース前チェック（業務システム）<\/h1>/);
    assert.match(out, /<a href="\/sites\/biz\/release">本番デプロイの判定<\/a>/);
    assert.match(out, /<input type="hidden" name="kind" value="release-before"><input type="hidden" name="key" value="ui-11111111-1111-4111-8111-111111111111">/);
    assert.match(out, /撮影が終わるまで（数十分）、STG にデプロイしないでください。終わったら知らせます（サイトや通知先の設定によっては届かないので、押した後に開く画面を開き直して確かめてください）/);
  });

  test("候補は組にできる「前」だけで、既定は本人が撮った最新のもの（メールの大文字小文字は区別しない）。他人の「前」は既定にせず、そう添える", async () => {
    const out = await render(releaseCheckPage(base({
      befores: [
        entry("other-new", beforeDoc({ triggeredBy: "other@example.com", startedAt: Timestamp.fromMillis(NOW - 90 * 60 * 1000) })),
        entry("own", beforeDoc()),
        entry("own-old", beforeDoc({ startedAt: Timestamp.fromMillis(NOW - 3 * HOUR) })),
        entry("failed", beforeDoc({ state: "failed" })),
        entry("shards", beforeDoc(), { failedShards: ["biz_stg"] }),
        entry("expired", beforeDoc({ completedAt: Timestamp.fromMillis(NOW - 25 * HOUR) })),
        entry("digest", beforeDoc({ imageDigest: "sha256:old" })),
      ],
    })));
    assert.equal(checkedId(out), "own");
    const radios = [...out.matchAll(/name="beforeRunId" value="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(radios, ["other-new", "own", "own-old"]);
    assert.match(out, /other@example.com。他の人の「前」/);
    assert.match(out, /組にできません（撮影できなかった部分がある）/);
    assert.match(out, /組にできません（イメージの違い）/);
    assert.match(out, /name="releaseId" value="" required pattern="\\s\*\[0-9a-fA-F\]\{40\}\\s\*"/);
  });

  test("本人の「前」が無ければ既定は空にする", async () => {
    const out = await render(releaseCheckPage(base({ befores: [entry("other", beforeDoc({ triggeredBy: "other@example.com" }))] })));
    assert.equal(checkedId(out), undefined);
    assert.match(out, /value="other" required>/);
  });

  test("撮影の開始の後に本番に別の版が出た「前」は候補に出さない", async () => {
    const out = await render(releaseCheckPage(base({ befores: [entry("own", beforeDoc())], latest: deployed(A, NOW - 90 * 60 * 1000) })));
    assert.doesNotMatch(out, /name="beforeRunId"/);
    assert.match(out, /組にできる「前」がありません。この撮影は使えません（撮った後に本番に別の版が出ました）。本番に出た版を含む版に戻してから/, "「前の版」に戻させない");
  });

  test("組にできる「前」が無いときは、「前」がまだ無ければ撮るよう、組にできない「前」だけなら撮り直しを、デプロイの前と後で分けて案内する", async () => {
    assert.match(await render(releaseCheckPage(base())), /組にできる「前」がありません。デプロイの前に「デプロイ前を撮る」から撮ってください。/);
    const expired = await render(releaseCheckPage(base({ befores: [entry("old", beforeDoc({ completedAt: Timestamp.fromMillis(NOW - 25 * HOUR) }))] })));
    assert.match(expired, /組にできる「前」がありません。デプロイの前なら「デプロイ前を撮る」から撮り直してください。デプロイした後なら、STG を前の版に戻してから/);
    const expiredAfterDeploy = await render(releaseCheckPage(base({ befores: [entry("old", beforeDoc({ completedAt: Timestamp.fromMillis(NOW - 25 * HOUR) }))], latest: deployed(A, NOW - 30 * 60 * 1000) })));
    // 本番に出した後の次のリリースで、使い終えた（期限を過ぎた）「前」のせいで「戻して撮る・迂回で出す」と案内しない
    assert.match(expiredAfterDeploy, /組にできる「前」がありません。デプロイの前なら「デプロイ前を撮る」から撮り直してください。/);
    assert.doesNotMatch(expiredAfterDeploy, /迂回/);
    const recent = (over: Record<string, unknown>) => entry("recent", beforeDoc(over));
    const latestAfter = deployed(A, NOW - 30 * 60 * 1000);
    const digestAndDeployed = await render(releaseCheckPage(base({ befores: [recent({ imageDigest: "sha256:old" })], latest: latestAfter })));
    assert.match(digestAndDeployed, /組にできる「前」がありません。この撮影は使えません（撮った後に本番に別の版が出ました）/, "期限の内でイメージの違いが先に当たっても、本番の版の戻し方");
    const failedAndDeployed = await render(releaseCheckPage(base({ befores: [entry("recent", beforeDoc(), { failedShards: ["biz_stg"] })], latest: latestAfter })));
    assert.match(failedAndDeployed, /組にできる「前」がありません。この撮影は使えません（撮った後に本番に別の版が出ました）/, "期限の内で撮影に失敗した「前」でも、本番の版の戻し方");
    const wrongWithDeployed = await render(releaseCheckPage(base({ befores: [recent({})], latest: latestAfter, requested: "gone" })));
    assert.match(wrongWithDeployed, /組にできる「前」がありません。この撮影は使えません（撮った後に本番に別の版が出ました）/, "指定の誤りがあっても、本番の版の戻し方を先に出す");
    const wrongAmongExpired = await render(releaseCheckPage(base({ befores: [entry("old", beforeDoc({ completedAt: Timestamp.fromMillis(NOW - 25 * HOUR) }))], requested: "gone" })));
    assert.match(wrongAmongExpired, /組にできる「前」がありません。デプロイの前に「デプロイ前を撮る」から撮ってください。/, "指定の誤りで、ほかに組にできる「前」も無ければ撮るよう案内する");
  });

  test("撮影中の「前」があれば、終わるのを待つよう案内する", async () => {
    const out = await render(releaseCheckPage(base({ befores: [entry("own", beforeDoc({ state: "active", completedAt: undefined }))] })));
    assert.match(out, /撮影中の「前」は、終わるのを待ってから開き直してください/);
    const requested = await render(releaseCheckPage(base({ befores: [entry("own", beforeDoc({ state: "active", completedAt: undefined }))], requested: "own" })));
    assert.equal([...requested.matchAll(/終わるのを待って/g)].length, 1, "指定した「前」の行と重ねない");
  });

  test("?before で指定した「前」を既定にし、他人の「前」なら注意を添え、?sha をリリース ID の初期値にする", async () => {
    const out = await render(releaseCheckPage(base({ befores: [entry("own", beforeDoc()), entry("other", beforeDoc({ triggeredBy: "other@example.com" }))], requested: "other", sha: P })));
    assert.equal(checkedId(out), "other");
    assert.match(out, /他の人の「前」です。その人のデプロイの前の状態なので、自分のリリースの比較元とは限りません/);
    assert.match(out, new RegExp(`name="releaseId" value="${P}"`));
  });

  test("?before で指定した「前」が組にできなければ、条件と次にすることを出して既定を選ばない", async () => {
    const out = await render(releaseCheckPage(base({ befores: [entry("own", beforeDoc()), entry("old", beforeDoc({ completedAt: Timestamp.fromMillis(NOW - 25 * HOUR) }))], requested: "old" })));
    assert.match(out, /指定した「前」は組にできません（満たさなかった条件：期限切れ）。デプロイの前なら/);
    assert.equal(checkedId(out), undefined);
    const invalid = await render(releaseCheckPage(base({ befores: [entry("own", beforeDoc())], requestedInvalid: true })));
    assert.match(invalid, /満たさなかった条件：指定した「前」が無い）。組にする「前」を選び直してください/);
    const onlyOld = await render(releaseCheckPage(base({ befores: [entry("old", beforeDoc({ completedAt: Timestamp.fromMillis(NOW - 25 * HOUR) }))], requested: "old" })));
    assert.match(onlyOld, /組にできる「前」がありません。<\/p>/, "指定した「前」の行と次にすることを重ねない");
    const nothing = await render(releaseCheckPage(base({ requested: "gone" })));
    assert.match(nothing, /組にできる「前」がありません。デプロイの前に「デプロイ前を撮る」から撮ってください。/, "選べる「前」が無ければ撮るよう案内する");
  });

  test("「前」か最新のデプロイ記録を読めなければ、候補と一覧を出さない", async () => {
    for (const over of [{ befores: "unreadable" }, { latest: "unreadable" }] as const) {
      const out = await render(releaseCheckPage(base({ befores: [entry("own", beforeDoc())], ...over })));
      assert.doesNotMatch(out, /name="beforeRunId"/);
      assert.equal([...out.matchAll(/読めませんでした。開き直してください。/g)].length, 2);
      assert.match(out, /デプロイ前を撮る<\/button>/, "「前」は撮れる");
    }
  });

  test("撮った「前」の一覧に、状態・組にできるか・有効期限・確認できなかったページ・STG の版を出す", async () => {
    const out = await render(releaseCheckPage(base({ befores: [entry("own", beforeDoc())] })));
    assert.match(out, new RegExp(`<td data-label="状態"><span class="badge">集計済み</span></td><td data-label="「後」と組にできるか">組にできます</td><td data-label="有効期限">2026/12/02 02:40</td><td data-label="確認できなかったページ">1</td><td data-label="STG の版"><code>${P}</code></td>`));
  });

  test("表の値には全て見出しの名前が付き、必須の欄にはそう書く", async () => {
    const out = await render(releaseCheckPage(base({ befores: [entry("own", beforeDoc()), { id: "broken", listed: true, docs: { run: "malformed", summary: undefined } }] })));
    assert.deepEqual(unlabeledCells(out), []);
    assert.deepEqual(unmarkedRequired(out), []);
  });

  test("主なボタンは、本人の「前」が選ばれていれば「後」、デプロイの始まりなら「前」。どちらとも言えなければ両方とも補助にする", async () => {
    const BEFORE = "デプロイ前を撮る";
    const AFTER = "デプロイ後を撮って比べる";
    const others = entry("other", beforeDoc({ triggeredBy: "other@example.com" }));
    const old = (hours: number) => entry("old", beforeDoc({ completedAt: Timestamp.fromMillis(NOW - hours * HOUR) }));
    const cases: readonly (readonly [string, Partial<ReleaseCheckInput>, readonly string[]])[] = [
      ["「前」が無い", {}, [BEFORE]],
      ["本人の「前」", { befores: [entry("own", beforeDoc())] }, [AFTER]],
      ["他の人の「前」だけ", { befores: [others] }, []],
      ["他の人の「前」を指定", { befores: [others], requested: "other" }, []],
      ["本人の「前」を指定", { befores: [others, entry("own", beforeDoc())], requested: "own" }, [AFTER]],
      ["指定した「前」が組にできない", { befores: [entry("own", beforeDoc()), old(25)], requested: "old" }, []],
      ["撮影中", { befores: [entry("own", beforeDoc({ state: "active", completedAt: undefined }))] }, []],
      ["新しい「前」を撮影中で、組にできる古い「前」もある", { befores: [entry("new", beforeDoc({ state: "active", completedAt: undefined })), entry("own", beforeDoc())] }, []],
      ["その古い「前」を指定した", { befores: [entry("new", beforeDoc({ state: "active", completedAt: undefined })), entry("own", beforeDoc())], requested: "own" }, [AFTER]],
      ["期限が切れた直後", { befores: [old(25)] }, []],
      ["48 時間ちょうど", { befores: [old(48)] }, []],
      ["48 時間より後", { befores: [old(49)] }, [BEFORE]],
      ["失敗だけ", { befores: [entry("f", beforeDoc({ state: "failed" }))] }, [BEFORE]],
      ["拒否だけ", { befores: [entry("r", beforeDoc({ state: "rejected" }))] }, [BEFORE]],
      ["読めない「前」", { befores: [{ id: "broken", listed: true, docs: { run: "malformed", summary: undefined } }] }, []],
      ["一覧の外の「前」は数えない", { befores: [{ ...old(25), listed: false }] }, [BEFORE]],
      ["「前」を読めない", { befores: "unreadable" }, []],
      ["最新の記録を読めない", { latest: "unreadable" }, []],
    ];
    for (const [name, over, expected] of cases) assert.deepEqual(primaryButtons(await render(releaseCheckPage(base(over)))), expected, name);
  });

  test("リリースごとのチェックは、拒否を除く「後」をリリース ID ごとにまとめ、判定の画面と各 run へのリンクを出す", async () => {
    const after = (id: string, releaseId: string, state = "finalized") => ({ id, run: runViewSchema.parse(runDoc({ kind: "release-after", env: "stg", siteIds: ["biz"], shards: ["biz_stg"], releaseId, beforeRunId: "own", state })) });
    const out = await render(releaseCheckPage(base({ afters: [after("a2", A), after("r1", "c".repeat(40), "rejected"), after("p1", P), after("a1", A, "failed")] })));
    assert.match(out, new RegExp(`<code>${A}</code>（<a href="/sites/biz/release\\?sha=${A}">承認の進み具合と判定</a>）\\n<ul><li><a href="/runs/a2">[^<]+ に始めたチェック</a>：集計済み</li><li><a href="/runs/a1">[^<]+ に始めたチェック</a>：撮影できませんでした</li></ul>`));
    assert.match(out, new RegExp(`<code>${P}</code>`));
    assert.doesNotMatch(out, /c{40}/);
    assert.match(await render(releaseCheckPage(base({ afters: "unreadable" }))), /<h2>リリースごとのチェック<\/h2>\n<p class="warn">読めませんでした。開き直してください。<\/p>/);
    // 拒否を除いた後に 10 件にする（新しい拒否が続いても、撮った「後」を出す）
    const many = [...Array.from({ length: 12 }, (_, i) => after(`r${i}`, "c".repeat(40), "rejected")), ...Array.from({ length: 11 }, (_, i) => after(`k${i}`, P))];
    const capped = await render(releaseCheckPage(base({ afters: many })));
    assert.equal([...capped.matchAll(/に始めたチェック<\/a>/g)].length, 10);
  });
});

describe("チェック結果の画面のリリース前チェックの表示", () => {
  const pageOf = (id: string, run: Record<string, unknown>, summary?: Record<string, unknown>, shards: Record<string, Record<string, unknown>> = { biz_stg: { status: "ok", ingest: "ok" } }): RunPage => ({
    id, run: runViewSchema.parse(run), ...(summary === undefined ? {} : { summary: summaryViewSchema.parse(summaryDoc({ perSite: { biz: counts({ captured: 3, unconfirmed: 1 }) }, imagesExpireAt: {}, ...summary })) }),
    shards: Object.fromEntries(Object.entries(shards).map(([k, v]) => [k, shardViewSchema.parse(v)])),
  });
  const extras = (page: RunPage, over: Partial<ReleaseExtrasInput> = {}): ReleaseExtrasInput => ({ page, results: [], sites: [site], before: undefined, latest: undefined, digest: DIGEST, now: NOW, ...over });

  describe("「前」", () => {
    const before = (over: Record<string, unknown> = {}, summary: Record<string, unknown> = {}) => pageOf("rb", beforeDoc(over), summary);

    test("撮影中は、終わるまで STG にデプロイしないよう出す", async () => {
      assert.match(await render(releaseBeforeBlock(extras(before({ state: "active", completedAt: undefined })), "biz")), /撮影中です。終わるまで STG にデプロイしないでください。/);
    });

    test("失敗は、投稿と同じ撮り直しの文と、リリース前チェックの画面へのリンクを出す", async () => {
      const out = await render(releaseBeforeBlock(extras(before({ state: "failed" })), "biz"));
      assert.match(out, /^<section class="box danger"><p><strong>この撮影は使えません。デプロイせずに「デプロイ前を撮る」から撮り直してください。既に STG にデプロイしていたら、前の版に戻してから撮ってください/);
      assert.match(out, /<a href="\/sites\/biz\/release-check">/);
    });

    test("組にできれば、STG にデプロイしてよい・有効期限・確認できなかったページ・STG の版と、「デプロイ後を撮って比べる」へのリンクを出す", async () => {
      const out = await render(releaseBeforeBlock(extras(before()), "biz"));
      assert.match(out, /STG にデプロイしてよい。/);
      assert.match(out, /有効期限：2026\/12\/02 02:40/);
      assert.match(out, new RegExp(`確認できなかったページ：1 件／STG の版：<code>${P}</code>`));
      assert.match(out, /<a class="button" href="\/sites\/biz\/release-check\?before=rb">デプロイ後を撮って比べる<\/a>/);
    });

    test("組にできなければ、条件ごとの次にすることを出す", async () => {
      const cases: [string, ReleaseExtrasInput, RegExp][] = [
        ["撮影の失敗", extras(before({}, { failedShards: ["biz_stg"] })), /この撮影は使えません。デプロイせずに撮り直してください。既に STG にデプロイしていたら/],
        ["期限切れ", extras(before({ completedAt: Timestamp.fromMillis(NOW - 25 * HOUR) })), /<strong>デプロイの前なら「デプロイ前を撮る」から撮り直してください。デプロイした後なら、STG を前の版に戻してから/],
        ["イメージの違い", extras(before({ imageDigest: "sha256:old" })), /満たさなかった条件：イメージの違い/],
        ["撮った後に本番に別の版", extras(before(), { latest: deployed(A, NOW - 90 * 60 * 1000) }), /本番に出た版を含む版に戻してから「デプロイ前を撮る」から行ってください。戻せなければ迂回で出してください/],
      ];
      for (const [name, input, expected] of cases) {
        const out = await render(releaseBeforeBlock(input, "biz"));
        assert.match(out, expected, name);
        assert.doesNotMatch(out, /デプロイ後を撮って比べる/, name);
      }
    });

    test("期限切れなどが先に当たっても、撮影の開始の後に別の版が本番に出ていれば、本番に出た版を含む版に戻す案内を出す", async () => {
      const out = await render(releaseBeforeBlock(extras(before({ completedAt: Timestamp.fromMillis(NOW - 25 * HOUR) }), { latest: deployed(A, NOW - 30 * 60 * 1000) }), "biz"));
      assert.match(out, /満たさなかった条件：期限切れ/);
      assert.match(out, /本番に出た版を含む版に戻してから「デプロイ前を撮る」から行ってください/);
      assert.doesNotMatch(out, /STG を前の版に戻して/);
    });

    test("版の無い「前」は、撮影の開始の後に記録があるだけでは本番に別の版が出たとしない", async () => {
      const out = await render(releaseBeforeBlock(extras(before({ stgVersionBefore: undefined }, { failedShards: ["biz_stg"] }), { latest: deployed(P, NOW - 30 * 60 * 1000) }), "biz"));
      assert.match(out, /この撮影は使えません。デプロイせずに撮り直してください/);
      assert.doesNotMatch(out, /本番に別の版が出ました/);
    });

    test("拒否された「前」には、リリース前チェックの画面へのリンクだけを出す", async () => {
      const out = await render(releaseBeforeBlock(extras(before({ state: "rejected", rejectReason: "bad_version" })), "biz"));
      assert.equal(out, '<div class="box"><p><a href="/sites/biz/release-check">リリース前チェックの画面を開く</a></p></div>');
    });

    test("設定か最新のデプロイ記録を読めなければ、確かめられなかったと出す", async () => {
      for (const over of [{ sites: undefined }, { latest: "unreadable" as const }]) {
        const out = await render(releaseBeforeBlock(extras(before(), over), "biz"));
        assert.match(out, /組にできるかを確かめられませんでした。開き直してください/);
        assert.doesNotMatch(out, /STG にデプロイしてよい/);
      }
    });
  });

  describe("「後」", () => {
    const afterRun = (over: Record<string, unknown> = {}) => runDoc({
      kind: "release-after", env: "stg", siteIds: ["biz"], shards: ["biz_stg"], ingestShards: ["biz_stg"], imageDigest: DIGEST, releaseId: A, beforeRunId: "rb", ...over,
    });
    const beforeDocs = docsOf(beforeDoc());

    test("入力した SHA・組にした「前」・この版の判定へのリンクを出し、撮影中は STG にデプロイしないよう出す", async () => {
      const out = await render(releaseAfterBlock(extras(pageOf("ra", afterRun({ state: "active", completedAt: undefined }))), "biz"));
      assert.match(out, new RegExp(`入力した SHA：<code>${A}</code>／組にした「前」：<a href="/runs/rb">開く</a>`));
      assert.match(out, new RegExp(`<a href="/sites/biz/release\\?sha=${A}">この版の本番デプロイの判定</a>`));
      assert.match(out, /撮影が終わるまで、STG にデプロイしないでください/);
    });

    test("拒否・失敗した「後」には、同じ「前」で直る理由なら押し直すリンクを（入力の誤りでありうる理由では SHA を付けずに）、直らない理由なら画面を開くリンクを出す", async () => {
      const withSha = new RegExp(`<a class="button" href="/sites/biz/release-check\\?before=rb&amp;sha=${A}">同じ「前」で押し直す</a>`);
      const withoutSha = /<a class="button" href="\/sites\/biz\/release-check\?before=rb">同じ「前」で押し直す<\/a>/;
      const open = /<a href="\/sites\/biz\/release-check">リリース前チェックの画面を開く<\/a>/;
      const cases: [string, Record<string, unknown>, RegExp][] = [
        ["失敗", { state: "failed" }, withSha],
        ["別のチェックが実行中", { state: "rejected", rejectReason: "running" }, withSha],
        ["版の待ち合わせの失敗", { state: "rejected", rejectReason: "version_mismatch" }, withoutSha],
        ["「前」がまだ撮影中", { state: "rejected", rejectReason: "no_valid_before", failedCondition: "not_finished" }, withSha],
        ["「前」と同じ版", { state: "rejected", rejectReason: "no_valid_before", failedCondition: "same_version" }, withoutSha],
        ["期限切れ", { state: "rejected", rejectReason: "no_valid_before", failedCondition: "expired" }, open],
        ["本番に別の版", { state: "rejected", rejectReason: "no_valid_before", failedCondition: "deployed_since_before" }, open],
      ];
      for (const [name, over, expected] of cases) {
        const out = await render(releaseAfterBlock(extras(pageOf("ra", afterRun(over))), "biz"));
        assert.match(out, expected, name);
      }
    });

    test("撮影に失敗したシャードのある「後」は、同じ「前」で撮り直せ、版が途中で変わっていれば STG の版と入れ直しの案内を添える", async () => {
      const failed = { failedShards: ["biz_stg"] };
      const vc = { biz_stg: { status: "version_changed", ingest: "ok", versionAtClose: "c".repeat(40) } };
      const out = await render(releaseAfterBlock(extras(pageOf("ra", afterRun(), failed, vc), { before: beforeDocs }), "biz"));
      assert.match(out, new RegExp(`STG が今返している版：<code>${"c".repeat(40)}</code></p><p>自分の版を STG に入れ直してから（デプロイした人と調整して）、同じ「前」で同じ SHA を入れて押してください。`));
      assert.match(out, new RegExp(`<a class="button" href="/sites/biz/release-check\\?before=rb&amp;sha=${A}">同じ「前」で撮り直す</a>`));
      const unreadable = await render(releaseAfterBlock(extras(pageOf("ra", afterRun(), failed, { biz_stg: { status: "version_changed", ingest: "ok", versionAtClose: "unreadable" } }), { before: beforeDocs }), "biz"));
      assert.match(unreadable, /STG が今返している版：<code>読めない値<\/code>/);
    });

    test("撮り直せない「後」では、版が途中で変わっていれば STG の版を出し、入れ直しの案内は出さない", async () => {
      const vc = { biz_stg: { status: "version_changed", ingest: "ok", versionAtClose: "c".repeat(40) } };
      const cases: [string, Partial<ReleaseExtrasInput>, RegExp][] = [
        ["本番に別の版", { before: beforeDocs, latest: deployed(A, NOW - 90 * 60 * 1000) }, /満たさなかった条件：撮った後に本番に別の版が出た「前」）。<\/p>\n<p>次にすること：STG を、本番に出た版を含む版/],
        ["今のイメージと違う", { before: beforeDocs, digest: "sha256:new" }, /満たさなかった条件：イメージの違い/],
        ["最新の記録を読めない", { before: beforeDocs, latest: "unreadable" }, /撮り直せるかを確かめられませんでした。開き直してください。/],
        ["「前」を読めない", { before: "unreadable" }, /「前」の状態を確かめられませんでした。開き直してください。/],
      ];
      for (const [name, over, expected] of cases) {
        const out = await render(releaseAfterBlock(extras(pageOf("ra", afterRun(), { failedShards: ["biz_stg"] }, vc), over), "biz"));
        assert.match(out, expected, name);
        assert.match(out, /STG が今返している版：/, name);
        assert.doesNotMatch(out, /入れ直してから/, name);
        assert.doesNotMatch(out, /同じ「前」で撮り直す/, name);
      }
    });

    test("撮り直せない「後」の次にすることは、「前」の後に別の版が本番に出ていればその戻し方を優先し、リリース前チェックの画面へのリンクを添える", async () => {
      const old = docsOf(beforeDoc({ completedAt: Timestamp.fromMillis(NOW - 25 * HOUR) }));
      const out = await render(releaseAfterBlock(extras(pageOf("ra", afterRun(), { failedShards: ["biz_stg"] }), { before: old, latest: deployed(A, NOW - 30 * 60 * 1000) }), "biz"));
      assert.match(out, /満たさなかった条件：期限切れ）。<\/p>\n<p>次にすること：STG を、本番に出た版を含む版/);
      assert.match(out, /<a href="\/sites\/biz\/release-check">リリース前チェックの画面を開く<\/a>/);
    });

    test("撮り直す理由の無い「後」には、最新の記録を読めなくても撮り直しも確かめられなかったとも出さない", async () => {
      for (const latest of [undefined, "unreadable" as const]) {
        const out = await render(releaseAfterBlock(extras(pageOf("ra", afterRun(), {}), { before: beforeDocs, latest }), "biz"));
        assert.doesNotMatch(out, /撮り直/);
      }
    });

    test("期限の切れた「前」の「後」の撮り直せない理由には、「前」向けの文ではなく STG を前の版に戻す案内を出す", async () => {
      const old = docsOf(beforeDoc({ completedAt: Timestamp.fromMillis(NOW - 25 * HOUR) }));
      const out = await render(releaseAfterBlock(extras(pageOf("ra", afterRun(), { failedShards: ["biz_stg"] }), { before: old }), "biz"));
      assert.match(out, /次にすること：STG を前の版に戻して「デプロイ前を撮る」から行ってください/);
      assert.doesNotMatch(out, /デプロイの前なら/);
    });
  });
});
