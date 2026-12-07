import { parseArgs } from "node:util";
import { FieldValue, Firestore } from "@google-cloud/firestore";
import { Storage } from "@google-cloud/storage";
import { Result } from "@praha/byethrow";
import { GoogleAuth, Impersonated } from "google-auth-library";
import { z } from "zod";
import { envSchema, viewportSchema } from "@vg/shared/config";
import { baselineKey, baselineObjectPath, pageKey } from "@vg/shared/models";
import { EMAIL_RE } from "./notify.ts";

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export type DevAdoptArgs = Readonly<{ project: string; impersonate: string; by: string; runId: string }>;

const OPTIONS = { project: { type: "string" }, impersonate: { type: "string" }, by: { type: "string" }, run: { type: "string" } } as const;

export function parseDevAdoptArgs(args: readonly string[]): Result.Result<DevAdoptArgs, string> {
  const parsed = Result.try({ try: () => parseArgs({ args: [...args], options: OPTIONS, tokens: true, strict: true }), catch: messageOf });
  if (Result.isFailure(parsed)) return parsed;
  const { tokens, values } = parsed.value;
  const seen = tokens.flatMap((t) => (t.kind === "option" ? [t.name] : []));
  const twice = seen.find((n, i) => seen.indexOf(n) !== i);
  if (twice !== undefined) return Result.fail(`--${twice} が 2 回あります`);
  const { project = "", impersonate = "", by = "", run = "" } = values;
  const missing = Object.entries({ project, impersonate, by, run }).filter(([, v]) => v === "").map(([n]) => `--${n}`);
  if (missing.length > 0) return Result.fail(`必須の引数がありません: ${missing.join(" ")}`);
  if (!EMAIL_RE.test(by)) return Result.fail(`--by には実行者のメールを書いてください: ${by}`);
  if (!impersonate.endsWith(`@${project}.iam.gserviceaccount.com`)) return Result.fail(`--impersonate は --project のサービスアカウントにしてください: ${impersonate}`);
  return Result.succeed({ project, impersonate, by, runId: run });
}

/** artifacts の src を baselines の dst に、上書きしない作成で写し、dst の generation を返す。既にあれば、その generation を返す */
export type CopyOnce = (src: string, dst: string) => Promise<string>;

export type DevAdoptError = Readonly<{ kind: "not_found" } | { kind: "not_adoptable"; state: string; runKind: string }>;

const runHeadSchema = z.object({ kind: z.string(), state: z.string() });
const shardHeadSchema = z.object({ status: z.string().optional(), ingest: z.string().optional() });

// artifactImagePath で組み直して比べないのは、execId を run から引けず（取り込みの実行の ID）、パスから切り出すと同じ照合になるため
const isShotOf = (shot: string, runId: string, suffix: string): boolean =>
  ["public", "confidential"].some((dataClass) => {
    const head = `${dataClass}/runs/${runId}/`;
    const rest = shot.startsWith(head) ? shot.slice(head.length) : "";
    const slash = rest.indexOf("/");
    return slash > 0 && rest.slice(slash) === suffix;
  });
// results の可変の配列の形は取り込みが決めるので、採用に使う欄だけを読む
const newResultSchema = z.object({
  url: z.string(),
  siteId: z.string(),
  env: envSchema,
  role: z.string(),
  viewport: viewportSchema,
  baselineKey: z.string(),
  images: z.object({ shot: z.string().optional() }),
});

export async function devAdopt(
  deps: Readonly<{ db: Firestore; copyOnce: CopyOnce }>,
  input: Readonly<{ runId: string; by: string }>,
): Result.ResultAsync<Readonly<{ adopted: number; skipped: number; noShot: number; uncounted: number }>, DevAdoptError> {
  const runRef = deps.db.collection("runs").doc(input.runId);
  const runSnap = await runRef.get();
  if (!runSnap.exists) return Result.fail({ kind: "not_found" });
  const run = runHeadSchema.parse(runSnap.data());
  if (run.kind !== "daily" || (run.state !== "finalized" && run.state !== "notified")) return Result.fail({ kind: "not_adoptable", state: run.state, runKind: run.kind });

  // 集計に数えたシャードの結果だけを採るのは、取り込みが途中で失敗したシャードの結果は通知の件数に出ず、人が見ていないため（finalize の countable と同じ条件）
  const countable = new Map<string, boolean>();
  const isCountable = async (shard: string): Promise<boolean> => {
    const cached = countable.get(shard);
    if (cached !== undefined) return cached;
    const s = shardHeadSchema.safeParse((await runRef.collection("shards").doc(shard).get()).data());
    const ok = s.success && s.data.status === "ok" && s.data.ingest === "ok";
    countable.set(shard, ok);
    return ok;
  };

  let adopted = 0;
  let skipped = 0;
  let noShot = 0;
  let uncounted = 0;
  for (const doc of (await runRef.collection("results").where("status", "==", "new").get()).docs) {
    // 形を確かめる前に数えるシャードかを見るのは、写さない結果の 1 件の崩れで、正常なシャードの採用まで止めないため（finalize と同じ）
    if (!(await isCountable(`${String(doc.get("siteId"))}_${String(doc.get("env"))}`))) {
      uncounted++;
      continue;
    }
    const r = newResultSchema.parse(doc.data());
    const page = { siteId: r.siteId, env: r.env, role: r.role, viewport: r.viewport, pageKey: pageKey(r.url) };
    // 取り込みが書いた鍵を、URL から組み立て直した鍵と照らすのは、ずれた鍵で基準画像を作ると次の毎日の見守りで見つけられないため
    if (r.baselineKey !== baselineKey(page)) throw new Error(`results/${doc.id} の baselineKey が URL から組み立てた鍵と違います`);
    // 写し元のパスを照らすのは、owner の権限で、別のサイト・run・ページの画像をこのページの基準画像にしないため
    const suffix = `/${r.siteId}/${r.env}/${r.role}/${r.viewport}/${page.pageKey}/shot.png`;
    if (r.images.shot !== undefined && !isShotOf(r.images.shot, input.runId, suffix)) {
      throw new Error(`results/${doc.id} の images.shot がこの run とページの画像のパスではありません`);
    }
    if (r.images.shot === undefined) {
      noShot++;
      continue;
    }
    const ref = deps.db.collection("baselines").doc(r.baselineKey);
    if ((await ref.get()).exists) {
      skipped++;
      continue;
    }
    const object = baselineObjectPath(page, 1);
    const generation = await deps.copyOnce(r.images.shot, object);
    const created = await ref
      .create({ url: r.url, version: 1, object, generation, sourceResultPath: `runs/${input.runId}/results/${doc.id}`, approvedBy: `ops:${input.by}`, updatedAt: FieldValue.serverTimestamp() })
      .then(() => true, (e: unknown) => {
        // 同時に動いた別の dev-adopt が先に作った基準画像は、そのまま使う
        if (z.object({ code: z.literal(6) }).safeParse(e).success) return false;
        throw e;
      });
    if (created) adopted++;
    else skipped++;
  }
  return Result.succeed({ adopted, skipped, noShot, uncounted });
}

const HTTP_PRECONDITION_FAILED = 412;

type ObjectHead = Readonly<{ generation?: string | number | null; md5Hash?: string | null }>;

/** artifacts から baselines への写しと、写し元・写し先のメタデータの読み取り */
export type CopyBuckets = Readonly<{
  /** 上書きしない作成（ifGenerationMatch: 0）。既にあれば code 412 の例外 */
  copy(src: string, dst: string): Promise<void>;
  source(src: string): Promise<ObjectHead>;
  target(dst: string): Promise<ObjectHead>;
}>;

// 写しの応答から generation を取らないのは、@google-cloud/storage の File.copy が写し先の metadata を埋めないため
export function copyOnceWith(buckets: CopyBuckets): CopyOnce {
  return async (src, dst) => {
    const existed = await buckets.copy(src, dst).then(
      () => false,
      (e: unknown) => {
        if (!z.object({ code: z.literal(HTTP_PRECONDITION_FAILED) }).safeParse(e).success) throw e;
        return true;
      },
    );
    const target = await buckets.target(dst);
    // 既にあった写し先の中身を照らすのは、途中で止まった別の run の画像に、この run の結果を写し元として記録しないため
    if (existed) {
      const source = await buckets.source(src);
      if (target.md5Hash === undefined || target.md5Hash === null || target.md5Hash !== source.md5Hash) throw new Error(`${dst} が既にあり、${src} と中身が違います`);
    }
    const generation = target.generation;
    if (generation === undefined || generation === null || generation === "") throw new Error(`${dst} の generation が取れません`);
    return String(generation);
  };
}

const storageBuckets = (storage: Storage, project: string): CopyBuckets => {
  const artifacts = storage.bucket(`${project}-artifacts`);
  const baselines = storage.bucket(`${project}-baselines`);
  return {
    copy: async (src, dst) => void (await artifacts.file(src).copy(baselines.file(dst), { preconditionOpts: { ifGenerationMatch: 0 } })),
    source: async (src) => (await artifacts.file(src).getMetadata())[0],
    target: async (dst) => (await baselines.file(dst).getMetadata())[0],
  };
};

const USAGE = "使い方: node packages/capture/src/ops.ts dev-adopt --project <プロジェクト ID> --impersonate <借りる SA のメール> --by <実行者のメール> --run <runId>";

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const parsed = command === "dev-adopt" ? parseDevAdoptArgs(rest) : Result.fail("");
  if (Result.isFailure(parsed)) {
    console.error(parsed.error === "" ? USAGE : `${parsed.error}\n${USAGE}`);
    process.exitCode = 2;
  } else {
    const { project, impersonate, by, runId } = parsed.value;
    const source = await new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] }).getClient();
    const authClient = new Impersonated({ sourceClient: source, targetPrincipal: impersonate, targetScopes: ["https://www.googleapis.com/auth/cloud-platform"] });
    const db = new Firestore({ projectId: project, authClient });
    try {
      const out = await devAdopt({ db, copyOnce: copyOnceWith(storageBuckets(new Storage({ projectId: project, authClient }), project)) }, { runId, by });
      if (Result.isFailure(out)) {
        const e = out.error;
        console.error(e.kind === "not_found" ? `runs/${runId} がありません` : `採用できるのは集計済み（finalized か notified）の毎日の見守りだけです（kind: ${e.runKind}、state: ${e.state}）`);
        process.exitCode = 1;
      } else {
        const { adopted, skipped, noShot, uncounted } = out.value;
        console.log(`基準画像を ${adopted} 件採用し、既にある ${skipped} 件を飛ばしました`);
        // 画像の無い new と集計に数えていないシャードの new を分けて出すのは、取り込みの異常か、撮り直しが要るかを見分けるため
        if (noShot > 0) console.log(`画像の無い新しいページが ${noShot} 件あります（取り込みの異常。報告してください）`);
        if (uncounted > 0) console.log(`取り込みに失敗したシャードの新しいページ ${uncounted} 件は採用していません（そのサイトを撮り直してから、撮り直した run で実行してください）`);
      }
    } catch (e) {
      console.error(`止まりました: ${messageOf(e)}`);
      process.exitCode = 1;
    } finally {
      await db.terminate();
    }
  }
}
