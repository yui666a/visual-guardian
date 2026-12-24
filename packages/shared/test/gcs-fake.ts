import { Readable } from "node:stream";
import type { GcsBucketLike, GcsFileLike } from "../src/blob-gcs.ts";

export type FakeObject = Readonly<{ bytes: Buffer; generation: number; contentType?: string; contentEncoding?: string; size?: number; timeCreated?: string }>;
type Op = "save" | "getMetadata" | "download" | "exists" | "copy";
export const gcsError = (code: number): Error => Object.assign(new Error(`HTTP ${code}`), { code });

/**
 * Cloud Storage のバケットの偽物。上書きすると前の世代は消える（versioning の無いバケットと同じ）。
 * メソッドをプロトタイプに持って this を使うのは、本物の File と同じ形にして、メソッドを切り離して呼ぶ誤りを見つけるため
 */
export class FakeBucket implements GcsBucketLike {
  readonly objects = new Map<string, FakeObject>();
  readonly calls: { op: Op; name: string; generation?: number; options?: unknown }[] = [];
  /** 操作の直前に呼ぶ。例外を投げると、その操作が失敗する */
  before: (op: Op, name: string) => void = () => {};
  #generation = 100;

  put(name: string, body: string | Buffer, over: Partial<FakeObject> = {}): FakeObject {
    const o = { bytes: Buffer.from(body), generation: ++this.#generation, timeCreated: "2026-01-10T00:00:00.000Z", ...over };
    this.objects.set(name, o);
    return o;
  }
  file(name: string, options?: { generation?: string | number }): FakeFile {
    return new FakeFile(this, name, options?.generation === undefined ? undefined : Number(options.generation));
  }
  opsOf(op: Op): string[] {
    return this.calls.filter((c) => c.op === op).map((c) => `${c.name}${c.generation === undefined ? "" : `@${c.generation}`}`);
  }
}

class FakeFile implements GcsFileLike {
  metadata: { generation?: number } = {};
  readonly bucket: FakeBucket;
  readonly name: string;
  readonly generation: number | undefined;
  constructor(bucket: FakeBucket, name: string, generation: number | undefined) {
    this.bucket = bucket;
    this.name = name;
    this.generation = generation;
  }
  #record(op: Op, options?: unknown): void {
    this.bucket.calls.push({ op, name: this.name, ...(this.generation === undefined ? {} : { generation: this.generation }), ...(options === undefined ? {} : { options }) });
    this.bucket.before(op, this.name);
  }
  #current(): FakeObject {
    const o = this.bucket.objects.get(this.name);
    if (o === undefined || (this.generation !== undefined && this.generation !== o.generation)) throw gcsError(404);
    return o;
  }
  async save(data: Buffer, options: { contentType: string; preconditionOpts?: { ifGenerationMatch: number } }): Promise<void> {
    this.#record("save", options);
    const expected = options.preconditionOpts?.ifGenerationMatch;
    if (expected !== undefined && expected !== (this.bucket.objects.get(this.name)?.generation ?? 0)) throw gcsError(412);
    this.metadata = { generation: this.bucket.put(this.name, data, { contentType: options.contentType }).generation };
  }
  async getMetadata() {
    this.#record("getMetadata");
    const { bytes, generation, size, contentEncoding, timeCreated } = this.#current();
    return [{ generation: String(generation), size: String(size ?? bytes.length), contentEncoding, timeCreated }] as const;
  }
  async download(options: { decompress: boolean }) {
    this.#record("download", options);
    return [this.#current().bytes] as const;
  }
  async exists() {
    this.#record("exists");
    return [this.bucket.objects.has(this.name)] as const;
  }
  async copy(dest: unknown, options: { preconditionOpts: { ifGenerationMatch: number } }): Promise<void> {
    this.#record("copy", options);
    if (!(dest instanceof FakeFile)) throw new Error("写し先が File ではありません");
    const src = this.#current();
    if (options.preconditionOpts.ifGenerationMatch === 0 && dest.bucket.objects.has(dest.name)) throw gcsError(412);
    dest.bucket.put(dest.name, src.bytes);
  }
  /** 本物と同じく、読まれてから要求を送り、response（置いたときの型が付く）か 404 の error を出す */
  createReadStream(): Readable {
    const o = this.bucket.objects.get(this.name);
    let started = false;
    return new Readable({
      read() {
        if (started) return;
        started = true;
        setImmediate(() => {
          if (o === undefined) {
            this.destroy(gcsError(404));
            return;
          }
          this.emit("response", { headers: { "content-type": o.contentType } });
          this.push(o.bytes);
          this.push(null);
        });
      },
    });
  }
}
