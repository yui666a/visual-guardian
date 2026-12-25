import { randomUUID } from "node:crypto";
import { Result } from "@praha/byethrow";
import { z } from "zod";
import { readRequired, type BlobStore, type BlobVersion } from "./blob.ts";
import { CONFIG_ACTIVE_PATH, CONFIG_MAX_BYTES, configGenerationPath } from "./models.ts";
import { isBeforeSlots, parseGeneration, type Generation } from "./site-generation.ts";

// 世代の名前を検証するのは、sites/active の中身でパスを組み立てるため（deploy.sh と画面が作る名前は UUID）
const generationNameSchema = z.string().regex(/^[A-Za-z0-9_-]+$/);

/**
 * activeVersion は、読んだときの sites/active の版。publishGeneration が、間に別の切り替えが無いことを確かめるのに使う。
 * beforeSlots は、移行の前の世代を読み替えたとき true。画面の変更は、これを見て断る
 */
export type ActiveGeneration = Readonly<{ name: string; activeVersion: BlobVersion; generation: Generation; beforeSlots: boolean }>;

/** 今の世代。読めない・形が崩れているときは例外にする（続けられない誤りとして、呼び出し側が記録する） */
export async function readActiveGeneration(config: Pick<BlobStore, "read">): Promise<ActiveGeneration> {
  const active = await readRequired(config, CONFIG_ACTIVE_PATH, CONFIG_MAX_BYTES);
  const name = generationNameSchema.parse(active.bytes.toString("utf8").trim());
  const { bytes } = await readRequired(config, configGenerationPath(name), CONFIG_MAX_BYTES);
  const raw: unknown = JSON.parse(bytes.toString("utf8"));
  return { name, activeVersion: active.version, generation: parseGeneration(raw), beforeSlots: isBeforeSlots(raw) };
}

/**
 * 新しい世代を置いて切り替える。base を読んだ後に別の切り替えがあれば、何も変えずに conflict。
 * 例外のときは、切り替わったかどうかが分からない。呼び出し側は、今の世代を読み直してから案内する。
 * 置いた世代を conflict のときに消さないのは、消す権限と失敗の扱いを増やさないため（古い世代と一緒に scripts/deploy.sh が消す）
 */
export async function publishGeneration(
  config: Pick<BlobStore, "createOnce" | "replaceIf">,
  base: ActiveGeneration,
  next: Generation,
): Promise<Result.Result<{ name: string }, "conflict">> {
  const name = randomUUID();
  const body = Buffer.from(JSON.stringify(next));
  // 読む側の上限を超える世代に切り替えると、画面も読めなくなり、画面からは戻せない
  if (body.length > CONFIG_MAX_BYTES) throw new Error(`設定が大きすぎます（${body.length} バイト）`);
  const made = await config.createOnce(configGenerationPath(name), body, "application/json");
  // 中身が同じなら、書けた後の応答が途切れて再試行した自分の書き込み
  if (made.kind === "exists" && !made.bytes.equals(body)) throw new Error(`${configGenerationPath(name)} が既にあります`);
  const switched = await config.replaceIf(CONFIG_ACTIVE_PATH, Buffer.from(name), "text/plain", base.activeVersion);
  return switched === "replaced" ? Result.succeed({ name }) : Result.fail("conflict");
}
