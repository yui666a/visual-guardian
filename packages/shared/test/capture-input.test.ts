import assert from "node:assert/strict";
import { test } from "node:test";
import { Result } from "@praha/byethrow";
import { captureInputBytes, FIXED_TIME, parseCaptureInput, type CaptureInput } from "../src/capture-input.ts";
import { canonicalJson, configHash, parseSite, type SiteInput } from "../src/config.ts";

const siteInput = {
  id: "s1",
  slot: "s01",
  name: "サンプル",
  kind: "wordpress",
  dataClass: "public",
  environments: { prod: { baseUrl: "https://www.example.co.jp" } },
} as const satisfies SiteInput;

// 既定値・union・変換を通る項目を一通り持つ設定。出力を読み直しても同じ値になることを確かめるため
const richAppInput = {
  id: "123",
  slot: "s02",
  name: "業務システム",
  kind: "app",
  dataClass: "confidential",
  environments: {
    stg: {
      baseUrl: "https://stg.example.co.jp",
      versionUrl: "/version.txt",
      apiOrigins: ["https://api1.example.co.jp", { origin: "https://api2.example.co.jp", versionHeader: "X-Api-Version" }],
      expectedErrors: [{ path: "/api/a", status: 404 }],
    },
  },
  pages: { include: ["/dashboard"] },
  ignore: [{ selector: ".a" }, { selector: ".b", mode: "remove" }],
  allowPost: [{ path: "/graphql", graphql: { operations: ["Q"] } }],
  roles: [{ id: "admin", label: "管理者", secret: "vg-s02-{env}-admin", login: { url: "/login", username: "#u", password: "#p", submit: "button", success: { desktop: "nav", mobile: "header" } } }],
  threshold: { maxHeightPx: 20000 },
} as const satisfies SiteInput;

const parseOk = (input: SiteInput) => {
  const parsed = parseSite(input);
  assert.ok(Result.isSuccess(parsed));
  return parsed.value;
};
const site = () => parseOk(siteInput);

const input = (): CaptureInput => ({
  runId: "daily-20260101-1",
  kind: "daily",
  env: "prod",
  imageDigest: "sha256:0123",
  fixedTime: FIXED_TIME,
  site: site(),
  baselineUrls: ["https://www.example.co.jp/", "https://www.example.co.jp/a"],
});

test("canonicalJson は、キーを足した順に依らず同じ文字列になり、入れ子のキーも並べる", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [{ y: 1, x: 2 }], c: null } }), '{"a":{"c":null,"d":[{"x":2,"y":1}]},"b":1}');
  assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
});

test("canonicalJson は、整数の形のキーも文字列の辞書順に並べ、undefined の欄を省き、Date は JSON.stringify と同じ形にする", () => {
  assert.equal(canonicalJson({ "9": 1, "10": 2, a: 3 }), '{"10":2,"9":1,"a":3}');
  assert.equal(canonicalJson({ a: undefined, b: [undefined, 1] }), '{"b":[null,1]}');
  const at = new Date("2026-01-01T00:00:00Z");
  assert.equal(canonicalJson({ at }), JSON.stringify({ at }));
});

test("configHash は、同じ設定なら同じ値で、設定が変われば違う値になる", () => {
  const a = site();
  assert.equal(configHash(a), configHash({ ...a }));
  assert.notEqual(configHash(a), configHash({ ...a, name: "別の名前" }));
});

test("config.json は、同じ値から同じバイト列になり、読み戻すと同じ値になる", () => {
  const bytes = captureInputBytes(input());
  assert.deepEqual(bytes, captureInputBytes({ ...input() }));
  const parsed = parseCaptureInput(bytes);
  assert.ok(Result.isSuccess(parsed));
  assert.deepEqual(parsed.value, input());
  assert.deepEqual(captureInputBytes(parsed.value), bytes);
});

test("config.json は、kind: app で既定値・union・変換を通る設定も、読み戻すと同じ値とバイト列になる", () => {
  const value = { ...input(), kind: "release-before", env: "stg", site: parseOk(richAppInput) } as const satisfies CaptureInput;
  const parsed = parseCaptureInput(captureInputBytes(value));
  assert.ok(Result.isSuccess(parsed));
  assert.deepEqual(parsed.value, value);
  assert.deepEqual(captureInputBytes(parsed.value), captureInputBytes(value));
});

test("config.json の基準画像がある URL は、重複の無い辞書順でなければ弾く", () => {
  for (const baselineUrls of [["https://www.example.co.jp/b", "https://www.example.co.jp/a"], ["https://www.example.co.jp/a", "https://www.example.co.jp/a"]]) {
    assert.ok(Result.isFailure(parseCaptureInput(Buffer.from(JSON.stringify({ ...input(), baselineUrls })))));
  }
});

test("config.json は、未知のキー・欠けたキー・JSON でない中身を弾く", () => {
  const extra = Buffer.from(JSON.stringify({ ...input(), extra: 1 }));
  const { baselineUrls: _, ...rest } = input();
  const missing = Buffer.from(JSON.stringify(rest));
  for (const bytes of [extra, missing, Buffer.from("{")]) {
    const parsed = parseCaptureInput(bytes);
    assert.ok(Result.isFailure(parsed));
    assert.equal(parsed.error.kind, "invalid_capture_input");
  }
});

test("config.json の releaseId と stgVersionBefore は、release-after だけが 40 桁の SHA で両方持ち、ほかの種類は持てない", () => {
  const v = { releaseId: "a".repeat(40), stgVersionBefore: "b".repeat(40) };
  const ok = parseCaptureInput(captureInputBytes({ ...input(), kind: "release-after", env: "stg", ...v }));
  assert.ok(Result.isSuccess(ok));
  assert.deepEqual([ok.value.releaseId, ok.value.stgVersionBefore], [v.releaseId, v.stgVersionBefore]);
  const bad = [
    { ...input(), kind: "release-after" },
    { ...input(), kind: "release-after", releaseId: v.releaseId },
    { ...input(), kind: "release-after", stgVersionBefore: v.stgVersionBefore },
    { ...input(), kind: "release-after", ...v, releaseId: "a".repeat(7) },
    { ...input(), kind: "update-after", ...v },
    { ...input(), kind: "release-before", stgVersionBefore: v.stgVersionBefore },
  ];
  for (const c of bad) assert.ok(Result.isFailure(parseCaptureInput(Buffer.from(JSON.stringify(c)))), JSON.stringify(c).slice(0, 80));
});
