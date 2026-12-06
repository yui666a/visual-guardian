import { createHash } from "node:crypto";
import { z } from "zod";
import { viewportSchema, type Viewport } from "@vg/shared/config";

const BaselineKeyBrand = Symbol();
const schema = z.string().regex(new RegExp(`^[0-9a-f]{32}_(${viewportSchema.options.join("|")})$`)).brand<typeof BaselineKeyBrand>();

/** 基準画像の鍵。`baselines/` と run のフォルダの画像のファイル名にも使う。 */
export type BaselineKey = z.infer<typeof schema>;

export const BaselineKey = {
  schema,
  of: (url: string, viewport: Viewport): BaselineKey => {
    const pageKey = createHash("sha256").update(url).digest("hex").slice(0, 32);
    return schema.parse(`${pageKey}_${viewport}`);
  },
} as const;
