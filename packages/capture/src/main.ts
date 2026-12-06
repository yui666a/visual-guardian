import { decodePng } from "@vg/shared/diff";
import type { Browser } from "playwright";
import { launch } from "./browser.ts";

const MODES = new Set(["prepare", "capture", "ingest", "finalize", "check-daily", "unlock", "cleanup"]);
const USAGE = `使い方: node packages/capture/src/main.ts <${[...MODES].join("|")}> [引数...]
       node packages/capture/src/main.ts --self-check   Chromium を sandbox 付きで起動して 1 枚撮る`;

const [mode] = process.argv.slice(2);
if (mode === "--self-check") await selfCheck();
else if (mode !== undefined && MODES.has(mode)) {
  console.error(`${mode} はまだ実装していません`);
  process.exitCode = 1;
} else {
  console.error(USAGE);
  process.exitCode = 2;
}

// ネットワークに出ないページを撮るのは、vg-ops の疎通確認（デプロイの手順）が外のサイトの状態に左右されないため
async function selfCheck(): Promise<void> {
  try {
    const browser = await launch();
    const shot = await shootBlankPage(browser).finally(() => browser.close());
    console.log(`ok chromium ${browser.version()} ${shot}`);
  } catch (e) {
    console.error(`self-check に失敗しました: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}

async function shootBlankPage(browser: Browser): Promise<string> {
  const page = await browser.newPage();
  await page.setContent("<h1>visual-guardian</h1>");
  return `${decodePng(await page.screenshot()).width}px`;
}
