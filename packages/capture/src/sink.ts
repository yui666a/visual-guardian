import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BlobStore } from "@vg/shared/blob";

/** 撮影の出力の書き込み先。name は出力フォルダからの相対の名前（例 `manifest.json`、`<pageKey>_anon_desktop.png`）。同じ名前に違う中身を書くと失敗する（上書きしない）。 */
export type Sink = { put(name: string, data: Buffer | string, contentType: string): Promise<void> };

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

/**
 * store の prefix（末尾は /）の下に、上書きできない作成で書く（計画 2.1-4）。
 * 既にあるものが同じ中身なら成功にするのは、クライアントの再試行より前の要求で作れていた場合に「既にある」が返るため。
 * 中身が違えば失敗にする（同じ名前を 2 回書く誤りで、先に書いた画像が黙って残らないように）。
 */
export function blobSink(store: Pick<BlobStore, "createOnce">, prefix: string, limitMs: number): Sink {
  if (!prefix.endsWith("/")) throw new Error(`出力先の prefix は / で終えてください: ${prefix}`);
  const write = async (path: string, bytes: Buffer, contentType: string) => {
    const made = await store.createOnce(path, bytes, contentType);
    if (made.kind === "exists" && !made.bytes.equals(bytes)) throw new Error(`${path} は既に別の中身で作られています`);
  };
  return {
    // ライブラリの再試行の上限は、再試行するかを決めるときにしか見られず、送信中の要求や既にあるときの確認は止めないので、put の全体を壁時計で打ち切る。
    // 打ち切っても裏の要求は止めない（ライブラリに止める口が無い）ので、打ち切った書き込みが後から成功して、ファイルが残ることはある
    async put(name, data, contentType) {
      const path = `${prefix}${name}`;
      const work = write(path, typeof data === "string" ? Buffer.from(data) : data, contentType);
      work.catch(() => {});
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${path} の書き込みが ${limitMs}ms で終わりませんでした`)), limitMs);
      });
      await Promise.race([work, expired]).finally(() => clearTimeout(timer));
    },
  };
}
