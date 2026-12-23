import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Result } from "@praha/byethrow";
import { formatReport, parseRediffArgs, rediffCommand, type RediffReport } from "../src/rediff.ts";

const BASE = ["--project", "vg-example-123456", "--run", "daily-20261201-1"];

test("引数: --project と --run が要り、--site と 4 つの閾値を数として受け取る", () => {
  const ok = parseRediffArgs([...BASE, "--site", "s1", "--min-region-px", "600", "--shift-tolerance=2", "--dilate", "0", "--pixel-threshold", "0.05"]);
  assert.deepEqual(Result.isSuccess(ok) && ok.value, {
    project: "vg-example-123456", runId: "daily-20261201-1", siteId: "s1",
    overrides: { minRegionPx: 600, shiftTolerancePx: 2, dilatePx: 0, pixelThreshold: 0.05 },
  });
  const bare = parseRediffArgs(BASE);
  assert.deepEqual(Result.isSuccess(bare) && bare.value, { project: "vg-example-123456", runId: "daily-20261201-1", overrides: {} });
  // 範囲（負の値を含む）はここでは見ず、run の設定に重ねてからスキーマで確かめる
  // YAML と同じく、整数部を省いた小数も受け付ける
  for (const [given, value] of [[".05", 0.05], ["5.", 5], ["-.5", -0.5]] as const) {
    const parsed = parseRediffArgs([...BASE, `--pixel-threshold=${given}`]);
    assert.deepEqual(Result.isSuccess(parsed) && parsed.value.overrides, { pixelThreshold: value }, given);
  }
  const negative = parseRediffArgs([...BASE, "--dilate=-1"]);
  assert.deepEqual(Result.isSuccess(negative) && negative.value.overrides, { dilatePx: -1 });
});

for (const [name, argv] of [
  ["引数なし", []],
  ["--project が無い", ["--run", "r1"]],
  ["--run が無い", ["--project", "vg-example-123456"]],
  ["知らないオプション", [...BASE, "--threshold", "1"]],
  ["位置引数", [...BASE, "extra"]],
  ["値の無いオプション", [...BASE, "--dilate"]],
  ["空白で区切った負の値", [...BASE, "--dilate", "-1"]],
  ["数でない値", [...BASE, "--min-region-px", "abc"]],
  ["空の値", [...BASE, "--pixel-threshold="]],
  ["指数の表記", [...BASE, "--min-region-px", "1e3"]],
  ["小数点だけ", [...BASE, "--pixel-threshold", "."]],
  ["符号だけ", [...BASE, "--pixel-threshold=-"]],
  ["プロジェクト ID の形でない", ["--project", "../x", "--run", "r1"]],
  ["run の ID にスラッシュ", ["--project", "vg-example-123456", "--run", "r1/results/x"]],
  ["--site の ID にスラッシュ", [...BASE, "--site", "a/b"]],
  ["Firestore が予約する形の run の ID", ["--project", "vg-example-123456", "--run", "__x__"]],
] as const satisfies readonly (readonly [string, readonly string[]])[]) {
  test(`引数の誤り（${name}）は、依存を作らずに使い方を出して 2 で終わる`, async () => {
    assert.ok(Result.isFailure(parseRediffArgs(argv)));
    const err: string[] = [];
    let made = 0;
    const code = await rediffCommand(argv, () => {
      made++;
      throw new Error("依存を作った");
    }, { out: () => assert.fail("標準出力に書いた"), err: (t) => void err.push(t) });
    assert.equal(code, 2);
    assert.equal(made, 0);
    assert.match(err.join(""), /使い方: pnpm vg rediff/);
  });
}

test("本物の依存は、VG_PLATFORM を見ずに --project のプロジェクトの GCP から読み、クライアントを作る前にクォータのプロジェクトを決める", () => {
  const src = readFileSync(new URL("../src/rediff.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /loadPlatformConfig|openPlatform/);
  assert.match(src, /process\.env\["GOOGLE_CLOUD_QUOTA_PROJECT"\] = project;\n  const platform = await gcpPlatform\(\{ project \}\);/);
});

test("出力: 上書きした閾値に設定の値を添え、判定が変わったページを結果画面のパスとともに出し、changed になったものには領域の大きい順 3 つまでと比較元・今回の画像の場所を添え、比べ直せなかった理由は決まった順に並べ、画面と集計が数えないシャードのサイトはその状態を出す", () => {
  const t = { pixelThreshold: 0.1, shiftTolerancePx: 1, dilatePx: 8, minRegionPx: 400, maxHeightPx: { desktop: 27000, mobile: 60000, tablet: 48000 } };
  const report: RediffReport = {
    project: "vg-example-123456", runId: "daily-20261201-1", kind: "daily", env: "prod", state: "notified", imageDigest: "sha256:abc",
    sites: [
      {
        siteId: "s1", configured: t, used: { ...t, shiftTolerancePx: 2, minRegionPx: 600 }, same: 114,
        flips: [
          {
            resultId: "s1_prod_anon_desktop_k1", url: "https://s1.example.com/a", role: "anon", viewport: "desktop", was: "changed", now: "unchanged", regionCount: 0, topRegions: [],
            base: { bucket: "artifacts", path: "public/a/base.png" }, shot: { bucket: "artifacts", path: "public/a/shot.png" },
          },
          {
            resultId: "s1_prod_anon_mobile_k2", url: "https://s1.example.com/b", role: "anon", viewport: "mobile", was: "unchanged", now: "changed", regionCount: 4,
            topRegions: [{ x: 0, y: 880, w: 120, h: 40 }, { x: 200, y: 1500, w: 30, h: 20 }, { x: 10, y: 10, w: 25, h: 25 }],
            base: { bucket: "baselines", path: "s1/prod/anon/mobile/k2/v3.png" }, shot: { bucket: "artifacts", path: "public/b/shot.png" },
          },
        ],
        skipped: { artifact_missing: 2, no_shot: 78 },
      },
      { siteId: "s2", configured: t, used: t, same: 0, flips: [], skipped: {} },
      { siteId: "s3", configured: t, used: t, uncounted: "status=failed ingest=failed", same: 0, flips: [], skipped: {} },
    ],
  };
  assert.equal(formatReport(report), [
    "run daily-20261201-1（daily・prod・notified）  取り込んだイメージ sha256:abc",
    "サイト s1: pixelThreshold=0.1 shiftTolerancePx=2（設定 1） dilatePx=8 minRegionPx=600（設定 400）",
    "  changed → unchanged  https://s1.example.com/a  anon desktop  /runs/daily-20261201-1/results/s1_prod_anon_desktop_k1",
    "  unchanged → changed  https://s1.example.com/b  anon mobile  /runs/daily-20261201-1/results/s1_prod_anon_mobile_k2",
    "      領域 4 件: 120x40+0+880, 30x20+200+1500, 25x25+10+10",
    "      比較元 gs://vg-example-123456-baselines/s1/prod/anon/mobile/k2/v3.png",
    "      今回   gs://vg-example-123456-artifacts/public/b/shot.png",
    "  比べ直した 116 件: changed → unchanged 1 件、unchanged → changed 1 件、変わらない 114 件",
    "  比べ直せなかった 80 件: 撮影画像を残していない unchanged 78 件、artifacts の画像が無い 2 件",
    "サイト s2: pixelThreshold=0.1 shiftTolerancePx=1 dilatePx=8 minRegionPx=400",
    "  比べ直した 0 件: changed → unchanged 0 件、unchanged → changed 0 件、変わらない 0 件",
    "サイト s3: pixelThreshold=0.1 shiftTolerancePx=1 dilatePx=8 minRegionPx=400",
    "  画面と集計が数えないシャード（status=failed ingest=failed）なので、比べ直していません",
    "",
  ].join("\n"));
});
