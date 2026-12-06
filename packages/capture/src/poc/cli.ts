import { parseArgs } from "node:util";
import { join } from "node:path";
import { Result } from "@praha/byethrow";
import { loadSiteById, siteErrorText, SITES_DIR } from "@vg/shared/config";
import { buildMessage, exitCode, notify, notifyEnvErrorText, parseNotifyEnv } from "./notify.ts";
import { RunId, runIdErrorText } from "./run-id.ts";
import { runSite } from "./run.ts";
import { noProdText, pocSite } from "./site.ts";
import { adopt, adoptErrorText, runDir } from "./store.ts";

const USAGE = `使い方:
  pnpm vg run --site <id>                   撮って比べ、report.html を作り、通知する
  pnpm vg adopt --site <id> --run <runId>   その実行の新しいページと変化ありを基準画像にする`;

const { positionals, values } = parseArgs({ allowPositionals: true, options: { site: { type: "string" }, run: { type: "string" } } });
const [command] = positionals;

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
  if (command === "run" && values.site) {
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
  } else if (command === "adopt" && values.site && values.run) {
    const loaded = await loadSiteById(SITES_DIR, values.site);
    if (Result.isFailure(loaded)) return stop(siteErrorText(loaded.error));
    const site = loaded.value;
    const runId = RunId.parse(values.run);
    if (Result.isFailure(runId)) return stop(runIdErrorText(runId.error));
    const r = await adopt(site.id, runId.value);
    if (Result.isFailure(r)) return stop(adoptErrorText(r.error));
    console.log(`基準画像を ${r.value.adopted} 件採用し、${r.value.removed} 件外しました。この adopt を始める直前の状態は ${r.value.backup} にあります。`);
  } else {
    console.error(USAGE);
    process.exitCode = 2;
  }
}
