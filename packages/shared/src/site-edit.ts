import { createHash } from "node:crypto";
import { Result } from "@praha/byethrow";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { ALL_SITES, canonicalJson, credentialUseHash, envSchema, idSchema, isProdBasicSecret, parseSite, prodBasicSecret, secretName, siteStateSchema, slotSchema, type Env, type SiteConfig, type SiteState } from "./config.ts";
import type { Generation, Retired } from "./site-generation.ts";

type Fields = Readonly<Record<string, unknown>>;
const isFields = (v: unknown): v is Fields => v !== null && typeof v === "object" && !Array.isArray(v);
const fieldsOf = (v: unknown): Fields => (isFields(v) ? v : {});
const omit = (fields: Fields, keys: readonly string[]): Fields => Object.fromEntries(Object.entries(fields).filter(([k]) => !keys.includes(k)));
const isEmpty = (fields: Fields): boolean => Object.keys(fields).length === 0;

// ---- 空き枠 ----

const DAY_MS = 24 * 60 * 60 * 1000;
/** capture バケットの保存期間（infra/main.tf の 7 日）に、削除の遅れと、外したときに動いていた撮影の分を足した日数 */
export const SLOT_COOLDOWN_DAYS = 9;
export const coolsAt = (r: Pick<Retired, "removedAt">): Date => new Date(Date.parse(r.removedAt) + SLOT_COOLDOWN_DAYS * DAY_MS);
export const needsCleanup = (r: Pick<Retired, "cleanupRequired" | "cleanedAt">): boolean => r.cleanupRequired && r.cleanedAt === undefined;

/** 自動で割り当ててよい枠。番号の順 */
export function freeSlots(input: Readonly<{ slots: readonly string[]; staticEgressSlots: readonly string[]; generation: Pick<Generation, "sites"> & Pick<EditResult, "retired">; now: Date }>): readonly string[] {
  const { sites, retired } = input.generation;
  const taken = new Set([
    ...sites.map((s) => s.slot),
    // 固定の IP の許可を、関係の無いサイトのページに広げないため
    ...input.staticEgressSlots,
    ...retired.filter((r) => needsCleanup(r) || coolsAt(r) > input.now).map((r) => r.slot),
  ]);
  return input.slots.filter((s) => !taken.has(s)).toSorted();
}

// ---- サイトの足す・直す・外す ----

export type EditResult = Readonly<{ sources: readonly unknown[]; retired: readonly Retired[]; activated: Readonly<Record<string, string>> }>;

const secretsSchema = z.looseObject({
  environments: z.partialRecord(envSchema, z.looseObject({ basicAuthSecret: z.string().optional() })),
  roles: z.array(z.looseObject({ secret: z.string() })).default([]),
});

/** サイトが使うシークレットの名前。環境ごとに、Basic 認証、ロールの順。形の崩れた設定では空（検査は buildGeneration が行う） */
export function secretNames(source: unknown): readonly string[] {
  const parsed = secretsSchema.safeParse(source);
  if (!parsed.success) return [];
  const { environments, roles } = parsed.data;
  return envSchema.options.flatMap((env) => {
    const e = environments[env];
    if (e === undefined) return [];
    return [...(e.basicAuthSecret === undefined ? [] : [e.basicAuthSecret]), ...roles.map((r) => secretName(r.secret, env))];
  });
}

/** デプロイ担当が作り、サイトが枠を離れたら片付けるシークレット。本番の Basic 認証は、画面が値を入れて無効にする */
export const manualSecrets = (source: unknown): readonly string[] => secretNames(source).filter((name) => !isProdBasicSecret(name));

/** 変更の後に要る、デプロイ担当の作業。pin は使い道の確認（vg-pin）の書き直し、egress は固定の出口から撮ってよい origin の書き直し */
export type DeployerTask = "pin" | "egress";

const usesPinned = (site: SiteConfig, env: Env): boolean => manualSecrets({ environments: { [env]: site.environments[env] }, roles: site.roles }).length > 0;

export function deployerTasks(before: SiteConfig | undefined, after: SiteConfig, staticEgressSlots: readonly string[]): readonly DeployerTask[] {
  const envs = envSchema.options.filter((env) => after.environments[env] !== undefined);
  const pin = envs.some((env) => usesPinned(after, env) && (before?.environments[env] === undefined || credentialUseHash(before, env) !== credentialUseHash(after, env)));
  const origins = (site: SiteConfig | undefined): readonly string[] => Object.values(site?.environments ?? {}).flatMap((e) => (e === undefined ? [] : [new URL(e.baseUrl).origin]));
  const known = new Set(origins(before));
  const egress = staticEgressSlots.includes(after.slot) && origins(after).some((o) => !known.has(o));
  return [...(pin ? ["pin" as const] : []), ...(egress ? ["egress" as const] : [])];
}

const idOf = (source: unknown): unknown => fieldsOf(source)["id"];
export const sourceFor = (g: Pick<EditResult, "sources">, siteId: string): unknown => g.sources.find((s) => idOf(s) === siteId);
// 既定値を埋めた sites から取らないのは、設定を作り直す・戻すときに、今のスキーマに通らない古い sites で止まらないようにするため
const placedSchema = z.looseObject({ slot: slotSchema, state: siteStateSchema.default("active") });
const placeOf = (g: Pick<EditResult, "sources">, siteId: string): z.output<typeof placedSchema> => placedSchema.parse(sourceFor(g, siteId));
const swapped = (g: Pick<EditResult, "sources">, siteId: string, source: unknown): readonly unknown[] => g.sources.map((s) => (idOf(s) === siteId ? source : s));
const withState = (source: unknown, state: SiteState): Fields => ({ ...fieldsOf(source), state });
const hasProd = (source: unknown): boolean => fieldsOf(fieldsOf(source)["environments"])["prod"] !== undefined;

export const addSite = (g: EditResult, source: unknown): EditResult => ({ sources: [...g.sources, source], retired: g.retired, activated: g.activated });

export function replaceSite(g: EditResult, siteId: string, source: unknown, now: Date): EditResult {
  const before = sourceFor(g, siteId);
  const kept = new Set(manualSecrets(source));
  const dropped = manualSecrets(before).some((name) => !kept.has(name));
  const record: Retired = { siteId, slot: placeOf(g, siteId).slot, reason: "secrets_dropped", removedAt: now.toISOString(), cleanupRequired: true };
  // 撮ったことの無い本番を、承認を挟まずに見守りに入れないため
  const next = !hasProd(before) && hasProd(source) ? withState(source, "onboarding") : source;
  return { sources: swapped(g, siteId, next), retired: dropped ? [...g.retired, record] : g.retired, activated: g.activated };
}

export function removeSite(g: EditResult, siteId: string, now: Date): EditResult {
  const record: Retired = { siteId, slot: placeOf(g, siteId).slot, reason: "removed", removedAt: now.toISOString(), cleanupRequired: manualSecrets(sourceFor(g, siteId)).length > 0 };
  return { sources: g.sources.filter((s) => idOf(s) !== siteId), retired: [...g.retired, record], activated: Object.fromEntries(Object.entries(g.activated).filter(([id]) => id !== siteId)) };
}

export function setSiteState(g: EditResult, siteId: string, state: "active" | "paused", now: Date): Result.Result<EditResult, "onboarding_cannot_pause"> {
  // 止めて再開する道で、枠の準備の確認を通らずに見守りを始められないようにする
  const was = placeOf(g, siteId).state;
  if (state === "paused" && was === "onboarding") return Result.fail("onboarding_cannot_pause");
  return Result.succeed({
    sources: swapped(g, siteId, withState(sourceFor(g, siteId), state)),
    retired: g.retired,
    // 見守り中にもう一度押しても替えないのは、その日の完了確認と、続いている失敗の数えから外さないため
    activated: state === "active" && was !== "active" ? { ...g.activated, [siteId]: now.toISOString() } : g.activated,
  });
}

/** stray は、本番の Basic 認証のほかにシークレットが残っている枠。サイトが離れた枠の記録だけを直す */
export function recordStraySecrets(g: Pick<EditResult, "sources" | "retired">, stray: ReadonlySet<string>, now: Date, by: string): readonly Retired[] {
  const using = new Set(g.sources.map((s) => fieldsOf(s)["slot"]));
  return g.retired.map((r) => {
    if (using.has(r.slot)) return r;
    if (stray.has(r.slot)) {
      const { cleanedAt: _at, cleanedBy: _by, ...rest } = r;
      return { ...rest, cleanupRequired: true };
    }
    // 済んだ記録に付け直すと、デプロイのたびに中身の違う世代が増える
    return needsCleanup(r) ? { ...r, cleanedAt: now.toISOString(), cleanedBy: by } : r;
  });
}

// ---- 前の世代の設定に戻す ----

export type RestoreError = Readonly<{ kind: "sites_differ" } | { kind: "slot_differs" | "url_differs" | "basic_auth_differs"; siteId: string }>;

export function restoreErrorText(e: RestoreError): string {
  switch (e.kind) {
    case "sites_differ": return "前の世代と今とで、サイトの一覧が違います。画面で直してください";
    case "slot_differs": return `前の世代と今とで、${e.siteId} の枠が違います。画面で直してください`;
    case "url_differs": return `前の世代と今とで、${e.siteId} の本番の URL が違います。画面で直してください`;
    case "basic_auth_differs": return `前の世代と今とで、${e.siteId} の Basic 認証の要否が違います。画面で直してください`;
  }
}

const prodOf = (source: unknown): Fields => fieldsOf(fieldsOf(fieldsOf(source)["environments"])["prod"]);

const prodOrigin = (source: unknown): string | undefined => URL.parse(String(prodOf(source)["baseUrl"]))?.origin;

/** 枠とシークレットは設定と一緒には戻らないので、それらと食い違う戻し方は断る */
export function restoreSources(g: EditResult, old: Pick<EditResult, "sources">, now: Date): Result.Result<EditResult, RestoreError> {
  const oldIds = new Set(old.sources.map(idOf));
  const ids = g.sources.map((s) => idSchema.parse(idOf(s)));
  if (old.sources.length !== ids.length || !ids.every((id) => oldIds.has(id))) return Result.fail({ kind: "sites_differ" });
  let edit = g;
  for (const siteId of ids) {
    const { slot, state } = placeOf(g, siteId);
    const [from, to] = [sourceFor(g, siteId), sourceFor(old, siteId)];
    if (fieldsOf(to)["slot"] !== slot) return Result.fail({ kind: "slot_differs", siteId });
    if (prodOrigin(from) !== prodOrigin(to)) return Result.fail({ kind: "url_differs", siteId });
    if (prodOf(from)["basicAuthSecret"] !== prodOf(to)["basicAuthSecret"]) return Result.fail({ kind: "basic_auth_differs", siteId });
    edit = replaceSite(edit, siteId, withState(to, state), now);
  }
  return Result.succeed(edit);
}

/** 画面を開いたときと送ったときで、サイトの設定が同じかを見るための値 */
export const sourceHash = (source: unknown): string => createHash("sha256").update(canonicalJson(source)).digest("hex");

// ---- 画面のフォーム ----

/** details は、上の欄の項目と画面が決める項目を除いた設定を、YAML で書いたもの */
export type SiteForm = Readonly<{ name: string; url: string; basicAuth: boolean; viewports: readonly string[]; details: string }>;
export type FormError = Readonly<
  | { kind: "broken_yaml"; message: string }
  | { kind: "not_a_mapping" }
  | { kind: "too_large" }
  | { kind: "field_in_details" | "credentials_in_url"; path: string }
>;

/** サイト 1 つの設定の大きさの上限。変更の前後の 2 つ分が、監査ログの 1 行（Cloud Logging の上限は 256 KB）に収まるようにする */
export const SOURCE_MAX_BYTES = 50_000;

const FORM_FIELDS = ["id", "name", "dataClass", "viewports", "state", "slot"] as const;
const PROD_FIELDS = ["baseUrl", "basicAuthSecret"] as const;

const viewportsOf = (source: unknown): readonly string[] => {
  const site = parseSite(source);
  return Result.isSuccess(site) ? site.value.viewports : [];
};

export function formOf(source: unknown): SiteForm {
  const fields = fieldsOf(source);
  const environments = fieldsOf(fields["environments"]);
  const prod = omit(prodOf(source), PROD_FIELDS);
  const rest = { ...omit(environments, ["prod"]), ...(isEmpty(prod) ? {} : { prod }) };
  const details = { ...omit(fields, [...FORM_FIELDS, "environments"]), ...(isEmpty(rest) ? {} : { environments: rest }) };
  return {
    name: String(fields["name"] ?? ""),
    url: String(prodOf(source)["baseUrl"] ?? ""),
    basicAuth: prodOf(source)["basicAuthSecret"] !== undefined,
    viewports: viewportsOf(source),
    details: isEmpty(details) ? "" : stringify(details),
  };
}

// 文字列が scheme で始まるときのほかは角括弧と引用符を除くのは、セレクタ（//a[@href='/x']、a[href="https://…"]）を URL と取り違えないため
const CREDENTIALS = /^\s*[a-z][a-z0-9+.-]*:\/\/[^/?#\s]*@|\/\/[^/?#\s[\]'"]+@/i;
/** 画面に戻す前に、URL の認証情報を消す。strict は、含んでいると分かっているとき（セレクタの一部まで消しうる） */
export const withoutCredentials = (text: string, strict = false): string =>
  text.replace(strict ? /(\/\/)[^/?#\r\n]*@/g : /(\/\/)[^/?#\s[\]'"]+@/g, "$1");
/**
 * URL の欄（origin だけを受ける）から、@ までを消す。URL として読んで見分けないのは、/ や ? を含むパスワードやスラッシュの足りない URL を、
 * ホストやパスと取り違えるため。パスにだけ @ がある URL も消すが、もともと受けない形なので、断る URL は増えない。
 * 1 つの正規表現で置き換えないのは、@ の無い長い URL で後戻りを繰り返し、画面のほかの要求まで止めるため
 */
export function withoutUserinfo(url: string): string {
  const at = url.lastIndexOf("@");
  if (at === -1) return url;
  const scheme = /^\s*[a-z][a-z0-9+.-]*:[/\\]+/i.exec(url.slice(0, at))?.[0] ?? "";
  return `${scheme}${url.slice(at + 1)}`;
}
// 正規表現だけに任せないのは、空白を含むパスワードの URL を見つけられないため。// で始まる文字列を URL として読まないのは、XPath のセレクタと見分けられないため
const hasCredentials = (text: string): boolean => {
  if (CREDENTIALS.test(text)) return true;
  const url = URL.parse(text.trim());
  return url !== null && (url.username !== "" || url.password !== "");
};
const credentialsPath = (value: unknown, path: string): string | undefined => {
  if (typeof value === "string") return hasCredentials(value) ? path : undefined;
  if (value === null || typeof value !== "object") return undefined;
  for (const [k, v] of Object.entries(value)) {
    const found = credentialsPath(v, path === "" ? k : `${path}.${k}`);
    if (found !== undefined) return found;
  }
  return undefined;
};

// YAMLParseError に限らないのは、引用符なしの「- *.html」のような未定義の別名で、parse が ReferenceError を投げるため。
// JSON を通すのは、自分を指す別名で輪になった値を、たどり続ける前に誤りにするため
const parseDetails = Result.fn({
  try: (text: string): unknown => JSON.parse(JSON.stringify(parse(text) ?? {})),
  catch: (e): FormError => ({ kind: "broken_yaml", message: e instanceof Error ? e.message : String(e) }),
});

const sameSet = (a: readonly string[], b: readonly string[]): boolean => new Set(a).size === new Set(b).size && a.every((v) => b.includes(v));

/** フォームから、保存する形の設定を作る。スキーマの検査はしない。before は直す前の設定（足すときは undefined） */
export function sourceOf(
  form: SiteForm,
  fixed: Readonly<{ id: string; dataClass: string; state: SiteState; slot: string }>,
  before: unknown,
): Result.Result<unknown, FormError> {
  if (form.url.includes("@")) return Result.fail({ kind: "credentials_in_url", path: "url" });
  // 解析の後だけで見ないのは、項目の多い YAML の解析が、画面のほかの要求まで止めるため。
  // 上限そのものにしないのは、詰めて書いて保存した設定を開くと、字下げの分だけ長くなり、開いたまま保存できなくなるため
  if (Buffer.byteLength(form.details) > SOURCE_MAX_BYTES * 4) return Result.fail({ kind: "too_large" });
  const parsed = parseDetails(form.details);
  if (Result.isFailure(parsed)) return parsed;
  const details = parsed.value;
  if (!isFields(details)) return Result.fail({ kind: "not_a_mapping" });
  const prod = prodOf(details);
  const misplaced = FORM_FIELDS.find((k) => k in details) ?? PROD_FIELDS.filter((k) => k in prod).map((k) => `environments.prod.${k}`)[0];
  if (misplaced !== undefined) return Result.fail({ kind: "field_in_details", path: misplaced });
  const credentials = credentialsPath(details, "");
  if (credentials !== undefined) return Result.fail({ kind: "credentials_in_url", path: credentials });

  const was = fieldsOf(before);
  // 省いてある項目に既定値を書き込むと、後でコードの既定値を変えても届かなくなる
  const sameViewports = before !== undefined && sameSet(viewportsOf(before), form.viewports);
  const viewports = sameViewports ? was["viewports"] : [...form.viewports];
  const state = before !== undefined && was["state"] === undefined && fixed.state === "active" ? undefined : fixed.state;
  const { prod: rawProd, ...otherEnvs } = fieldsOf(details["environments"]);
  // 形の違うものをそのまま残すのは、書いた内容を黙って捨てず、スキーマの検査に誤りとして出させるため
  const malformedProd = rawProd !== undefined && rawProd !== null && !isFields(rawProd);
  const withProd = form.url !== "" || rawProd !== undefined;
  return Result.succeed({
    kind: "wordpress",
    ...details,
    id: fixed.id,
    name: form.name,
    slot: fixed.slot,
    ...(state === undefined ? {} : { state }),
    dataClass: fixed.dataClass,
    ...(viewports === undefined ? {} : { viewports }),
    environments: details["environments"] !== undefined && !isFields(details["environments"]) ? details["environments"] : {
      ...otherEnvs,
      ...(malformedProd ? { prod: rawProd } : withProd ? { prod: { ...prod, ...(form.url === "" ? {} : { baseUrl: form.url }), ...(form.basicAuth ? { basicAuthSecret: prodBasicSecret(fixed.slot) } : {}) } } : {}),
    },
  });
}

// ---- 公開でない宛先 ----

const isPrivateHost = (hostname: string): boolean => {
  // URL が、10 進や 16 進で書いた IPv4 を 4 つ組に、IPv6 を角括弧つきに正規化する
  const host = hostname.replace(/\.+$/, "");
  return host.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(host) || !host.includes(".") || /^\.|\.\./.test(hostname) || /\.(localhost|internal|local|lan|corp|home\.arpa)$/.test(host);
};

/** 撮影ジョブの通信の守り（docs/spec.md 5.3）は、撮る先が公開のアドレスにあることを前提にしている。公開の名前が内部のアドレスに解決される場合は見分けない */
export function privateHosts(site: SiteConfig): readonly string[] {
  const urls = Object.values(site.environments).flatMap((e) => (e === undefined ? [] : [e.baseUrl, ...e.apiOrigins.map((a) => (typeof a === "string" ? a : a.origin))]));
  return urls.map((u) => new URL(u).hostname).filter(isPrivateHost);
}

// ---- サイト id ----

const ID_MAX = 20;
const SECOND_LEVEL = new Set(["co", "ne", "or", "go", "ac", "com", "gr", "ed", "lg"]);

/** ponytail: 公開サフィックスは、よくある 2 区切りだけを見分ける。外れても id が長くなるだけで、利用者が直せる */
export function siteIdFromUrl(url: string, taken: ReadonlySet<string>): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const labels = new URL(url).hostname.replace(/^www\.|\.$/g, "").split(".");
  const suffix = labels.length > 2 && SECOND_LEVEL.has(labels.at(-2) ?? "") ? 2 : 1;
  const base = labels.slice(0, -suffix).join("").replace(/[^a-z0-9]/g, "").slice(0, ID_MAX);
  if (base === "") return undefined;
  const used = (id: string): boolean => id === ALL_SITES || taken.has(id);
  for (let n = 1; ; n++) {
    const tail = n === 1 ? "" : String(n);
    const id = base.slice(0, ID_MAX - tail.length) + tail;
    if (!used(id)) return id;
  }
}
