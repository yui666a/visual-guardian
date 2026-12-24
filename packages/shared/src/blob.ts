import type { Readable } from "node:stream";

/** 作ったものを見分ける値。形は実装が決めるので、使う側は中身を見ずに read へ渡すか保存するだけにする */
export type BlobVersion = string;

/** too_large には、展開すると大きさが分からない Content-Encoding 付きのものも含む */
export type BlobRead = Readonly<{ kind: "found"; bytes: Buffer; version: BlobVersion } | { kind: "not_found" } | { kind: "too_large" }>;
export type BlobCreate = Readonly<{ kind: "created"; version: BlobVersion } | { kind: "exists"; version: BlobVersion; bytes: Buffer }>;
/** createdAt は写しを作った時刻（写し元の時刻ではない）。承認が、ほかの実行の孤児かを古さで見分けるのに使う */
export type BlobCopy = Readonly<{ kind: "created"; version: BlobVersion; createdAt: Date } | { kind: "exists"; createdAt?: Date } | { kind: "source_missing" }>;

/** 消す操作と一覧を持たないのは、今はどの処理も使わないため */
export type BlobStore = Readonly<{
  /** version を渡すと、その版だけを読む（今の版が違えば not_found） */
  read(path: string, maxBytes: number, version?: BlobVersion): Promise<BlobRead>;
  /** 上書きしない作成。既にあれば、その中身と版を返す */
  createOnce(path: string, bytes: Uint8Array, contentType: string): Promise<BlobCreate>;
  /** 上書きを許す書き込み */
  write(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** 今の版が ifVersion のときだけ上書きする。違うか無ければ、書かずに conflict */
  replaceIf(path: string, bytes: Uint8Array, contentType: string, ifVersion: BlobVersion): Promise<"replaced" | "conflict">;
  exists(path: string): Promise<boolean>;
  /** 無ければ undefined */
  open(path: string): Promise<Readable | undefined>;
}>;

/** 上書きしない写し */
export type CopyOnce = (src: string, dst: string) => Promise<BlobCopy>;

export type BlobPurpose = "capture" | "artifacts" | "baselines" | "config";
/** 写しを BlobStore の操作にしないのは、写し先に別の実装の store を渡せる型になるため */
export type BlobStores = Readonly<Record<BlobPurpose, BlobStore>> & Readonly<{ /** artifacts から baselines へ写す */ copyToBaselines: CopyOnce }>;

/** 無いことや大きすぎることを、続けられない誤りとして扱う読み取り */
export async function readRequired(store: Pick<BlobStore, "read">, path: string, maxBytes: number, version?: BlobVersion): Promise<Readonly<{ bytes: Buffer; version: BlobVersion }>> {
  const got = await store.read(path, maxBytes, version);
  if (got.kind === "too_large") throw new Error(`${path} を読めません（${maxBytes} バイトを超えているか、Content-Encoding が付いています）`);
  if (got.kind === "not_found") throw new Error(`${path} がありません`);
  return got;
}
