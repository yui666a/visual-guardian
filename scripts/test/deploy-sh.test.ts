import assert from "node:assert/strict";
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const SCRIPTS = join(import.meta.dirname, "..");
const STUBBED = ["git", "gcloud", "docker", "crane", "terraform", "pnpm", "uuidgen", "node"];
const TOKEN = "abcdef-0001";
const CAPTURE = `sha256:${"1".padStart(64, "0")}`;
const WEB = `sha256:${"2".padStart(64, "0")}`;

type Run = { status: number | null; stderr: string; stdout: string; log: string[]; root: string };

// withoutCrane は、bin に crane を置かず、PATH を bin と /usr/bin:/bin に絞る（開発者の端末に入った本物の crane を拾わないため）
type Options = { env?: Record<string, string>; input?: string; files?: Record<string, string>; withoutCrane?: boolean; withoutUsers?: boolean };
const run = (script: string, args: string[], { env = {}, input = "yes\nyes\n", files = {}, withoutCrane = false, withoutUsers = false }: Options = {}): Run => {
  const root = mkdtempSync(join(tmpdir(), "vg-deploy-"));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "infra"));
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "config"));
  if (!withoutUsers) writeFileSync(join(root, "config", "mattermost-users.yaml"), "users: {}\n");
  for (const name of new Set([script, "push-image.sh"])) copyFileSync(join(SCRIPTS, name), join(root, "scripts", name));
  writeFileSync(join(root, "infra", "terraform.tfvars"), 'project_id      = "vg-example-123456"\n');
  for (const [path, body] of Object.entries(files)) writeFileSync(join(root, path), body);
  for (const name of STUBBED.filter((n) => !(withoutCrane && n === "crane"))) symlinkSync(join(SCRIPTS, "test", "fixture", "stub.sh"), join(root, "bin", name));
  const log = join(root, "stub.log");
  writeFileSync(log, "");
  const path = withoutCrane ? `${join(root, "bin")}:/usr/bin:/bin` : `${join(root, "bin")}:${process.env.PATH}`;
  const res = spawnSync(join(root, "scripts", script), args, {
    input,
    encoding: "utf8",
    env: { PATH: path, HOME: root, STUB_LOG: log, ...env },
  });
  const lines = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => l.replaceAll(root, "<root>"));
  return { status: res.status, stderr: res.stderr, stdout: res.stdout, log: lines, root };
};

const deploy = (args: string[], env: Record<string, string> = {}, input?: string) => run("deploy.sh", args, { env, ...(input === undefined ? {} : { input }) });
const fsCalls = (r: Run) => r.log.filter((l) => l.startsWith("node ")).map((l) => l.split(" ").slice(3).join(" "));
/** 新しい順の、残す数より多い古い世代 */
const MANY = Array.from({ length: 21 }, (_, i) => `g${String(i).padStart(2, "0")}`);
const switched = (r: Run) => r.log.some((l) => l.startsWith("gcloud storage cp ") && l.endsWith("sites/active"));
const removedOf = (r: Run) => r.log.filter((l) => l.startsWith("gcloud storage rm ")).map((l) => l.split("/").at(-1)).sort();
const BEFORE_SLOTS = JSON.stringify({ sites: [{ id: "a" }, { id: "b" }], mattermostUsers: {} });
const has = (r: Run, prefix: string) => r.log.some((l) => l.startsWith(prefix));
const indexOf = (r: Run, prefix: string) => r.log.findIndex((l) => l.startsWith(prefix));

test("通常のデプロイは、ロック → 設定の作り直し → 確認 → ビルド → 設定の世代 → plan と apply → 疎通確認 → 切り替え → 古い世代の削除 → ロックの解放の順に行う", () => {
  const r = deploy([], { STUB_ACTIVE: "old", STUB_GENERATIONS: `${TOKEN} old ${MANY.join(" ")}` });
  assert.equal(r.status, 0, r.stderr);
  // show は apply の前、切り替えの前、古い世代の削除の前に、ロックがまだ自分のものかを確かめる
  assert.deepEqual(fsCalls(r), [`acquire ${TOKEN} dev@example.com`, "check", "active-slots", "show", "show", "show", `release ${TOKEN}`]);
  const order = [
    `node <root>/scripts/deploy-firestore.ts vg-example-123456 acquire ${TOKEN}`,
    "pnpm vg config rebuild --active /",
    "node <root>/scripts/deploy-firestore.ts vg-example-123456 check",
    "docker login -u oauth2accesstoken --password-stdin https://asia-northeast1-docker.pkg.dev",
    "docker build --platform linux/amd64 -f packages/capture/Dockerfile --build-arg BASE_REPO=asia-northeast1-docker.pkg.dev/vg-example-123456/vg",
    "docker push asia-northeast1-docker.pkg.dev/vg-example-123456/vg/vg-capture:",
    "docker build --platform linux/amd64 -f packages/web/Dockerfile",
    "docker push asia-northeast1-docker.pkg.dev/vg-example-123456/vg/vg-web:",
    "gcloud artifacts docker images describe asia-northeast1-docker.pkg.dev/vg-example-123456/vg/vg-capture:",
    "gcloud storage cp --if-generation-match=0 ",
    `terraform -chdir=infra plan -input=false -var capture_digest=${CAPTURE} -var web_digest=${WEB} -out=/`,
    "node <root>/scripts/deploy-firestore.ts vg-example-123456 show",
    "terraform -chdir=infra apply -input=false /",
    "gcloud run jobs execute vg-ops --region asia-northeast1 --args=--self-check --task-timeout=600s --wait",
    "gcloud storage cp --if-generation-match=7 ",
    "gcloud storage rm ",
    `node <root>/scripts/deploy-firestore.ts vg-example-123456 release ${TOKEN}`,
  ];
  const positions = order.map((p) => indexOf(r, p));
  assert.ok(positions.every((p) => p >= 0), JSON.stringify(order.filter((_, i) => positions[i]! < 0)));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  assert.ok(r.log.some((l) => l.startsWith("gcloud storage cp --if-generation-match=0 ") && l.endsWith(`gs://vg-example-123456-config/sites/${TOKEN}.json`)));
  assert.ok(has(r, "docker logout https://asia-northeast1-docker.pkg.dev"));
});

test("NODE_EXTRA_CA_CERTS があるときだけ、capture と web のビルドに CA を secret で渡す", () => {
  const withCa = deploy([], { STUB_GENERATIONS: TOKEN, NODE_EXTRA_CA_CERTS: "/etc/ca.pem" });
  assert.equal(withCa.status, 0, withCa.stderr);
  const builds = withCa.log.filter((l) => l.startsWith("docker build "));
  assert.equal(builds.length, 2);
  assert.ok(builds.every((l) => l.includes(" --secret id=ca,src=/etc/ca.pem ")));
  const without = deploy([], { STUB_GENERATIONS: TOKEN });
  assert.ok(without.log.filter((l) => l.startsWith("docker build ")).every((l) => !l.includes("--secret")));
});

test("古い世代の削除は、使っている世代を含めて新しい順に 20 個を残す", () => {
  const r = deploy([], { STUB_ACTIVE: "old", STUB_GENERATIONS: `${TOKEN} old ${MANY.join(" ")}` });
  assert.deepEqual(removedOf(r), ["g18.json", "g19.json", "g20.json"]);
  // 作成が古くても、使っている世代は消さない
  const activeIsOldest = deploy([], { STUB_ACTIVE: "old", STUB_GENERATIONS: `${MANY.join(" ")} ${TOKEN}` });
  assert.deepEqual(removedOf(activeIsOldest), ["g19.json", "g20.json"]);
  assert.deepEqual(removedOf(deploy([], { STUB_ACTIVE: "old", STUB_GENERATIONS: `${TOKEN} old` })), []);
});

test("切り替えは、作り直しの元を読んだときの sites/active の generation を条件にし、その後の変更を上書きしない", () => {
  const r = deploy([], { STUB_ACTIVE: "old", STUB_ACTIVE_GENERATIONS: "7 7 9", STUB_GENERATIONS: TOKEN });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.log.some((l) => l.startsWith("gcloud storage cp --if-generation-match=7 ") && l.endsWith("sites/active")));
});

test("作り直した設定が今の世代と同じなら、世代を置かず切り替えずに、apply と疎通確認だけを行う", () => {
  // キーの順だけが違う
  const r = deploy([], { STUB_ACTIVE: "old", STUB_CURRENT: '{"sites":[{"slot":"s01","id":"a"}],"sources":[],"retired":[],"mattermostUsers":{}}' }, "yes\n");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /設定は今の世代と同じ/);
  assert.ok(has(r, "terraform -chdir=infra apply") && has(r, "gcloud run jobs execute vg-ops"));
  assert.ok(!has(r, "gcloud storage cp "));
});

test("設定が変わらないデプロイでも、使っている世代は、作成が一番古くても消さない", () => {
  const r = deploy(["--config-only"], { STUB_ACTIVE: "old", STUB_CURRENT: '{"sources":[],"sites":[{"id":"a","slot":"s01"}],"mattermostUsers":{},"retired":[]}', STUB_GENERATIONS: `${MANY.join(" ")} old` }, "");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.log.filter((l) => l.startsWith("gcloud storage rm ")).map((l) => l.split("/").at(-1)).sort(), ["g19.json", "g20.json"]);
});

test("対応表が無ければ（このリポジトリの clone など）、どのモードでも、ロックを取る前に止める", () => {
  for (const args of [[], ["--config-only"], ["--config-only", "--migrate"], ["--infra-only"]]) {
    const r = run("deploy.sh", args, { withoutUsers: true });
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /config\/mattermost-users\.yaml がありません/);
    assert.deepEqual(fsCalls(r), []);
  }
  assert.equal(run("deploy.sh", ["--unlock"], { withoutUsers: true }).status, 0, "ロックの復旧は止めない");
});

test("移行の後に枠の撮影ジョブが 1 つも無ければ、作り方を出して止める", () => {
  const r = deploy(["--config-only"], { STUB_ACTIVE: "old", STUB_CAP_JOBS: "" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--infra-only/);
  assert.ok(!has(r, "pnpm "));
});

// ---- 枠への移行 ----

test("設定は、今の世代と手元の対応表から、今ある枠の一覧を渡して作り直し、--migrate のほかでは config/sites を渡さない", () => {
  const r = deploy(["--config-only"], { STUB_ACTIVE: "old", STUB_GENERATIONS: TOKEN });
  assert.equal(r.status, 0, r.stderr);
  const [line, ...rest] = r.log.filter((l) => l.startsWith("pnpm "));
  assert.deepEqual(rest, []);
  assert.match(line ?? "", /^pnpm vg config rebuild --active \S+ --slots s01,s02 --secrets \S+\/secrets --by dev@example\.com --out \S+$/);
});

test("作り直しのときに出た注意を、終わりにもう一度出す", () => {
  const out = "g.json に 1 サイトを書きました\n片付け済みにする枠: s03\n注意: 枠に残っています\n  vg-s02-stg-admin";
  const r = deploy([], { STUB_ACTIVE: "old", STUB_GENERATIONS: TOKEN, STUB_PNPM_OUT: out });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(out));
  assert.ok(r.stderr.endsWith("注意: 枠に残っています\n  vg-s02-stg-admin\n") || /注意: 枠に残っています\n {2}vg-s02-stg-admin\n/.test(r.stderr.slice(r.stderr.indexOf("切り替えました"))), r.stderr);
  const quiet = deploy(["--config-only"], { STUB_ACTIVE: "old", STUB_GENERATIONS: TOKEN, STUB_PNPM_OUT: "g.json に 1 サイトを書きました" });
  assert.deepEqual([quiet.status, /注意/.test(quiet.stderr)], [0, false]);
});

test("シークレットの一覧を読めなければ、設定を作り直さずに止め、ロックを外す", () => {
  for (const args of [[], ["--config-only"]]) {
    const r = deploy(args, { STUB_ACTIVE: "old", STUB_SECRETS_RC: "1" });
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /シークレットの一覧を読めません/);
    assert.ok(!has(r, "pnpm ") && !switched(r));
    assert.ok(fsCalls(r).includes(`release ${TOKEN}`));
  }
});

test("--restore は、前の世代の設定を渡して今の世代から作り直し、今の版を条件に切り替える", () => {
  const r = deploy(["--config-only", "--restore", "g01"], { STUB_ACTIVE: "old", STUB_GENERATIONS: TOKEN });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(has(r, "gcloud storage cat gs://vg-example-123456-config/sites/g01.json"));
  assert.ok(r.log.some((l) => /^pnpm vg config rebuild --active \S+current\.json --slots s01,s02 --sources-from \S+restore\.json --secrets \S+\/secrets --by dev@example\.com --out \S+$/.test(l)));
  assert.ok(switched(r));
});

test("--restore は、戻す先の世代が JSON でなければ、中身を出さず、設定を作り直さずに止める", () => {
  const r = deploy(["--config-only", "--restore", "broken"], { STUB_ACTIVE: "old", STUB_GENERATIONS: TOKEN });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /戻す先の世代 broken が JSON ではありません/);
  assert.doesNotMatch(r.stdout + r.stderr, /FAKE/);
  assert.ok(!has(r, "pnpm vg config rebuild") && !switched(r));
  assert.ok(fsCalls(r).includes(`release ${TOKEN}`));
});

test("世代の名前の形でない sites/active では、その値を出さず、パスにも使わずに止める", () => {
  for (const name of ["../x", "a b", "g*", "g1\nx", "g\u001b[31m"]) {
    for (const args of [["--config-only"], ["--infra-only"]]) {
      const r = deploy(args, { STUB_ACTIVE: name });
      assert.equal(r.status, 1, name);
      assert.match(r.stderr, /世代の名前の形ではありません/);
      assert.ok(!r.stderr.includes(name) && !r.log.some((l) => l.startsWith("gcloud storage cat ") && !l.endsWith("/sites/active")), name);
      assert.ok(fsCalls(r).includes(`release ${TOKEN}`), name);
    }
  }
});

test("古い世代の削除は、世代の名前の形でないオブジェクトを飛ばし、数にも入れない", () => {
  const r = deploy(["--config-only"], { STUB_ACTIVE: "old", STUB_GENERATIONS: `${TOKEN} old g* ${MANY.join(" ")}`, STUB_ODD_OBJECT: "g00.json x" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(removedOf(r), removedOf(deploy(["--config-only"], { STUB_ACTIVE: "old", STUB_GENERATIONS: `${TOKEN} old ${MANY.join(" ")}` })));
});

test("設定の差では、値とキーの見えない文字を、符号位置で出す", () => {
  const sites = JSON.stringify({ sources: [{ name: "会社\u202e\u009b", "odd\u2066": 1 }], sites: [], mattermostUsers: {}, retired: [] });
  const r = deploy(["--config-only"], { STUB_ACTIVE: "old", STUB_SITES: sites, STUB_GENERATIONS: TOKEN });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /会社<U\+202E><U\+009B>/);
  assert.match(r.stdout, /odd<U\+2066>/);
  assert.doesNotMatch(r.stdout, /[^\P{Cc}\n]|\p{Cf}/u);
});

test("今の世代の枠が枠の形でなければ、その値を出さずに、plan の後で止める", () => {
  const odd = "s01\u001b[31m";
  const r = deploy(["--infra-only"], { STUB_ACTIVE: "old", STUB_CURRENT: JSON.stringify({ sources: [], sites: [{ id: "a", slot: odd }], mattermostUsers: {} }) }, "yes\n");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /枠の形ではありません/);
  assert.ok(!r.stderr.includes(odd) && !has(r, "terraform -chdir=infra apply"));
});

test("--restore は、--config-only と世代の名前が要り、--migrate と一緒に使えない", () => {
  for (const args of [["--restore", "g01"], ["--config-only", "--restore"], ["--config-only", "--restore", "../x"], ["--config-only", "--restore", "--force"], ["--config-only", "--migrate", "--restore", "g01"], ["--infra-only", "--restore", "g01"]]) {
    const r = deploy(args);
    assert.equal(r.status, 64, args.join(" "));
    assert.equal(r.log.length, 0);
  }
});

test("移行の前（sources の無い世代）と、世代がまだ無い環境の通常のデプロイは、apply と疎通確認まで行い、世代を作らず切り替えずに、次の操作を出す", () => {
  for (const env of [{ STUB_ACTIVE: "old", STUB_CURRENT: BEFORE_SLOTS, STUB_CAP_JOBS: "vg-cap-a vg-cap-b" }, { STUB_CAP_JOBS: "" }] as Record<string, string>[]) {
    const r = deploy([], env, "yes\n");
    assert.equal(r.status, 0, r.stderr);
    assert.ok(has(r, "terraform -chdir=infra apply") && has(r, "gcloud run jobs execute vg-ops"));
    assert.ok(!has(r, "pnpm ") && !has(r, "gcloud storage cp ") && !has(r, "gcloud storage rm "));
    assert.match(r.stderr, /--config-only --migrate/);
    assert.match(r.stderr, /消えた設定を戻す/);
    assert.equal(/sites\/active がありません/.test(r.stderr), !env.STUB_ACTIVE, "sites/active が無いときだけ、無いと出す");
  }
});

test("--config-only --migrate は、移行の前か世代の無い環境で、YAML から作った世代を置いて切り替える", () => {
  for (const [env, generation] of [[{ STUB_ACTIVE: "old", STUB_CURRENT: BEFORE_SLOTS }, "7"], [{}, "0"]] as [Record<string, string>, string][]) {
    const r = deploy(["--config-only", "--migrate"], { ...env, STUB_GENERATIONS: TOKEN });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.log.some((l) => /^pnpm vg config migrate --slots s01,s02 --out \S+$/.test(l)));
    assert.ok(r.log.some((l) => l.startsWith(`gcloud storage cp --if-generation-match=${generation} `) && l.endsWith("sites/active")));
    assert.ok(!has(r, "terraform "));
  }
});

test("移行の後と、枠のデプロイの前の --migrate は、設定を作らずに止める", () => {
  const cases: [Record<string, string>, RegExp][] = [
    [{ STUB_ACTIVE: "old" }, /移行は済んでいます/],
    [{ STUB_ACTIVE: "old", STUB_CURRENT: BEFORE_SLOTS, STUB_CAP_JOBS: "vg-cap-a vg-cap-b" }, /枠の撮影ジョブ/],
    // apply が途中で止まり、枠の撮影ジョブだけができている
    [{ STUB_ACTIVE: "old", STUB_CURRENT: BEFORE_SLOTS, STUB_OPS_ENV: "VG_WEB_URL" }, /vg-ops がまだ枠の版ではありません/],
    [{ STUB_ACTIVE: "old", STUB_CURRENT: BEFORE_SLOTS, STUB_DESCRIBE_ERROR: "1" }, /vg-ops を読めません/],
  ];
  for (const [env, message] of cases) {
    const r = deploy(["--config-only", "--migrate"], env);
    assert.equal(r.status, 1);
    assert.match(r.stderr, message);
    assert.ok(!has(r, "pnpm ") && !has(r, "gcloud storage cp "));
    assert.ok(fsCalls(r).includes(`release ${TOKEN}`));
  }
});

test("sites/active が無いのに世代が残っていれば、--migrate は、確認の前に、消えた設定の戻し方を出す", () => {
  const left = deploy(["--config-only", "--migrate"], { STUB_GENERATIONS: "g1" }, "no\n");
  assert.equal(left.status, 1);
  assert.match(left.stderr, /世代が残っています.*消えた設定を戻す/);
  assert.ok(!has(left, "gcloud storage cp "));
  assert.doesNotMatch(deploy(["--config-only", "--migrate"], {}).stderr, /世代が残っています/);
  const unknown = deploy(["--config-only", "--migrate"], { STUB_LS_ERROR: "1" });
  assert.equal(unknown.status, 1, "残っているかを確かめられなければ続けない");
  assert.ok(!has(unknown, "gcloud storage cp "));
});

test("sites/active の書き込みが失敗しても、自分の世代に切り替わっていれば続け、そうでなければ止める", () => {
  const env = { STUB_ACTIVE: "old", STUB_GENERATIONS: TOKEN, STUB_CP_ACTIVE_RC: "1" };
  const done = deploy(["--config-only"], { ...env, STUB_ACTIVE_AFTER: TOKEN });
  assert.equal(done.status, 0, done.stderr);
  const lost = deploy(["--config-only"], env);
  assert.equal(lost.status, 1);
  assert.match(lost.stderr, /切り替えられませんでした/);
  const first = deploy(["--config-only", "--migrate"], { STUB_GENERATIONS: TOKEN, STUB_CP_ACTIVE_RC: "1" });
  assert.equal(first.status, 1);
  assert.match(first.stderr, /切り替えられませんでした/, "sites/active がまだ無ければ、切り替わっていない");
  const unknown = deploy(["--config-only"], { ...env, STUB_ACTIVE_AFTER: "unreadable" });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /切り替わったかを確かめられません/);
});

test("sites/active が指す世代を読めなければ、戻し方を出して、何も変えずに止める", () => {
  for (const args of [[], ["--config-only"], ["--infra-only"]]) {
    const r = deploy(args, { STUB_ACTIVE: "old", STUB_CURRENT: "missing" });
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /世代 old を読めません.*消えた設定を戻す/);
    assert.ok(!has(r, "terraform ") && !has(r, "docker build") && !has(r, "gcloud storage cp "));
  }
});

test("移行の前は、--infra-only と、--migrate の無い --config-only を止める", () => {
  for (const [args, message] of [[["--infra-only"], /--infra-only/], [["--config-only"], /--migrate/]] as [string[], RegExp][]) {
    const r = deploy(args, { STUB_ACTIVE: "old", STUB_CURRENT: BEFORE_SLOTS });
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, message);
    assert.ok(!has(r, "terraform ") && !has(r, "gcloud storage cp ") && !fsCalls(r).includes("wait-idle"));
  }
  assert.equal(deploy(["--infra-only"], {}, "yes\n").status, 0, "世代の無い新しい環境では流せる");
  assert.doesNotMatch(deploy(["--config-only"], { STUB_ACTIVE: "old", STUB_CURRENT: BEFORE_SLOTS }).stderr, /sites\/active が(消えて|ありません)/, "sites/active はある");
  assert.match(deploy(["--config-only"], {}).stderr, /sites\/active がありません/);
});

test("割り当て中の枠が無くなる plan は、確認を出さずに止める。移行の前は、サイトの数だけ枠が要る", () => {
  const cases: [string[], Record<string, string>, RegExp][] = [
    [["--infra-only"], { STUB_ACTIVE: "old", STUB_PLANNED_SLOTS: "s01" }, /s02/],
    [[], { STUB_ACTIVE: "old", STUB_PLANNED_SLOTS: "s01" }, /s02/],
    [[], { STUB_ACTIVE: "old", STUB_CURRENT: BEFORE_SLOTS, STUB_PLANNED_SLOTS: "s01" }, /s02/],
    [[], { STUB_ACTIVE: "old", STUB_CURRENT: JSON.stringify({ sites: Array.from({ length: 10 }, () => ({})), mattermostUsers: {} }), STUB_PLANNED_SLOTS: "s01 s02 s03 s04 s05 s06 s07 s08 s09" }, /: s10。/],
  ];
  for (const [args, env, slot] of cases) {
    const r = deploy(args, env);
    assert.equal(r.status, 1, JSON.stringify(env));
    assert.match(r.stderr, slot);
    assert.match(r.stderr, /capture_slots/);
    assert.ok(!has(r, "terraform -chdir=infra apply"));
    assert.ok(fsCalls(r).includes(`release ${TOKEN}`));
  }
});

test("動いている run が使う枠が無くなる plan は、--force でも止める", () => {
  const only = JSON.stringify({ sources: [], sites: [{ id: "a", slot: "s01" }], mattermostUsers: {}, retired: [] });
  for (const args of [["--force"], ["--infra-only"]]) {
    const r = deploy(args, { STUB_ACTIVE: "old", STUB_CURRENT: only, STUB_PLANNED_SLOTS: "s01", STUB_RUN_SLOTS: "s02" });
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /動いている run .*s02/);
    assert.ok(!has(r, "terraform -chdir=infra apply"));
  }
  assert.equal(deploy(["--infra-only"], { STUB_ACTIVE: "old", STUB_CURRENT: only, STUB_PLANNED_SLOTS: "s01", STUB_RUN_SLOTS: "s01" }, "yes\n").status, 0);
  const unreadable = deploy(["--infra-only"], { STUB_ACTIVE: "old", STUB_FS_ACTIVE_SLOTS: "1" });
  assert.equal(unreadable.status, 1);
  assert.ok(!has(unreadable, "terraform -chdir=infra apply"));
});

test("plan を確かめている間に設定が変わっていれば、apply せずに止める", () => {
  const r = deploy(["--infra-only"], { STUB_ACTIVE: "old", STUB_ACTIVE_GENERATIONS: "7 8" }, "yes\n");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /設定が変わりました/);
  assert.ok(!has(r, "terraform -chdir=infra apply"));
  const full = deploy([], { STUB_ACTIVE: "old", STUB_ACTIVE_GENERATIONS: "7 8" });
  assert.equal(full.status, 1);
  assert.ok(full.log.some((l) => l.startsWith("gcloud storage rm ") && l.endsWith(`/sites/${TOKEN}.json`)), "使わない世代を残さない");
});

test("作業ツリーが main の最新と一致しないか、未コミットのファイルがあれば、ロックを取らずに止める", () => {
  for (const env of [{ STUB_HEAD: "deadbeef" }, { STUB_DIRTY: "?? infra/backend_override.tf\n" }] as Record<string, string>[]) {
    const r = deploy([], env);
    assert.equal(r.status, 1);
    assert.deepEqual(fsCalls(r), []);
  }
  // 端末の status.showUntrackedFiles=no で未追跡のファイルが隠れないよう、設定によらない引数で呼ぶ
  assert.ok(deploy([], { STUB_DIRTY: "?? x\n" }).log.includes("git status --porcelain --untracked-files=all"));
});

test("Terraform だけが読む tfvars があれば、ロックを取らずに止める", () => {
  for (const file of ["x.auto.tfvars", "x.auto.tfvars.json", "terraform.tfvars.json"]) {
    const r = run("deploy.sh", [], { files: { [`infra/${file}`]: "" } });
    assert.equal(r.status, 1, file);
    assert.ok(r.stderr.includes(file), file);
    assert.deepEqual(fsCalls(r), []);
  }
});

test("tfvars が無いか、project_id が読めなければ、理由を出して止める", () => {
  const bad = run("deploy.sh", [], { files: { "infra/terraform.tfvars": 'project_id = "Bad_Project"\n' } });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /project_id を読めません/);
  const r = run("deploy.sh", [], { files: { "infra/terraform.tfvars": "" } });
  rmSync(join(r.root, "infra", "terraform.tfvars"));
  const missing = spawnSync(join(r.root, "scripts", "deploy.sh"), [], { encoding: "utf8", env: { PATH: `${join(r.root, "bin")}:${process.env.PATH}`, HOME: r.root, STUB_LOG: join(r.root, "stub.log") } });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /terraform\.tfvars がありません/);
});

test("Terraform だけが読む環境変数がシェルに残っていれば、ロックを取らずに止める", () => {
  for (const name of ["TF_VAR_iap_enabled", "TF_CLI_ARGS_plan", "TF_WORKSPACE", "TF_DATA_DIR", "TF_CLI_CONFIG_FILE"]) {
    const r = deploy([], { [name]: "x" });
    assert.equal(r.status, 1, name);
    assert.ok(r.stderr.includes(name), name);
    assert.deepEqual(fsCalls(r), [], name);
  }
});

test("Terraform の override ファイルがあれば、git が無視していてもロックを取らずに止める", () => {
  const r = run("deploy.sh", [], { files: { "infra/backend_override.tf": "" } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /backend_override\.tf/);
  assert.deepEqual(fsCalls(r), []);
});

test("git で追跡していない設定の YAML があれば、どのモードでも設定を組み立てる前・ロックを取る前に、ファイルと複製の節を出して止める", () => {
  for (const mode of [[], ["--config-only"], ["--infra-only"]]) {
    for (const file of ["config/sites/a.yaml", "config/sites/sub/b.yml"]) {
      const r = deploy(mode, { STUB_UNTRACKED: `config/trial-log.md\n${file}\n` });
      assert.equal(r.status, 1, `${mode} ${file}`);
      assert.ok(r.stderr.includes(file), r.stderr);
      assert.ok(!r.stderr.includes("trial-log.md"), r.stderr);
      assert.match(r.stderr, /運用する組織の複製/);
      assert.equal(indexOf(r, "pnpm "), -1);
      assert.deepEqual(fsCalls(r), []);
    }
    const listed = deploy(mode, {});
    const ls = listed.log.findIndex((l) => l.startsWith("git ") && l.includes(" ls-files "));
    assert.ok(ls >= 0 && ls < indexOf(listed, "node "), `${mode}`);
  }
});

test("追跡していないのが YAML 以外だけなら止めず、git ls-files が失敗したら止める", () => {
  const other = deploy([], { STUB_UNTRACKED: "config/trial-log.md\nconfig/sites/.DS_Store\n", STUB_ACTIVE: "old" });
  assert.equal(other.status, 0, other.stderr);
  for (const env of [{ STUB_LS_FILES_FAIL: "1" }, { STUB_LS_FILES_V_FAIL: "1" }] as Record<string, string>[]) {
    const failed = deploy([], env);
    assert.notEqual(failed.status, 0, JSON.stringify(env));
    assert.equal(indexOf(failed, "pnpm "), -1);
    assert.deepEqual(fsCalls(failed), []);
  }
});

test("追跡していない設定で止まったときに案内する runbook の節がある", () => {
  const deploy = readFileSync(join(SCRIPTS, "deploy.sh"), "utf8");
  const runbook = readFileSync(join(SCRIPTS, "..", "docs", "runbook.md"), "utf8");
  const headings = new Set([...runbook.replace(/^```[\s\S]*?^```$/gm, "").matchAll(/^#+ (.+)$/gm)].map((m) => m[1]));
  for (const [, name] of deploy.matchAll(/docs\/runbook\.md の「([^」]+)」/g)) assert.ok(headings.has(name), name);
  assert.match(deploy, /docs\/runbook\.md の「運用する組織の複製」/);
});

test("skip-worktree か assume-unchanged の付いたファイルがあれば、設定を組み立てる前・ロックを取る前に、ファイルを出して止める", () => {
  for (const mode of [[], ["--config-only"], ["--infra-only"]]) {
    for (const flagged of ["S config/sites/a.yaml\n", "h config/sites/a.yaml\n", "s config/sites/a.yaml\n"]) {
      const r = deploy(mode, { STUB_FLAGGED: `H config/sites/example.yaml\n${flagged}` });
      assert.equal(r.status, 1, `${mode} ${flagged}`);
      assert.ok(r.stderr.includes("config/sites/a.yaml"), r.stderr);
      assert.ok(!r.stderr.includes("example.yaml"), r.stderr);
      assert.equal(indexOf(r, "pnpm "), -1);
      assert.deepEqual(fsCalls(r), []);
    }
  }
});

test("git の場所を変える環境変数がシェルに残っていれば、git を呼ぶ前に止める", () => {
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"]) {
    const r = deploy([], { [name]: "/tmp/x" });
    assert.equal(r.status, 1, name);
    assert.ok(r.stderr.includes(name), r.stderr);
    assert.ok(!r.log.some((l) => l.startsWith("git ")), name);
  }
});

test("追跡していない設定の確認は、本物の git で、追跡していない YAML（無視されたもの・否定のパターンで無視から外れたもの・サブディレクトリ・非 ASCII・引用符を含む名前）だけを拾い、追跡しているものと YAML 以外を拾わない。印の確認は、設定に限らず skip-worktree と assume-unchanged の付いたファイルだけを拾う", () => {
  const line = readFileSync(join(SCRIPTS, "deploy.sh"), "utf8")
    .split("\n")
    .find((l) => l.startsWith("untracked=$("));
  assert.ok(line);
  const repo = mkdtempSync(join(tmpdir(), "vg-ignored-"));
  const home = mkdtempSync(join(tmpdir(), "vg-ignored-home-"));
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
  };
  git("init", "-q");
  copyFileSync(join(SCRIPTS, "..", ".gitignore"), join(repo, ".gitignore"));
  mkdirSync(join(repo, "config", "sites", "sub"), { recursive: true });
  const picked = ["config/sites/a.yaml", "config/sites/sub/b.yml", "config/mattermost-users.yaml", "config/sites/あ.yaml", 'config/sites/a"b.yaml', "config/sites/d.yaml"];
  // 否定のパターンで無視から外れた未追跡の YAML（深い階層の .gitignore はルートの config/sites/* より優先される）
  writeFileSync(join(repo, "config", "sites", ".gitignore"), "!d.yaml\n");
  for (const f of [...picked, "config/sites/.DS_Store", "config/trial-log.md", "config/sites/example.yaml", "config/sites/c.yaml"]) writeFileSync(join(repo, f), "");
  git("add", "config/sites/example.yaml");
  assert.equal(spawnSync("git", ["check-ignore", "-q", "config/sites/d.yaml"], { cwd: repo, env }).status, 1, "d.yaml は無視から外れている");
  assert.equal(spawnSync("git", ["check-ignore", "-q", "config/sites/a.yaml"], { cwd: repo, env }).status, 0, "a.yaml は無視されている");
  git("add", "-f", "config/sites/c.yaml");
  mkdirSync(join(repo, "infra"));
  writeFileSync(join(repo, "infra", "main.tf"), "");
  git("add", "infra/main.tf");
  const flagLine = readFileSync(join(SCRIPTS, "deploy.sh"), "utf8")
    .split("\n")
    .find((l) => l.startsWith("flagged=$("));
  assert.ok(flagLine);
  const flagged = () => spawnSync("bash", ["-c", `set -euo pipefail\n${flagLine}\nprintf '%s' "$flagged"`], { cwd: repo, encoding: "utf8", env }).stdout;
  assert.equal(flagged(), "");
  git("update-index", "--skip-worktree", "config/sites/c.yaml");
  git("update-index", "--assume-unchanged", "config/sites/example.yaml");
  git("update-index", "--skip-worktree", "infra/main.tf");
  assert.deepEqual(flagged().split("\n").sort(), ["S config/sites/c.yaml", "S infra/main.tf", "h config/sites/example.yaml"]);
  git("update-index", "--no-skip-worktree", "--no-assume-unchanged", "config/sites/c.yaml", "config/sites/example.yaml", "infra/main.tf");
  for (const extra of [{}, { GIT_GLOB_PATHSPECS: "1" }, { GIT_LITERAL_PATHSPECS: "1" }] as Record<string, string>[]) {
    const r: SpawnSyncReturns<string> = spawnSync("bash", ["-c", `set -euo pipefail\n${line}\nprintf '%s' "$untracked"`], { cwd: repo, encoding: "utf8", env: { ...env, ...extra } });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.split("\n").sort(), [...picked].sort(), JSON.stringify(extra));
  }
});

test("設定に誤りがあれば（作り直しの失敗）、ビルドの前に、ロックを外して止める", () => {
  const r = deploy([], { STUB_ACTIVE: "old", STUB_PNPM_RC: "1" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /設定を作り直せませんでした.*--infra-only/);
  assert.deepEqual(fsCalls(r), [`acquire ${TOKEN} dev@example.com`, `release ${TOKEN}`]);
  assert.ok(!has(r, "docker build"));
});

test("別のデプロイがロックを持っていれば止め、相手のロックには触れない", () => {
  const r = deploy([], { STUB_FS_ACQUIRE: "2" });
  assert.equal(r.status, 1);
  // release は token が一致するときだけ消すので、呼んでも相手のロックは消えない
  assert.deepEqual(fsCalls(r), [`acquire ${TOKEN} dev@example.com`, `release ${TOKEN}`]);
  assert.ok(!has(r, "docker build"));
});

test("acquire が通信のエラーで終わっても、release を呼ぶ", () => {
  const r = deploy([], { STUB_FS_ACQUIRE: "1" });
  assert.equal(r.status, 1);
  assert.deepEqual(fsCalls(r), [`acquire ${TOKEN} dev@example.com`, `release ${TOKEN}`]);
});

test("実行中の run か組にできる「前」があれば止めてロックを外し、--force なら続ける", () => {
  const stopped = deploy([], { STUB_FS_CHECK: "4" });
  assert.equal(stopped.status, 1);
  assert.match(stopped.stderr, /--force/);
  assert.deepEqual(fsCalls(stopped), [`acquire ${TOKEN} dev@example.com`, "check", `release ${TOKEN}`]);
  assert.ok(!has(stopped, "docker build"));

  const forced = deploy(["--force"], { STUB_FS_CHECK: "4", STUB_GENERATIONS: TOKEN });
  assert.equal(forced.status, 0, forced.stderr);
  assert.ok(has(forced, "terraform -chdir=infra apply"));
});

test("check が確かめられなかった（1）ときは、--force でも止める", () => {
  const r = deploy(["--force"], { STUB_FS_CHECK: "1" });
  assert.equal(r.status, 1);
  assert.ok(!has(r, "docker build"));
  assert.ok(fsCalls(r).includes(`release ${TOKEN}`));
});

test("apply が失敗したら、sites/active を書かずにロックを外して止める", () => {
  const r = deploy([], { STUB_APPLY_RC: "1", STUB_ACTIVE: "old" });
  assert.equal(r.status, 1);
  assert.ok(!r.log.some((l) => l.startsWith("gcloud storage cp ") && l.endsWith("sites/active")));
  assert.ok(fsCalls(r).includes(`release ${TOKEN}`));
});

test("疎通確認が失敗したら、sites/active を書かずにロックを外して止める", () => {
  const failures = [{ STUB_WEB_READY: "False" }, { STUB_WEB_CREATED: "r3" }, { STUB_WEB_PERCENT: "50" }, { STUB_SELF_CHECK_RC: "1" }] as Record<string, string>[];
  for (const env of failures) {
    const r = deploy([], { ...env, STUB_ACTIVE: "old" });
    assert.equal(r.status, 1, JSON.stringify(env));
    assert.ok(!r.log.some((l) => l.startsWith("gcloud storage cp ") && l.endsWith("sites/active")), JSON.stringify(env));
    assert.ok(fsCalls(r).includes(`release ${TOKEN}`), JSON.stringify(env));
  }
});

test("plan の確認に yes 以外を答えると、apply せずにロックを外して止める", () => {
  const r = deploy([], { STUB_ACTIVE: "old" }, "yes\nno\n");
  assert.equal(r.status, 1);
  assert.ok(has(r, "terraform -chdir=infra plan"));
  assert.ok(!has(r, "terraform -chdir=infra apply"));
  assert.ok(fsCalls(r).includes(`release ${TOKEN}`));
});

test("途中でロックが外されていれば、apply せずに止め、理由を分けて出す", () => {
  const cases: [Record<string, string>, RegExp][] = [
    [{ STUB_LOCK_TOKEN: "someone-else" }, /別の人が取り直しています/],
    [{ STUB_FS_SHOW: "3" }, /ロックが外されています/],
    [{ STUB_FS_SHOW: "1" }, /確かめられませんでした/],
  ];
  for (const [env, message] of cases) {
    const r = deploy([], { STUB_ACTIVE: "old", ...env });
    assert.equal(r.status, 1, JSON.stringify(env));
    assert.match(r.stderr, message);
    assert.ok(!has(r, "terraform -chdir=infra apply"), JSON.stringify(env));
  }
});

test("apply の後・切り替えの前にロックが外されていれば、sites/active を書かずにロックの解放を試みて止める", () => {
  const r = deploy([], { STUB_ACTIVE: "old", STUB_GENERATIONS: `old ${TOKEN} stale`, STUB_LOCK_LOST_AT: "2" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /別の人が取り直しています/);
  assert.ok(has(r, "terraform -chdir=infra apply"));
  assert.ok(!r.log.some((l) => l.startsWith("gcloud storage cp ") && l.endsWith("sites/active")));
  assert.ok(fsCalls(r).includes(`release ${TOKEN}`));
});

test("切り替えの後にロックが外されていれば、切り替えは済んでいると出し、古い世代の削除だけを飛ばして 0 で終える", () => {
  const r = deploy([], { STUB_ACTIVE: "old", STUB_GENERATIONS: `old ${TOKEN} stale`, STUB_LOCK_LOST_AT: "3" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /切り替えは済んでいます/);
  assert.ok(r.log.some((l) => l.startsWith("gcloud storage cp ") && l.endsWith("sites/active")));
  assert.ok(!has(r, "gcloud storage rm "));
});

test("sites/active の切り替え（CAS）が失敗したら、古い世代を消さずにロックを外して止める", () => {
  const r = deploy([], { STUB_ACTIVE: "old", STUB_GENERATIONS: `old ${TOKEN} stale`, STUB_CP_ACTIVE_RC: "1" });
  assert.equal(r.status, 1);
  assert.ok(!has(r, "gcloud storage rm "));
  assert.ok(fsCalls(r).includes(`release ${TOKEN}`));
});

test("sites/active を 404 以外の理由で読めなければ、設定を置かずに止める", () => {
  const r = deploy(["--config-only"], { STUB_ACTIVE_ERROR: "1" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /403/);
  assert.ok(!has(r, "gcloud storage cp "));
});

test("--config-only は、組にできる「前」があれば止まり、--force なら続ける", () => {
  const stopped = deploy(["--config-only"], { STUB_ACTIVE: "old", STUB_FS_CHECK: "4" });
  assert.equal(stopped.status, 1);
  assert.ok(!has(stopped, "gcloud storage cp "));
  const forced = deploy(["--config-only", "--force"], { STUB_ACTIVE: "old", STUB_FS_CHECK: "4", STUB_GENERATIONS: `old ${TOKEN}` });
  assert.equal(forced.status, 0, forced.stderr);
  assert.ok(forced.log.some((l) => l.startsWith("gcloud storage cp ") && l.endsWith("sites/active")));
});

test("古い世代を消せなくても、切り替えは済んでいるので警告を出して 0 で終える", () => {
  // 残す世代を最後に並べ、途中の削除の失敗も拾うことを確かめる
  const r = deploy([], { STUB_ACTIVE: "old", STUB_GENERATIONS: `${TOKEN} old ${MANY.join(" ")}`, STUB_RM_RC: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /古い設定の世代を消せませんでした/);
});

test("docker login の後にビルドが失敗しても、docker logout とロックの解放を行う", () => {
  const r = deploy([], { STUB_DOCKER_BUILD_RC: "1" });
  assert.equal(r.status, 1);
  assert.ok(has(r, "docker logout https://asia-northeast1-docker.pkg.dev"));
  assert.ok(fsCalls(r).includes(`release ${TOKEN}`));
});

test("release が失敗したら、--unlock を案内して 0 以外で終わる", () => {
  const r = deploy([], { STUB_FS_RELEASE: "1", STUB_GENERATIONS: TOKEN });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--unlock/);
});

test("設定の差の確認に yes 以外を答えると、設定を置かずにロックを外して止める", () => {
  const r = deploy(["--config-only"], { STUB_ACTIVE: "old" }, "no\n");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /-.*"gone"/);
  assert.ok(!has(r, "gcloud storage cp "));
  assert.ok(fsCalls(r).includes(`release ${TOKEN}`));
});

test("--config-only の疎通確認の失敗は、イメージを変えていないと出す", () => {
  const r = deploy(["--config-only"], { STUB_ACTIVE: "old", STUB_SELF_CHECK_RC: "1" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--config-only はイメージを変えていません/);
  const full = deploy([], { STUB_ACTIVE: "old", STUB_SELF_CHECK_RC: "1" });
  assert.match(full.stderr, /apply は済んでいて/);
});

test("--config-only は、イメージと Terraform に触れず、設定の世代と vg-ops の疎通確認と切り替えだけを行う", () => {
  const r = deploy(["--config-only"], { STUB_ACTIVE: "old", STUB_GENERATIONS: `old ${TOKEN}` });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!has(r, "docker ") && !has(r, "terraform ") && !has(r, "gcloud run services describe"));
  assert.ok(fsCalls(r).includes("check"));
  assert.ok(has(r, "gcloud run jobs execute vg-ops"));
  assert.ok(r.log.some((l) => l.startsWith("gcloud storage cp --if-generation-match=7 ") && l.endsWith("sites/active")));
});

test("--infra-only は、実行中の run を待ち、今のイメージのダイジェストで apply するだけで、設定とイメージに触れない", () => {
  const r = deploy(["--infra-only"], { STUB_ACTIVE: "old" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fsCalls(r), [`acquire ${TOKEN} dev@example.com`, "wait-idle", "active-slots", "show", `release ${TOKEN}`]);
  assert.ok(!has(r, "docker ") && !has(r, "gcloud storage cp ") && !has(r, "gcloud run jobs execute"));
  assert.ok(has(r, `terraform -chdir=infra plan -input=false -var capture_digest=sha256:${"3".padStart(64, "0")} -var web_digest=sha256:${"4".padStart(64, "0")}`));
  assert.ok(!has(r, "pnpm "));
});

test("--infra-only は、実行中の run が終わらない（5）か確かめられない（1）なら、ロックを外して止める", () => {
  for (const rc of ["5", "1"]) {
    const r = deploy(["--infra-only"], { STUB_FS_WAIT_IDLE: rc });
    assert.equal(r.status, 1, rc);
    assert.ok(!has(r, "terraform "), rc);
    assert.ok(fsCalls(r).includes(`release ${TOKEN}`), rc);
  }
});

/** terraform show -json の resource_changes の 1 件 */
const change = (address: string, ...actions: string[]) => ({ address, change: { actions } });
const LOGIN_CHANGES = [
  change("google_cloud_run_v2_service.web", "update"),
  change('google_secret_manager_secret_iam_member.web_login["mattermost-login-client-secret"]', "create"),
  change('google_secret_manager_secret_iam_member.web_login["web-session-key"]', "delete"),
  change('google_monitoring_alert_policy.log_match["web_login_failed"]', "create"),
  change("google_logging_project_sink.audit", "update"),
  change("google_logging_project_exclusion.login_callback[0]", "create", "delete"),
  change("google_iap_web_cloud_run_service_iam_policy.web", "update"),
  change("google_cloud_run_v2_service_iam_member.web_invoker_iap", "create"),
];
const loginOnly = (changes: unknown, env: Record<string, string> = {}, input?: string) => deploy(["--infra-only", "--login-only"], { STUB_ACTIVE: "old", STUB_CHANGES: JSON.stringify(changes), ...env }, input);

test("--infra-only --login-only は、ロックを取り、実行中の run を待たず、差がログインのものだけなら今のイメージのまま apply する", () => {
  const r = loginOnly([...LOGIN_CHANGES, change('google_cloud_run_v2_job.jobs["vg-ops"]', "no-op"), change("data.google_iam_policy.web_iap", "read")], { STUB_FS_WAIT_IDLE: "5" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fsCalls(r), [`acquire ${TOKEN} dev@example.com`, "active-slots", "show", `release ${TOKEN}`]);
  assert.ok(has(r, `terraform -chdir=infra plan -input=false -var capture_digest=sha256:${"3".padStart(64, "0")} -var web_digest=sha256:${"4".padStart(64, "0")}`));
  assert.ok(has(r, "terraform -chdir=infra apply "));
});

test("--login-only は、ログイン以外の差が 1 つでもあれば、それを並べ、確認も apply もせずに、ロックを外して止める", () => {
  for (const other of ['google_cloud_run_v2_job.jobs["vg-cap-s01"]', "google_workflows_workflow.vg_run", 'google_monitoring_alert_policy.log_match["run_failed"]', 'google_secret_manager_secret_iam_member.web_login["other"]', "google_cloud_run_v2_service.web2"]) {
    // 住所ごとに別の操作にするのは、消す・作り直す差を見落とす壊れ方も捕まえるため
    const actions = { "google_workflows_workflow.vg_run": ["delete"], 'google_cloud_run_v2_job.jobs["vg-cap-s01"]': ["delete", "create"], "google_cloud_run_v2_service.web2": ["create"] }[other] ?? ["update"];
    const r = loginOnly([...LOGIN_CHANGES, change(other, ...actions)]);
    assert.equal(r.status, 1, other);
    assert.ok(r.stderr.includes(other), r.stderr);
    assert.ok(!r.stderr.includes("google_logging_project_sink.audit"), "ログインの差は並べない");
    assert.match(r.stderr, /--login-only を外して/);
    assert.ok(!has(r, "terraform -chdir=infra apply "), other);
    assert.ok(fsCalls(r).includes(`release ${TOKEN}`), other);
  }
});

test("--login-only は、plan の差を読めなければ apply しない。yes と答えなければ、差を見るだけで止まる", () => {
  const unreadable = loginOnly(null);
  assert.notEqual(unreadable.status, 0);
  assert.ok(!has(unreadable, "terraform -chdir=infra apply "));
  const look = loginOnly([], {}, "no\n");
  assert.equal(look.status, 1);
  assert.match(look.stderr, /apply せずに止めました/);
  assert.ok(!has(look, "terraform -chdir=infra apply "));
  assert.ok(fsCalls(look).includes(`release ${TOKEN}`));
});

test("ふだんの --infra-only は、ログイン以外の差があっても止めない", () => {
  const r = deploy(["--infra-only"], { STUB_ACTIVE: "old", STUB_CHANGES: JSON.stringify([change("google_workflows_workflow.vg_run", "update")]) });
  assert.equal(r.status, 0, r.stderr);
});

test("--login-only で許す差は、infra/ にあるリソースの、count と for_each に合う住所だけ", () => {
  const infra = join(SCRIPTS, "..", "infra");
  const tf = readdirSync(infra).filter((f) => f.endsWith(".tf")).map((f) => readFileSync(join(infra, f), "utf8")).join("\n");
  const list = /^login_addresses='(\[[^']*\])'$/m.exec(readFileSync(join(SCRIPTS, "deploy.sh"), "utf8"))?.[1];
  assert.ok(list, "許す差の一覧が無い");
  const allowed: string[] = JSON.parse(list);
  assert.deepEqual([...allowed].sort(), LOGIN_CHANGES.map((c) => c.address).sort());
  for (const address of allowed) {
    const [, type, name, key] = /^([a-z0-9_]+)\.([a-z0-9_]+)(\[.+\])?$/.exec(address) ?? assert.fail(address);
    const start = tf.indexOf(`resource "${type}" "${name}" {`);
    assert.ok(start >= 0, address);
    const body = tf.slice(start, tf.indexOf("\n}", start));
    const kind = /^ {2}for_each\s*=/m.test(body) ? "for_each" : /^ {2}count\s*=/m.test(body) ? "count" : "single";
    assert.equal(key === undefined ? "single" : key === "[0]" ? "count" : "for_each", kind, address);
  }
});

test("--force は --infra-only・--unlock と、--migrate は --config-only のほかと一緒に使えず、モードも 1 つだけ", () => {
  for (const args of [["--infra-only", "--force"], ["--unlock", "--force"], ["--migrate"], ["--infra-only", "--migrate"], ["--config-only", "--infra-only"], ["--nope"], ["--login-only"], ["--config-only", "--login-only"], ["--unlock", "--login-only"], ["--infra-only", "--login-only", "--force"]]) {
    const r = deploy(args);
    assert.equal(r.status, 64, args.join(" "));
    assert.equal(r.log.length, 0);
  }
});

test("--unlock は、ロックを出して yes を待ち、読んだ updateTime を前提条件にして消す", () => {
  const r = deploy(["--unlock"], {}, "yes\n");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /other@example\.com/);
  assert.deepEqual(fsCalls(r), ["show", "delete-if 2026-12-06T10:00:01.123Z"]);
  assert.ok(!has(r, "git "));
});

test("--unlock は、yes 以外なら消さず、ロックが無ければ何もせずに終わり、読んだ後に変わっていれば止める", () => {
  const no = deploy(["--unlock"], {}, "no\n");
  assert.equal(no.status, 1);
  assert.deepEqual(fsCalls(no), ["show"]);

  const absent = deploy(["--unlock"], { STUB_FS_SHOW: "3" });
  assert.equal(absent.status, 0);
  assert.deepEqual(fsCalls(absent), ["show"]);

  const changed = deploy(["--unlock"], { STUB_FS_DELETE_IF: "6" }, "yes\n");
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /変わった/);
});

test("Terraform の init・plan・apply には、借りる前の本人の token を渡し、シェルに残った GOOGLE_OAUTH_ACCESS_TOKEN は使わない", () => {
  // スタブの terraform は、GOOGLE_OAUTH_ACCESS_TOKEN が本人の token（user-token）でなければ失敗する
  for (const mode of [[], ["--infra-only"]]) {
    const r = deploy(mode, { GOOGLE_OAUTH_ACCESS_TOKEN: "stale-token", STUB_ACTIVE: "old", STUB_GENERATIONS: TOKEN });
    assert.equal(r.status, 0, `${mode} ${r.stderr}`);
    for (const sub of ["init", "plan", "apply"]) assert.ok(has(r, `terraform -chdir=infra ${sub} `), `${mode} ${sub}`);
    // token は引数に載せない
    assert.ok(!r.log.some((l) => l.includes("user-token")), `${mode}`);
  }
});

test("plan の後の確認を挟むので、apply の直前に本人の token を取り直す", () => {
  const r = deploy([], { STUB_GENERATIONS: TOKEN });
  assert.equal(r.status, 0, r.stderr);
  const plan = indexOf(r, "terraform -chdir=infra plan ");
  const apply = indexOf(r, "terraform -chdir=infra apply ");
  const between = r.log.slice(plan + 1, apply);
  assert.ok(between.includes("gcloud auth print-access-token"), JSON.stringify(between));
});

test("本人の token を取れない（失敗・空）なら、terraform を呼ばずに止めてロックを外す", () => {
  for (const env of [{ STUB_USER_TOKEN_RC: "1" }, { STUB_USER_TOKEN: "" }] as Record<string, string>[]) {
    const r = deploy([], env);
    assert.equal(r.status, 1, JSON.stringify(env));
    assert.match(r.stderr, /token を取れません/);
    assert.ok(!has(r, "terraform "), JSON.stringify(env));
    assert.ok(fsCalls(r).includes(`release ${TOKEN}`), JSON.stringify(env));
  }
});

test("gcloud が gcloud auth login のアカウントと別の token を使う設定か、backend だけが借りる SA があれば、ロックを取らずに止める", () => {
  const cases: [Record<string, string>, string][] = [
    [{ CLOUDSDK_AUTH_ACCESS_TOKEN_FILE: "/tmp/t" }, "CLOUDSDK_AUTH_ACCESS_TOKEN_FILE"],
    [{ CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: "/tmp/c.json" }, "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE"],
    [{ STUB_GCLOUD_AUTH_IMPERSONATE_SERVICE_ACCOUNT: "x@example.iam.gserviceaccount.com" }, "auth/impersonate_service_account"],
    [{ STUB_GCLOUD_AUTH_ACCESS_TOKEN_FILE: "/tmp/t" }, "auth/access_token_file"],
    [{ STUB_GCLOUD_AUTH_CREDENTIAL_FILE_OVERRIDE: "/tmp/c.json" }, "auth/credential_file_override"],
    [{ GOOGLE_BACKEND_IMPERSONATE_SERVICE_ACCOUNT: "x@example.iam.gserviceaccount.com" }, "GOOGLE_BACKEND_IMPERSONATE_SERVICE_ACCOUNT"],
  ];
  for (const mode of [[], ["--config-only"], ["--infra-only"]]) {
    for (const [env, name] of cases) {
      const r = deploy(mode, env);
      assert.equal(r.status, 1, `${mode} ${name}`);
      assert.ok(r.stderr.includes(name), r.stderr);
      assert.deepEqual(fsCalls(r), [], `${mode} ${name}`);
    }
  }
  // 設定を読めなければ、確かめられないので止める
  const unreadable = deploy([], { STUB_GCLOUD_CONFIG_GET_RC: "1" });
  assert.equal(unreadable.status, 1);
  assert.match(unreadable.stderr, /gcloud の設定 auth\/impersonate_service_account を読めません/);
  assert.deepEqual(fsCalls(unreadable), []);
  // --unlock は Terraform を呼ばず、ロックが残ったときの復旧の手段なので止めない
  const unlock = deploy(["--unlock"], { STUB_GCLOUD_AUTH_IMPERSONATE_SERVICE_ACCOUNT: "x@example.iam.gserviceaccount.com" }, "yes\n");
  assert.equal(unlock.status, 0, unlock.stderr);
  assert.ok(fsCalls(unlock).includes("show"));
  const unlockWithFile = deploy(["--unlock"], { CLOUDSDK_AUTH_ACCESS_TOKEN_FILE: "/tmp/t" }, "yes\n");
  assert.equal(unlockWithFile.status, 0, unlockWithFile.stderr);
  // シェルに残った借用の環境変数は、本人の token を取るときに外すので止めない
  const leftover = deploy([], { CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT: "x@example.iam.gserviceaccount.com", STUB_GENERATIONS: TOKEN });
  assert.equal(leftover.status, 0, leftover.stderr);
});

test("OrbStack の Docker では、deploy.sh と build-base.sh の push を docker save と crane push で行い、docker push を使わない", () => {
  const r = deploy([], { STUB_DOCKER_OS: "OrbStack", STUB_GENERATIONS: TOKEN });
  assert.equal(r.status, 0, r.stderr);
  for (const image of ["vg-capture", "vg-web"]) {
    const ref = `asia-northeast1-docker.pkg.dev/vg-example-123456/vg/${image}:${TOKEN}`;
    assert.ok(r.log.some((l) => l.startsWith("docker save -o ") && l.endsWith(` ${ref}`)), image);
    assert.ok(r.log.some((l) => l.startsWith("crane push ") && l.endsWith(` ${ref}`)), image);
  }
  assert.ok(!has(r, "docker push"));
  const b = run("build-base.sh", [], { env: { STUB_DOCKER_OS: "OrbStack" } });
  assert.equal(b.status, 0, b.stderr);
  assert.ok(has(b, "docker save -o ") && has(b, "crane push "));
  assert.ok(!has(b, "docker push"));
});

test("push-image.sh は、OrbStack でなければ docker push だけを使い、OrbStack では crane が失敗しても一時ディレクトリを残さない", () => {
  const ref = "asia-northeast1-docker.pkg.dev/vg-example-123456/vg/vg-web:x";
  const plain = run("push-image.sh", [ref]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(plain.log.includes(`docker push ${ref}`));
  assert.ok(!has(plain, "crane ") && !has(plain, "docker save"));
  for (const rc of ["0", "1"]) {
    // TMPDIR をこのテストの中だけに向けるのは、ほかのテストがログの <root> の置き換えに一時ディレクトリの場所を巻き込まないため
    const tmp = mkdtempSync(join(tmpdir(), "vg-push-tmp-"));
    const r = run("push-image.sh", [ref], { env: { STUB_DOCKER_OS: "OrbStack", STUB_CRANE_RC: rc, TMPDIR: tmp } });
    assert.equal(r.status, Number(rc), r.stderr);
    assert.ok(has(r, "crane push "), rc);
    assert.ok(r.log.some((l) => l.startsWith(`docker save -o ${tmp}/vg-push.`)), rc);
    assert.deepEqual(readdirSync(tmp), [], rc);
  }
});

test("OrbStack で crane が無ければ、deploy.sh はロックを取る前に、build-base.sh はビルドの前に、入れ方を出して止める", () => {
  const env = { STUB_DOCKER_OS: "OrbStack" };
  const check = run("push-image.sh", ["--check"], { env, withoutCrane: true });
  assert.equal(check.status, 1);
  assert.match(check.stderr, /brew install crane/);
  const d = run("deploy.sh", [], { env, withoutCrane: true });
  assert.equal(d.status, 1);
  assert.match(d.stderr, /brew install crane/);
  assert.deepEqual(fsCalls(d), []);
  assert.ok(!has(d, "pnpm ") && !has(d, "docker build"));
  const b = run("build-base.sh", [], { env, withoutCrane: true });
  assert.equal(b.status, 1);
  assert.match(b.stderr, /brew install crane/);
  assert.ok(!has(b, "docker build"));
  // --check を経ずに呼ばれても、push の前に止める
  const push = run("push-image.sh", ["asia-northeast1-docker.pkg.dev/vg-example-123456/vg/vg-web:x"], { env, withoutCrane: true });
  assert.equal(push.status, 1);
  assert.match(push.stderr, /brew install crane/);
  assert.ok(!has(push, "docker save") && !has(push, "docker push"));
  // Docker が応答しなければ、OrbStack かを判定できないので止める
  const down = run("deploy.sh", [], { env: { STUB_DOCKER_INFO_FAIL: "1" } });
  assert.equal(down.status, 1);
  assert.match(down.stderr, /Docker が応答しません/);
  assert.deepEqual(fsCalls(down), []);
  // OrbStack でなければ crane は要らない
  assert.equal(run("push-image.sh", ["--check"], { withoutCrane: true }).status, 0);
  // push しない --config-only・--infra-only は crane を確かめない（PATH を絞ると jq が無いので、ここでは --check を呼ばないことを見る）
  for (const mode of [["--config-only"], ["--infra-only"]]) {
    const r = deploy(mode, { STUB_DOCKER_OS: "OrbStack", STUB_ACTIVE: "old", STUB_GENERATIONS: TOKEN });
    assert.equal(r.status, 0, `${mode} ${r.stderr}`);
    assert.ok(!has(r, "docker info"), `${mode}`);
  }
});

test("build-base.sh は、ベースイメージをビルドして push し、Dockerfile の ARG BASE_DIGEST に書く行を出して docker logout する", () => {
  const r = run("build-base.sh", []);
  assert.equal(r.status, 0, r.stderr);
  const order = [
    "docker login -u oauth2accesstoken --password-stdin https://asia-northeast1-docker.pkg.dev",
    "docker build --platform linux/amd64 -f packages/capture/Dockerfile.base -t asia-northeast1-docker.pkg.dev/vg-example-123456/vg/vg-capture-base:",
    "docker push asia-northeast1-docker.pkg.dev/vg-example-123456/vg/vg-capture-base:",
    "gcloud artifacts docker images describe",
    "docker logout https://asia-northeast1-docker.pkg.dev",
  ];
  const positions = order.map((p) => indexOf(r, p));
  assert.ok(positions.every((p) => p >= 0));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  assert.match(r.stdout, /^ARG BASE_DIGEST=sha256:[0-9a-f]{64}$/m);
  assert.match(r.log.find((l) => l.startsWith("docker push"))!, /vg-capture-base:\d{8}-\d{6}-c0ffee$/);
});

test("build-base.sh は、main の最新でなければビルドせずに止め、ビルドが失敗しても docker logout する", () => {
  const dirty = run("build-base.sh", [], { env: { STUB_DIRTY: " M packages/capture/Dockerfile.base\n" } });
  assert.equal(dirty.status, 1);
  assert.ok(!has(dirty, "docker build"));
  const failed = run("build-base.sh", [], { env: { STUB_DOCKER_BUILD_RC: "1" } });
  assert.equal(failed.status, 1);
  assert.ok(has(failed, "docker logout https://asia-northeast1-docker.pkg.dev"));
});
