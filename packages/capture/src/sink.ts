import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SaveOptions } from "@google-cloud/storage";

/** 撮影の出力の書き込み先。name は出力フォルダからの相対の名前（例 `manifest.json`、`<pageKey>_anon_desktop.png`）。同じ名前に違う中身を書くと失敗する（上書きしない）。同じ中身の 2 回目は、GCS では成功し、手元のフォルダでは失敗する。 */
export type Sink = { put(name: string, data: Buffer | string, contentType: string): Promise<void> };

/** @google-cloud/storage の Bucket のうち、使う部分だけ（テストで差し替える）。 */
export type GcsBucket = {
  file(name: string, options?: { generation?: string }): {
    save(data: Buffer | string, options: SaveOptions): Promise<void>;
    getMetadata(): Promise<[{ md5Hash?: string }, unknown]>;
    download(): Promise<[Buffer]>;
  };
};

/** GCS の 1 回の要求の上限と、put 1 回（再試行と 412 の後の確認を合わせて）の上限。撮影ジョブは、締め切りの put 1 回の上限だけ前からは画像を書かない。 */
export const GCS_REQUEST_TIMEOUT_MS = 60_000;
export const GCS_PUT_LIMIT_MS = 240_000;

/** 手元のフォルダに書く（手元の確認とテスト用）。 */
export function localSink(dir: string): Sink {
  return {
    async put(name, data) {
      const path = join(dir, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, data, { flag: "wx" });
    },
  };
}

const isPreconditionFailed = (e: unknown) => typeof e === "object" && e !== null && "code" in e && e.code === 412;

/**
 * GCS の prefix（末尾は /）の下に、上書きできない作成（ifGenerationMatch: 0）で書く（計画 2.1-4）。
 * 412（既にある）のときは、既にあるものの MD5 が同じなら成功にする。クライアントの再試行より前の要求で作れていた場合に 412 になるため。
 * 中身が違えば失敗にする（同じ名前を 2 回書く誤りで、先に書いた画像が黙って残らないように）。
 */
export function gcsSink(bucket: GcsBucket, prefix: string, limitMs = GCS_PUT_LIMIT_MS): Sink {
  if (!prefix.endsWith("/")) throw new Error(`出力先の prefix は / で終えてください: ${prefix}`);
  const write = async (name: string, data: Buffer | string, contentType: string) => {
    const file = bucket.file(`${prefix}${name}`);
    try {
      await file.save(data, { contentType, resumable: false, preconditionOpts: { ifGenerationMatch: 0 } });
    } catch (e) {
      if (!isPreconditionFailed(e)) throw e;
      const [existing] = await file.getMetadata();
      if (existing.md5Hash !== createHash("md5").update(data).digest("base64")) throw new Error(`${prefix}${name} は既に別の中身で作られています`, { cause: e });
    }
  };
  return {
    // ライブラリの再試行の上限は、再試行するかを決めるときにしか見られず、送信中の要求や 412 の後の確認は止めないので、put の全体を壁時計で打ち切る。
    // 打ち切っても裏の要求は止めない（ライブラリに止める口が無い）ので、打ち切った書き込みが後から成功して、ファイルが残ることはある
    async put(name, data, contentType) {
      const work = write(name, data, contentType);
      work.catch(() => {});
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${prefix}${name} の書き込みが ${limitMs}ms で終わりませんでした`)), limitMs);
      });
      await Promise.race([work, expired]).finally(() => clearTimeout(timer));
    },
  };
}

/** prepare が記録した世代の config.json だけを読む（spec §4.1。実行の途中で書き換えられた世代を読まないため）。 */
export async function readGcsConfig(bucket: GcsBucket, path: string, generation: string): Promise<Buffer> {
  // ライブラリは generation を数に直し、0 や読めない値なら世代を指定せずに最新を読むので、渡す前に確かめる
  if (!/^[1-9][0-9]*$/.test(generation) || !Number.isSafeInteger(Number(generation))) throw new Error(`config.json の世代が不正です: ${generation}`);
  const [data] = await bucket.file(path, { generation }).download();
  return data;
}
