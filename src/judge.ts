import { assertNever } from "./assert-never.ts";
import { BaselineKey } from "./baseline-key.ts";
import type { Viewport } from "./config.ts";
import { compare, decodePng, drawRegions, encodePng, type DiffOptions } from "./diff.ts";
import type { CompletedRun, MissingPage, PageResult } from "./result.ts";
import type { Shot } from "./shoot.ts";
import type { BaselineEntry, Baselines } from "./store.ts";

const REGION_LIMIT = 50;

/** run のフォルダに書く画像。name は PageResult.files に入れたファイル名。 */
export type ImageFile = Readonly<{ name: string; data: Buffer }>;
export type Judgement = Readonly<{ page: PageResult; images: readonly ImageFile[] }>;

/** run のフォルダに書く画像のファイル名。 */
export const imageNames = (key: BaselineKey) => ({ after: `${key}.png`, before: `${key}.before.png`, diff: `${key}.diff.png` });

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
  const name = imageNames(key);
  const page = {
    key, url: shot.url, viewport: shot.viewport, shots: shot.shots,
    ...(shot.httpStatus !== undefined ? { httpStatus: shot.httpStatus } : {}),
    ...(shot.finalUrl ? { finalUrl: shot.finalUrl } : {}),
    ...(shot.error ? { error: shot.error } : {}),
    blocked: shot.blocked, failedResources: shot.failedResources, consoleErrors: shot.consoleErrors,
  };
  switch (shot.kind) {
    case "ok": {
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
    case "unconfirmed":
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
    default:
      return assertNever(shot);
  }
}

export type MissingEntry = Readonly<{ key: BaselineKey; url: string; viewport: Viewport }>;

/** 集めた URL（maxPages で切る前）に無いか、画面幅が今の設定に無い基準画像。 */
export function missingEntries(baselines: Baselines, urls: ReadonlySet<string>, viewports: readonly Viewport[]): MissingEntry[] {
  return [...baselines]
    .filter(([, b]) => !urls.has(b.url) || !viewports.includes(b.viewport))
    .map(([key, b]) => ({ key, url: b.url, viewport: b.viewport }));
}

export function missingPage(entry: MissingEntry, hasImage: boolean): MissingPage {
  return { ...entry, kind: "missing", files: hasImage ? { before: imageNames(entry.key).before } : {} };
}

/** 採用で行うこと。file は run のフォルダの中の画像のファイル名、baselines は書き換えた後の基準画像の一覧。 */
export type AdoptPlan = Readonly<{
  copies: readonly Readonly<{ key: BaselineKey; file: string }>[];
  removes: readonly BaselineKey[];
  baselines: Baselines;
}>;

/** 実行の new・changed を基準画像にし、missing を外す（poc.md 3.5）。 */
export function planAdopt(run: CompletedRun, baselines: Baselines): AdoptPlan {
  // filter と map に分けないのは、3 つの値を 1 つの switch で作り、種類の扱い忘れを assertNever で止めるため
  const copies: { key: BaselineKey; file: string }[] = [];
  const removes: BaselineKey[] = [];
  const next = new Map<BaselineKey, BaselineEntry>(baselines);
  for (const p of run.pages) {
    switch (p.kind) {
      case "new":
      case "changed":
        copies.push({ key: p.key, file: p.files.after });
        next.set(p.key, { url: p.url, viewport: p.viewport, runId: run.runId });
        break;
      case "missing":
        removes.push(p.key);
        next.delete(p.key);
        break;
      case "unchanged":
      case "unconfirmed":
        break;
      default:
        assertNever(p);
    }
  }
  return { copies, removes, baselines: next };
}
