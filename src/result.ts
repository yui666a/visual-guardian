import type { BaselineKey } from "./baseline-key.ts";
import type { Blocked } from "./browser.ts";
import type { Viewport } from "./config.ts";
import type { Region } from "./diff.ts";
import type { RunId } from "./run-id.ts";
import type { Capped } from "./shoot.ts";
import type { SitemapFailure } from "./urls.ts";

/** ページの結果の種類。結果の画面と通知は、この順に並べる。 */
export const PAGE_OUTCOMES = ["changed", "unconfirmed", "new", "missing", "unchanged"] as const;
export type PageOutcome = (typeof PAGE_OUTCOMES)[number];

type PageId = Readonly<{ key: BaselineKey; url: string; viewport: Viewport }>;

/** 撮影の記録。 */
export type PageRecord = Readonly<{
  shots: number;
  httpStatus?: number;
  finalUrl?: string;
  error?: string;
  blocked: Capped<Blocked>;
  failedResources: Capped<string>;
  consoleErrors: Capped<string>;
}>;

// files は run のフォルダの中の画像のファイル名。無い画像を「undefined の項目」にするのは、ほかの枝と合わせて読むと string | undefined になり、確かめ忘れが型エラーになるため
export type UnchangedPage = PageId & PageRecord & Readonly<{ kind: "unchanged"; files: Readonly<{ after: string }> }>;
export type NewPage = PageId & PageRecord & Readonly<{ kind: "new"; files: Readonly<{ after: string }> }>;
/** regions は最大 50 件。regionCount は切る前の件数。 */
export type ChangedPage = PageId & PageRecord & Readonly<{
  kind: "changed";
  files: Readonly<{ after: string; before: string; diff: string }>;
  regions: readonly Region[];
  regionCount: number;
}>;
export type MissingPage = PageId & Readonly<{ kind: "missing"; files: Readonly<{ before: string }> | Readonly<{ before?: undefined }> }>;
export type UnconfirmedPage = PageId & PageRecord & Readonly<{ kind: "unconfirmed" }> & (
  | Readonly<{ reason: "unstable"; files: Readonly<{ after: string; diff: string }> }>
  | Readonly<{ reason: "too_tall" | "too_large"; files: Readonly<{ after: string; diff?: undefined }> }>
  | Readonly<{ reason: "http_error" | "off_origin" | "error"; files: Readonly<{ after?: undefined; diff?: undefined }> }>
);
export type PageResult = ChangedPage | UnconfirmedPage | NewPage | MissingPage | UnchangedPage;

type NotCovered<T extends never> = T;
// 並びと PageResult の片方にだけ種類を足すと、ここが型エラーになる（結果の画面と件数から黙って消えないため）
export type _AllOutcomesListed = NotCovered<Exclude<PageResult["kind"], PageOutcome> | Exclude<PageOutcome, PageResult["kind"]>>;

type RunHead = Readonly<{ runId: RunId; siteId: string; siteName: string; startedAt: string; finishedAt: string }>;
export type CompletedRun = RunHead & Readonly<{
  kind: "completed";
  urlCount: number;
  selectedCount: number;
  offOriginCount: number;
  skippedCount: number;
  pages: readonly PageResult[];
}>;
export type SitemapFailedRun = RunHead & Readonly<{ kind: "sitemap_failed"; sitemapFailure: SitemapFailure }>;
/** result.json に書く、run の結果。 */
export type RunResult = CompletedRun | SitemapFailedRun;
