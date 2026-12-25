import { Result } from "@praha/byethrow";
import { z } from "zod";
import { assertNever } from "./assert-never.ts";
import { assignSlot, idSchema, parseSite, siteSchema, slotSchema, type InvalidSite, type MattermostUsers, type SiteConfig } from "./config.ts";

/**
 * 枠の片付けの記録。サイトを外した removed と、使い続けている枠でデプロイ担当のシークレットを設定から減らした secrets_dropped。
 * 枠を空きに戻す時期と、外した id を使い回さないことを決めるために残す
 */
export const retiredSchema = z.strictObject({
  siteId: idSchema,
  slot: slotSchema,
  reason: z.enum(["removed", "secrets_dropped"]),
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
  // 作るとき（buildGeneration）だけに任せないのは、同じ枠の 2 サイトを撮ると、撮影ジョブの権限と出力の分離が崩れるため
  sites: z
    .array(siteSchema)
    .refine((sites) => new Set(sites.map((s) => s.id)).size === sites.length, "サイト id が重複しています")
    .refine((sites) => new Set(sites.map((s) => s.slot)).size === sites.length, "同じ枠を 2 つのサイトが使っています"),
  mattermostUsers: z.record(z.string(), z.string()),
  retired: z.array(retiredSchema).default([]),
  // サイトの欄に入れないのは、撮る中身と関係が無く、設定が変わったかの判定（configHash）に混ぜないため
  /** 見守りを始めた日時。その日の完了確認から外すのに使う */
  activated: z.record(idSchema, z.iso.datetime()).default({}),
});
export type Generation = z.output<typeof generationSchema>;

const idOf = (source: unknown): string => String(z.looseObject({ id: z.unknown() }).safeParse(source).data?.id);

/** slot の無い設定に、サイト id の順に s01 から枠を割り当てる。移行のコマンドと、移行の前の世代の読み取りで共有する */
export const assignSlots = (sources: readonly unknown[]): readonly unknown[] =>
  [...sources].sort((a, b) => (idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0)).map((source, i) => assignSlot(source, `s${String(i + 1).padStart(2, "0")}`));

/** 移行の前の世代（どのサイトにも slot が無い）か。この世代で画面から保存すると、YAML からの移行ができなくなる */
export const isBeforeSlots = (raw: unknown): boolean => beforeSlotsSchema.safeParse(raw).success;

const beforeSlotsSchema = z.looseObject({ sources: z.undefined().optional(), sites: z.array(z.looseObject({ slot: z.undefined().optional() })) });

/**
 * 保存した世代を検証して読む。形が崩れていれば例外。
 * 移行の前の世代（どのサイトにも slot が無い）だけは、枠を割り当ててから検証する。枠の版をデプロイしてから設定を切り替えるまで、
 * 今の版が前の世代を読むため。この読み替えは移行の後に消す
 */
export function parseGeneration(raw: unknown): Generation {
  const before = beforeSlotsSchema.safeParse(raw);
  if (!before.success) return generationSchema.parse(raw);
  const assigned = assignSlots(before.data.sites);
  return generationSchema.parse({ ...before.data, sources: assigned, sites: assigned });
}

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
  activated: Readonly<Record<string, string>>;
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
  return Result.succeed({
    sources: [...input.sources], sites, mattermostUsers: { ...input.mattermostUsers }, retired: [...input.retired],
    activated: Object.fromEntries(Object.entries(input.activated).filter(([id]) => sites.some((s) => s.id === id))),
  });
}
