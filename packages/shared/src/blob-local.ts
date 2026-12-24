import { createHash } from "node:crypto";
import { mkdir, open, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { BlobPurpose, BlobStore, BlobStores, CopyOnce } from "./blob.ts";
import { isMissingFile } from "./missing-file.ts";

const versionOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
// ENOTDIR も無いものとして扱うのは、Cloud Storage にはフォルダが無く、ファイルの下を指すパスも単に「無い」になるため
const undefinedIfMissing = (e: unknown): undefined => {
  if (isMissingFile(e) || (e instanceof Error && "code" in e && e.code === "ENOTDIR")) return undefined;
  throw e;
};
/** フォルダは、Cloud Storage と同じく無いものとして扱う */
const fileSize = async (full: string): Promise<number | undefined> => {
  const s = await stat(full).catch(undefinedIfMissing);
  return s?.isFile() ? s.size : undefined;
};
const isExisting = (e: unknown): boolean => e instanceof Error && "code" in e && e.code === "EEXIST";

const pathIn = (root: string, path: string): string => {
  const full = resolve(root, path);
  if (!full.startsWith(resolve(root) + sep)) throw new Error(`${path} はストレージのフォルダの外を指しています`);
  return full;
};

/**
 * 手元のフォルダのストレージ（開発用）。版は中身の sha256。
 * 一時ファイルに書いてから置き換えないのは、開発用で、途中で落ちたときと、同時に書いているときに、書きかけが見えることを受け入れるため
 */
export function localBlobStore(root: string): BlobStore {
  const put = async (path: string, bytes: Uint8Array, flag: "w" | "wx"): Promise<void> => {
    const full = pathIn(root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, bytes, { flag });
  };
  return {
    read: async (path, maxBytes, version) => {
      const full = pathIn(root, path);
      const size = await fileSize(full);
      if (size === undefined) return { kind: "not_found" };
      if (size > maxBytes) return { kind: "too_large" };
      const bytes = await readFile(full);
      return version !== undefined && version !== versionOf(bytes) ? { kind: "not_found" } : { kind: "found", bytes, version: versionOf(bytes) };
    },
    createOnce: async (path, bytes) => {
      try {
        await put(path, bytes, "wx");
        return { kind: "created", version: versionOf(bytes) };
      } catch (e) {
        if (!isExisting(e)) throw e;
        const existing = await readFile(pathIn(root, path));
        return { kind: "exists", version: versionOf(existing), bytes: existing };
      }
    },
    write: (path, bytes) => put(path, bytes, "w"),
    // ponytail: 版を比べてから置き換えるまでの間の書き換えは見逃す。開発用で、同時に設定を変える人がいないため。要るなら、ファイルのロックを取る
    replaceIf: async (path, bytes, _contentType, ifVersion) => {
      const full = pathIn(root, path);
      const now = await readFile(full).catch(undefinedIfMissing);
      if (now === undefined || versionOf(now) !== ifVersion) return "conflict";
      const next = `${full}.${process.pid}.tmp`;
      await writeFile(next, bytes);
      await rename(next, full);
      return "replaced";
    },
    exists: async (path) => (await fileSize(pathIn(root, path))) !== undefined,
    open: async (path) => {
      const full = pathIn(root, path);
      return (await fileSize(full)) === undefined ? undefined : (await open(full).catch(undefinedIfMissing))?.createReadStream();
    },
  };
}

// COPYFILE_EXCL で写さないのは、OS によって写し元の時刻を引き継ぎ、「写しを作った時刻」を返せなくなりうるため
const localCopyOnce = (from: string, to: string): CopyOnce => async (src, dst) => {
  const read = await localBlobStore(from).read(src, Infinity);
  if (read.kind !== "found") return { kind: "source_missing" };
  const made = await localBlobStore(to).createOnce(dst, read.bytes, "");
  const createdAt = (await stat(pathIn(to, dst))).mtime;
  return made.kind === "created" ? { kind: "created", version: made.version, createdAt } : { kind: "exists", createdAt };
};

/** 用途ごとに `<dir>/<用途>` のフォルダを使う */
export const localBlobStores = (dir: string): BlobStores => {
  const at = (purpose: BlobPurpose): string => join(dir, purpose);
  return {
    capture: localBlobStore(at("capture")),
    artifacts: localBlobStore(at("artifacts")),
    baselines: localBlobStore(at("baselines")),
    config: localBlobStore(at("config")),
    copyToBaselines: localCopyOnce(at("artifacts"), at("baselines")),
  };
};
