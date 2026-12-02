/** ファイルかフォルダが無い（ENOENT）ことを表す例外か。 */
export const isMissingFile = (e: unknown): boolean => e instanceof Error && "code" in e && e.code === "ENOENT";
