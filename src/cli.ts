import { parseArgs } from "node:util";
import { join } from "node:path";
import { loadSiteById, sitesDir } from "./config.ts";
import { buildMessage, exitCode, notify } from "./notify.ts";
import { runSite } from "./run.ts";
import { adopt, runDir } from "./store.ts";

const USAGE = `使い方:
  npm run vg -- run --site <id>              撮って比べ、report.html を作り、通知する
  npm run vg -- adopt --site <id> --run <runId>   その実行の新しいページと変化ありを基準画像にする`;

const { positionals, values } = parseArgs({ allowPositionals: true, options: { site: { type: "string" }, run: { type: "string" } } });
const [command] = positionals;

// 設定を読めずに止まったときは、まだ何も書いていないので、やり直しや戻し方の案内を出さない
let siteLoaded = false;
try {
  await main();
} catch (e) {
  console.error(`止まりました: ${e instanceof Error ? e.message : String(e)}`);
  if (siteLoaded && command === "run") console.error("もう一度 run してください（途中で止まった run は採用できません）。");
  if (siteLoaded && command === "adopt") console.error("もう一度 adopt するか、README の手順で採用前の状態に戻してください。");
  process.exitCode = 1;
}

async function main(): Promise<void> {
  if (command === "run" && values.site) {
    const site = await loadSiteById(sitesDir(), values.site);
    siteLoaded = true;
    const result = await runSite(site);
    const posted = await notify(buildMessage(result));
    console.log(`結果の画面: ${join(runDir(site.id, result.runId), "report.html")}`);
    process.exitCode = exitCode(result, posted);
  } else if (command === "adopt" && values.site && values.run) {
    const site = await loadSiteById(sitesDir(), values.site);
    siteLoaded = true;
    const r = await adopt(site.id, values.run);
    console.log(`基準画像を ${r.adopted} 件採用し、${r.removed} 件外しました。採用前の状態は ${r.backup} にあります。`);
  } else {
    console.error(USAGE);
    process.exitCode = 2;
  }
}
