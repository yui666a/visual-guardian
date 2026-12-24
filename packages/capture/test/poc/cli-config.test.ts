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

test("check と build は、--sites と --users で読む場所を変えられる", async (t) => {
  const { cwd } = await vgConfig(t, ["check"], { files: { "corp1.yaml": valid } });
  await mkdir(join(cwd, "other"));
  await writeFile(join(cwd, "other/corp2.yaml"), JSON.stringify({ ...site, id: "corp2" } as const satisfies Omit<SiteInput, "slot">));
  await writeFile(join(cwd, "users.yaml"), "users: {}\n");
  const r = spawnSync(process.execPath, [script, "config", "check", "--sites", "other", "--users", "users.yaml"], { cwd, encoding: "utf8" });
  assert.equal(r.stdout, "ok   other/corp2.yaml\nok   users.yaml\n");
  assert.equal(r.status, 0);
  const b = spawnSync(process.execPath, [script, "config", "build", "--out", "sites.json", "--sites", "other", "--users", "users.yaml"], { cwd, encoding: "utf8" });
  assert.equal(b.status, 0, b.stderr);
  assert.deepEqual(JSON.parse(await readFile(join(cwd, "sites.json"), "utf8")).sites.map((x: { id: string }) => x.id), ["corp2"]);
});

test("build は example.yaml を除いたサイトを id の順に、既定値を補って、対応表をメールの順に書く", async (t) => {
  const files = { "example.yaml": JSON.stringify({ ...site, id: "example" } as const satisfies Omit<SiteInput, "slot">), "corp2.yaml": JSON.stringify({ ...site, id: "corp2" } as const satisfies Omit<SiteInput, "slot">), "corp1.yaml": valid };
  const { cwd, status, stdout } = await vgConfig(t, ["build", "--out", "sites.json"], { files, users: `users:\n  b@example.com: ${ID_B}\n  a@example.com: ${ID_A}\n` });
  assert.equal(status, 0);
  assert.match(stdout, /^sites\.json に 2 サイトを書きました$/m);
  const text = await readFile(join(cwd, "sites.json"), "utf8");
  const out = JSON.parse(text);
  assert.deepEqual(out.sites.map((x: { id: string }) => x.id), ["corp1", "corp2"]);
  assert.equal(out.sites[0].pages.maxPages, 100);
  assert.deepEqual(Object.keys(out.mattermostUsers), ["a@example.com", "b@example.com"]);
  for (const x of out.sites) assert.deepEqual(parseSite(x), { type: "Success", value: x });
  assert.ok(text.endsWith("}\n"));
});

test("build は、対応表が無い・example.yaml のほかにサイトが無い・検証が通らないときは書かずに終了コード 1", async (t) => {
  const cases: [string, Setup, RegExp][] = [
    ["対応表が無い", { files: { "corp1.yaml": valid } }, /対応表のファイルがありません/],
    ["example だけ", { files: { "example.yaml": JSON.stringify({ ...site, id: "example" } as const satisfies Omit<SiteInput, "slot">) }, users: "users: {}\n" }, /example\.yaml のほかにサイト設定がありません/],
    [".yml のサイトがある", { files: { "corp1.yaml": valid, "corp2.yml": valid }, users: "users: {}\n" }, /検証が通らない設定があります/],
    ["検証が通らない", { files: { "corp1.yaml": valid, "corp00.yaml": invalid }, users: "users: {}\n" }, /検証が通らない設定があります/],
    ["対応表が壊れている", { files: { "corp1.yaml": valid }, users: "users: [" }, /検証が通らない設定があります/],
    ["置き場所が無い", { users: "users: {}\n" }, /検証が通らない設定があります/],
    ["*.yaml が 0 件", { files: { "corp1.yml": valid }, users: "users: {}\n" }, /検証が通らない設定があります/],
  ];
  for (const [label, setup, reason] of cases) {
    const { cwd, stderr, status } = await vgConfig(t, ["build", "--out", "sites.json"], setup);
    assert.match(stderr, reason, label);
    assert.equal(status, 1, label);
    assert.ok(!(await readdir(cwd)).includes("sites.json"), label);
  }
});

test("build に --out が無ければ、使い方を出して終了コード 2", async (t) => {
  const r = await vgConfig(t, ["build"], { files: { "corp1.yaml": valid }, users: "users: {}\n" });
  assert.match(r.stderr, /^使い方:/);
  assert.equal(r.status, 2);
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
