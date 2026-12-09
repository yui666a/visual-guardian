import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { join } from "node:path";
import { Result } from "@praha/byethrow";
import { buildBundle, bundleErrorText, checkConfig, checkPassed, loadSiteById, MATTERMOST_USERS_PATH, siteErrorText, SITES_DIR, type ConfigCheck } from "@vg/shared/config";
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
  pnpm vg config build --out <path> [--sites <dir>] [--users <path>]
                                            検証して、本番の設定（sites.json）を書く
  pnpm vg rediff --project <projectId> --run <runId> [--site <siteId>] [閾値のオプション]
                                            保存済みの画像を別の閾値で比べ直す（pnpm vg rediff で詳しい使い方）`;

// rediff の引数は rediff.ts が自分の表で読む。ここの表に混ぜると、run・adopt に渡した閾値のオプションを黙って受け付けるため
const rediffArgs = process.argv[2] === "rediff" ? process.argv.slice(3) : undefined;
const { positionals, values } = parseArgs({ args: rediffArgs === undefined ? process.argv.slice(2) : [], allowPositionals: true, options: { site: { type: "string" }, run: { type: "string" }, sites: { type: "string" }, users: { type: "string" }, out: { type: "string" } } });
const [command, subcommand] = positionals;
// run と adopt で config のオプションを黙って無視しないのは、--sites で別の置き場所を読んだつもりでも config/sites を撮るため
const configOptionGiven = values.sites !== undefined || values.users !== undefined || values.out !== undefined;

// run のフォルダを作る前に止まったときは、途中で止まった run が無いので、やり直しの案内を出さない
let runStarted = false;
const stop = (text: string): void => {
  console.error(`止まりました: ${text}`);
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
  } else if (command === "config" && positionals.length === 2 && subcommand === "build" && values.out) {
    const bundle = buildBundle(await checkConfigAndPrint("本番の設定は作りません"));
    if (Result.isFailure(bundle)) return stop(bundleErrorText(bundle.error));
    await writeFile(values.out, JSON.stringify(bundle.value, null, 2) + "\n");
    console.log(`${values.out} に ${bundle.value.sites.length} サイトを書きました`);
  } else {
    console.error(USAGE);
    process.exitCode = 2;
  }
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
