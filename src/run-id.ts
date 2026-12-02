import { z } from "zod";

const RunIdBrand = Symbol();
const schema = z.string().regex(/^\d{8}-\d{6}$/).brand<typeof RunIdBrand>();

/** 日本時間の YYYYMMDD-HHmmss。run のフォルダの名前と、退避の名前の時刻に使う。 */
export type RunId = z.infer<typeof schema>;

export const RunId = {
  schema,
  fromDate: (now: Date): RunId => {
    const j = new Date(now.getTime() + 9 * 3600_000).toISOString();
    return schema.parse(`${j.slice(0, 4)}${j.slice(5, 7)}${j.slice(8, 10)}-${j.slice(11, 13)}${j.slice(14, 16)}${j.slice(17, 19)}`);
  },
} as const;
