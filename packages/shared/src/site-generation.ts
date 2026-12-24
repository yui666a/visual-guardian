import { Result } from "@praha/byethrow";
import { z } from "zod";
import { assertNever } from "./assert-never.ts";
import { idSchema, parseSite, siteSchema, slotSchema, type InvalidSite, type MattermostUsers, type SiteConfig } from "./config.ts";

/** サイトが離れた枠（外した removed、別の枠へ移した moved）。枠を空きに戻す時期と、外した id を使い回さないことを決めるために残す */
export const retiredSchema = z.strictObject({
  siteId: idSchema,
  slot: slotSchema,
  reason: z.enum(["removed", "moved"]),
  removedAt: z.iso.datetime(),
  cleanupRequired: z.boolean(),
  cleanedAt: z.iso.datetime().optional(),
  cleanedBy: z.string().optional(),
});
export type Retired = z.output<typeof retiredSchema>;

/**
 * 設定の世代。sources は利用者が書いた形、sites は既定値を埋めて検査を通した形。
 * strictObject にしないのは、最上位の欄を知らない版でも読めるようにするため（サイトと retired の中の知らない欄は拒む）
 */
export const generationSchema = z.object({
  sources: z.array(z.unknown()),
  sites: z.array(siteSchema),
  mattermostUsers: z.record(z.string(), z.string()),
  retired: z.array(retiredSchema).default([]),
});
export type Generation = z.output<typeof generationSchema>;

export type GenerationError =
  | Readonly<{ kind: "invalid_site"; index: number; issues: InvalidSite["issues"] }>
  | Readonly<{ kind: "duplicate_id"; siteId: string }>
  | Readonly<{ kind: "duplicate_slot"; slot: string }>
  | Readonly<{ kind: "unknown_slot"; slot: string }>
  | Readonly<{ kind: "retired_id"; siteId: string }>;

export function generationErrorText(e: GenerationError): string {
  switch (e.kind) {
    case "invalid_site":
      return `${e.index + 1} 番目のサイトの設定に誤りがあります\n${JSON.stringify(e.issues, null, 2)}`;
    case "duplicate_id":
      return `サイト id ${e.siteId} が重複しています`;
    case "duplicate_slot":
      return `枠 ${e.slot} を 2 つのサイトが使っています`;
    case "unknown_slot":
      return `枠 ${e.slot} はありません`;
    case "retired_id":
      return `サイト id ${e.siteId} は、外したサイトが使っていました。記録と基準画像が残っているので、別の id にしてください`;
    default:
      return assertNever(e);
  }
}

export function buildGeneration(input: Readonly<{
  sources: readonly unknown[];
  mattermostUsers: MattermostUsers;
  retired: readonly Retired[];
  slots: readonly string[];
}>): Result.Result<Generation, GenerationError> {
  const sites: SiteConfig[] = [];
  for (const [index, source] of input.sources.entries()) {
    const parsed = parseSite(source);
    if (Result.isFailure(parsed)) return Result.fail({ kind: "invalid_site", index, issues: parsed.error.issues });
    const { id: siteId, slot } = parsed.value;
    if (sites.some((s) => s.id === siteId)) return Result.fail({ kind: "duplicate_id", siteId });
    if (sites.some((s) => s.slot === slot)) return Result.fail({ kind: "duplicate_slot", slot });
    if (!input.slots.includes(slot)) return Result.fail({ kind: "unknown_slot", slot });
    if (input.retired.some((r) => r.siteId === siteId && r.reason === "removed")) return Result.fail({ kind: "retired_id", siteId });
    sites.push(parsed.value);
  }
  return Result.succeed({ sources: [...input.sources], sites, mattermostUsers: { ...input.mattermostUsers }, retired: [...input.retired] });
}
