import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { Result } from "@praha/byethrow";
import { parse } from "yaml";
import { z } from "zod";
import { assertNever } from "./assert-never.ts";
import { isMissingFile } from "./missing-file.ts";

export const MAX_WIDTH_FACTOR = 4;
export const MAX_PIXELS = 40_000_000;
export const MAX_SHOTS = 4;
export const MAX_SHOTS_PER_SHARD = 600;

export const ALL_SITES = "all";
export const ANON_ROLE = "anon";

export const envSchema = z.enum(["stg", "prod"]);
export type Env = z.infer<typeof envSchema>;

export const viewportSchema = z.enum(["desktop", "mobile", "tablet"]);
export type Viewport = z.infer<typeof viewportSchema>;
export const VIEWPORTS = {
  desktop: { width: 1440, height: 900, mobile: false },
  mobile: { width: 390, height: 844, mobile: true },
  tablet: { width: 820, height: 1180, mobile: true },
} as const satisfies Record<Viewport, { width: number; height: number; mobile: boolean }>;

/** 撮影のときに SITEMAP_CANDIDATES を順に試す */
export const AUTO_SITEMAP = "auto";
const WORDPRESS_SITEMAP = "/wp-sitemap.xml";
export const SITEMAP_CANDIDATES = ["/sitemap.xml", "/sitemap_index.xml", WORDPRESS_SITEMAP] as const;
const HTTP_METHODS = ["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"] as const;

const positiveInt = z.number().int().positive();
const nonEmpty = z.string().min(1);
export const idSchema = z.string().regex(/^[a-z0-9]+$/).max(20);
/** 撮影ジョブ・サービスアカウント・シークレットの組。Terraform（infra/slots.tf）が前もって作る */
export const slotSchema = z.string().regex(/^s[0-9]{2}$/, "枠の名前は s01 の形（s と 2 桁の数）で書いてください");
export const siteStateSchema = z.enum(["onboarding", "active", "paused"]);
export type SiteState = z.infer<typeof siteStateSchema>;
const pathSchema = z.string().startsWith("/");
const headerNameSchema = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/);

// 正規化した形だけを受け付けるのは、実行時に `new URL(req).origin` と文字列の一致で比べるため（末尾の /、大文字の host、既定のポートを書いた値は一致しない）
const isOriginString = (v: string): boolean => URL.canParse(v) && new URL(v).origin === v;
const httpsOriginSchema = z.string().refine((v) => isOriginString(v) && v.startsWith("https://"), "https の origin を書いてください（末尾の / なし、host は小文字、IDN は punycode）");

// 「/ で始まる」で判定しないのは、scheme を省いた //host/ が別の origin を指すため。
// baseUrl が読めないときに違うとしないのは、baseUrl の誤りに加えて、正しく書いた項目にも誤りを出さないため
function differsFrom(v: string, baseUrl: string): boolean {
  if (!URL.canParse(baseUrl)) return false;
  return !(URL.canParse(v, baseUrl) && new URL(v, baseUrl).origin === new URL(baseUrl).origin);
}

function isOriginOnly(s: string): boolean {
  if (!URL.canParse(s)) return false;
  const u = new URL(s);
  return (u.protocol === "http:" || u.protocol === "https:") && u.pathname === "/" && !u.search && !u.hash && !u.username && !u.password;
}

const environmentSchema = z.strictObject({
  baseUrl: z.string().refine(isOriginOnly, "http(s) の origin（パスは / だけ）を書いてください"),
  basicAuthSecret: z.string().optional(),
  versionUrl: nonEmpty.optional(),
  versionHeader: headerNameSchema.optional(),
  apiOrigins: z.array(z.union([httpsOriginSchema, z.strictObject({ origin: httpsOriginSchema, versionHeader: headerNameSchema.optional() })])).default([]),
  expectedErrors: z
    .array(z.strictObject({ origin: z.string().optional(), method: z.enum(HTTP_METHODS).optional(), path: pathSchema, status: z.number().int().min(400).max(599) }))
    .default([]),
});
export type EnvironmentConfig = z.output<typeof environmentSchema>;

const selectorSchema = nonEmpty;
const roleSchema = z.strictObject({
  id: idSchema.refine((id) => id !== ANON_ROLE, `${ANON_ROLE} は予約語なのでロール id に使えません`),
  label: nonEmpty,
  secret: nonEmpty,
  login: z.strictObject({
    url: nonEmpty,
    postUrl: nonEmpty.optional(),
    username: selectorSchema,
    password: selectorSchema,
    submit: selectorSchema,
    success: z.union([selectorSchema, z.strictObject({ desktop: selectorSchema.optional(), mobile: selectorSchema.optional(), tablet: selectorSchema.optional() })]),
  }),
});

const maxHeightObjectSchema = z.strictObject({ desktop: positiveInt.default(27000), mobile: positiveInt.default(60000), tablet: positiveInt.default(48000) });
// 画面幅 × maxHeightPx と MAX_PIXELS の突き合わせはしない。画面幅を知る siteSchema の superRefine が行う
export const thresholdSchema = z
  .strictObject({
    pixelThreshold: z.number().min(0).max(1).default(0.1),
    shiftTolerancePx: z.number().int().min(0).default(1),
    dilatePx: z.number().int().min(0).default(8),
    minRegionPx: positiveInt.default(400),
    maxHeightPx: z
      .union([positiveInt.transform((n) => ({ desktop: n, mobile: n, tablet: n })), maxHeightObjectSchema])
      .prefault({}),
  })
  .prefault({});

export const secretName = (template: string, env: Env): string => template.replaceAll("{env}", env);

function isSecretFor(name: string, slot: string, env: Env): boolean {
  const prefix = `vg-${slot}-${env}-`;
  return name.startsWith(prefix) && /^[a-z0-9-]+$/.test(name.slice(prefix.length));
}

export const siteSchema = z
  .strictObject({
    id: idSchema.refine((id) => id !== ALL_SITES, `${ALL_SITES} は予約語なのでサイト id に使えません`),
    name: nonEmpty,
    slot: slotSchema,
    state: siteStateSchema.default("active"),
    kind: z.enum(["wordpress", "app"]),
    dataClass: z.enum(["public", "confidential"]),
    environments: z
      .strictObject({ stg: environmentSchema.optional(), prod: environmentSchema.optional() })
      .refine((e) => e.stg !== undefined || e.prod !== undefined, "environments に stg か prod を書いてください"),
    pages: z
      .strictObject({
        sitemap: nonEmpty.optional(),
        include: z.array(z.string()).default([]),
        exclude: z.array(z.string()).default([]),
        maxPages: positiveInt.default(100),
      })
      .prefault({}),
    viewports: z
      .array(viewportSchema)
      .min(1)
      .refine((v) => new Set(v).size === v.length, "viewports が重複しています")
      .default(["desktop", "mobile"]),
    ignore: z
      .array(z.strictObject({ selector: selectorSchema, mode: z.enum(["mask", "remove"]).default("mask") }))
      .default([]),
    allowPost: z
      .array(
        z.union([
          z.strictObject({ path: pathSchema, graphql: z.strictObject({ operations: z.array(nonEmpty).min(1) }) }),
          z.strictObject({ path: pathSchema, form: z.strictObject({ field: nonEmpty, values: z.array(nonEmpty).min(1) }) }),
        ]),
      )
      .default([]),
    block: z
      .strictObject({ hosts: z.array(z.string()).default([]), paths: z.array(z.string()).default([]) })
      .prefault({}),
    keepAllImages: z.boolean().default(false),
    notify: z.boolean().default(true),
    fixedClock: z.boolean().default(true),
    roles: z.array(roleSchema).default([]),
    threshold: thresholdSchema,
  })
  .superRefine((s, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
    if (s.kind === "app") {
      if (s.pages.sitemap !== undefined) issue(["pages", "sitemap"], "kind: app は sitemap を使いません。撮る URL は include に書いてください");
      if (s.pages.include.length === 0) issue(["pages", "include"], "kind: app は include に撮る URL を書いてください");
      if (s.environments.stg && s.environments.stg.versionUrl === undefined) issue(["environments", "stg", "versionUrl"], "kind: app の stg には versionUrl が要ります（リリース前チェックで使う）");
    }
    for (const env of envSchema.options) {
      const e = s.environments[env];
      if (!e) continue;
      const releaseEnv = s.kind === "app" && env === "stg";
      if (e.versionHeader !== undefined && !releaseEnv) issue(["environments", env, "versionHeader"], "versionHeader は kind: app の stg にだけ書けます");
      if (s.pages.sitemap !== undefined && differsFrom(s.pages.sitemap, e.baseUrl)) issue(["pages", "sitemap"], `sitemap は ${env} の baseUrl と同じ origin にしてください`);
      if (e.versionUrl !== undefined && differsFrom(e.versionUrl, e.baseUrl)) issue(["environments", env, "versionUrl"], "versionUrl は baseUrl と同じ origin にしてください");
      if (e.basicAuthSecret !== undefined && !isSecretFor(e.basicAuthSecret, s.slot, env)) issue(["environments", env, "basicAuthSecret"], `シークレット名は vg-${s.slot}-${env}- で始めてください`);
      // 撮影ジョブは、この名前のシークレットにだけ、値と一緒に固定した送り先を必ず求める（packages/capture/src/secrets.ts）
      else if (env === "prod" && e.basicAuthSecret !== undefined && e.basicAuthSecret !== prodBasicSecret(s.slot)) issue(["environments", env, "basicAuthSecret"], `本番の Basic 認証のシークレット名は ${prodBasicSecret(s.slot)} にしてください`);
      const origins = new Set(URL.canParse(e.baseUrl) ? [new URL(e.baseUrl).origin] : []);
      e.apiOrigins.forEach((a, i) => {
        if (typeof a === "string") {
          origins.add(a);
          return;
        }
        origins.add(a.origin);
        if (a.versionHeader !== undefined && !releaseEnv) issue(["environments", env, "apiOrigins", i, "versionHeader"], "versionHeader は kind: app の stg にだけ書けます");
      });
      e.expectedErrors.forEach((x, i) => {
        if (x.origin !== undefined && URL.canParse(e.baseUrl) && !(isOriginString(x.origin) && origins.has(x.origin))) {
          issue(["environments", env, "expectedErrors", i, "origin"], "origin は baseUrl の origin か apiOrigins のどれかを書いてください");
        }
      });
      s.roles.forEach((r, i) => {
        if (!isSecretFor(secretName(r.secret, env), s.slot, env)) issue(["roles", i, "secret"], `${env} のシークレット名が vg-${s.slot}-${env}- で始まりません（環境は {env} と書けます）`);
        for (const key of ["url", "postUrl"] as const) {
          const v = r.login[key];
          if (v !== undefined && differsFrom(v, e.baseUrl)) issue(["roles", i, "login", key], `${env} の baseUrl と同じ origin にしてください`);
        }
      });
    }
    const roleIds = s.roles.map((r) => r.id);
    if (new Set(roleIds).size !== roleIds.length) issue(["roles"], "ロール id が重複しています");
    s.roles.forEach((r, i) => {
      const success = r.login.success;
      if (typeof success === "string") return;
      for (const v of s.viewports) if (success[v] === undefined) issue(["roles", i, "login", "success", v], `viewports にある ${v} の success が要ります`);
    });
    if (s.keepAllImages && s.dataClass !== "public") issue(["keepAllImages"], "keepAllImages は dataClass: public のサイトだけに使えます");
    if (s.pages.maxPages * s.viewports.length * Math.max(s.roles.length, 1) > MAX_SHOTS_PER_SHARD) {
      issue(["pages", "maxPages"], `maxPages × 画面幅の数 × ロールの数は ${MAX_SHOTS_PER_SHARD} 以下にしてください`);
    }
    for (const v of viewportSchema.options) {
      if (VIEWPORTS[v].width * s.threshold.maxHeightPx[v] > MAX_PIXELS) {
        issue(["threshold", "maxHeightPx", v], `画面幅 × maxHeightPx が ${MAX_PIXELS} を超えます`);
      }
    }
  })
  .transform((s) => (s.kind === "wordpress" && s.pages.sitemap === undefined ? { ...s, pages: { ...s.pages, sitemap: AUTO_SITEMAP } } : s));

export type SiteInput = z.input<typeof siteSchema>;
export type SiteConfig = z.output<typeof siteSchema>;

// JSON.stringify の replacer で並べ直さないのは、作り直したオブジェクトでは "10"・"9" のような整数の形のキーが数の順に戻り、辞書順にならないため
export function canonicalJson(value: unknown): string {
  const json = canonicalPart(value);
  if (json === undefined) throw new TypeError("JSON にできない値です");
  return json;
}

function canonicalPart(value: unknown): string | undefined {
  const v = value !== null && typeof value === "object" && "toJSON" in value && typeof value.toJSON === "function" ? value.toJSON() : value;
  if (Array.isArray(v)) return `[${Array.from(v, (e) => canonicalPart(e) ?? "null").join(",")}]`;
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  const fields = Object.entries(v)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([k, e]) => {
      const part = canonicalPart(e);
      return part === undefined ? [] : [`${JSON.stringify(k)}:${part}`];
    });
  return `{${fields.join(",")}}`;
}

/** slot と state を含めず、シークレット名の枠もサイト id に読み替えるのは、枠を移しても、止めて再開しても、撮る中身は変わらないため */
export function configHash({ slot, state: _state, ...site }: SiteConfig): string {
  const unslotted = (name: string): string => `vg-${site.id}-${name.slice(`vg-${slot}-`.length)}`;
  const environments = Object.fromEntries(
    Object.entries(site.environments).map(([env, e]) => [env, e?.basicAuthSecret === undefined ? e : { ...e, basicAuthSecret: unslotted(e.basicAuthSecret) }]),
  );
  const roles = site.roles.map((r) => ({ ...r, secret: unslotted(r.secret) }));
  return createHash("sha256").update(canonicalJson({ ...site, environments, roles })).digest("hex");
}

/**
 * パスワードの使い道を決める項目（docs/superpowers/specs/2026-12-24-site-config-from-ui-design.md 10 節）。
 * 使う項目を並べないのは、設定に項目が増えたとき、固定し忘れる側に倒れるため
 */
export function credentialUse(site: SiteConfig, env: Env): Readonly<Record<string, unknown>> {
  const { name: _name, state: _state, notify: _notify, keepAllImages: _keep, environments, roles, threshold, ...pinned } = site;
  const used = environments[env];
  if (used === undefined) throw new Error(`サイトに ${env} の環境がありません`);
  const { expectedErrors: _errors, ...environment } = used;
  const { pixelThreshold: _pixel, shiftTolerancePx: _shift, dilatePx: _dilate, minRegionPx: _region, ...shooting } = threshold;
  return { ...pinned, env, environment, roles: roles.map(({ label: _label, ...role }) => role), threshold: shooting };
}

/** シークレットの annotation vg-pin に書く値。configHash を使わないのは、枠の違いを読み替えて消すため */
export const credentialUseHash = (site: SiteConfig, env: Env): string => createHash("sha256").update(canonicalJson(credentialUse(site, env))).digest("hex");

/** シークレットの annotation のうち、値を送ってよい origin。書く側（画面）と読む側（撮影ジョブ）で共有する */
export const VG_ORIGIN = "vg-origin";
export const prodBasicSecret = (slot: string): string => `vg-${slot}-prod-basic`;
/** 画面が値を書く、本番の Basic 認証のシークレット。使い道を vg-pin で固定せず、送り先を値と一緒に固定する */
export const isProdBasicSecret = (name: string): boolean => /^vg-s[0-9]{2}-prod-basic$/.test(name);

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * slot の無い設定（サイトごとの撮影ジョブで動いていた形）を枠に割り当てる。slot があればそのまま返す。
 * wordpress で省いた sitemap を auto に任せないのは、/sitemap.xml が別の一覧を返すサイトで、撮るページが割り当ての前後で変わるため
 */
export function assignSlot(source: unknown, slot: string): unknown {
  if (!isRecord(source) || source["slot"] !== undefined) return source;
  const { id, environments, roles, pages = {} } = source;
  const oldPrefix = `vg-${String(id)}-`;
  const moved = (holder: unknown, key: string): unknown => {
    const name = isRecord(holder) ? holder[key] : undefined;
    return isRecord(holder) && typeof name === "string" && name.startsWith(oldPrefix) ? { ...holder, [key]: `vg-${slot}-${name.slice(oldPrefix.length)}` } : holder;
  };
  // 用途の名前を引き継がないのは、本番の Basic 認証の入れ物を Terraform が vg-<枠>-prod-basic の名前で作るため
  const prodPrefix = `vg-${slot}-prod-`;
  const fixedProdBasic = (e: unknown): unknown =>
    isRecord(e) && typeof e["basicAuthSecret"] === "string" && e["basicAuthSecret"].startsWith(prodPrefix) ? { ...e, basicAuthSecret: `${prodPrefix}basic` } : e;
  return {
    ...source,
    slot,
    state: source["state"] ?? "active",
    ...(isRecord(environments) ? { environments: Object.fromEntries(Object.entries(environments).map(([env, e]) => [env, env === "prod" ? fixedProdBasic(moved(e, "basicAuthSecret")) : moved(e, "basicAuthSecret")])) } : {}),
    ...(Array.isArray(roles) ? { roles: roles.map((r) => moved(r, "secret")) } : {}),
    ...(source["kind"] === "wordpress" && isRecord(pages) && pages["sitemap"] === undefined ? { pages: { ...pages, sitemap: WORDPRESS_SITEMAP } } : {}),
  };
}

export type InvalidSite = Readonly<{ kind: "invalid_site"; issues: readonly z.core.$ZodIssue[] }>;
type BrokenYaml = Readonly<{ kind: "broken_yaml"; message: string }>;
export type LoadSiteError =
  | InvalidSite
  | BrokenYaml
  | Readonly<{ kind: "site_id_mismatch"; file: string; id: string }>;
export type LoadSiteByIdError =
  | LoadSiteError
  | Readonly<{ kind: "invalid_site_id"; id: string }>
  | Readonly<{ kind: "site_not_found"; path: string }>;

export function siteErrorText(e: LoadSiteByIdError): string {
  switch (e.kind) {
    case "invalid_site":
      return JSON.stringify(e.issues, null, 2);
    case "broken_yaml":
      return e.message;
    case "site_id_mismatch":
      return `${e.file} の id が ${e.id} になっています`;
    case "invalid_site_id":
      return `サイト id が不正です: ${e.id}`;
    case "site_not_found":
      return `${e.path} がありません。サイト設定は config/sites/<id>.yaml に置いてください`;
    default:
      return assertNever(e);
  }
}

export function parseSite(input: unknown): Result.Result<SiteConfig, InvalidSite> {
  const parsed = siteSchema.safeParse(input);
  return parsed.success ? Result.succeed(parsed.data) : Result.fail({ kind: "invalid_site", issues: parsed.error.issues });
}

// YAMLParseError に限らないのは、引用符なしの「- *.html」のような未定義の別名で、parse が ReferenceError を投げるため
const parseYaml = (text: string): Result.Result<unknown, BrokenYaml> => Result.try({
  try: (): unknown => parse(text),
  catch: (e): BrokenYaml => ({ kind: "broken_yaml", message: e instanceof Error ? e.message : String(e) }),
});

// 手元の PoC と検証は枠を使わないので、slot の無い YAML はどの枠でもよい。s01 にしないのは、YAML に vg-s01- と書いた設定が検査を通り、
// 別の枠が割り当たる移行のときに初めて落ちるため（s00 は Terraform が作らない）
const LOCAL_SLOT = "s00";

/** ファイル名（拡張子を除く）と id が一致しない設定は弾く。--site で指定した id とファイルが食い違わないため。 */
export async function loadSite(path: string): Result.ResultAsync<SiteConfig, LoadSiteError> {
  return Result.pipe(await loadSource(path), Result.map(({ site }) => site));
}

/** source は、利用者が書いたまま（枠の割り当ても既定値も無い）の形 */
async function loadSource(path: string): Result.ResultAsync<Readonly<{ source: unknown; site: SiteConfig }>, LoadSiteError> {
  const source = parseYaml(await readFile(path, "utf8"));
  if (Result.isFailure(source)) return source;
  const site = parseSite(assignSlot(source.value, LOCAL_SLOT));
  if (Result.isFailure(site)) {
    const id = isRecord(source.value) ? String(source.value["id"]) : "";
    return Result.fail({ ...site.error, issues: site.error.issues.map((i) => ({ ...i, message: i.message.replaceAll(`vg-${LOCAL_SLOT}-`, `vg-${id}-`) })) });
  }
  if (basename(path, ".yaml") !== site.value.id) return Result.fail({ kind: "site_id_mismatch", file: basename(path), id: site.value.id });
  return Result.succeed({ source: source.value, site: site.value });
}

/** サイト設定の置き場所。example.yaml 以外は .gitignore で git の管理から外している。 */
export const SITES_DIR = "config/sites";

export async function loadSiteById(dir: string, id: string): Result.ResultAsync<SiteConfig, LoadSiteByIdError> {
  if (!/^[a-z0-9]+$/.test(id)) return Result.fail({ kind: "invalid_site_id", id });
  const path = join(dir, `${id}.yaml`);
  try {
    return await loadSite(path);
  } catch (e) {
    if (isMissingFile(e)) return Result.fail({ kind: "site_not_found", path });
    throw e;
  }
}


export const MATTERMOST_USERS_PATH = "config/mattermost-users.yaml";
export const EXAMPLE_SITE_FILE = "example.yaml";

// メールを小文字に限るのは、大文字と小文字だけが違う 2 行を書けて、引く側がどちらを使うか決まらないため
const mattermostUsersSchema = z.strictObject({
  users: z.record(z.email().refine((m) => m === m.toLowerCase(), "メールは小文字で書いてください"), z.string().regex(/^[a-z0-9]{26}$/)),
});
export type MattermostUsers = Readonly<Record<string, string>>;

export type SiteFileCheck = Readonly<{ kind: "ok"; file: string; source: unknown; site: SiteConfig } | { kind: "ng"; file: string; text: string }>;
export type UsersCheck = Readonly<{ kind: "ok"; users: MattermostUsers } | { kind: "missing" } | { kind: "ng"; text: string }>;
export type SitesCheck = Readonly<{ kind: "unreadable"; text: string } | { kind: "listed"; files: readonly SiteFileCheck[] }>;
export type ConfigCheck = Readonly<{ sites: SitesCheck; users: UsersCheck }>;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export async function checkConfig(sitesDir: string, usersPath: string): Promise<ConfigCheck> {
  return { sites: await checkSites(sitesDir), users: await checkUsers(usersPath) };
}

async function checkSites(dir: string): Promise<SitesCheck> {
  const names = await readdir(dir).catch((e: unknown) => errorText(e));
  if (typeof names === "string") return { kind: "unreadable", text: names };
  // .yaml 以外の拡張子の YAML を数えずに済ませないのは、移行のコマンドでそのサイトが黙って世代から消えるため
  const misnamed = names
    .filter((f) => /\.ya?ml$/i.test(f) && !f.endsWith(".yaml"))
    .map((f) => ({ kind: "ng", file: join(dir, f), text: "拡張子は .yaml にしてください" }) as const);
  const files = await Promise.all(names.filter((f) => f.endsWith(".yaml")).map((f) => checkSiteFile(join(dir, f))));
  return { kind: "listed", files: [...misnamed, ...files] };
}

async function checkSiteFile(file: string): Promise<SiteFileCheck> {
  try {
    const loaded = await loadSource(file);
    return Result.isSuccess(loaded) ? { kind: "ok", file, ...loaded.value } : { kind: "ng", file, text: siteErrorText(loaded.error) };
  } catch (e) {
    // 例外のまま投げないのは、読めないファイルが 1 つあるだけで、残りの設定を検証できなくなるため
    return { kind: "ng", file, text: errorText(e) };
  }
}

export async function checkUsers(path: string): Promise<UsersCheck> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    // リンク切れを「無い」としないのは、「users: {} のファイルを置く」の案内で、リンクを置き換えさせないため
    const exists = await lstat(path).then(() => true, () => false);
    return isMissingFile(e) && !exists ? { kind: "missing" } : { kind: "ng", text: errorText(e) };
  }
  const parsed = Result.pipe(parseYaml(text), Result.andThen((v) => {
    const r = mattermostUsersSchema.safeParse(v);
    return r.success ? Result.succeed(r.data.users) : Result.fail({ kind: "invalid_users" as const, message: JSON.stringify(r.error.issues, null, 2) });
  }));
  return Result.isSuccess(parsed) ? { kind: "ok", users: parsed.value } : { kind: "ng", text: parsed.error.message };
}

// 対応表が無いことは問わない。CI の端末には対応表が無いため
export const checkPassed = (c: ConfigCheck): boolean =>
  c.sites.kind === "listed" && c.sites.files.length > 0 && c.sites.files.every((s) => s.kind === "ok") && c.users.kind !== "ng";
