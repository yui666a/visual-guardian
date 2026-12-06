/** ファイルかフォルダが無い（ENOENT）ことを表す例外か。 */
export const isMissingFile = (e: unknown): e is Error & { code: "ENOENT" } => e instanceof Error && "code" in e && e.code === "ENOENT";
