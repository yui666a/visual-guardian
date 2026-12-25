import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, test } from "node:test";
import { checkConfig, checkPassed } from "../../packages/shared/src/config.ts";

// yaml をルートの依存に足さないのは、ルートの package.json は開発の道具だけを持ち、yaml は packages/shared の依存にあるため
const { parse } = createRequire(join(import.meta.dirname, "../../packages/shared/package.json"))("yaml") as { parse(src: string): unknown };

const root = join(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

type Service = Readonly<Record<string, unknown>>;
const compose = parse(read("compose.yaml")) as Readonly<Record<string, unknown> & { services: Readonly<Record<string, Service>> }>;
const services = Object.entries(compose.services);
const { vg } = compose.services;
assert.ok(vg);

/** Dockerfile が文脈から写すもの（--from で前の段から写すものを除く） */
const copied = (dockerfile: string): readonly string[] =>
  [...read(dockerfile).replaceAll("\\\n", " ").matchAll(/^(?:COPY|ADD) (.+) \S+$/gm)].map((m) => m[1] ?? "").filter((src) => !src.startsWith("--from="));

describe("手元の compose は、ログインの無い画面とエミュレーターを端末の外に出さない", () => {
  test("ホストに公開するのは vg の 1 つのポートだけで、127.0.0.1 に限る", () => {
    assert.deepEqual(services.filter(([, s]) => s["ports"] !== undefined).map(([name]) => name), ["vg"]);
    // 長い書式（host_ip を省ける）を使わせないため、文字列のまま比べる
    assert.deepEqual(vg["ports"], ["127.0.0.1:${VG_PORT:-8080}:8080"]);
  });

  // 禁じるキーを並べないのは、ネットワークの種類・ボリュームのドライバー・ホストの pid やデバイスなど、外に出す書き方を挙げきれないため
  test("使うキーは、ここに挙げたものだけ（ネットワーク・ボリュームの設定・権限を足す書き方が入れば落ちる）", () => {
    assert.deepEqual(Object.keys(compose).sort(), ["name", "services", "volumes"]);
    assert.deepEqual(compose["volumes"], { "vg-data": {} });
    assert.deepEqual(Object.fromEntries(services.map(([name, s]) => [name, Object.keys(s).sort()])), {
      firestore: ["command", "healthcheck", "image"],
      site: ["image", "volumes"],
      vg: ["cap_drop", "command", "depends_on", "environment", "image", "init", "ports", "pull_policy", "security_opt", "volumes"],
    });
  });

  test("権限を緩めるのは vg の seccomp だけで、ほかの権限は絞る", () => {
    assert.deepEqual(services.filter(([, s]) => s["security_opt"] !== undefined).map(([name]) => name), ["vg"]);
    assert.deepEqual(vg["security_opt"], ["seccomp=unconfined", "no-new-privileges:true"]);
    assert.deepEqual(vg["cap_drop"], ["ALL"]);
  });

  test("ホストのフォルダは読み取り専用でマウントし、書けるのは名前付きボリュームだけ", () => {
    assert.deepEqual(compose.services["site"]?.["volumes"], ["./local/site:/usr/share/nginx/html:ro"]);
    assert.deepEqual(vg["volumes"], ["./packages/web/local:/app/packages/web/local:ro", "${VG_CONFIG_DIR:-./local/config}:/config:ro", "vg-data:/data"]);
  });
});

describe("手元の compose の組み立て", () => {
  test("エミュレーターは CI と同じイメージで、固定サイトのイメージもダイジェストで固定する", () => {
    const ci = /^ *image: *(gcr\.io\/google\.com\/cloudsdktool\/google-cloud-cli@sha256:[0-9a-f]{64})/m.exec(read(".github/workflows/ci.yml"))?.[1];
    assert.ok(ci);
    assert.equal(compose.services["firestore"]?.["image"], ci);
    assert.match(String(compose.services["site"]?.["image"]), /^nginx@sha256:[0-9a-f]{64}$/);
  });

  test("vg は、手元で作ったイメージを取りに行かずに使い、孤児を刈り取り、エミュレーターが応答してから起動して、起動し直しにも付いていく", () => {
    assert.deepEqual([vg["image"], vg["pull_policy"], vg["init"]], ["vg-local:dev", "never", true]);
    assert.deepEqual((vg["depends_on"] as Record<string, unknown>)["firestore"], { condition: "service_healthy", restart: true });
    const env = vg["environment"] as Record<string, string>;
    // 待ち受けるポート・公開するポート・通知に書く画面の URL は、同じ値を 3 か所に書く
    assert.deepEqual(env, { VG_PLATFORM: "local", VG_LOCAL_DIR: "/data", FIRESTORE_EMULATOR_HOST: "firestore:8080", VG_WEB_URL: "http://localhost:${VG_PORT:-8080}", VG_LOCAL_BIND: "0.0.0.0", PORT: "8080", VG_CAPTURE_SLOTS: "s01,s02,s03,s04,s05,s06,s07,s08,s09,s10" });
  });

  test("起動のたびに、設定の世代を置き、前の回のファイルを片付けてから画面を起動する", () => {
    const [sh, flags, script] = vg["command"] as readonly string[];
    assert.deepEqual([sh, flags], ["sh", "-ec"]);
    assert.deepEqual((script ?? "").trim().split("\n").map((l) => l.trim()), [
      "mkdir -p /data/config/sites /data/secrets",
      "node packages/capture/src/poc/cli.ts config migrate --sites /config/sites --users /config/mattermost-users.yaml --slots \"$$VG_CAPTURE_SLOTS\" --out /data/config/sites/local.json",
      "echo local > /data/config/sites/active",
      "node packages/web/local/reset-stale.ts",
      "exec node packages/web/local/main.ts",
    ]);
  });

  test("手元のイメージは、依存の定義と 3 つの src だけを写し、非 root で動く", () => {
    assert.deepEqual(copied("local/Dockerfile"), [
      "package.json pnpm-lock.yaml pnpm-workspace.yaml",
      "packages/shared/package.json", "packages/capture/package.json", "packages/web/package.json",
      "packages/shared/src", "packages/capture/src", "packages/web/src",
    ]);
    assert.equal(read("local/Dockerfile").match(/^USER .+$/gm)?.at(-1), "USER pwuser");
    // 依存を入れる段は本番と同じ Node で動かす。本番だけを上げると、手元だけ古い Node のままになる
    const node = (f: string) => read(f).match(/^FROM (node:\S+) AS deps$/m)?.[1];
    assert.ok(node("local/Dockerfile"));
    assert.equal(node("local/Dockerfile"), node("packages/capture/Dockerfile"));
  });

  test("固定サイトの設定は検証を通る", async () => {
    const check = await checkConfig(join(root, "local/config/sites"), join(root, "local/config/mattermost-users.yaml"));
    assert.ok(checkPassed(check) && check.sites.kind === "listed" && check.users.kind === "ok", JSON.stringify(check));
    assert.deepEqual(check.sites.files.map((f) => (f.kind === "ok" ? [f.site.id, Object.keys(f.site.environments).sort()] : f)), [["local", ["prod", "stg"]]]);
    assert.match(read("local/site/version.txt").trim(), /^[0-9a-f]{40}$/);
  });
});

describe("手元用のファイルは、本番のビルドに入らない", () => {
  test("本番の Dockerfile は、local/・packages/web/local・compose.yaml を写さない", () => {
    for (const f of ["packages/capture/Dockerfile", "packages/web/Dockerfile", "packages/stub/Dockerfile"]) {
      // JSON の書式（COPY ["a", "b"]）は、下の照合が読めないので使わせない
      assert.doesNotMatch(read(f), /^(?:COPY|ADD) \[/m, f);
      for (const src of copied(f).flatMap((line) => line.split(" "))) assert.doesNotMatch(src, /^(?:\.\/)?(?:local(?:\/|$)|compose|packages\/web\/local|packages\/web\/?$|packages\/?$|\.?\/?$)/, `${f}: ${src}`);
    }
  });

  // BASE_IMAGE を渡すと、Dockerfile のダイジェストで固定したベースを外せる
  test("デプロイのスクリプトは、手元用のファイルも、ベースの差し替えも使わない", () => {
    for (const f of ["deploy.sh", "build-base.sh", "push-image.sh"]) assert.doesNotMatch(read(`scripts/${f}`), /local\/|compose|BASE_IMAGE/, f);
  });

  // 手元の実行役の起動（shared/src/platform.ts）は、実行役のファイルが無い画面のイメージでは成り立たない
  test("画面の本番のイメージは、実行役（packages/capture/src）を持たない", () => {
    assert.ok(!copied("packages/web/Dockerfile").some((src) => src.includes("packages/capture/src")));
  });
});
