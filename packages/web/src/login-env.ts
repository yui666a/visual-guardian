import { Result } from "@praha/byethrow";
import { MATTERMOST_ID } from "@vg/shared/mattermost";
import { AUDIENCE_PATTERN } from "./iap.ts";

export type MattermostLoginConfig = Readonly<{
  /** 末尾に / の無い URL */
  mattermostUrl: string;
  clientId: string;
  clientSecret: string;
  teamId: string;
  /** 画面の正規の origin */
  origin: string;
  sessionKey: string;
}>;
export type Entry = Readonly<{ kind: "iap"; audience: string } | { kind: "mattermost"; config: MattermostLoginConfig }>;

/** 後ろにパスをつなぐ URL。つなぐとパスにならない ? や # と、解釈のときに落ちる前後の空白のある値は拒む */
const url = (value: string): URL | undefined => {
  const u = URL.parse(value);
  return u?.protocol === "https:" && u.username === "" && u.password === "" && !/[?#\s]/.test(value) ? u : undefined;
};
/** Mattermost の NewId() の形。client secret も同じ形で作られる */
const isId = (v: string): boolean => MATTERMOST_ID.test(v);

const CHECKS = {
  VG_LOGIN_MATTERMOST_URL: (v) => url(v) !== undefined,
  VG_LOGIN_CLIENT_ID: isId,
  VG_LOGIN_CLIENT_SECRET: isId,
  VG_LOGIN_TEAM_ID: isId,
  VG_LOGIN_ORIGIN: (v) => url(v)?.origin === v,
  // 末尾の改行を落とさずに拒むのは、渡し方の誤りを、切り替えた後の失敗ではなく起動の失敗で知らせるため
  VG_LOGIN_SESSION_KEY: (v) => /^[!-~]{43,}$/.test(v),
} as const satisfies Readonly<Record<string, (value: string) => boolean>>;
type Name = keyof typeof CHECKS;
const NAMES = Object.keys(CHECKS) as Name[];

/** ログインの方法を、渡された設定の組だけで決める。方法の名前の変数を持たないのは、名前と設定が食い違う状態を作らないため */
export function entryFromEnv(env: Readonly<Record<string, string | undefined>>): Result.Result<Entry, string> {
  const audience = env["VG_IAP_AUDIENCE"] ?? "";
  const login = NAMES.some((n) => (env[n] ?? "") !== "");
  if (login && audience !== "") return Result.fail("VG_IAP_AUDIENCE と VG_LOGIN_* の両方があります。ログインの方法はどちらか 1 つにしてください");
  if (!login) {
    return AUDIENCE_PATTERN.test(audience)
      ? Result.succeed({ kind: "iap", audience })
      : Result.fail(`VG_IAP_AUDIENCE は /projects/<番号>/locations/<region>/services/<名前> の形で指定してください: ${audience}`);
  }
  const get = (n: Name): string => env[n] ?? "";
  // 値を出さないのは、シークレットの値がログに残るため
  const bad = NAMES.filter((n) => !CHECKS[n](get(n)));
  if (bad.length > 0) return Result.fail(`Mattermost のログインの設定が無いか、形が違います: ${bad.join("、")}`);
  return Result.succeed({
    kind: "mattermost",
    config: {
      mattermostUrl: get("VG_LOGIN_MATTERMOST_URL").replace(/\/+$/, ""),
      clientId: get("VG_LOGIN_CLIENT_ID"),
      clientSecret: get("VG_LOGIN_CLIENT_SECRET"),
      teamId: get("VG_LOGIN_TEAM_ID"),
      origin: get("VG_LOGIN_ORIGIN"),
      sessionKey: get("VG_LOGIN_SESSION_KEY"),
    },
  });
}
