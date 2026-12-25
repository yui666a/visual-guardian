import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FieldValue, type Firestore } from "@google-cloud/firestore";
import { Result } from "@praha/byethrow";
import type { BlobStore } from "@vg/shared/blob";
import { prodBasicSecret, type SiteConfig } from "@vg/shared/config";
import { readActiveGeneration } from "@vg/shared/config-store";
import { dateOf, timestampSchema } from "@vg/shared/models";
import { z } from "zod";

export type BasicCredentials = Readonly<{ username: string; password: string }>;

/** 枠の本番の Basic 認証のシークレットへの書き込み。値を読む口は持たない */
export type SlotSecrets = Readonly<{
  /** null は送り先を消す */
  setOrigin(name: string, origin: string | null): Promise<void>;
  /** 新しい版を足し、それより前の版を無効にする */
  replaceValue(name: string, value: string): Promise<void>;
  disableAll(name: string): Promise<void>;
}>;

/** 例外の文を持たないのは、API や JSON の例外の文に、書こうとした値が載りうるため */
export type SecretWriteError = Readonly<{ kind: "secret_write_failed"; step: string; code?: number | string }>;

const VG_ORIGIN = "vg-origin";
const codeSchema = z.object({ code: z.union([z.number(), z.string()]) });
const attempt = async (step: string, work: () => Promise<void>): Promise<Result.Result<void, SecretWriteError>> => {
  try {
    await work();
    return Result.succeed();
  } catch (e) {
    const code = codeSchema.safeParse(e).data?.code;
    return Result.fail({ kind: "secret_write_failed", step, ...(code === undefined ? {} : { code }) });
  }
};

// ---- Secret Manager ----

type Annotations = Readonly<Record<string, string>>;
export type SecretWriterApi = Readonly<{
  getSecret(request: { name: string }): Promise<readonly [{ annotations?: Annotations | null; etag?: string | null }, ...unknown[]]>;
  updateSecret(request: { secret: { name: string; annotations: Record<string, string>; etag?: string }; updateMask: { paths: string[] } }): Promise<unknown>;
  addSecretVersion(request: { parent: string; payload: { data: Buffer } }): Promise<readonly [{ name?: string | null }, ...unknown[]]>;
  listSecretVersions(request: { parent: string }): Promise<readonly [readonly { name?: string | null; state?: unknown }[], ...unknown[]]>;
  disableSecretVersion(request: { name: string }): Promise<unknown>;
}>;

/** etag が合わないとき（FAILED_PRECONDITION・ABORTED） */
const ETAG_MISMATCH: ReadonlySet<unknown> = new Set([9, 10]);
const versionNumber = (name: string): number => Number(name.slice(name.lastIndexOf("/") + 1));

export function secretManagerWriter(api: SecretWriterApi, project: string): SlotSecrets {
  const path = (name: string): string => `projects/${project}/secrets/${name}`;
  const disableBefore = async (parent: string, limit: number): Promise<void> => {
    const [versions] = await api.listSecretVersions({ parent });
    for (const { name, state } of versions) {
      if (typeof name === "string" && state === "ENABLED" && versionNumber(name) < limit) await api.disableSecretVersion({ name });
    }
  };
  return {
    async setOrigin(secret, origin) {
      const name = path(secret);
      for (let last = false; ; last = true) {
        const [{ annotations, etag }] = await api.getSecret({ name });
        // 送り先だけを渡さないのは、annotation の更新が全体の置き換えで、渡さなかったものが消えるため
        const { [VG_ORIGIN]: _old, ...others } = annotations ?? {};
        try {
          await api.updateSecret({ secret: { name, annotations: { ...others, ...(origin === null ? {} : { [VG_ORIGIN]: origin }) }, ...(etag ? { etag } : {}) }, updateMask: { paths: ["annotations"] } });
          return;
        } catch (e) {
          if (last || !ETAG_MISMATCH.has(codeSchema.safeParse(e).data?.code)) throw e;
        }
      }
    },
    async replaceValue(secret, value) {
      const parent = path(secret);
      const [{ name }] = await api.addSecretVersion({ parent, payload: { data: Buffer.from(value) } });
      const added = versionNumber(name ?? "");
      if (!Number.isInteger(added) || added < 1) throw new Error("足した版の番号を読めません");
      // 自分より後の版を残すのは、同時に入れ直した 2 人のうち、後から足した方を有効なままにするため
      await disableBefore(parent, added);
    },
    disableAll: (secret) => disableBefore(path(secret), Infinity),
  };
}

// ---- 手元のファイル ----

/** 撮影ジョブの fileSource（capture/src/secrets.ts）と同じ形で書く */
export function fileWriter(dir: string): SlotSecrets {
  const edit = async (name: string, change: (file: Record<string, unknown>) => Record<string, unknown>): Promise<void> => {
    const path = join(dir, `${name}.json`);
    const now = await readFile(path, "utf8").catch((e: unknown) => {
      if (codeSchema.safeParse(e).data?.code === "ENOENT") return "{}";
      throw e;
    });
    await mkdir(dir, { recursive: true });
    await writeFile(`${path}.tmp`, JSON.stringify(change(z.record(z.string(), z.unknown()).parse(JSON.parse(now)))), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
  };
  return {
    setOrigin: (name, origin) => edit(name, ({ [VG_ORIGIN]: _old, ...file }) => (origin === null ? file : { ...file, [VG_ORIGIN]: origin })),
    replaceValue: (name, value) => edit(name, (file) => ({ ...file, value: JSON.parse(value) })),
    disableAll: (name) => edit(name, ({ value: _value, ...file }) => file),
  };
}

// ---- 枠の準備の記録 ----

/** `slotPreparations/<枠>`。origin は、本番の Basic 認証の値を入れたときの送り先 */
const preparationSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pending"), siteId: z.string() }),
  z.object({ state: z.literal("ready"), siteId: z.string(), preparedAt: timestampSchema, origin: z.string().optional(), by: z.string().optional() }),
]);
type Ready = Readonly<{ siteId: string; origin?: string; by?: string }>;
/** pending は、シークレットを書いている途中か、途中で失敗したまま */
export type Preparation = Readonly<{ state: "pending"; siteId: string }> | (Ready & Readonly<{ state: "ready"; preparedAt: Date }>);
export type Preparations = Readonly<{
  /** 無いか、形が崩れていれば undefined（やり直せば直る） */
  read(slot: string): Promise<Preparation | undefined>;
  begin(slot: string, siteId: string): Promise<void>;
  finish(slot: string, record: Ready): Promise<void>;
}>;

export function firestorePreparations(db: Firestore): Preparations {
  const ref = (slot: string) => db.collection("slotPreparations").doc(slot);
  return {
    async read(slot) {
      const parsed = preparationSchema.safeParse((await ref(slot).get()).data());
      if (!parsed.success) return undefined;
      if (parsed.data.state === "pending") return parsed.data;
      const { siteId, preparedAt, origin, by } = parsed.data;
      return { state: "ready", siteId, preparedAt: dateOf(preparedAt), ...(origin === undefined ? {} : { origin }), ...(by === undefined ? {} : { by }) };
    },
    begin: async (slot, siteId) => void (await ref(slot).set({ state: "pending", siteId })),
    finish: async (slot, record) => void (await ref(slot).set({ ...record, state: "ready", preparedAt: FieldValue.serverTimestamp() })),
  };
}

// ---- 準備 ----

export type SecretDeps = Readonly<{ secrets: SlotSecrets; preparations: Preparations }>;

const basicOrigin = (site: SiteConfig): string | undefined => {
  const prod = site.environments.prod;
  return prod?.basicAuthSecret === undefined ? undefined : new URL(prod.baseUrl).origin;
};

/** 枠のシークレットが、今のサイトの今の設定のものになっているか。前のサイトの記録と、別の送り先に入れた値では通さない */
export const slotPrepared = (record: Preparation | undefined, site: SiteConfig): boolean =>
  record?.state === "ready" && record.siteId === site.id && record.origin === basicOrigin(site);

/**
 * 画面に出す、本番の Basic 認証の値の状態。by_hand は、記録の無い、枠への移行のときに手で入れた値。
 * unfinished は、値を入れる・使えなくする操作が途中で失敗したまま
 */
export type BasicStatus = Readonly<{ kind: "unused" | "by_hand" | "unfinished" } | { kind: "set"; at: Date; by: string }>;
export function basicStatus(record: Preparation | undefined, site: SiteConfig): BasicStatus {
  const used = basicOrigin(site) !== undefined;
  if (record?.siteId !== site.id) return { kind: !used ? "unused" : site.state === "onboarding" ? "unfinished" : "by_hand" };
  if (!slotPrepared(record, site)) return { kind: "unfinished" };
  return used && record.state === "ready" ? { kind: "set", at: record.preparedAt, by: record.by ?? "" } : { kind: "unused" };
}

/** 失敗の段階のうち、まだ何も使えるように・使えなくしていないと言えるもの */
export const wroteNothing = (e: SecretWriteError): boolean => e.step === "begin_record" || e.step === "set_origin";

/** 枠の Basic 認証の値を全て使えなくする */
export async function clearBasicAuth(secrets: SlotSecrets, slot: string): Promise<Result.Result<void, SecretWriteError>> {
  const disabled = await attempt("disable_versions", () => secrets.disableAll(prodBasicSecret(slot)));
  return Result.isFailure(disabled) ? disabled : attempt("clear_origin", () => secrets.setOrigin(prodBasicSecret(slot), null));
}

/**
 * 枠のシークレットを、このサイトのものにする。設定を切り替えた後にだけ呼ぶ（枠を取り合って断られた人が、先に取った人の値を消さないため）。
 * 途中の印を最初に書くのは、途中で失敗しても、前の記録で撮影を始められず、やり直しが要ることを画面で分かるようにするため。
 * 値を入れるときに前の版を先に全て無効にしないのは、同時に入れ直した人の、後から足した版まで無効にするため
 */
export async function prepareSlot(deps: SecretDeps, site: SiteConfig, basic: BasicCredentials | undefined, by: string): Promise<Result.Result<void, SecretWriteError>> {
  const { secrets, preparations } = deps;
  const { slot } = site;
  const origin = basicOrigin(site);
  const begun = await attempt("begin_record", () => preparations.begin(slot, site.id));
  if (origin !== undefined && basic !== undefined) {
    if (Result.isFailure(begun)) return begun;
    const bound = await attempt("set_origin", () => secrets.setOrigin(prodBasicSecret(slot), origin));
    if (Result.isFailure(bound)) return bound;
    const added = await attempt("replace_value", () => secrets.replaceValue(prodBasicSecret(slot), JSON.stringify({ username: basic.username, password: basic.password, origin })));
    if (Result.isFailure(added)) return added;
    return attempt("finish_record", () => preparations.finish(slot, { siteId: site.id, origin, by }));
  }
  // 使えなくする方は、途中の印を書けなくても行う。残る値を減らす操作で、止める方が危ない
  const emptied = await clearBasicAuth(secrets, slot);
  return Result.isFailure(emptied) ? emptied : attempt("finish_record", () => preparations.finish(slot, { siteId: site.id }));
}

/** 撮影と見守りを始めてよいか。準備中でないサイトを確かめないのは、枠へ移したサイトが記録を持たないため */
export const slotReady = async (preparations: Pick<Preparations, "read">, site: SiteConfig): Promise<boolean> =>
  site.state !== "onboarding" || slotPrepared(await preparations.read(site.slot), site);


export const launchable = (config: Pick<BlobStore, "read">, preparations: Pick<Preparations, "read">) => async (siteId: string): Promise<boolean> => {
  const site = (await readActiveGeneration(config)).generation.sites.find((s) => s.id === siteId);
  // 無いサイトの起動は、prepare が拒否して理由を残す
  return site === undefined || slotReady(preparations, site);
};
