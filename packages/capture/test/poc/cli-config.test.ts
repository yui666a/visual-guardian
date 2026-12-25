import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parseSite, type SiteInput } from "@vg/shared/config";

const script = fileURLToPath(new URL("../../src/poc/cli.ts", import.meta.url));
const site = { id: "corp1", name: "会社 HP", kind: "wordpress", dataClass: "public", environments: { prod: { baseUrl: "https://www.example.co.jp" } }, pages: { sitemap: "/wp-sitemap.xml" } } as const satisfies Omit<SiteInput, "slot">;
const valid = JSON.stringify(site);
const invalid = JSON.stringify({ ...site, id: "corp00", environments: { prod: { baseUrl: "https://www.example.co.jp/sub/" } } } as const satisfies Omit<SiteInput, "slot">);

type Setup = { files?: Record<string, string>; broken?: string[]; users?: string };

async function vgConfig(t: TestContext, args: string[], { files, broken = [], users }: Setup = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "vg-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  if (files) {
    const dir = join(cwd, "config/sites");
    await mkdir(dir, { recursive: true });
    for (const [name, body] of Object.entries(files)) await writeFile(join(dir, name), body);
    // 無いファイルを指すリンクは、読もうとすると ENOENT の例外になる
    for (const name of broken) await symlink("/nonexistent-vg/site.yaml", join(dir, name));
  }
  if (users !== undefined) {
    await mkdir(join(cwd, "config"), { recursive: true });
    await writeFile(join(cwd, "config/mattermost-users.yaml"), users);
  }
  return { cwd, ...spawnSync(process.execPath, [script, "config", ...args], { cwd, encoding: "utf8" }) };
}
const checkConfig = (t: TestContext, files?: Record<string, string>, broken: string[] = []) => vgConfig(t, ["check"], { files, broken });

// 終了コードだけを見ないのは、例外で落ちても 1 になるため
test("設定の置き場所を読めなければ終了コード 1", async (t) => {
  const r = await checkConfig(t);
  assert.match(r.stderr, /config\/sites を読めません/);
  assert.equal(r.status, 1);
});

test("*.yaml が 1 つも無ければ終了コード 1（.yml・.YAML は数えず、拡張子の誤りとして NG にする）", async (t) => {
  const r = await checkConfig(t, { "corp1.yml": valid, "corp2.YAML": valid });
  assert.match(r.stderr, /config\/sites にサイト設定（\*\.yaml）がありません/);
  for (const f of ["corp1.yml", "corp2.YAML"]) assert.match(r.stderr, new RegExp(`^NG {3}config/sites/${f.replace(".", "\\.")}\\n拡張子は \\.yaml にしてください$`, "m"), f);
  assert.equal(r.status, 1);
});

test("全ての設定が正しければ終了コード 0", async (t) => {
  const r = await checkConfig(t, { "corp1.yaml": valid });
  assert.match(r.stdout, /^ok   config[\\/]sites[\\/]corp1\.yaml$/m);
  assert.equal(r.status, 0);
});

test("誤りのある設定を全て挙げ、正しい設定も検証したうえで終了コード 1", async (t) => {
  // 誤りと正しい設定をどちらも 1 つにしないのは、それが最後に読まれると、そこで検証をやめる壊れ方に気づけないため。
  // 正しい設定を最後の名前にしないと、終了コードが最後の 1 件だけで決まる壊れ方に気づけない
  const r = await checkConfig(t, { "corp0.yaml": valid, "corp00.yaml": invalid, "corp1.yaml": valid, "corp2.yaml": JSON.stringify({ ...site, id: "corp2" } as const satisfies Omit<SiteInput, "slot">) });
  assert.match(r.stderr, /^NG   config[\\/]sites[\\/]corp0\.yaml\ncorp0\.yaml の id が corp1 になっています$/m);
  assert.match(r.stderr, /^NG   config[\\/]sites[\\/]corp00\.yaml\n[\s\S]*http\(s\) の origin/m);
  assert.match(r.stdout, /^ok   config[\\/]sites[\\/]corp1\.yaml$/m);
  assert.match(r.stdout, /^ok   config[\\/]sites[\\/]corp2\.yaml$/m);
  assert.equal(r.status, 1);
});

test("読めない設定があっても、残りの設定を検証したうえで終了コード 1", async (t) => {
  const r = await checkConfig(t, { "corp1.yaml": valid, "corp2.yaml": JSON.stringify({ ...site, id: "corp2" } as const satisfies Omit<SiteInput, "slot">) }, ["corp0.yaml", "corp00.yaml"]);
  // 読めない設定を 1 つにしないのは、それが最後に読まれると、そこで検証をやめる壊れ方に気づけないため
  for (const id of ["corp0", "corp00"]) assert.match(r.stderr, new RegExp(`^NG   config[\\\\/]sites[\\\\/]${id}\\.yaml\\nENOENT`, "m"));
  assert.match(r.stdout, /^ok   config[\\/]sites[\\/]corp1\.yaml$/m);
  assert.match(r.stdout, /^ok   config[\\/]sites[\\/]corp2\.yaml$/m);
  assert.equal(r.status, 1);
});

const ID_A = "a".repeat(26);
const ID_B = "b".repeat(26);

test("対応表が無くても、そのことを 1 行出して check は通る", async (t) => {
  const r = await checkConfig(t, { "corp1.yaml": valid });
  assert.match(r.stdout, /^-- {3}config\/mattermost-users\.yaml がありません（対応表は空として扱います）$/m);
  assert.equal(r.status, 0);
});

test("対応表はメールと Mattermost の利用者 ID（英小文字と数字 26 文字）だけを受け付ける", async (t) => {
  const ok = await vgConfig(t, ["check"], { files: { "corp1.yaml": valid }, users: `users:\n  a@example.com: ${ID_A}\n` });
  assert.match(ok.stdout, /^ok {3}config\/mattermost-users\.yaml$/m);
  assert.equal(ok.status, 0);
  for (const users of [`users:\n  a@example.com: ${ID_A.toUpperCase()}\n`, `users:\n  a@example.com: ${ID_A}x\n`, `users:\n  not-mail: ${ID_A}\n`, `users:\n  A@example.com: ${ID_A}\n`, `users: {}\nextra: 1\n`, "", "users: ["]) {
    const r = await vgConfig(t, ["check"], { files: { "corp1.yaml": valid }, users });
    assert.match(r.stderr, /^NG {3}config\/mattermost-users\.yaml$/m, users);
    assert.equal(r.status, 1, users);
  }
});

type Generation = Readonly<{ sources: Record<string, unknown>[]; sites: Record<string, unknown>[]; mattermostUsers: Record<string, string>; retired: unknown[]; activated: Record<string, string> }>;
const yaml = (over: Readonly<Record<string, unknown>>) => JSON.stringify({ ...site, ...over });
const SLOTS = ["--slots", "s01,s02,s03"];
const generationIn = async (cwd: string): Promise<Generation> => JSON.parse(await readFile(join(cwd, "g.json"), "utf8"));

test("check と migrate は、--sites と --users で読む場所を変えられる", async (t) => {
  const { cwd } = await vgConfig(t, ["check"], { files: { "corp1.yaml": valid } });
  await mkdir(join(cwd, "other"));
  await writeFile(join(cwd, "other/corp2.yaml"), yaml({ id: "corp2" }));
  await writeFile(join(cwd, "users.yaml"), "users: {}\n");
  const r = spawnSync(process.execPath, [script, "config", "check", "--sites", "other", "--users", "users.yaml"], { cwd, encoding: "utf8" });
  assert.equal(r.stdout, "ok   other/corp2.yaml\nok   users.yaml\n");
  assert.equal(r.status, 0);
  const m = spawnSync(process.execPath, [script, "config", "migrate", "--out", "g.json", "--sites", "other", "--users", "users.yaml", ...SLOTS], { cwd, encoding: "utf8" });
  assert.equal(m.status, 0, m.stderr);
  assert.deepEqual((await generationIn(cwd)).sites.map((x) => x["id"]), ["corp2"]);
});

// ---- 枠への移行 ----

const biz = {
  id: "biz", name: "業務", kind: "app", dataClass: "confidential", pages: { include: ["/"] },
  environments: { stg: { baseUrl: "https://stg.example.com", versionUrl: "/v", basicAuthSecret: "vg-biz-stg-basic" }, prod: { baseUrl: "https://biz.example.com", basicAuthSecret: "vg-biz-prod-auth" } },
  roles: [{ id: "admin", label: "管理者", secret: "vg-biz-{env}-admin", login: { url: "/login", username: "#u", password: "#p", submit: "button", success: "nav" } }],
};

test("migrate は example.yaml を除き、id の順に枠を割り当て、シークレット名を枠に書き替え、対応を出す", async (t) => {
  const files = { "example.yaml": yaml({ id: "example" }), "corp1.yaml": yaml({ pages: {} }), "biz.yaml": JSON.stringify(biz) };
  const { cwd, status, stdout, stderr } = await vgConfig(t, ["migrate", "--out", "g.json", ...SLOTS], { files, users: `users:\n  a@example.com: ${ID_A}\n` });
  assert.equal(status, 0, stderr);
  const g = await generationIn(cwd);
  assert.deepEqual(g.sources.map((x) => [x["id"], x["slot"], x["state"]]), [["biz", "s01", "active"], ["corp1", "s02", "active"]]);
  assert.deepEqual(g.sources[1]?.["pages"], { sitemap: "/wp-sitemap.xml" }, "撮るページを変えないよう、前の既定を書く。ほかの既定値は埋めない");
  assert.deepEqual([g.mattermostUsers, g.retired], [{ "a@example.com": ID_A }, []]);
  for (const x of g.sites) assert.deepEqual(parseSite(x), { type: "Success", value: x });
  assert.match(stdout, /^枠 {3}biz → s01$/m);
  assert.match(stdout, /^枠 {3}corp1 → s02$/m);
  assert.match(stdout, /^作る vg-biz-stg-basic → vg-s01-stg-basic$/m);
  for (const env of ["stg", "prod"]) assert.match(stdout, new RegExp(`^作る vg-biz-${env}-admin → vg-s01-${env}-admin$`, "m"));
  assert.match(stdout, /^値だけ vg-biz-prod-auth → vg-s01-prod-basic（/m, "入れ物は Terraform が作る");
});

test("migrate は、サイトが 0 件か、対応表が無いか、検証が通らないか、枠が足りなければ、書かずに終了コード 1", async (t) => {
  const users = "users: {}\n";
  const cases: [string, Setup, RegExp][] = [
    ["対応表が無い", { files: { "corp1.yaml": valid } }, /対応表のファイルがありません/],
    ["example だけ", { files: { "example.yaml": yaml({ id: "example" }) }, users }, /example\.yaml のほかにサイト設定がありません/],
    [".yml のサイトがある", { files: { "corp1.yaml": valid, "corp2.yml": valid }, users }, /検証が通らない設定があります/],
    ["検証が通らない", { files: { "corp1.yaml": valid, "corp00.yaml": invalid }, users }, /検証が通らない設定があります/],
    ["対応表が壊れている", { files: { "corp1.yaml": valid }, users: "users: [" }, /検証が通らない設定があります/],
    ["置き場所が無い", { users }, /検証が通らない設定があります/],
    ["枠が足りない", { files: Object.fromEntries(["a", "b", "c", "d"].map((id) => [`${id}.yaml`, yaml({ id })])), users }, /枠 s04 はありません/],
  ];
  for (const [label, setup, reason] of cases) {
    const { cwd, stderr, status } = await vgConfig(t, ["migrate", "--out", "g.json", ...SLOTS], setup);
    assert.match(stderr, reason, label);
    assert.equal(status, 1, label);
    assert.ok(!(await readdir(cwd)).includes("g.json"), label);
  }
});

// ---- デプロイでの作り直し ----

const active = { sources: [{ ...site, slot: "s02" }], sites: [{ id: "corp1", droppedLater: true }], mattermostUsers: { "old@example.com": ID_B }, retired: [{ siteId: "gone", slot: "s01", reason: "removed", removedAt: "2026-01-01T00:00:00Z", cleanupRequired: false }], activated: { corp1: "2026-01-02T00:00:00Z" } };
const rebuild = async (t: TestContext, current: unknown, users: string | null = `users:\n  a@example.com: ${ID_A}\n`, old?: unknown) => {
  const { cwd } = await vgConfig(t, ["check"], { files: { "corp9.yaml": yaml({ id: "corp9" }) }, ...(users === null ? {} : { users }) });
  await writeFile(join(cwd, "active.json"), JSON.stringify(current));
  if (old !== undefined) await writeFile(join(cwd, "old.json"), JSON.stringify(old));
  return { cwd, ...spawnSync(process.execPath, [script, "config", "rebuild", "--active", "active.json", "--out", "g.json", ...SLOTS, ...(old === undefined ? [] : ["--sources-from", "old.json"])], { cwd, encoding: "utf8" }) };
};

test("rebuild は、今のスキーマに通らない sites があっても sources から作り直し、対応表だけを手元のものに替え、retired と activated を引き継ぐ。YAML のサイトは読まない", async (t) => {
  const { cwd, status, stderr } = await rebuild(t, active);
  assert.equal(status, 0, stderr);
  const g = await generationIn(cwd);
  assert.deepEqual([g.sources, g.retired, g.activated, g.mattermostUsers], [active.sources, active.retired, active.activated, { "a@example.com": ID_A }]);
  assert.equal(g.sites[0]?.["state"], "active");
  assert.deepEqual(parseSite(g.sites[0]), { type: "Success", value: g.sites[0] });
});

test("rebuild は、sources の無い世代・対応表なし・今のスキーマに通らない sources で、書かずに理由を出して止まる", async (t) => {
  const cases: [string, unknown, string | null, RegExp][] = [
    ["移行の前", { sites: active.sites, mattermostUsers: {} }, "users: {}\n", /sources がありません/],
    ["対応表が無い", active, null, /対応表のファイルがありません/],
    ["対応表が壊れている", active, "users: [", /対応表に誤りがあります/],
    ["sources の誤り", { ...active, sources: [{ ...site, slot: "s02", name: "" }] }, "users: {}\n", /1 番目のサイトの設定に誤りがあります[\s\S]*name/],
  ];
  for (const [label, current, users, reason] of cases) {
    const { cwd, status, stderr } = await rebuild(t, current, users);
    assert.match(stderr, reason, label);
    assert.equal(status, 1, label);
    assert.ok(!(await readdir(cwd)).includes("g.json"), label);
  }
});

test("rebuild --sources-from は、今のスキーマに通らない sites があっても、サイトの設定だけを前の世代に戻し、枠などが違えば書かずに止まる", async (t) => {
  const now = { ...active, sources: [{ ...site, slot: "s02", name: "誤り", state: "paused" }], sites: [{ id: "corp1", droppedLater: true }] };
  const back = await rebuild(t, now, undefined, { sources: [{ ...site, slot: "s02" }], sites: [], retired: [] });
  assert.equal(back.status, 0, back.stderr);
  const g = await generationIn(back.cwd);
  assert.deepEqual([g.sources, g.retired, g.activated], [[{ ...site, slot: "s02", state: "paused" }], now.retired, now.activated]);
  for (const [old, reason] of [[{ sources: [{ ...site, slot: "s01" }] }, /枠が違います/], [{ sites: [] }, /sources がありません/]] as [unknown, RegExp][]) {
    const r = await rebuild(t, now, undefined, old);
    assert.match(r.stderr, reason);
    assert.equal(r.status, 1);
    assert.ok(!(await readdir(r.cwd)).includes("g.json"));
  }
});

test("rebuild の誤りの文に、世代の値の制御文字と書式文字を出さない", async (t) => {
  const odd = "\u001b[31m\u009b\u202e";
  for (const sources of [[{ ...site, slot: "s02", kind: odd }], [{ ...site, slot: "s02", [odd]: 1 }]]) {
    const { status, stderr } = await rebuild(t, { ...active, sources });
    assert.equal(status, 1);
    assert.match(stderr, /1 番目のサイトの設定に誤りがあります\n/);
    assert.doesNotMatch(stderr, /[^\P{Cc}\n]|\p{Cf}/u);
  }
  const { cwd } = await vgConfig(t, ["check"], { files: { "corp1.yaml": valid }, users: "users: {}\n" });
  await writeFile(join(cwd, "active.json"), `{"sources": ${odd}`);
  const r = spawnSync(process.execPath, [script, "config", "rebuild", "--active", "active.json", "--out", "g.json", ...SLOTS], { cwd, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stderr, /[^\P{Cc}\n]|\p{Cf}/u);
});

test("migrate と rebuild に要る引数が無ければ、使い方を出して終了コード 2", async (t) => {
  for (const args of [["migrate", ...SLOTS], ["migrate", "--out", "g.json"], ["rebuild", "--out", "g.json", ...SLOTS], ["build", "--out", "g.json"]]) {
    const r = await vgConfig(t, args, { files: { "corp1.yaml": valid }, users: "users: {}\n" });
    assert.match(r.stderr, /^使い方:/, args.join(" "));
    assert.equal(r.status, 2, args.join(" "));
  }
});

test("対応表の場所がファイルとして読めないとき（フォルダなど）は、無いものとして扱わずに NG", async (t) => {
  const { cwd } = await vgConfig(t, ["check"], { files: { "corp1.yaml": valid } });
  await mkdir(join(cwd, "config/mattermost-users.yaml"));
  const r = spawnSync(process.execPath, [script, "config", "check"], { cwd, encoding: "utf8" });
  assert.match(r.stderr, /^NG {3}config\/mattermost-users\.yaml\n.*EISDIR/m);
  assert.equal(r.status, 1);
});

test("config に余分な引数があれば（--sites を書き忘れたなど）、使い方を出して終了コード 2", async (t) => {
  const r = await vgConfig(t, ["check", "other"], { files: { "corp1.yaml": valid } });
  assert.match(r.stderr, /^使い方:/);
  assert.equal(r.status, 2);
});

test("対応表がリンク切れのときは、無いものとして扱わずに NG", async (t) => {
  const { cwd } = await vgConfig(t, ["check"], { files: { "corp1.yaml": valid } });
  await symlink("/nonexistent-vg/users.yaml", join(cwd, "config/mattermost-users.yaml"));
  const r = spawnSync(process.execPath, [script, "config", "check"], { cwd, encoding: "utf8" });
  assert.match(r.stderr, /^NG {3}config\/mattermost-users\.yaml\n.*ENOENT/m);
  assert.equal(r.status, 1);
});

test("サイト設定の置き場所がフォルダでないときは、読めない理由を出して終了コード 1", async (t) => {
  const { cwd } = await vgConfig(t, ["check"], { files: { "corp1.yaml": valid } });
  await writeFile(join(cwd, "not-dir"), "x");
  const r = spawnSync(process.execPath, [script, "config", "check", "--sites", "not-dir"], { cwd, encoding: "utf8" });
  assert.match(r.stderr, /^NG {3}not-dir を読めません: .*ENOTDIR/m);
  assert.equal(r.status, 1);
});

test("migrate は、枠の名前と紛れるサイト id と、別々のシークレットが同じ名前になる設定を拒む", async (t) => {
  const users = "users: {}\n";
  const id = await vgConfig(t, ["migrate", "--out", "g.json", ...SLOTS], { files: { "s02.yaml": yaml({ id: "s02" }) }, users });
  assert.equal(id.status, 1);
  assert.match(id.stderr, /s02 .*枠の名前/);
  const roles = [{ ...biz.roles[0], secret: "vg-biz-{env}-basic" }];
  const secret = await vgConfig(t, ["migrate", "--out", "g.json", ...SLOTS], { files: { "biz.yaml": JSON.stringify({ ...biz, roles }) }, users });
  assert.equal(secret.status, 1);
  assert.match(secret.stderr, /vg-biz-prod-auth.*vg-biz-prod-basic.*vg-s01-prod-basic/);
  assert.ok(!(await readdir(secret.cwd)).includes("g.json"), "使えない世代を残さない");
});

test("deploy.sh が渡す形の引数で、migrate の結果を rebuild で作り直しても、同じ世代になる", async (t) => {
  const deploySh = await readFile(new URL("../../../../scripts/deploy.sh", import.meta.url), "utf8");
  const files = { "corp1.yaml": yaml({ pages: {} }), "biz.yaml": JSON.stringify(biz) };
  const argsOf = (sub: string): string[] => {
    const line = new RegExp(`pnpm vg config (${sub} .*?)(?: \\|\\|)?$`, "m").exec(deploySh)?.[1] ?? "";
    return line.replace(/ \$\{restore_args\S*\}/, "").replaceAll('"', "").replace("$slots", "s01,s02").replace("$tmp/current.json", "current.json").replace("$tmp/sites.json", "sites.json").split(" ");
  };
  const m = await vgConfig(t, argsOf("migrate"), { files, users: "users: {}\n" });
  assert.equal(m.status, 0, m.stderr);
  const migrated = await readFile(join(m.cwd, "sites.json"), "utf8");
  await writeFile(join(m.cwd, "current.json"), migrated);
  const r = spawnSync(process.execPath, [script, "config", ...argsOf("rebuild")], { cwd: m.cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(await readFile(join(m.cwd, "sites.json"), "utf8"), migrated);
});
