import { createHash } from "node:crypto";
import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { BlobPurpose, BlobStore, BlobStores, CopyOnce } from "./blob.ts";
import { isMissingFile } from "./missing-file.ts";

const versionOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const undefinedIfMissing = (e: unknown): undefined => {
  if (isMissingFile(e)) return undefined;
  throw e;
};
const isExisting = (e: unknown): boolean => e instanceof Error && "code" in e && e.code === "EEXIST";

const pathIn = (root: string, path: string): string => {
  const full = resolve(root, path);
  if (!full.startsWith(resolve(root) + sep)) throw new Error(`${path} はストレージのフォルダの外を指しています`);
  return full;
};

/**
 * 手元のフォルダのストレージ（開発用）。版は中身の sha256。
 * 一時ファイルに書いてから置き換えないのは、開発用で、途中で落ちたときの書きかけを受け入れるため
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
      const size = await stat(full).then((s) => s.size, undefinedIfMissing);
      if (size === undefined) return { kind: "not_found" };
      if (size > maxBytes) return { kind: "too_large" };
      const bytes = await readFile(full);
      return version !== undefined && version !== versionOf(bytes) ? { kind: "not_found" } : { kind: "found", bytes };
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
    exists: async (path) => (await stat(pathIn(root, path)).catch(undefinedIfMissing)) !== undefined,
    open: async (path) => (await open(pathIn(root, path)).catch(undefinedIfMissing))?.createReadStream(),
  };
}

// COPYFILE_EXCL で写さないのは、OS によって写し元の時刻を引き継ぎ、「写しを作った時刻」を返せなくなりうるため
const localCopyOnce = (from: string, to: string): CopyOnce => async (src, dst) => {
  const bytes = await readFile(pathIn(from, src)).catch(undefinedIfMissing);
  if (bytes === undefined) return { kind: "source_missing" };
  const made = await localBlobStore(to).createOnce(dst, bytes, "");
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
