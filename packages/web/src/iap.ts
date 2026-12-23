import { Result } from "@praha/byethrow";
import { OAuth2Client } from "google-auth-library";
import { z } from "zod";

/** ヘッダーから利用者を確かめる口。どのヘッダーを見るかは実装が決める */
export type Verify = (headers: Headers) => Result.ResultAsync<IapUser, IapError>;

export const IAP_JWT_HEADER = "x-goog-iap-jwt-assertion";
export const IAP_ISSUER = "https://cloud.google.com/iap";
export const IAP_KEYS_URL = "https://www.gstatic.com/iap/verify/public_key";
/** Cloud Run に直接つないだ IAP の audience（https://docs.cloud.google.com/iap/docs/signed-headers-howto ） */
export const AUDIENCE_PATTERN = /^\/projects\/\d+\/locations\/[a-z0-9-]+\/services\/[a-z0-9-]+$/;

const SKEW_SEC = 30;
const MAX_LIFETIME_SEC = 600 + 2 * SKEW_SEC;
const EMAIL_PREFIX = "accounts.google.com:";
/** 計画 2.1-1 の画面からの triggeredBy の形 */
export const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+$/;

const KEYS_TTL_MS = 60 * 60 * 1000;
const KEYS_STALE_LIMIT_MS = 24 * 60 * 60 * 1000;
const KEYS_RETRY_GAP_MS = 60 * 1000;
const KEYS_FETCH_TIMEOUT_MS = 5000;

export type IapUser = Readonly<{ sub: string; email: string }>;
export type RejectCause = "shape" | "kid" | "signature" | "iss" | "aud" | "time" | "email";
export type IapError = Readonly<{ kind: "unauthorized"; cause: RejectCause } | { kind: "keys_unavailable" }>;

/** `kid` → PEM */
export type PublicKeys = Readonly<Record<string, string>>;
export type KeyStore = Readonly<{ forKid(kid: string): Promise<PublicKeys | undefined> }>;

const PEM_PREFIX = "-----BEGIN PUBLIC KEY-----";

/** PEM でない値はその鍵だけを捨てる。応答全体を拒否しないのは、形の違う鍵が 1 つ足されただけで全員を締め出さないため */
export const parsePublicKeys = (raw: unknown): PublicKeys | undefined => {
  const parsed = z.record(z.string(), z.unknown()).safeParse(raw);
  if (!parsed.success) return undefined;
  const keys = Object.fromEntries(Object.entries(parsed.data).filter((e): e is [string, string] => typeof e[1] === "string" && e[1].startsWith(PEM_PREFIX)));
  return Object.keys(keys).length > 0 ? keys : undefined;
};

export type FetchKeys = () => Promise<PublicKeys>;

// 予想される失敗（5xx・形の違い）も Result にしないのは、fetch 自体の reject を受ける catch が cachedKeys にどのみち要り、分岐が増えるだけのため
export const fetchIapKeys = (fetchFn: typeof fetch = fetch): FetchKeys => async () => {
  const signal = AbortSignal.timeout(KEYS_FETCH_TIMEOUT_MS);
  const res = await fetchFn(IAP_KEYS_URL, { signal });
  if (!res.ok) throw new Error(`IAP の公開鍵を取得できません（status ${res.status}）`);
  const keys = parsePublicKeys(await res.json());
  if (keys === undefined) throw new Error(`IAP の公開鍵の応答の形が違います（status ${res.status}）`);
  return keys;
};

/** 環境変数で鍵を差し替えたとき（テスト）の鍵 */
export const fixedKeys = (keys: PublicKeys): KeyStore => ({ forKid: async () => keys });

/**
 * `VG_IAP_PUBLIC_KEYS`（`kid` → PEM の JSON）があればその鍵、無ければ IAP の鍵を取得して覚える。
 * Cloud Run（`K_SERVICE` がある）で差し替えを受け付けないのは、テストの鍵で利用者を偽れる状態で動かさないため
 */
export function keyStoreFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  warn: (event: string, fields: Readonly<Record<string, unknown>>) => void,
  fetchKeys: FetchKeys = fetchIapKeys(),
): Result.Result<KeyStore, string> {
  const override = env["VG_IAP_PUBLIC_KEYS"];
  if (override === undefined) return Result.succeed(cachedKeys(fetchKeys, warn));
  if (env["K_SERVICE"] !== undefined) return Result.fail("VG_IAP_PUBLIC_KEYS はテスト用です。Cloud Run（K_SERVICE がある）では使えません");
  const keys = parsePublicKeys(decodeJson(override));
  return keys === undefined ? Result.fail("VG_IAP_PUBLIC_KEYS は kid → PEM の JSON（1 つ以上）にしてください") : Result.succeed(fixedKeys(keys));
}

const decodeJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/**
 * 鍵が無いか 24 時間より古いときだけ undefined を返す。
 * 取り直しは最後の試みから 60 秒あけ、古い鍵があるあいだの期限切れの取り直しは要求を待たせない
 */
export function cachedKeys(fetchKeys: FetchKeys, warn: (event: string, fields: Readonly<Record<string, unknown>>) => void, now: () => number = Date.now): KeyStore {
  let keys: PublicKeys | undefined;
  let okAt = 0;
  let triedAt: number | undefined;
  let inflight: Promise<void> | undefined;

  // 失敗を外に投げないのは、待たない取り直しの拒否が処理されずにプロセスを止めないため
  const attempt = async (): Promise<void> => {
    triedAt = now();
    try {
      keys = await fetchKeys();
      okAt = now();
    } catch (e) {
      warn("iap_keys_fetch_failed", { severity: "WARNING", message: e instanceof Error ? e.message : String(e), hasKeys: keys !== undefined });
    }
  };
  // 解決の後に外すのは、取得が同期で失敗したときに、決着済みの Promise を inflight に残さないため。catch は warn が投げたときの拒否も止める
  const refresh = (): Promise<void> => (inflight ??= attempt().catch(() => {}).finally(() => (inflight = undefined)));

  const usable = (): PublicKeys | undefined => (keys !== undefined && now() - okAt < KEYS_STALE_LIMIT_MS ? keys : undefined);
  const mayRetry = (): boolean => triedAt === undefined || now() - triedAt >= KEYS_RETRY_GAP_MS;

  return {
    async forKid(kid) {
      const current = usable();
      if (current !== undefined && Object.hasOwn(current, kid)) {
        if (now() - okAt >= KEYS_TTL_MS && mayRetry()) void refresh();
        return current;
      }
      if (inflight !== undefined) await inflight;
      else if (mayRetry()) await refresh();
      return usable();
    },
  };
}

type Header = Readonly<{ alg: string; kid: string }>;
const headerSchema = z.object({ alg: z.literal("ES256"), kid: z.string().min(1) });
const payloadSchema = z.object({
  // 無いときも形の誤りにせず、iss・aud の誤りとして分類する
  iss: z.unknown().optional(),
  aud: z.unknown().optional(),
  iat: z.number(),
  exp: z.number(),
  sub: z.string().min(1),
  email: z.string(),
});
type Payload = z.output<typeof payloadSchema>;

const decodeSegment = (segment: string): unknown => decodeJson(Buffer.from(segment, "base64url").toString("utf8"));

function decode(token: string): Readonly<{ header: Header; payload: Payload }> | undefined {
  const segments = token.split(".");
  if (segments.length !== 3) return undefined;
  const header = headerSchema.safeParse(decodeSegment(segments[0] ?? ""));
  const payload = payloadSchema.safeParse(decodeSegment(segments[1] ?? ""));
  return header.success && payload.success ? { header: header.data, payload: payload.data } : undefined;
}

const emailOf = (raw: string): string | undefined => {
  const email = raw.startsWith(EMAIL_PREFIX) ? raw.slice(EMAIL_PREFIX.length) : raw;
  return EMAIL_PATTERN.test(email) ? email : undefined;
};

function claimCause(p: Payload, audience: string, nowMs: number): RejectCause | undefined {
  if (p.iss !== IAP_ISSUER) return "iss";
  if (typeof p.aud !== "string" || p.aud !== audience) return "aud";
  const lifetime = p.exp - p.iat;
  if (nowMs < (p.iat - SKEW_SEC) * 1000 || nowMs > (p.exp + SKEW_SEC) * 1000 || lifetime < 0 || lifetime > MAX_LIFETIME_SEC) return "time";
  return undefined;
}

const client = new OAuth2Client();
const unauthorized = (cause: RejectCause) => Result.fail({ kind: "unauthorized", cause } as const);

/**
 * 形・`alg`・`kid` を鍵を引く前に確かめ、署名・`iss`・`aud` は google-auth-library で確かめる。
 * 時刻は IAP の文書の値（ずれ 30 秒、寿命 10 分 + ずれ 2 回分）で自分でも確かめる。ライブラリは 300 秒のずれと、今から 1 日先までの exp を通すため。
 * `now` で変わるのは自分の時刻の検査だけで、ライブラリは実際の時計で確かめる（テストで境界を固定するための口で、実際の時計から 300 秒以上離して使わない）
 */
export async function verifyIap(
  token: string | undefined,
  opts: Readonly<{ audience: string; keys: KeyStore; now?: () => number }>,
): Result.ResultAsync<IapUser, IapError> {
  // 型で守らず実行時にも確かめるのは、ライブラリが audience の無い呼び出しで aud を確かめないため
  if (typeof opts.audience !== "string" || opts.audience === "") throw new Error("IAP の audience が空です");
  if (token === undefined) return unauthorized("shape");
  const decoded = decode(token);
  if (decoded === undefined) return unauthorized("shape");
  const cause = claimCause(decoded.payload, opts.audience, (opts.now ?? Date.now)());
  if (cause !== undefined) return unauthorized(cause);
  const email = emailOf(decoded.payload.email);
  if (email === undefined) return unauthorized("email");

  const keys = await opts.keys.forKid(decoded.header.kid);
  if (keys === undefined) return Result.fail({ kind: "keys_unavailable" });
  if (!Object.hasOwn(keys, decoded.header.kid)) return unauthorized("kid");
  try {
    await client.verifySignedJwtWithCertsAsync(token, { ...keys }, opts.audience, [IAP_ISSUER]);
  } catch {
    // 例外の文言には JWT の全文が入るので、分類だけを返す
    return unauthorized("signature");
  }
  return Result.succeed({ sub: decoded.payload.sub, email });
}

export const iapVerify = (opts: Readonly<{ audience: string; keys: KeyStore }>): Verify => (headers) => verifyIap(headers.get(IAP_JWT_HEADER) ?? undefined, opts);
