import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Result } from "@praha/byethrow";
import { z } from "zod";
import { isProdBasicSecret } from "@vg/shared/config";

/** ログイン情報と Basic 認証のシークレットの値（spec §6） */
export type Credentials = Readonly<{ username: string; password: string }>;
/**
 * 値も例外の文も持たない（JSON.parse や API の例外の文には、値の一部が載りうるため）。code は読めなかったときの gRPC の数値のコード
 * （権限が無い 7、無い 5 など）で、GCP で最初に失敗したときに原因を絞るために残す
 */
export type SecretFailure = Readonly<{ kind: "origin_mismatch" | "pin_mismatch" | "wrong_use" | "invalid_value"; name: string } | { kind: "unreadable"; name: string; code?: number }>;

const unreadableFrom = (name: string, e: unknown): Result.Result<never, SecretFailure> => {
  const code = typeof e === "object" && e !== null && "code" in e && typeof e.code === "number" ? e.code : undefined;
  return Result.fail({ kind: "unreadable", name, ...(code === undefined ? {} : { code }) });
};

/**
 * origins は、値を送ってよい origin の全て。annotation vg-origin と、値と一緒に置いた origin が、その全てに一致したときだけ値を返す。
 * pin は、値の使い道のハッシュ（credentialUseHash）。annotation vg-pin と一致したときだけ値を返す。undefined を渡せるのは、本番の Basic 認証だけ
 */
export type SecretSource = Readonly<{ read(name: string, origins: readonly string[], pin: string | undefined): Result.ResultAsync<Credentials, SecretFailure> }>;

export const VG_ORIGIN = "vg-origin";
export const VG_PIN = "vg-pin";
const credentialsSchema = z.strictObject({ username: z.string().min(1), password: z.string().min(1), origin: z.string().optional() });
// パスに組み立てるので、/ や .. で別のシークレットやファイルを指させない（設定のスキーマの規約 vg-<サイト>-<環境>-<用途> の文字）
const NAME = /^[a-z0-9-]{1,255}$/;

const isWrongUse = (name: string, pin: string | undefined): boolean => isProdBasicSecret(name) !== (pin === undefined);

function boundTo(vgOrigin: string | undefined, origins: readonly string[]): boolean {
  const bound = vgOrigin === undefined ? null : URL.parse(vgOrigin);
  if (bound === null || bound.origin === "null" || origins.length === 0) return false;
  return origins.every((o) => URL.parse(o)?.origin === bound.origin);
}

function parseValue(name: string, bytes: Uint8Array, origins: readonly string[]): Result.Result<Credentials, SecretFailure> {
  const invalid = Result.fail({ kind: "invalid_value", name } as const);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return invalid;
  }
  const parsed = credentialsSchema.safeParse(value);
  if (!parsed.success) return invalid;
  const { origin, ...credentials } = parsed.data;
  // 本番の Basic 認証を annotation だけで済ませないのは、送り先を値と一緒に固定し、送り先だけを差し替えられないようにするため。
  // ロールと STG で必須にしないのは、画面が書かず、使い道を vg-pin で固定するため
  if (origin === undefined) return isProdBasicSecret(name) ? invalid : Result.succeed(credentials);
  return boundTo(origin, origins) ? Result.succeed(credentials) : Result.fail({ kind: "origin_mismatch", name });
}

/** Secret Manager のクライアント（SecretManagerServiceClient）のうち、使う 2 つの呼び出し */
export type SecretManagerApi = Readonly<{
  getSecret(req: { name: string }): Promise<readonly [{ annotations?: Readonly<Record<string, string>> | null }, ...unknown[]]>;
  accessSecretVersion(req: { name: string }): Promise<readonly [{ payload?: { data?: Uint8Array | string | null } | null }, ...unknown[]]>;
}>;

/** annotation だけを先に読み、一致したときだけ値（最新の版）を読む（spec §6） */
export function secretManagerSource(api: SecretManagerApi, project: string): SecretSource {
  return {
    async read(name, origins, pin) {
      const unreadable = Result.fail({ kind: "unreadable", name } as const);
      if (!NAME.test(name)) return unreadable;
      if (isWrongUse(name, pin)) return Result.fail({ kind: "wrong_use", name });
      const secret = `projects/${project}/secrets/${name}`;
      let annotations: Readonly<Record<string, string>> | null | undefined;
      try {
        [{ annotations }] = await api.getSecret({ name: secret });
      } catch (e) {
        return unreadableFrom(name, e);
      }
      // vg-origin より先に見るのは、baseUrl の origin を変えると両方が違い、確認待ちが送り先の誤りに見えるため
      if (pin !== undefined && annotations?.[VG_PIN] !== pin) return Result.fail({ kind: "pin_mismatch", name });
      if (!boundTo(annotations?.[VG_ORIGIN], origins)) return Result.fail({ kind: "origin_mismatch", name });
      let data: Uint8Array | string | null | undefined;
      try {
        const [version] = await api.accessSecretVersion({ name: `${secret}/versions/latest` });
        data = version.payload?.data;
      } catch (e) {
        return unreadableFrom(name, e);
      }
      if (data === null || data === undefined) return Result.fail({ kind: "invalid_value", name });
      return parseValue(name, typeof data === "string" ? Buffer.from(data, "utf8") : data, origins);
    },
  };
}

/**
 * 手元用（VG_PLATFORM=local のとき、dir は <VG_LOCAL_DIR>/secrets）。dir/<name>.json に {"vg-origin": "...", "value": {"username", "password", "origin"}} を置く（origin は vg-<枠>-prod-basic だけ必須）。
 * annotation と値が同じファイルなので「一致するまで値を読まない」は成り立たないが、手元には権限の境界が無いので、確かめる順だけをそろえる。
 * vg-pin を確かめないのは、設定とシークレットのファイルを同じ人が書くため
 */
export function fileSource(dir: string): SecretSource {
  const fileSchema = z.object({ [VG_ORIGIN]: z.string().optional(), value: z.unknown().optional() });
  return {
    async read(name, origins, pin) {
      const unreadable = Result.fail({ kind: "unreadable", name } as const);
      if (!NAME.test(name)) return unreadable;
      if (isWrongUse(name, pin)) return Result.fail({ kind: "wrong_use", name });
      let file: z.output<typeof fileSchema>;
      try {
        const parsed = fileSchema.safeParse(JSON.parse(await readFile(join(dir, `${name}.json`), "utf8")));
        if (!parsed.success) return unreadable;
        file = parsed.data;
      } catch {
        return unreadable;
      }
      if (!boundTo(file[VG_ORIGIN], origins)) return Result.fail({ kind: "origin_mismatch", name });
      return parseValue(name, Buffer.from(JSON.stringify(file.value ?? null), "utf8"), origins);
    },
  };
}
