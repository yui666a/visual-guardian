import { BaselineKey } from "./baseline-key.ts";
import { compare, decodePng, drawRegions, encodePng, type DiffOptions } from "./diff.ts";
import type { Shot } from "./shoot.ts";
import type { PageResult } from "./store.ts";

const REGION_LIMIT = 50;

/** run のフォルダに書く画像。name は PageResult.files に入れたファイル名。 */
export type ImageFile = Readonly<{ name: string; data: Buffer }>;
// page を outcome ごとの判別共用体にしないのは、PageResult が result.json の形として store・report・notify に共有されているから
export type Judgement = Readonly<{ page: PageResult; images: readonly ImageFile[] }>;

const tryDecode = (png: Buffer) => {
  try {
    return decodePng(png);
  } catch {
    return undefined;
  }
};

/** 撮った結果と基準画像（無ければ undefined）から、ページの結果と run のフォルダに書く画像を決める。 */
export function judgeShot(shot: Shot, baselinePng: Buffer | undefined, opt: DiffOptions): Judgement {
  const key = BaselineKey.of(shot.url, shot.viewport);
  const name = { after: `${key}.png`, before: `${key}.before.png`, diff: `${key}.diff.png` };
  const afterFiles = shot.image ? [{ name: name.after, data: shot.image }] : [];
  const page: PageResult = {
    key, url: shot.url, viewport: shot.viewport, outcome: "unconfirmed", shots: shot.shots,
    ...(shot.httpStatus !== undefined ? { httpStatus: shot.httpStatus } : {}),
    ...(shot.finalUrl ? { finalUrl: shot.finalUrl } : {}),
    ...(shot.error ? { error: shot.error } : {}),
    blocked: shot.blocked, failedResources: shot.failedResources, consoleErrors: shot.consoleErrors,
    files: shot.image ? { after: name.after } : {},
  };
  if (shot.status === "unconfirmed") {
    const diffFiles = shot.unstableDiff ? [{ name: name.diff, data: shot.unstableDiff }] : [];
    return {
      page: { ...page, files: { ...page.files, ...(shot.unstableDiff ? { diff: name.diff } : {}) }, reason: shot.reason },
      images: [...afterFiles, ...diffFiles],
    };
  }

  // 読めない基準画像（adopt を途中で止めて壊れた PNG）は、基準画像が無いものとして扱い、撮った結果を捨てない
  const before = baselinePng ? tryDecode(baselinePng) : undefined;
  if (!baselinePng || !before) return { page: { ...page, outcome: "new" }, images: afterFiles };
  const after = decodePng(shot.image!);
  const d = compare(before, after, opt);
  if (!d.changed) return { page: { ...page, outcome: "unchanged" }, images: afterFiles };
  return {
    page: {
      ...page, outcome: "changed", files: { ...page.files, before: name.before, diff: name.diff },
      regions: d.regions.slice(0, REGION_LIMIT), regionCount: d.regions.length,
    },
    images: [...afterFiles, { name: name.before, data: baselinePng }, { name: name.diff, data: encodePng(drawRegions(after, d.regions)) }],
  };
}
