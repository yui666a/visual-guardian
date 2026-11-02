import { loadSite, listSiteFiles } from "./config.ts";

const dir = process.argv[2] ?? "config/sites";
const files = await listSiteFiles(dir);
if (files.length === 0) console.error(`NG   ${dir} にサイト設定（*.yaml）がありません`);
let failed = files.length === 0 ? 1 : 0;
for (const file of files) {
  try {
    await loadSite(file);
    console.log(`ok   ${file}`);
  } catch (e) {
    failed++;
    console.error(`NG   ${file}\n${e instanceof Error ? e.message : String(e)}`);
  }
}
process.exitCode = failed ? 1 : 0;
