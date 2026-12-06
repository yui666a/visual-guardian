import { Result } from "@praha/byethrow";
import { loadSite, listSiteFiles, siteErrorText, SITES_DIR } from "@vg/shared/config";

const dir = process.argv[2] ?? SITES_DIR;
const files = await listSiteFiles(dir).catch(() => null);
if (files === null) console.error(`NG   ${dir} を読めません`);
else if (files.length === 0) console.error(`NG   ${dir} にサイト設定（*.yaml）がありません`);
let failed = !files?.length ? 1 : 0;
const reject = (file: string, text: string): void => {
  failed++;
  console.error(`NG   ${file}\n${text}`);
};
for (const file of files ?? []) {
  try {
    const site = await loadSite(file);
    if (Result.isFailure(site)) reject(file, siteErrorText(site.error));
    else console.log(`ok   ${file}`);
  } catch (e) {
    // 例外のまま投げないのは、読めないファイルが 1 つあるだけで、残りの設定を検証できなくなるため
    reject(file, e instanceof Error ? e.message : String(e));
  }
}
process.exitCode = failed ? 1 : 0;
