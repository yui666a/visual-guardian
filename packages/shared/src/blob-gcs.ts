import { PassThrough, pipeline, type Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { BlobPurpose, BlobRead, BlobStore, BlobStores, CopyOnce } from "./blob.ts";

/** Cloud Storage の 1 回の要求の上限と、撮影の書き込み 1 回（再試行と、既にあるときの確認を合わせて）の上限。撮影ジョブは、締め切りの書き込み 1 回の上限だけ前からは画像を書かない。 */
export const GCS_REQUEST_TIMEOUT_MS = 60_000;
export const GCS_PUT_LIMIT_MS = 240_000;

type Metadata = Readonly<{ generation?: string | number | null; size?: string | number | null; contentEncoding?: string | null; timeCreated?: string | null }>;
/**
 * @google-cloud/storage の File のうち、使う部分だけ（テストで差し替える）。
 * copy の写し先を GcsFileLike にしないのは、本物の File.copy の引数（string | Bucket | File）に代入できず、本物の Bucket を渡せないため。
 * unknown にした引数に本物を代入できるのはメソッドの書き方の引数が双方向に比べられるからで、copy を関数型の欄にすると通らない
 */
export type GcsFileLike = Readonly<{
  metadata: Metadata;
  save(data: Buffer, options: { resumable: boolean; contentType: string; preconditionOpts?: { ifGenerationMatch: number } }): Promise<unknown>;
  getMetadata(): Promise<readonly [Metadata, ...unknown[]]>;
  download(options: { decompress: boolean }): Promise<readonly [Buffer, ...unknown[]]>;
  exists(): Promise<readonly [boolean, ...unknown[]]>;
  copy(dest: unknown, options: { preconditionOpts: { ifGenerationMatch: number } }): Promise<unknown>;
  createReadStream(): Readable;
}>;
export type GcsBucketLike = Readonly<{ file(name: string, options?: { generation?: string | number }): GcsFileLike }>;

const HTTP_NOT_FOUND = 404;
const HTTP_PRECONDITION_FAILED = 412;
const NOT_EXISTS = { ifGenerationMatch: 0 } as const;
const WRITE_ATTEMPTS = 3;
const WRITE_BACKOFF_MS = 1_000;
const RETRYABLE_STATUS: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504]);

const statusOf = (e: unknown): number | undefined => z.object({ code: z.number() }).safeParse(e).data?.code;
/** 一時的な失敗（408・429・5xx と、状態コードの無い通信の例外）だけをやり直す */
const retryable = (e: unknown): boolean => {
  const code = statusOf(e);
  return code === undefined || RETRYABLE_STATUS.has(code);
};
const undefinedIfMissing = (e: unknown): undefined => {
  if (statusOf(e) === HTTP_NOT_FOUND) return undefined;
  throw e;
};

const generationOf = (m: Metadata, path: string): string => {
  const g = m.generation;
  // 世代が取れないまま進むと、撮影ジョブに読めない世代を渡して全シャードが失敗するので、ここで止める
  if (g === undefined || g === null || g === "") throw new Error(`${path} の generation が取れません`);
  return String(g);
};
const createdAtOf = (m: Metadata, path: string): Date => {
  const t = m.timeCreated === undefined || m.timeCreated === null ? Number.NaN : Date.parse(m.timeCreated);
  if (Number.isNaN(t)) throw new Error(`${path} の作成時刻が取れません`);
  return new Date(t);
};
const assertGeneration = (version: string, path: string): void => {
  // ライブラリは generation を数に直し、0 や読めない値なら世代を指定せずに最新を読むので、渡す前に確かめる
  if (!/^[1-9][0-9]*$/.test(version) || !Number.isSafeInteger(Number(version))) throw new Error(`${path} の世代が不正です: ${version}`);
};
const bufferOf = (bytes: Uint8Array): Buffer => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** sleep はテストで待ちを省くための口 */
export function gcsBlobStore(bucket: GcsBucketLike, sleep: (ms: number) => Promise<void> = (ms) => delay(ms)): BlobStore {
  const readOnce = async (path: string, maxBytes: number, version: string | undefined): Promise<BlobRead | { kind: "replaced" }> => {
    const metadata = await bucket.file(path, version === undefined ? undefined : { generation: version }).getMetadata().then(([m]) => m, undefinedIfMissing);
    if (metadata === undefined) return { kind: "not_found" };
    const size = Number(metadata.size);
    // 撮影ジョブは gzip の Content-Encoding を付けて置ける。展開して読むと、小さく置いた中身でメモリが尽きるまで膨らむので、印の付いたものは読まない
    const encoded = metadata.contentEncoding !== undefined && metadata.contentEncoding !== null && metadata.contentEncoding !== "" && metadata.contentEncoding !== "identity";
    if (encoded || !Number.isFinite(size) || size > maxBytes) return { kind: "too_large" };
    const read = generationOf(metadata, path);
    const bytes = await bucket.file(path, { generation: read }).download({ decompress: false }).then(([b]) => b, undefinedIfMissing);
    if (bytes === undefined) return { kind: "replaced" };
    return bytes.length > maxBytes ? { kind: "too_large" } : { kind: "found", bytes, version: read };
  };
  return {
    read: async (path, maxBytes, version) => {
      if (version !== undefined) assertGeneration(version, path);
      const first = await readOnce(path, maxBytes, version);
      if (first.kind !== "replaced") return first;
      if (version !== undefined) return { kind: "not_found" };
      // 上書きされうるもの（sites/active）は、大きさを確かめた世代が読む前に消えることがある。1 回だけにするのは、消えたものを探し続けないため
      const second = await readOnce(path, maxBytes, undefined);
      return second.kind === "replaced" ? { kind: "not_found" } : second;
    },
    createOnce: async (path, bytes, contentType) => {
      const file = bucket.file(path);
      try {
        await file.save(bufferOf(bytes), { resumable: false, contentType, preconditionOpts: NOT_EXISTS });
        return { kind: "created", version: generationOf(file.metadata, path) };
      } catch (e) {
        if (statusOf(e) !== HTTP_PRECONDITION_FAILED) throw e;
        const [metadata] = await file.getMetadata();
        const version = generationOf(metadata, path);
        const [existing] = await bucket.file(path, { generation: version }).download({ decompress: false });
        return { kind: "exists", version, bytes: existing };
      }
    },
    write: async (path, bytes, contentType) => {
      // 前提条件の無い save はクライアントが再試行しないので、ここで数回やり直す（上書きを許す書き込みなので、同じ中身を重ねて書いてよい）
      for (let attempt = 1; ; attempt++) {
        try {
          await bucket.file(path).save(bufferOf(bytes), { resumable: false, contentType });
          return;
        } catch (e) {
          if (attempt >= WRITE_ATTEMPTS || !retryable(e)) throw e;
          await sleep(WRITE_BACKOFF_MS * 2 ** (attempt - 1));
        }
      }
    },
    replaceIf: async (path, bytes, contentType, ifVersion) => {
      assertGeneration(ifVersion, path);
      try {
        await bucket.file(path).save(bufferOf(bytes), { resumable: false, contentType, preconditionOpts: { ifGenerationMatch: Number(ifVersion) } });
        return "replaced";
      } catch (e) {
        if (statusOf(e) !== HTTP_PRECONDITION_FAILED) throw e;
        // 書けた後の応答が途切れると、クライアントの再試行が自分の書き込みに当たって 412 になる。今の中身が同じなら、自分が書いたもの
        const now = await readOnce(path, bytes.byteLength, undefined);
        return now.kind === "found" && now.bytes.equals(bytes) ? "replaced" : "conflict";
      }
    },
    exists: async (path) => (await bucket.file(path).exists())[0],
    open: (path) => openStream(bucket.file(path).createReadStream()),
  };
}

/**
 * 元のストリームは読み始めるまで要求を送らず、無いことは後から error（code 404）で届くので、
 * pipeline で読み始めてから response か error を待つ。pipe でなく pipeline にするのは、
 * 本文の途中の失敗で返したストリームも壊し、返したストリームが壊されたら元の要求も止めるため
 */
const openStream = (src: Readable): Promise<Readable | undefined> =>
  new Promise((resolve, reject) => {
    const out = new PassThrough();
    let settled = false;
    src.once("response", () => {
      settled = true;
      resolve(out);
    });
    pipeline(src, out, (err) => {
      if (settled) return;
      settled = true;
      if (err == null) resolve(out);
      else if (statusOf(err) === HTTP_NOT_FOUND) resolve(undefined);
      else reject(err);
    });
  });

// 写しの応答から generation を取らないのは、@google-cloud/storage の File.copy が写し先の metadata を埋めないため
export const gcsCopyOnce = (from: GcsBucketLike, to: GcsBucketLike): CopyOnce => async (src, dst) => {
  const target = to.file(dst);
  try {
    await from.file(src).copy(target, { preconditionOpts: NOT_EXISTS });
  } catch (e) {
    const code = statusOf(e);
    // 写し先のバケットの誤りなどの 404 を、画像の保存期間切れとして黙って返さない
    if (code === HTTP_NOT_FOUND) {
      if ((await from.file(src).exists())[0]) throw e;
      return { kind: "source_missing" };
    }
    if (code !== HTTP_PRECONDITION_FAILED) throw e;
    // 412 の後に手作業や古い基準画像の削除で消えていても、孤児として飛ばせばよい（作成時刻はログにしか使わない）
    const meta = await target.getMetadata().then(([m]) => m, undefinedIfMissing);
    return meta === undefined ? { kind: "exists" } : { kind: "exists", createdAt: createdAtOf(meta, dst) };
  }
  const [meta] = await target.getMetadata();
  return { kind: "created", version: generationOf(meta, dst), createdAt: createdAtOf(meta, dst) };
};

export const gcsBlobStores = (bucketOf: (purpose: BlobPurpose) => GcsBucketLike): BlobStores => ({
  capture: gcsBlobStore(bucketOf("capture")),
  artifacts: gcsBlobStore(bucketOf("artifacts")),
  baselines: gcsBlobStore(bucketOf("baselines")),
  config: gcsBlobStore(bucketOf("config")),
  copyToBaselines: gcsCopyOnce(bucketOf("artifacts"), bucketOf("baselines")),
});
