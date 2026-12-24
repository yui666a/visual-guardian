import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { globSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { describe, test, type TestContext } from "node:test";
import ts from "typescript";
import { Result } from "@praha/byethrow";
import { inContainer, localBind } from "../local/bind.ts";
import { IAP_ISSUER, IAP_JWT_HEADER } from "../src/iap.ts";

const root = resolve(import.meta.dirname, "../../..");
const LOCAL = join(root, "packages/web/local/main.ts");
const PROD = join(root, "packages/web/src/app.ts");
const AUDIENCE = "/projects/123/locations/asia-northeast1/services/vg-web";
/** 届かないエミュレーター。ここで見るのは Firestore を読む前に決まる応答だけ */
const env = { ...process.env, PORT: "0", VG_PLATFORM: "local", VG_LOCAL_DIR: join(tmpdir(), "vg-local-entry"), FIRESTORE_EMULATOR_HOST: "127.0.0.1:1", VG_IAP_AUDIENCE: AUDIENCE, VG_IAP_PUBLIC_KEYS: undefined, K_SERVICE: undefined, VG_LOCAL_BIND: undefined };

async function start(t: TestContext, entry: string, over: Readonly<Record<string, string>> = {}): Promise<number> {
  const child = spawn(process.execPath, [entry], { env: { ...env, ...over }, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => child.kill());
  const [line] = await Promise.race([once(child.stdout, "data"), once(child, "exit").then(() => assert.fail("待ち受ける前に終わった"))]);
  const port = /listening on (\d+)/.exec(String(line))?.[1];
  assert.ok(port, String(line));
  return Number(port);
}

type Sent = Readonly<{ port: number; path?: string; method?: string; host?: string; headers?: Readonly<Record<string, string>>; address?: string }>;

/** fetch を使わないのは、差し替えた Host を捨てて送るため */
const send = ({ port, path = "/static/app.css", method = "GET", host = `127.0.0.1:${port}`, headers = {}, address = "127.0.0.1" }: Sent): Promise<number | undefined> =>
  new Promise((done, reject) => {
    request({ host: address, port, path, method, headers: { ...headers, host }, signal: AbortSignal.timeout(5_000) }, (res) => { res.resume(); done(res.statusCode); })
      .on("error", reject)
      .end();
  });

/** Origin の検査を通れば、Firestore を読む前に 400 になる POST */
const post = (port: number, origin: string, headers: Readonly<Record<string, string>> = {}, host = `127.0.0.1:${port}`) =>
  send({ port, path: "/runs/r1/decisions/batch", method: "POST", host, headers: { origin, ...headers } });

function iap(): Readonly<{ token: string; keys: string }> {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const input = `${b64({ alg: "ES256", kid: "k1" })}.${b64({ iss: IAP_ISSUER, aud: AUDIENCE, iat, exp: iat + 600, sub: "accounts.google.com:1", email: "dev@example.com" })}`;
  return {
    token: `${input}.${sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`,
    keys: JSON.stringify({ k1: publicKey.export({ type: "spki", format: "pem" }).toString() }),
  };
}

describe("手元用の入口", () => {
  for (const platform of [undefined, "gcp"]) {
    // 手元用の変数を外すのは、残っていると loadPlatformConfig が先に失敗し、入口の検査が無くても通るため
    test(`VG_PLATFORM が ${platform ?? "無い"} なら、待ち受けずに理由を出して 1 で終わる`, () => {
      const r = spawnSync(process.execPath, [LOCAL], {
        encoding: "utf8", timeout: 10_000,
        env: { ...env, VG_PLATFORM: platform, VG_LOCAL_DIR: undefined, VG_CAPTURE_DIR: undefined, FIRESTORE_EMULATOR_HOST: undefined, GOOGLE_CLOUD_PROJECT: "demo-vg-test" },
      });
      assert.match(r.stderr, /^手元用の画面は VG_PLATFORM=local のときだけ動きます/);
      assert.equal(r.status, 1);
    });
  }

  test("VG_LOCAL_DIR が無ければ、待ち受けずに理由を出して 1 で終わる", () => {
    const r = spawnSync(process.execPath, [LOCAL], { encoding: "utf8", timeout: 10_000, env: { ...env, VG_LOCAL_DIR: undefined } });
    assert.match(r.stderr, /^VG_PLATFORM=local には VG_LOCAL_DIR/);
    assert.equal(r.status, 1);
  });

  test("JWT が無くても画面を返す", async (t) => {
    assert.equal(await send({ port: await start(t, LOCAL) }), 200);
  });

  test("Host が localhost か 127.0.0.1 の要求だけを受け、ほかは 403 にする", async (t) => {
    const port = await start(t, LOCAL);
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, "localhost"]) assert.equal(await send({ port, host }), 200, host);
    for (const host of ["evil.example", `evil.example:${port}`, `evil-localhost:${port}`, `localhost.evil.example:${port}`, `[::1]:${port}`]) assert.equal(await send({ port, host }), 403, host);
    assert.equal(await post(port, `http://evil.example:${port}`, {}, `evil.example:${port}`), 403);
  });

  test("状態を変える要求は、http の自分の Origin なら受け、ほかの Origin なら 403 にする", async (t) => {
    const port = await start(t, LOCAL);
    assert.equal(await post(port, `http://127.0.0.1:${port}`), 400);
    for (const origin of [`https://127.0.0.1:${port}`, "http://evil.example", `http://localhost:${port}`]) assert.equal(await post(port, origin), 403, origin);
  });
});

test("本番の入口は、VG_PLATFORM=local でも IAP の JWT と https の Origin を求める", async (t) => {
  const { token, keys } = iap();
  const port = await start(t, PROD, { VG_IAP_PUBLIC_KEYS: keys });
  const jwt = { [IAP_JWT_HEADER]: token };
  assert.equal(await send({ port }), 401);
  assert.equal(await post(port, `https://127.0.0.1:${port}`, jwt), 400);
  assert.equal(await post(port, `http://127.0.0.1:${port}`, jwt), 403);
});

describe("手元用の入口の待ち受け（VG_LOCAL_BIND）", () => {
  test("127.0.0.1 と 0.0.0.0 のほかの値なら、待ち受けずに理由を出して 1 で終わる", () => {
    for (const bind of ["", "localhost", "::", "0.0.0.0 ", "192.168.0.1"]) {
      const r = spawnSync(process.execPath, [LOCAL], { encoding: "utf8", timeout: 10_000, env: { ...env, VG_LOCAL_BIND: bind } });
      assert.match(r.stderr, /^VG_LOCAL_BIND/, JSON.stringify(bind));
      assert.equal(r.status, 1, JSON.stringify(bind));
      assert.doesNotMatch(r.stdout, /listening/);
    }
  });

  /** 待ち受けを始めた後に止め、終わるまでに標準エラーに出たものを返す。止めてから読むのは、2 本のパイプの届く順が決まっていないため */
  const stderrUntilListening = async (bind: string | undefined): Promise<string> => {
    const child = spawn(process.execPath, [LOCAL], { env: { ...env, VG_LOCAL_BIND: bind }, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    const closed = once(child, "close");
    try {
      const [line] = await Promise.race([once(child.stdout, "data"), closed.then(() => assert.fail(`待ち受ける前に終わった: ${stderr}`))]);
      assert.match(String(line), /listening on \d+/);
    } finally {
      child.kill("SIGKILL");
    }
    await closed;
    return stderr;
  };

  test("無いか 127.0.0.1 なら、警告を出さない", async () => {
    for (const bind of [undefined, "127.0.0.1"]) assert.doesNotMatch(await stderrUntilListening(bind), /警告/, String(bind));
  });

  // コンテナの外には、公開する先を 127.0.0.1 に絞る層が無い。テストを流す場所で向きが変わるので、どちらで流しても、入口が見分けた結果を使っていることを片方が確かめる
  test("0.0.0.0 は、コンテナの外では待ち受けずに理由を出して 1 で終わり、コンテナの中では警告を出して待ち受ける", async () => {
    if (inContainer()) return assert.match(await stderrUntilListening("0.0.0.0"), /ログインの無い画面を、全てのアドレスで待ち受けています/);
    const r = spawnSync(process.execPath, [LOCAL], { encoding: "utf8", timeout: 10_000, env: { ...env, VG_LOCAL_BIND: "0.0.0.0" } });
    assert.match(r.stderr, /^VG_LOCAL_BIND=0\.0\.0\.0 は、コンテナの中で動かすときだけ使えます/);
    assert.equal(r.status, 1);
    assert.doesNotMatch(r.stdout, /listening/);
  });
});

const outside = Object.values(networkInterfaces()).flat().find((a) => a?.family === "IPv4" && !a.internal)?.address;
test("端末の外からは、本番の入口には届き、手元用の入口には届かない", { skip: outside === undefined && process.env["CI"] === undefined ? "ループバックでない IPv4 が無い" : false }, async (t) => {
  assert.ok(outside, "ループバックでない IPv4 が無い");
  assert.equal(await send({ port: await start(t, PROD), address: outside }), 401);
  await assert.rejects(send({ port: await start(t, LOCAL), address: outside }), { code: "ECONNREFUSED" });
});

describe("待ち受けるアドレスの決め方（VG_LOCAL_BIND）", () => {
  test("無いか 127.0.0.1 なら、コンテナの中でも外でも 127.0.0.1 で、警告は無い", () => {
    for (const container of [true, false]) for (const value of [undefined, "127.0.0.1"]) assert.deepEqual(localBind(value, container), Result.succeed({ hostname: "127.0.0.1" }));
  });

  test("0.0.0.0 は、コンテナの中でだけ使え、ホストの 127.0.0.1 にだけ公開するよう警告する", () => {
    const inside = localBind("0.0.0.0", true);
    assert.ok(Result.isSuccess(inside));
    assert.equal(inside.value.hostname, "0.0.0.0");
    assert.match(inside.value.warning ?? "", /ログインの無い画面を、全てのアドレスで待ち受けています.*127\.0\.0\.1 にだけ公開/);
    const outsideContainer = localBind("0.0.0.0", false);
    assert.ok(Result.isFailure(outsideContainer));
    assert.match(outsideContainer.error, /コンテナの中で動かすときだけ/);
  });

  test("ほかの値は、コンテナの中でも外でも失敗する", () => {
    for (const container of [true, false]) for (const value of ["", "localhost", "::", "::1", "0.0.0.0 ", "192.168.0.1"]) assert.ok(Result.isFailure(localBind(value, container)), JSON.stringify(value));
  });

  test("コンテナの中かは、Docker か Podman が置く目印のファイルで見分ける", () => {
    assert.equal(inContainer((path) => path === "/.dockerenv"), true);
    assert.equal(inContainer((path) => path === "/run/.containerenv"), true);
    assert.equal(inContainer(() => false), false);
  });
});

describe("手元用の入口は本番のイメージに入らない", () => {
  const localDir = join(root, "packages/web/local");
  /** file が import する先のうち、packages/web/local の下を指すもの */
  const reaches = (file: string, text: string): readonly string[] =>
    ts.preProcessFile(text, true, true).importedFiles.map((f) => f.fileName).filter((name) => name.startsWith(".") && !relative(localDir, resolve(dirname(file), name)).startsWith(".."));

  test("packages/*/src のどのファイルも import しない", () => {
    assert.deepEqual(reaches(PROD, 'import { a } from "../local/main.ts";\nimport { b } from "./iap.ts";'), ["../local/main.ts"]);
    assert.deepEqual(reaches(PROD, 'const f = async () => { await import("../local/main.ts"); };'), ["../local/main.ts"]);
    const files = globSync("packages/*/src/**/*.ts", { cwd: root }).map((f) => join(root, f));
    assert.ok(files.includes(PROD));
    assert.deepEqual(files.flatMap((f) => reaches(f, readFileSync(f, "utf8")).map(() => f)), []);
  });

  test("web の Dockerfile が写すのは、依存の定義と src だけ", () => {
    const copied = [...readFileSync(join(root, "packages/web/Dockerfile"), "utf8").replaceAll("\\\n", " ").matchAll(/^(?:COPY|ADD) (.+) \S+$/gm)].map((m) => m[1]);
    assert.deepEqual(copied, [
      "package.json pnpm-lock.yaml pnpm-workspace.yaml",
      "packages/shared/package.json", "packages/capture/package.json", "packages/web/package.json",
      "packages/shared/src", "packages/web/src",
    ]);
  });

  test(".dockerignore が戻すのは、依存の定義と src とスタブだけ", () => {
    const lines = readFileSync(join(root, ".dockerignore"), "utf8").split("\n");
    assert.deepEqual(lines.filter((l) => l.startsWith("!")), [
      "!package.json", "!pnpm-lock.yaml", "!pnpm-workspace.yaml", "!packages/*/package.json", "!packages/*/src/", "!packages/stub/stub.js",
    ]);
  });
});
