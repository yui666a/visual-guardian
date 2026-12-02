import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { BaselineKey } from "../src/baseline-key.ts";
import { RunId } from "../src/run-id.ts";
import { adopt, baselineFile, readBaselines, runDir, siteDir, type BaselineEntry, type PageResult } from "../src/store.ts";

const SITE = "fx";
const OLD_RUN = RunId.schema.parse("20261101-090000");
const RUN = RunId.schema.parse("20261103-090000");
const NOW = new Date("2026-11-03T01:00:00.123Z");

const entry = (path: string) => ({ url: `https://www.example.co.jp${path}`, viewport: "desktop", runId: OLD_RUN }) as const satisfies BaselineEntry;
const key = (path: string) => BaselineKey.of(entry(path).url, "desktop");
const page = (path: string, outcome: PageResult["outcome"]): PageResult => ({
  key: key(path), url: entry(path).url, viewport: "desktop", outcome, files: outcome === "missing" ? {} : { after: `${key(path)}.png` },
});

let workDir: string;
// data/ はカレントディレクトリからの相対パスなので、一時フォルダに移ってリポジトリの data/ を汚さない
before(async () => {
  workDir = await mkdtemp(join(tmpdir(), "vg-store-"));
  process.chdir(workDir);
});
after(() => rm(workDir, { recursive: true, force: true }));

/** /kept と /gone の基準画像があり、run では /kept が変わり、/new ができ、/gone が無くなった状態を作る。 */
beforeEach(async () => {
  await rm("data", { recursive: true, force: true });
  await mkdir(join(siteDir(SITE), "baselines"), { recursive: true });
  await mkdir(runDir(SITE, RUN), { recursive: true });
  for (const path of ["/kept", "/gone"]) await writeFile(baselineFile(SITE, key(path)), `old ${path}`);
  await writeFile(join(siteDir(SITE), "baselines.json"), JSON.stringify({ [key("/kept")]: entry("/kept"), [key("/gone")]: entry("/gone") }, null, 2));
  for (const path of ["/kept", "/new"]) await writeFile(join(runDir(SITE, RUN), `${key(path)}.png`), `new ${path}`);
  await writeFile(join(runDir(SITE, RUN), "result.json"), JSON.stringify({
    runId: RUN, siteId: SITE, siteName: "テスト", startedAt: "", finishedAt: "",
    pages: [page("/kept", "changed"), page("/new", "new"), page("/gone", "missing")],
  }));
});

test("退避には採用前の一覧と画像が入り、README の手順で戻すと採用前と同じになる", async () => {
  const before = await readBaselines(SITE);
  const { backup } = await adopt(SITE, RUN, NOW);
  assert.deepEqual([...(await readBaselines(SITE)).keys()].sort(), [key("/kept"), key("/new")].sort());

  for (const name of ["baselines", "baselines.json"]) {
    await rm(join(siteDir(SITE), name), { recursive: true });
    await cp(join(backup, name), join(siteDir(SITE), name), { recursive: true });
  }
  assert.deepEqual(await readBaselines(SITE), before);
  assert.equal(await readFile(baselineFile(SITE, key("/kept")), "utf8"), "old /kept");
  assert.equal(await readFile(baselineFile(SITE, key("/gone")), "utf8"), "old /gone");
});
