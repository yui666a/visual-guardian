import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { basename, join } from "node:path";
import { Result } from "@praha/byethrow";
import { z } from "zod";
import { canonicalJson, checkConfig, checkPassed, checkUsers, credentialUse, credentialUseHash, envSchema, EXAMPLE_SITE_FILE, isProdBasicSecret, loadSiteById, MATTERMOST_USERS_PATH, parseSite, secretName, siteErrorText, SITES_DIR, slotSchema, type ConfigCheck, type Env, type SiteConfig, type UsersCheck } from "@vg/shared/config";
import { CONFIG_MAX_BYTES } from "@vg/shared/models";
import { needsCleanup, recordStraySecrets, restoreErrorText, restoreSources, secretNames, type EditResult } from "@vg/shared/site-edit";
import { assignSlots, buildGeneration, generationErrorText, generationSchema, parseGeneration } from "@vg/shared/site-generation";
import { buildMessage, exitCode, notify, notifyEnvErrorText, parseNotifyEnv } from "./notify.ts";
import { RunId, runIdErrorText } from "./run-id.ts";
import { runSite } from "./run.ts";
import { noProdText, pocSite } from "./site.ts";
import { adopt, adoptErrorText, latestRunId, noRunsText, runDir } from "./store.ts";

const USAGE = `使い方:
  pnpm vg run --site <id>                   撮って比べ、report.html を作り、通知する
  pnpm vg adopt --site <id> [--run <runId>] その実行の新しいページと変化ありを基準画像にする（--run を省くと最新の run）
  pnpm vg config check [--sites <dir>] [--users <path>]
                                            サイト設定と Mattermost の対応表を検証する
  pnpm vg config rebuild --active <path> --slots <s01,s02,…> --out <path> [--users <path>] [--sources-from <path>] [--secrets <path> --by <メール>]
                                            今の世代のサイトと手元の対応表から、設定の新しい世代を書く（scripts/deploy.sh が使う）。
                                            --sources-from を付けると、サイトの設定をその世代に戻す（見守りの状態と外した記録は今のまま）。
                                            --secrets は、環境にあるシークレットの名前の一覧（1 行に 1 つ）。サイトの離れた枠に
                                            残っていなければ片付け済みにし、どのサイトの設定にも無い枠のシークレットを出す
  pnpm vg config migrate --slots <s01,s02,…> --out <path> [--sites <dir>] [--users <path>]
                                            サイト設定（YAML）に枠を割り当てて、最初の世代を書く（枠への移行と、新しい環境で使う）
  pnpm vg config pin --active <path> --site <id> --env <stg|prod>
                                            その環境の、ログインと本番以外の Basic 認証のパスワードの使い道を出し、確かめた印（vg-pin）を書くコマンドを示す
  pnpm vg rediff --project <projectId> --run <runId> [--site <siteId>] [閾値のオプション]
                                            保存済みの画像を別の閾値で比べ直す（pnpm vg rediff で詳しい使い方）`;

// rediff の引数は rediff.ts が自分の表で読む。ここの表に混ぜると、run・adopt に渡した閾値のオプションを黙って受け付けるため
const rediffArgs = process.argv[2] === "rediff" ? process.argv.slice(3) : undefined;
const { positionals, values } = parseArgs({ args: rediffArgs === undefined ? process.argv.slice(2) : [], allowPositionals: true, options: { site: { type: "string" }, run: { type: "string" }, sites: { type: "string" }, users: { type: "string" }, out: { type: "string" }, active: { type: "string" }, slots: { type: "string" }, "sources-from": { type: "string" }, secrets: { type: "string" }, by: { type: "string" }, env: { type: "string" } } });
const [command, subcommand] = positionals;
// run と adopt で config のオプションを黙って無視しないのは、--sites で別の置き場所を読んだつもりでも config/sites を撮るため
const configOptionGiven = [values.sites, values.users, values.out, values.active, values.slots, values["sources-from"], values.secrets, values.by, values.env].some((v) => v !== undefined);

const pinEnv = envSchema.safeParse(values.env);

const NO_USERS = "対応表のファイルがありません。空でよければ users: {} のファイルを置いてください";
// sites を読まないのは、作り直すものなので、サイトの欄を消す・改名する版で、古い sites のためにデプロイが止まらないようにするため
const rebuildInputSchema = generationSchema.pick({ retired: true, activated: true }).extend({ sources: z.array(z.unknown()).optional() });
const sourcesSchema = generationSchema.pick({ sources: true });
const idSchema = z.looseObject({ id: z.string() });
const slottedSchema = z.looseObject({ id: z.string(), slot: z.string() });

const SHELL_SAFE_ORIGIN = /^https?:\/\/[a-z0-9._:[\]-]+$/;

// run のフォルダを作る前に止まったときは、途中で止まった run が無いので、やり直しの案内を出さない
let runStarted = false;
// 設定の世代から読んだ値が混ざりうるので、制御文字（改行を除く）と書式文字を端末に出さない
const visible = (text: string): string => text.replace(/[^\P{Cc}\n]|\p{Cf}/gu, "\ufffd");
const stop = (text: string): void => {
  console.error(`止まりました: ${visible(text)}`);
  process.exitCode = 1;
};
try {
  await main();
} catch (e) {
  stop(e instanceof Error ? e.message : String(e));
  if (runStarted) console.error("もう一度 run してください（途中で止まった run は採用できません）。");
}

async function main(): Promise<void> {
  if (rediffArgs !== undefined) {
    // 動的に読むのは、CI の vg config check で Firestore と GCS のライブラリまで読まないため
    const { rediffCommand } = await import("../rediff.ts");
    process.exitCode = await rediffCommand(rediffArgs);
  } else if (command === "run" && values.site && !configOptionGiven) {
    const loaded = await loadSiteById(SITES_DIR, values.site);
    if (Result.isFailure(loaded)) return stop(siteErrorText(loaded.error));
    const shootable = pocSite(loaded.value);
    if (Result.isFailure(shootable)) return stop(noProdText(shootable.error));
    const site = shootable.value;
    const notifyEnv = parseNotifyEnv(process.env);
    if (Result.isFailure(notifyEnv)) return stop(notifyEnvErrorText(notifyEnv.error));
    const result = await runSite(site, { onRunDirCreated: () => { runStarted = true; } });
    const posted = await notify(buildMessage(result), notifyEnv.value);
    console.log(`結果の画面: ${join(runDir(site.id, result.runId), "report.html")}`);
    process.exitCode = exitCode(result, posted);
  } else if (command === "adopt" && values.site && !configOptionGiven) {
    const loaded = await loadSiteById(SITES_DIR, values.site);
    if (Result.isFailure(loaded)) return stop(siteErrorText(loaded.error));
    const site = loaded.value;
    // 最新の run が途中で止まっていても、1 つ前の run に回さないのは、古い run を採用すると基準画像が古い画像に戻るため
    let runId: RunId;
    if (values.run === undefined) {
      const latest = await latestRunId(site.id);
      if (Result.isFailure(latest)) return stop(noRunsText(latest.error));
      runId = latest.value;
      console.log(`最新の run（${runId}）を採用します。`);
    } else {
      const parsed = RunId.parse(values.run);
      if (Result.isFailure(parsed)) return stop(runIdErrorText(parsed.error));
      runId = parsed.value;
    }
    const r = await adopt(site.id, runId);
    if (Result.isFailure(r)) return stop(adoptErrorText(r.error));
    console.log(`基準画像を ${r.value.adopted} 件採用し、${r.value.removed} 件外しました。この adopt を始める直前の状態は ${r.value.backup} にあります。`);
  } else if (command === "config" && positionals.length === 2 && subcommand === "check") {
    const check = await checkConfigAndPrint("対応表は空として扱います");
    process.exitCode = checkPassed(check) ? 0 : 1;
  } else if (command === "config" && positionals.length === 2 && subcommand === "rebuild" && values.active && values.slots && values.out) {
    await rebuild(values.active, values.slots.split(","), values.out);
  } else if (command === "config" && positionals.length === 2 && subcommand === "migrate" && values.slots && values.out) {
    await migrate(values.slots.split(","), values.out);
  } else if (command === "config" && positionals.length === 2 && subcommand === "pin" && values.active && values.site && pinEnv.success) {
    await pin(values.active, values.site, pinEnv.data).catch((e: unknown) => { throw new Error(printable(e instanceof Error ? e.message : String(e))); });
  } else {
    console.error(USAGE);
    process.exitCode = 2;
  }
}

async function writeGeneration(out: string, input: Parameters<typeof buildGeneration>[0]): Promise<boolean> {
  const built = buildGeneration(input);
  if (Result.isFailure(built)) {
    // 2 行目から字下げするのは、世代の値の中の改行で、別の案内の行に見せないため
    stop(generationErrorText(built.error).replaceAll("\n", "\n  "));
    return false;
  }
  const body = JSON.stringify(built.value, null, 2) + "\n";
  // 読む側の上限を超える世代に切り替えると、撮影も画面も設定を読めなくなる
  if (Buffer.byteLength(body) > CONFIG_MAX_BYTES) {
    stop(`設定が大きすぎます（${Buffer.byteLength(body)} バイト）`);
    return false;
  }
  await writeFile(out, body);
  console.log(`${out} に ${built.value.sites.length} サイトを書きました`);
  return true;
}

async function rebuild(activePath: string, slots: readonly string[], out: string): Promise<void> {
  const { sources, retired, activated } = rebuildInputSchema.parse(JSON.parse(await readFile(activePath, "utf8")));
  if (sources === undefined) return stop("今の世代に sources がありません（枠への移行の前の形です）。docs/runbook.md の「枠に移す」の手順で移してください");
  const users: UsersCheck = await checkUsers(values.users ?? MATTERMOST_USERS_PATH);
  if (users.kind === "missing") return stop(NO_USERS);
  if (users.kind === "ng") return stop(`対応表に誤りがあります\n${users.text}`);
  const { "sources-from": from, secrets, by } = values;
  // 片方だけを無視しないのは、確かめたつもりで、枠が片付け待ちのまま残るため
  if ((secrets === undefined) !== (by === undefined) || by === "") return stop("--secrets と --by は一緒に指定してください");
  const inSlots = secrets === undefined ? [] : slotSecretsIn(await readFile(secrets, "utf8"));
  const stray = new Set(inSlots.map((name) => name.split("-")[1] ?? ""));
  const write = async (edit: EditResult): Promise<void> => {
    const checked = by === undefined ? edit.retired : recordStraySecrets(edit, stray, new Date(), by);
    if (!(await writeGeneration(out, { ...edit, retired: checked, mattermostUsers: users.users, slots }))) return;
    const cleaned = new Set(checked.filter((r, i) => !needsCleanup(r) && edit.retired[i] !== undefined && needsCleanup(edit.retired[i])).map((r) => r.slot));
    if (cleaned.size > 0) console.log(`片付け済みにする枠: ${[...cleaned].join("、")}`);
    const declared = new Set(edit.sources.flatMap(secretNames));
    const undeclared = inSlots.filter((name) => !declared.has(name));
    if (undeclared.length > 0) console.log(`注意: どのサイトの設定にも無いシークレットが、枠に残っています。その枠を使うサイトの撮影ジョブが読めるので、これから設定に書くもののほかは消してください。サイトの離れた枠は、消して流し直すまで空きに戻りません（docs/runbook.md の「離れた枠を片付ける」）\n${undeclared.map((name) => `  ${name}`).join("\n")}`);
  };
  if (from === undefined) return write({ sources, retired, activated });
  const old = sourcesSchema.safeParse(JSON.parse(await readFile(from, "utf8")));
  if (!old.success) return stop("戻す先の世代に sources がありません（枠への移行の前の形です）");
  const restored = restoreSources({ sources, retired, activated }, old.data, new Date());
  if (Result.isFailure(restored)) return stop(restoreErrorText(restored.error));
  await write(restored.value);
}

/** gcloud の一覧から、デプロイ担当が作った枠のシークレットの名前だけを取る。本番の Basic 認証の入れ物は Terraform の管理なので、残っていてよい */
function slotSecretsIn(list: string): readonly string[] {
  return list.split("\n").flatMap((line) => /^(?:.*\/)?(vg-s[0-9]{2}-[A-Za-z0-9_-]+)$/.exec(line)?.[1] ?? []).filter((name) => !isProdBasicSecret(name)).toSorted();
}

async function migrate(slots: readonly string[], out: string): Promise<void> {
  const check = await checkConfigAndPrint("世代は作りません");
  if (!checkPassed(check) || check.sites.kind !== "listed") return stop("検証が通らない設定があります");
  // 対応表が無い・サイトが 0 件の世代を作らないのは、それを持たない端末からのデプロイで、対応表や全サイトの撮影が黙って消えるため
  if (check.users.kind !== "ok") return stop(NO_USERS);
  const before = check.sites.files.flatMap((f) => (f.kind === "ok" && basename(f.file) !== EXAMPLE_SITE_FILE ? [f.source] : []));
  if (before.length === 0) return stop(`${EXAMPLE_SITE_FILE} のほかにサイト設定がありません`);
  // 古いシークレット vg-<サイト id>- が、同じ名前の枠の撮影ジョブから読めてしまう
  const confusing = before.map((s) => idSchema.parse(s).id).find((id) => slotSchema.safeParse(id).success);
  if (confusing !== undefined) return stop(`サイト id ${confusing} は枠の名前と同じ形なので、枠に移せません。別の id にしてください`);
  const sources = assignSlots(before);
  const moves: string[] = [];
  for (const source of sources) {
    const { id, slot } = slottedSchema.parse(source);
    moves.push(`枠   ${id} → ${slot}`);
    const old = secretNames(before.find((s) => idSchema.parse(s).id === id));
    // 同じ欄の順に並ぶので、位置で対応させる
    const moved = new Map<string, string>();
    for (const [i, name] of secretNames(source).entries()) {
      const from = old[i];
      if (from === undefined || from === name) continue;
      const other = moved.get(name);
      if (other !== undefined && other !== from) return stop(`${id} の別々のシークレット ${other} と ${from} が、同じ ${name} になります。ロールの側の用途の名前を変えてください`);
      moved.set(name, from);
      moves.push(name.endsWith("-prod-basic") ? `値だけ ${from} → ${name}（入れ物は Terraform が作る。apply の後に値を入れる）` : `作る ${from} → ${name}`);
    }
  }
  if (await writeGeneration(out, { sources, mattermostUsers: check.users.users, retired: [], activated: {}, slots })) for (const line of moves) console.log(line);
}

/**
 * GCP に触らないのは、中身を読んで確かめた人が、示したコマンドを自分で流すため。
 * 環境をまとめて出さないのは、ハッシュが環境ごとなので、片方の環境だけを読んで、もう片方にも印を付けさせないため
 */
async function pin(activePath: string, id: string, env: Env): Promise<void> {
  const raw: unknown = JSON.parse(await readFile(activePath, "utf8"));
  const { sources, retired } = rebuildInputSchema.parse(raw);
  // 今の sites を元にしないのは、デプロイが sources から作り直すため。既定値を変えた版では、デプロイの後の設定と違ってしまう
  const site = (sources === undefined ? parseGeneration(raw).sites : sitesFrom(sources, retired)).find((s) => s.id === id);
  if (site === undefined) throw new Error(`サイト ${id} が ${activePath} にありません`);
  const environment = site.environments[env];
  if (environment === undefined) throw new Error(`サイト ${id} に ${env} の環境がありません`);
  const roleSecretsIn = (e: Env): readonly string[] => site.roles.map((r) => secretName(r.secret, e));
  // 出す環境だけを確かめないのは、stg の印を書いた後に、prod で設定を直して、stg も確かめ直すことになるため
  const misused = envSchema.options.filter((e) => site.environments[e] !== undefined).flatMap(roleSecretsIn).find(isProdBasicSecret);
  if (misused !== undefined) throw new Error(`${misused} は本番の Basic 認証だけに使えます。ロールのログインには、別のシークレットを使ってください`);
  // 引用符で囲むだけにしないのは、URL のホスト名には、引用符を含むシェルの記号も書けるため
  const { origin } = new URL(environment.baseUrl);
  if (!SHELL_SAFE_ORIGIN.test(origin)) throw new Error(`baseUrl のホスト名に使えない文字があります: ${origin}`);
  const basic = environment.basicAuthSecret;
  const names = new Set([...(basic === undefined || isProdBasicSecret(basic) ? [] : [basic]), ...roleSecretsIn(env)]);
  if (names.size === 0) {
    console.log(`サイト ${id} の ${env} には、vg-pin を書くシークレットがありません`);
    return;
  }
  const hash = credentialUseHash(site, env);
  console.log(printable(JSON.stringify(JSON.parse(canonicalJson(credentialUse(site, env))), null, 2)));
  // 中身の baseUrl だけで済ませないのは、書いたままの形では、似た文字を混ぜたホスト名を見分けられないため
  console.log(`送り先の origin: ${origin}`);
  console.log(`ハッシュ: ${hash}`);
  const running = sources === undefined ? site : currentSite(raw, id);
  if (running?.environments[env] === undefined || credentialUseHash(running, env) !== hash) {
    console.log("注意: 今の世代の設定とは、使い道が違います（既定値を変えた版など）。このハッシュは、この版をデプロイした後の撮影と一致します。書いてからデプロイが終わるまで撮れないので、毎日の見守りを避け、デプロイに続けて流してください（vg-pin を確かめない版が動いている間は、先に流しても撮れます）");
  }
  console.log("上の中身を確かめたら、デプロイ担当が次のコマンドを流します:");
  // vg-pin だけを書かせないのは、gcloud の --update-annotations が、渡さなかった vg-origin を消すため（文書に無く、gcloud 556.0.0 の実装で確かめた）
  for (const name of names) {
    console.log(`gcloud secrets update ${name} '--update-annotations=vg-origin=${origin},vg-pin=${hash}' --project=<プロジェクト ID> --impersonate-service-account=vg-tf-admin@<プロジェクト ID>.iam.gserviceaccount.com`);
  }
}

/** 対象のサイトだけを確かめないのは、id や枠が重なった世代で、別のサイトの設定に印を付けさせないため */
function sitesFrom(sources: readonly unknown[], retired: Parameters<typeof buildGeneration>[0]["retired"]): readonly SiteConfig[] {
  const slots = sources.flatMap((s) => slottedSchema.safeParse(s).data?.slot ?? []);
  const built = buildGeneration({ sources, mattermostUsers: {}, retired, activated: {}, slots });
  if (Result.isFailure(built)) throw new Error(generationErrorText(built.error));
  return built.value.sites;
}

/** 今のスキーマに通らないときに例外にしないのは、デプロイが sources から作り直せば直るため */
function currentSite(raw: unknown, id: string): SiteConfig | undefined {
  const sites = z.object({ sites: z.array(z.unknown()) }).safeParse(raw).data?.sites ?? [];
  const parsed = parseSite(sites.find((s) => idSchema.safeParse(s).data?.id === id));
  return Result.isSuccess(parsed) ? parsed.value : undefined;
}

/**
 * 値をそのまま出さないのは、画面で入れた値で、端末の表示が書き替わったり、見た目と違う中身を確かめたりしないようにするため。改行と字下げだけは残す。
 * 危ない文字を並べないのは、見えない文字・似た文字・右から左へ書く文字を並べきれないため
 */
function printable(text: string): string {
  return text.replace(/[^\n -~\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー、。「」（）：・]|(?<![ \n]) {2,}/gu, (c) => Array.from({ length: c.length }, (_, i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, "0")}`).join(""));
}

async function checkConfigAndPrint(whenUsersMissing: string): Promise<ConfigCheck> {
  const sitesDir = values.sites ?? SITES_DIR;
  const usersPath = values.users ?? MATTERMOST_USERS_PATH;
  const c = await checkConfig(sitesDir, usersPath);
  if (c.sites.kind === "unreadable") console.error(`NG   ${sitesDir} を読めません: ${c.sites.text}`);
  const files = c.sites.kind === "listed" ? c.sites.files : [];
  if (c.sites.kind === "listed" && !files.some((s) => s.file.endsWith(".yaml"))) console.error(`NG   ${sitesDir} にサイト設定（*.yaml）がありません`);
  for (const s of files) {
    if (s.kind === "ok") console.log(`ok   ${s.file}`);
    else console.error(`NG   ${s.file}\n${s.text}`);
  }
  if (c.users.kind === "ok") console.log(`ok   ${usersPath}`);
  else if (c.users.kind === "missing") console.log(`--   ${usersPath} がありません（${whenUsersMissing}）`);
  else console.error(`NG   ${usersPath}\n${c.users.text}`);
  return c;
}
