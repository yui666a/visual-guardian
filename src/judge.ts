import { assertNever } from "./assert-never.ts";
import { BaselineKey } from "./baseline-key.ts";
import { compare, decodePng, drawRegions, encodePng, type DiffOptions } from "./diff.ts";
import type { PageResult } from "./result.ts";
import type { Shot } from "./shoot.ts";

const REGION_LIMIT = 50;

/** run のフォルダに書く画像。name は PageResult.files に入れたファイル名。 */
export type ImageFile = Readonly<{ name: string; data: Buffer }>;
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
  const page = {
    key, url: shot.url, viewport: shot.viewport, shots: shot.shots,
    ...(shot.httpStatus !== undefined ? { httpStatus: shot.httpStatus } : {}),
    ...(shot.finalUrl ? { finalUrl: shot.finalUrl } : {}),
    ...(shot.error ? { error: shot.error } : {}),
    blocked: shot.blocked, failedResources: shot.failedResources, consoleErrors: shot.consoleErrors,
  };
  if (shot.kind === "unconfirmed") {
    switch (shot.reason) {
      case "unstable":
        return {
          page: { ...page, kind: "unconfirmed", reason: shot.reason, files: { after: name.after, diff: name.diff } },
          images: [{ name: name.after, data: shot.image }, { name: name.diff, data: shot.unstableDiff }],
        };
      case "too_tall":
      case "too_large":
        return {
          page: { ...page, kind: "unconfirmed", reason: shot.reason, files: { after: name.after } },
          images: [{ name: name.after, data: shot.image }],
        };
      case "http_error":
      case "off_origin":
      case "error":
        return { page: { ...page, kind: "unconfirmed", reason: shot.reason, files: {} }, images: [] };
      default:
        return assertNever(shot);
    }
  }

  const after = { name: name.after, data: shot.image };
  // 読めない基準画像（adopt を途中で止めて壊れた PNG）は、基準画像が無いものとして扱い、撮った結果を捨てない
  const before = baselinePng ? tryDecode(baselinePng) : undefined;
  if (!baselinePng || !before) return { page: { ...page, kind: "new", files: { after: name.after } }, images: [after] };
  const taken = decodePng(shot.image);
  const d = compare(before, taken, opt);
  if (!d.changed) return { page: { ...page, kind: "unchanged", files: { after: name.after } }, images: [after] };
  return {
    page: {
      ...page, kind: "changed", files: { after: name.after, before: name.before, diff: name.diff },
      regions: d.regions.slice(0, REGION_LIMIT), regionCount: d.regions.length,
    },
    images: [after, { name: name.before, data: baselinePng }, { name: name.diff, data: encodePng(drawRegions(taken, d.regions)) }],
  };
}
