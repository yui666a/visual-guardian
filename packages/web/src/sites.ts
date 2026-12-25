import { randomUUID } from "node:crypto";
import { Result } from "@praha/byethrow";
import type { Decider } from "@vg/shared/approvals";
import type { BlobStore } from "@vg/shared/blob";
import { configHash, siteSchema, type SiteConfig } from "@vg/shared/config";
import { publishGeneration, readActiveGeneration, type ActiveGeneration } from "@vg/shared/config-store";
import { dateOf } from "@vg/shared/models";
import { opsRunId } from "@vg/shared/run-input";
import type { SiteChangeAction, SiteChanges } from "@vg/shared/site-changes";
import {
  addSite, deployerTasks, formOf, freeSlots, manualSecrets, needsCleanup, privateHosts, removeSite, replaceSite, setSiteState, siteIdFromUrl, SOURCE_MAX_BYTES, sourceFor, sourceHash, sourceOf, withoutCredentials, withoutUserinfo,
  type DeployerTask, type EditResult, type FormError, type SiteForm,
} from "@vg/shared/site-edit";
import { buildGeneration, generationErrorText, type Generation } from "@vg/shared/site-generation";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Warn, WebData } from "./data.ts";
import { page, PAGE_HEADERS, type WebEnv } from "./http.ts";
import { KEY_PATTERN, type Launcher } from "./launch.ts";
import {
  CHECK_STARTED_TEXT, CONFIG_UNREADABLE_TEXT, JUST_SET_TEXT, lockText, MIGRATING_TEXT, newSitePage, NO_SLOT_TEXT, NOT_PREPARED_TEXT, BEFORES_TEXT, notPreparedPage, refusedPage, removePage, SHOW_FAILED_TITLE, START_FAILED_TITLE, sitePage, sitePath, SITES_PATH, sitesPage, TO_TOP, viewportText, type FormProblems, type NewSiteForm, type Notice, type PendingBefore,
} from "./site-views.ts";
import { releasePairing } from "./release-check.ts";
import { basicStatus, clearBasicAuth, prepareSlot, slotPrepared, slotReady, wroteNothing, type BasicCredentials, type Preparations, type SecretWriteError, type SlotSecrets } from "./site-secrets.ts";
import { updatePairing } from "./update-views.ts";
import { notFoundPage } from "./views.ts";

export type SitesPort = Readonly<{
  config: Pick<BlobStore, "read" | "createOnce" | "replaceIf">;
  changes: SiteChanges;
  secrets: SlotSecrets;
  preparations: Preparations;
  deployLock: () => Promise<Readonly<{ holder: string; acquiredAt: Date }> | undefined>;
  slots: readonly string[];
  staticEgressSlots: readonly string[];
  /** 手元で動かすときだけ真。撮る対象が compose の中の名前のため */
  allowPrivateHosts: boolean;
}>;

type Deps = SitesPort & Readonly<{ data: Pick<WebData, "befores" | "beforeDocs" | "afterRunsOf" | "summary" | "latestDeployment" | "latestDailyRuns">; launch: Launcher; now: () => number; warn: Warn }>;

// ---- 断る理由 ----

type Refusal = Readonly<
  | { kind: "invalid"; problems: FormProblems }
  | { kind: "refused"; status: 409 | 502 | 503; text: string }
  | { kind: "not_found" }
  /** 変えると使えなくなる「前」があり、承知のうえかを確かめていない */
  | { kind: "befores"; befores: readonly PendingBefore[] }
>;
const refused = (status: 409 | 502 | 503, text: string): Refusal => ({ kind: "refused", status, text });
const invalid = (texts: readonly string[], detailsOpen = false, link?: FormProblems["link"]): Refusal => ({ kind: "invalid", problems: { texts, detailsOpen, ...(link === undefined ? {} : { link }) } });

const STALE = refused(409, "先に別の変更が入りました。今の設定を開き直して、もう一度直してください。");
const UNREADABLE = refused(503, CONFIG_UNREADABLE_TEXT);
const NO_SLOT = refused(409, NO_SLOT_TEXT);
const NOT_RECORDED = refused(503, "変更の記録を書けなかったので、何も変えていません。しばらくしてからやり直してください。");
const BEFORES_UNREADABLE = refused(503, "更新前・デプロイ前の撮影が残っているかを確かめられなかったので、何も変えていません。しばらくしてからやり直してください。");
const NOT_PREPARED = refused(409, NOT_PREPARED_TEXT);
const UNCERTAIN_TEXT = "変更できたか確かめられませんでした。サイトの一覧を開き直して確かめてください。";
const UNCERTAIN = refused(502, UNCERTAIN_TEXT);

/** page が 500 を受けないので、画面のヘッダーを付けて直接返す */
export const page500 = async (c: Context, view: unknown) => c.body(String(await view), 500, { "content-type": "text/html; charset=utf-8", ...PAGE_HEADERS });

/** GET の画面を出せなかったとき。c.req.path を使わないのは、%5C や %09 をデコードするので、別のサイトへのリンクになりうるため */
export const showFailedPage = (c: Context, text: string) => {
  const { pathname, search } = new URL(c.req.url);
  return refusedPage({ title: SHOW_FAILED_TITLE, text, ...(pathname.startsWith("//") ? { next: TO_TOP } : { next: { href: `${pathname}${search}`, text: "もう一度開く" }, also: TO_TOP }) });
};

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ---- 設定の検査 ----

/** 上の欄にある項目。ほかは詳細の欄の誤り */
const FIELD_LABELS: ReadonlyMap<string, string> = new Map([["id", "サイト id"], ["name", "名前"], ["environments.prod.baseUrl", "URL"], ["viewports", "画面の幅"]]);
const errorMap = z.locales.ja().localeError;

const NAME_MAX = 200;
const TOO_LARGE = invalid([`設定が大きすぎます。全体で ${SOURCE_MAX_BYTES / 1000} KB までにしてください`], true);
/** 毎日の見守りは、全サイトの設定の写しを run の 1 つの文書に入れる（Firestore の 1 文書は 1 MiB まで） */
const ALL_SITES_MAX_BYTES = 700_000;

const BASIC_NEEDS_HTTPS = "Basic 認証のあるサイトの URL は https:// で始めてください。http:// では、パスワードが暗号化されずに送られます";
const sendsBasicInClear = ({ environments: { prod } }: SiteConfig): boolean => prod?.basicAuthSecret !== undefined && !prod.baseUrl.startsWith("https:");

/** 項目ごとの誤りの文にする。設定の世代を作るときの検査（buildGeneration）と同じスキーマを使う */
function checkSite(source: unknown, allowPrivateHosts: boolean): Result.Result<SiteConfig, Refusal> {
  if (Buffer.byteLength(JSON.stringify(source)) > SOURCE_MAX_BYTES) return Result.fail(TOO_LARGE);
  const parsed = siteSchema.safeParse(source, { error: errorMap });
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
    return Result.fail(invalid(
      issues.map((i) => `${FIELD_LABELS.get(i.path) ?? `詳細の ${i.path === "" ? "全体" : i.path}`}：${i.message}`),
      issues.some((i) => !FIELD_LABELS.has(i.path)),
    ));
  }
  if (parsed.data.name.length > NAME_MAX) return Result.fail(invalid([`名前：${NAME_MAX} 文字までにしてください`]));
  if (!allowPrivateHosts && sendsBasicInClear(parsed.data)) return Result.fail(invalid([BASIC_NEEDS_HTTPS]));
  const hosts = allowPrivateHosts ? [] : privateHosts(parsed.data);
  if (hosts.length > 0) return Result.fail(invalid([`公開されていない宛先は撮れません：${hosts.join("、")}。https:// で始まる、公開のドメインの URL を書いてください`], true));
  return Result.succeed(parsed.data);
}

const URL_AT_TEXT = "URL に @ は書けません。ユーザー名やパスワードかもしれないので、その部分を消しました";

function formErrorTexts(e: FormError): Refusal {
  switch (e.kind) {
    case "broken_yaml": return invalid([`詳細を YAML として読めません：${withoutCredentials(e.message)}`], true);
    case "too_large": return TOO_LARGE;
    case "not_a_mapping": return invalid(["詳細は「項目: 値」の形で書いてください"], true);
    case "field_in_details": return invalid([`${e.path} は詳細に書けません。上の欄で変えるか、画面が決める項目です`], true);
    case "credentials_in_url": return e.path === "url"
      ? invalid([URL_AT_TEXT])
      : invalid([`詳細の ${e.path}に、ユーザー名やパスワードを含む URL は書けません。その部分を消しました`], true);
  }
}

/** デプロイ担当が作るシークレット（ログインのロールと、本番以外の Basic 認証）を使うか */
const usesDeployerSecrets = (source: unknown): boolean => manualSecrets(source).length > 0;
const originOf = (url: string | undefined): string | undefined => (url === undefined ? undefined : URL.parse(url)?.origin);

// ---- 変更の共通の手順 ----

/** 変えたい中身。設定が変わらないなら undefined */
type Planned = Readonly<{ siteId: string; edit: EditResult; before?: unknown; after?: unknown }> | undefined;
type Applied = Readonly<{ siteId: string; before?: unknown; after?: unknown }>;

const CONFLICT_ATTEMPTS = 3;
const BEFORES_CHECKED = 10;

/** 「後」と組にできるか撮影中で、まだ使う「前」。設定（configHash）が変わると、どれも組にできなくなる */
async function pendingBefores(deps: Deps, site: SiteConfig): Promise<readonly PendingBefore[]> {
  const { data } = deps;
  const pairs = [["release-before", "stg"], ["update-before", "stg"], ["update-before", "prod"]] as const;
  // 崩れたデプロイの記録で止めないのは、その記録が直るまで、サイトの設定を何も変えられなくなるため
  const [listed, latest] = await Promise.all([
    Promise.all(pairs.map(async ([kind, env]) => (await data.befores(kind, site.id, env, BEFORES_CHECKED)).map((row) => ({ ...row, env })))),
    data.latestDeployment(site.id).catch(() => undefined),
  ]);
  const hash = configHash(site);
  const checked = await Promise.all(listed.flat().filter(({ run }) => run.configHashes[site.id] === hash).map(async ({ id, run, env }) => {
    const docs = await data.beforeDocs(id);
    const failed = run.kind === "release-before" ? releasePairing(site, docs, latest, undefined, deps.now()) : updatePairing(site, env, docs, deps.now());
    if ((failed !== undefined && failed !== "not_finished") || (await isCompared(data, id))) return [];
    return [{ runId: id, kind: run.kind, startedAt: dateOf(run.startedAt), by: run.triggeredBy }];
  }));
  return checked.flat();
}

/** その「前」との比較が済んだか。撮影中のものを含めて、最新の「後」で決める。撮れなかった部分や変化のあった「後」は、同じ「前」で撮り直すか、直した版を確かめ直すので数えない */
async function isCompared(data: Deps["data"], beforeRunId: string): Promise<boolean> {
  const last = (await data.afterRunsOf(beforeRunId)).find((a) => a.state === "active" || a.state === "finalized" || a.state === "notified");
  const summary = last === undefined || last.state === "active" ? undefined : await data.summary(last.id);
  return summary !== undefined && summary.failedShards.length === 0 && Object.values(summary.needsDecision).every((ids) => ids.length === 0);
}

/**
 * 設定を変えて、新しい世代に切り替える。plan は、別のサイトの変更と重なるたびに今の世代で呼び直す。
 * changed が偽なら、設定に差が無く、世代も記録も作っていない。accepted は、使えなくなることを承知した「前」。undefined なら確かめない（「前」に関わらない操作）
 */
async function change(
  deps: Deps, by: Decider, key: string, action: SiteChangeAction, plan: (g: Generation) => Result.Result<Planned, Refusal>, accepted?: readonly string[],
): Promise<Result.Result<Readonly<{ changed: boolean; applied?: Applied; site?: SiteConfig; tasks: readonly DeployerTask[] }>, Refusal | "duplicate">> {
  let recorded = false;
  const stop = async <T>(reason: T): Promise<Result.Result<never, T>> => {
    if (recorded) await deps.changes.finish(key, "not_applied");
    return Result.fail(reason);
  };
  for (let attempt = 0; attempt < CONFLICT_ATTEMPTS; attempt++) {
    const active = await readActive(deps);
    if (active === undefined) return stop(UNREADABLE);
    if (active.beforeSlots) return stop(refused(409, MIGRATING_TEXT));
    const lock = await deps.deployLock();
    if (lock !== undefined) return stop(refused(409, lockText(lock)));
    const planned = plan(active.generation);
    if (Result.isFailure(planned)) return stop(planned.error);
    if (planned.value === undefined) return Result.succeed({ changed: false, tasks: [] });
    const { siteId, edit, before, after } = planned.value;
    const built = buildGeneration({ ...edit, mattermostUsers: active.generation.mattermostUsers, slots: deps.slots });
    if (Result.isFailure(built)) return stop(invalid([generationErrorText(built.error)]));
    const size = (sites: readonly SiteConfig[]) => Buffer.byteLength(JSON.stringify(sites));
    // 減らす操作を断らないのは、上限を超えた設定から戻れなくしないため
    if (size(built.value.sites) > ALL_SITES_MAX_BYTES && size(built.value.sites) > size(active.generation.sites)) return stop(refused(409, "全てのサイトの設定を合わせた大きさが上限を超えます。詳細の設定を減らすか、エンジニアに相談してください。"));
    const siteIn = (sites: readonly SiteConfig[]) => sites.find((s) => s.id === siteId);
    const [was, now] = [siteIn(active.generation.sites), siteIn(built.value.sites)];
    if (accepted !== undefined && was !== undefined && (now === undefined || configHash(was) !== configHash(now))) {
      const befores = await pendingBefores(deps, was).catch((e: unknown) => {
        deps.warn("site_befores_unreadable", { severity: "WARNING", siteId, message: messageOf(e) });
        return undefined;
      });
      if (befores === undefined) return stop(BEFORES_UNREADABLE);
      if (befores.some((b) => !accepted.includes(b.runId))) return stop({ kind: "befores", befores });
    }
    const content = { siteId, ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) };
    try {
      if (recorded) await deps.changes.revise(key, content);
      else if ((await deps.changes.begin(key, action, by, content)) === "exists") return Result.fail("duplicate");
      recorded = true;
    } catch (e) {
      deps.warn("site_change_record_failed", { severity: "ERROR", siteId, message: messageOf(e) });
      return stop(NOT_RECORDED);
    }
    const published = await publishGeneration(deps.config, active, built.value).catch((e: unknown) => {
      deps.warn("site_change_uncertain", { severity: "ERROR", siteId, message: messageOf(e) });
      return undefined;
    });
    // 切り替わったか分からないので、記録も「不明」のまま残す
    if (published === undefined) return Result.fail(UNCERTAIN);
    if (Result.isFailure(published)) continue;
    await deps.changes.finish(key, "applied", published.value.name);
    const tasks = now === undefined ? [] : deployerTasks(was, now, deps.staticEgressSlots);
    // 枠を使っているあいだに知らせないのは、消してよいシークレットを、使用中のものと見分けて消させないため
    const cleanup = now === undefined && edit.retired.some((r) => r.slot === was?.slot && needsCleanup(r));
    for (const reason of [...tasks, ...(cleanup ? ["cleanup"] : [])]) deps.warn("site_needs_deployer", { severity: "WARNING", siteId, reason });
    return Result.succeed({ changed: true, applied: content, tasks, ...(now === undefined ? {} : { site: now }) });
  }
  return stop(refused(409, "ほかの変更と重なって保存できませんでした。もう一度やり直してください。"));
}

const readActive = async (deps: Deps): Promise<ActiveGeneration | undefined> => {
  try {
    return await readActiveGeneration(deps.config);
  } catch (e) {
    deps.warn("web_config_unreadable", { severity: "WARNING", message: messageOf(e) });
    return undefined;
  }
};

// ---- 送られてきたフォーム ----

const text = z.string().max(1_000_000).default("");
const many = z.union([z.string().transform((v) => [v]), z.array(z.string())]).default([]);
const siteFormSchema = z.object({
  name: text.pipe(z.string().trim()),
  url: text.pipe(z.string().trim()),
  viewports: many,
  basicAuth: z.literal("on").optional().transform((v) => v === "on"),
  // フォームの送信は改行を CRLF にする
  details: text.transform((v) => v.replaceAll("\r\n", "\n")),
});
const credentialsSchema = z.object({ basicUser: z.string().max(1_000).default(""), basicPassword: z.string().max(1_000).default("") });
/** 入力のうちの、パスワードを含む部分。画面・記録・ログに渡すフォームとは、受けた所で分ける */
type SentCredentials = Readonly<{ kind: "none" } | { kind: "half" } | { kind: "given"; value: BasicCredentials }>;
const credentialsOf = ({ basicUser: username, basicPassword: password }: z.output<typeof credentialsSchema>): SentCredentials =>
  username === "" && password === "" ? { kind: "none" } : username === "" || password === "" ? { kind: "half" } : { kind: "given", value: { username, password } };

/** required は、値を入れないと撮れなくなる保存（新しく使う new、送り先が変わる moved） */
function credentialsProblem(form: SiteForm, sent: SentCredentials, required: "new" | "moved" | undefined): string | undefined {
  // 先に見るのは、ほかの誤りで断ると、URL を消したことが伝わらないため
  if (form.url.includes("@")) return URL_AT_TEXT;
  if (sent.kind === "half") return "Basic 認証のユーザー名とパスワードは、両方を入れてください";
  if (!form.basicAuth) return sent.kind === "given" ? "Basic 認証のユーザー名とパスワードを使うなら「要る」を選んでください。要らないなら、2 つの欄を空にしてください" : undefined;
  if (form.url === "") return "Basic 認証（本番）は、本番の URL のあるサイトだけで使えます";
  // Basic 認証は、最初の「:」でユーザー名とパスワードを分ける
  if (sent.kind === "given" && sent.value.username.includes(":")) return "Basic 認証のユーザー名に「:」は使えません";
  if (required === undefined || sent.kind === "given") return undefined;
  return required === "new" ? "Basic 認証のユーザー名とパスワードを入れてください" : "URL のドメインを変えるときは、Basic 認証のユーザー名とパスワードも入れ直してください";
}
/** セレクタの一部まで消えることがあるので、詳細を消したことを添えて、詳細を開いて見せる */
const strippedNote = (p: FormProblems, form: SiteForm, back: SiteForm): FormProblems =>
  back.details === form.details ? p : { ...p, texts: [...p.texts, "詳細の、認証情報のように見える部分も消しました。保存する前に、詳細を確かめてください"], detailsOpen: true };
/** 出し直したフォームには値を戻さないので、入れ直しが要ることを添える */
const retype = (p: FormProblems, sent: SentCredentials): FormProblems => (sent.kind === "none" ? p : { ...p, texts: [...p.texts, "Basic 認証のユーザー名とパスワードは、もう一度入れてください"] });

const newFormSchema = siteFormSchema.extend({ ...credentialsSchema.shape, key: z.string().regex(KEY_PATTERN), siteId: text.pipe(z.string().trim()), dataClass: z.enum(["public", "confidential"]) });
const HASH = z.string().regex(/^[0-9a-f]{64}$/);
const beforesSchema = z.object({ dropBefores: z.literal("yes").optional().catch(undefined), shownBefores: many });
const acceptedOf = (b: z.output<typeof beforesSchema>): readonly string[] => (b.dropBefores === "yes" ? b.shownBefores : []);
const CAPTURE_KEY = z.string().regex(/^ops-[0-9a-f-]{36}$/);

const bodyOf = async <T>(c: Context, schema: z.ZodType<T>): Promise<T | undefined> => schema.safeParse(await c.req.parseBody({ all: true }).catch(() => undefined)).data;

/** 画面に戻す形。パスワードを含む URL は、その部分を消してから戻す（strict は、含んでいたと分かっているとき） */
const shown = <F extends SiteForm>(form: F, strict = false): F => ({ ...form, url: withoutUserinfo(form.url), details: withoutCredentials(form.details, strict) });
/** strict は、認証情報を見つける検査の前に止まったとき（含んでいるか分からないため）。セレクタの一部まで消えることがあるので、消したら見出しに書く。前からある断る画面を strict にしないのは、消し方を #646 でまとめて決めるため */
const sentOf = (form: SiteForm, strict = false): Readonly<Record<string, string>> => {
  const f = shown(form, strict);
  return { 名前: f.name, [f.url === form.url ? "URL" : "URL（@ までを消しました。ユーザー名やパスワードかもしれないため）"]: f.url, "Basic 認証": f.basicAuth ? "要る（ユーザー名とパスワードは出しません）" : "要らない", 画面の幅: f.viewports.map(viewportText).join("、"), [strict && f.details !== form.details ? "詳細（認証情報のように見える部分を消しました。写す前に確かめてください）" : "詳細"]: f.details };
};
const sentNewOf = (form: NewSiteForm, strict = false): Readonly<Record<string, string>> => ({ "サイト id": form.siteId === "" ? "（URL から作る）" : form.siteId, ログインした人しか見られない情報: form.dataClass === "confidential" ? "写る" : "写らない", ...sentOf(form, strict) });
const hadCredentials = (r: Refusal): boolean => r.kind === "invalid" && r.problems.texts.some((t) => t.endsWith("その部分を消しました"));

// ---- 保存の後の案内 ----

const NOTICES = {
  saved: { tone: "ok", text: "保存しました。" },
  unchanged: { tone: "info", text: "変わった項目はありません。" },
  added: { tone: "ok", text: "足しました。" },
  already_added: { tone: "warn", text: "前の送信で、このサイトを足してあります。今送った内容は使っていません。" },
  prepare_failed: { tone: "danger", text: "枠の準備に失敗しました。設定は保存してあります。「準備をやり直す」を押してください。" },
  prepared: { tone: "ok", text: "枠の準備が済みました。" },
  secret_saved: { tone: "ok", text: `Basic 認証の設定を書きました。${JUST_SET_TEXT}` },
  secret_failed: { tone: "danger", text: "Basic 認証のユーザー名とパスワードを書けませんでした。ほかの設定は保存してあります。もう一度、両方を入れて保存してください。入れ直すまで、撮影が Basic 認証で失敗することがあります。" },
  secret_cleared: { tone: "ok", text: "枠に残っていた Basic 認証の値を使えなくしました。" },
  clear_failed: { tone: "danger", text: "前に入れた Basic 認証の値を使えなくできませんでした。ほかの設定は保存してあります。もう一度「保存する」を押すと、やり直します。" },
  capture_failed: { tone: "danger", text: "最初の撮影を始められませんでした。「最初の撮影をする」を押してください。押す前に、トップの「最近のチェック」に出ていないか確かめてください。" },
  prod_added: { tone: "warn", text: "本番の URL を足したので、準備中に戻りました。最初の撮影と承認の後に「見守りを始める」を押すまで、毎朝の撮影はなく、通知チャンネルには失敗の知らせのほかは出ません。" },
  prod_removed: { tone: "warn", text: "本番の URL を消したので、毎朝の撮影は無くなりました。" },
  started: { tone: "ok", text: "始めました。次の毎朝の撮影（3:00）から見守ります。" },
  used: { tone: "ok", text: "使用中にしました。" },
  paused: { tone: "ok", text: "止めました。枠とシークレットは残っています。" },
  pin: { tone: "warn", text: "ログインか STG の Basic 認証に関わる設定が変わりました。デプロイ担当が確かめるまで、そのロール（STG の Basic 認証では、STG の全てのページ）は撮れません。" },
  egress: { tone: "warn", text: "固定の IP から撮るサイトの URL が変わりました。デプロイ担当が新しい URL を許すまで、その URL は撮れません。" },
} as const satisfies Record<string, Notice>;
type NoticeKey = keyof typeof NOTICES;
const isNotice = (v: string): v is NoticeKey => Object.hasOwn(NOTICES, v);
const noticesOf = (done: string | undefined): readonly Notice[] => (done ?? "").split(".").filter(isNotice).map((n) => NOTICES[n]);
const LIST_NOTICES: ReadonlyMap<string, Notice> = new Map([
  ["removed", { tone: "ok", text: "サイトを外しました。" }],
  ["removed_secret_left", { tone: "warn", text: "サイトを外しました。Basic 認証のパスワードを無効にできませんでした。この枠を次に使うサイトの準備で、もう一度無効にします。" }],
  ["gone", { tone: "info", text: "そのサイトは、もう一覧にありません。" }],
  ["not_added", { tone: "warn", text: "前の送信では足せていないか、処理の途中です。下の一覧に出なければ、「サイトを足す」を開き直してください。" }],
]);

const newCaptureKey = (): string => `ops-${randomUUID()}`;

export function siteRoutes(deps: Deps): Hono<WebEnv> {
  const app = new Hono<WebEnv>();

  const respond = (c: Context, r: Refusal, next: Readonly<{ href: string; text: string }>, sent?: Readonly<Record<string, string>>) =>
    r.kind === "not_found" ? page(c, notFoundPage(), 404)
    : r.kind === "befores" ? page(c, refusedPage({ text: BEFORES_TEXT, next }), 409)
    : r.kind === "invalid" ? page(c, refusedPage({ text: r.problems.texts.join("\n"), next, ...(sent === undefined ? {} : { sent }) }), 400)
    : page(c, refusedPage({ text: r.text, next, uncertain: r === UNCERTAIN, ...(sent === undefined ? {} : { sent }) }), r.status);
  const toList = { href: SITES_PATH, text: "サイトの一覧を開く" };
  const toSite = (siteId: string) => ({ href: sitePath(siteId), text: "今の設定を開く" });
  /** 書いた内容の多いフォームで、予期しない例外が起きても送った内容を出す。共通の onError に任せると、書いた内容が消える */
  const keepingSent = (handle: (c: Context<WebEnv>) => Promise<Response>, sentFrom: (c: Context) => Promise<Readonly<Record<string, string>> | undefined>) => async (c: Context<WebEnv>): Promise<Response> => {
    try {
      return await handle(c);
    } catch (e) {
      deps.warn("web_error", { severity: "ERROR", path: c.req.path, message: messageOf(e) });
      const sent = await sentFrom(c);
      return page500(c, refusedPage({ text: UNCERTAIN_TEXT, next: toList, uncertain: true, ...(sent === undefined ? {} : { sent }) }));
    }
  };
  const malformed = (c: Context) => respond(c, invalid(["送った内容を読めませんでした。画面を開き直してください"]), toList);

  const secretFailed = (siteId: string, e: SecretWriteError): void => deps.warn("site_secret_failed", { severity: "ERROR", siteId, step: e.step, ...(e.code === undefined ? {} : { code: e.code }) });

  /** 値を入れる・使えなくする操作を、設定の変更とは別に監査に残す。途中まで書いたかもしれない失敗は「不明」のまま残す */
  const audited = async (siteId: string, by: Decider, work: () => Promise<Result.Result<void, SecretWriteError>>, mustRecord: boolean): Promise<boolean> => {
    const key = `ui-${randomUUID()}`;
    const recorded = await deps.changes.begin(key, "basic_auth", by, { siteId }).then(() => true, (e: unknown) => {
      deps.warn("site_secret_record_failed", { severity: "ERROR", siteId, continued: !mustRecord, message: messageOf(e) });
      return false;
    });
    if (!recorded && mustRecord) return false;
    const r = await work();
    if (recorded && (Result.isSuccess(r) || wroteNothing(r.error))) await deps.changes.finish(key, Result.isSuccess(r) ? "applied" : "not_applied");
    return Result.isSuccess(r);
  };

  /** 枠を準備する。record は、値を入れるか使えなくするので監査に残すか */
  const prepare = async (site: SiteConfig, sent: SentCredentials, by: Decider, record: boolean): Promise<boolean> => {
    const work = async () => {
      const r = await prepareSlot(deps, site, sent.kind === "given" ? sent.value : undefined, by.email);
      if (Result.isFailure(r)) secretFailed(site.id, r.error);
      return r;
    };
    // 使えなくする方だけは記録できなくても行う。残る値を減らす操作で、止める方が危ない
    if (record) return audited(site.id, by, work, sent.kind === "given");
    return Result.isSuccess(await work());
  };

  /** 設定を切り替えた後に使う。記録を読めないだけで 500 にすると、設定が変わったことが伝わらない */
  const statusOf = (site: SiteConfig) => deps.preparations.read(site.slot).then((record) => basicStatus(record, site).kind, () => "unreadable" as const);

  const freeOf = (g: Generation): readonly string[] => freeSlots({ slots: deps.slots, staticEgressSlots: deps.staticEgressSlots, generation: g, now: new Date(deps.now()) });

  /** 最初の撮影を始めて、その run の画面の URL を返す */
  const capture = async (siteId: string, key: string, email: string): Promise<Result.Result<string, "not_prepared" | "failed">> => {
    try {
      const started = await deps.launch({ kind: "daily", siteId, env: "prod", idempotencyKey: key, triggeredBy: `ops:${email}` });
      return Result.isFailure(started) ? started : Result.succeed(`/runs/${opsRunId(siteId, key)}?exec=${encodeURIComponent(started.value)}`);
    } catch (e) {
      deps.warn("launch_failed", { severity: "ERROR", siteId, kind: "daily", message: messageOf(e) });
      return Result.fail("failed");
    }
  };

  app.get(SITES_PATH, async (c) => {
    const active = await readActive(deps);
    if (active === undefined) return page(c, showFailedPage(c, CONFIG_UNREADABLE_TEXT), 503);
    const { generation, beforeSlots } = active;
    const notice = LIST_NOTICES.get(c.req.query("done") ?? "");
    return page(c, sitesPage({
      sites: generation.sites, beforeSlots, slots: deps.slots, free: freeOf(generation), staticEgressSlots: deps.staticEgressSlots, retired: generation.retired, now: new Date(deps.now()),
      ...(notice === undefined ? {} : { notice }),
    }));
  });

  // ---- 足す ----

  const newForm = async (c: Context, form: NewSiteForm, problems?: FormProblems) => {
    const active = await readActive(deps);
    if (active === undefined) return problems === undefined ? page(c, showFailedPage(c, CONFIG_UNREADABLE_TEXT)) : page(c, refusedPage({ text: CONFIG_UNREADABLE_TEXT, next: toList, sent: sentNewOf(form, true) }), 400);
    const free = freeOf(active.generation).length;
    // 直している間に最後の枠を使われると、足すフォームを出せないので、書いた内容だけを残す
    if (problems !== undefined && free === 0) return page(c, refusedPage({ text: NO_SLOT_TEXT, next: toList, sent: sentNewOf(form, true) }), 400);
    const blocked = active.beforeSlots ? MIGRATING_TEXT : undefined;
    return page(c, newSitePage({
      form, key: `ui-${randomUUID()}`, free, ...(problems === undefined ? {} : { problems }), ...(blocked === undefined ? {} : { blocked }),
    }), problems === undefined ? 200 : 400);
  };

  app.get("/sites/new", (c) => newForm(c, { name: "", url: "", basicAuth: false, viewports: ["desktop", "mobile"], details: "", siteId: "", dataClass: "public" }));

  const planAdd = (form: NewSiteForm, sent: SentCredentials) => (g: Generation): Result.Result<Planned, Refusal> => {
    const problem = credentialsProblem(form, sent, "new");
    if (problem !== undefined) return Result.fail(invalid([problem]));
    const [slot] = freeOf(g);
    if (slot === undefined) return Result.fail(NO_SLOT);
    const taken = new Set([...g.sites.map((s) => s.id), ...g.retired.filter((r) => r.reason === "removed").map((r) => r.siteId)]);
    if (form.siteId === "") {
      const same = g.sites.find((s) => originOf(s.environments.prod?.baseUrl) !== undefined && originOf(s.environments.prod?.baseUrl) === originOf(form.url));
      if (same !== undefined) {
        return Result.fail(invalid([`この URL のサイトは、もうあります（${same.name}）。別のサイトとして足すなら、詳細の中の「サイト id」の欄に書いてください`], true, { href: sitePath(same.id), text: `${same.name}を開く` }));
      }
    } else if (taken.has(form.siteId)) {
      return Result.fail(invalid([`サイト id「${form.siteId}」は、使われているか、外したサイトが使っていました。別の id にしてください`], true));
    }
    const siteId = form.siteId === "" ? siteIdFromUrl(form.url, taken) : form.siteId;
    if (siteId === undefined) return Result.fail(invalid(["サイト id を URL から作れません。URL を確かめるか、詳細の中の「サイト id」の欄に書いてください"], true));
    const source = sourceOf(form, { id: siteId, dataClass: form.dataClass, state: "onboarding", slot }, undefined);
    if (Result.isFailure(source)) return Result.fail(formErrorTexts(source.error));
    // 名前が枠の名前で始まるので、枠が決まる前には正しく書けない
    if (usesDeployerSecrets(source.value)) return Result.fail(invalid(["ログインのロールと STG の Basic 認証は、足した後に、サイトの画面に出る枠の名前で書いてください"], true));
    const site = checkSite(source.value, deps.allowPrivateHosts);
    if (Result.isFailure(site)) return site;
    return Result.succeed({ siteId, edit: addSite(g, source.value), after: source.value });
  };

  app.post("/sites/new", keepingSent(async (c) => {
    const body = await bodyOf(c, newFormSchema);
    if (body === undefined) return malformed(c);
    const { key, basicUser, basicPassword, ...form } = body;
    const sent = credentialsOf({ basicUser, basicPassword });
    // 検査より先に見るのは、1 回目が済んだ後に届いた 2 回目を、id や URL の重なりで断らないため
    const already = async () => {
      const found = await deps.changes.find(key);
      return found === undefined ? undefined : c.redirect(found.outcome === "applied" ? `${sitePath(found.siteId)}?done=already_added` : `${SITES_PATH}?done=not_added`, 303);
    };
    const seen = await already();
    if (seen !== undefined) return seen;
    const r = await change(deps, c.get("user"), key, "add", planAdd(form, sent));
    if (Result.isFailure(r)) {
      if (r.error === "duplicate") return (await already()) ?? c.redirect(`${SITES_PATH}?done=not_added`, 303);
      // 1 回目の切り替えの後に世代を読んだ 2 回目は、記録が重なる前に、id か URL の重なりで断られる
      if ((await deps.changes.find(key).catch(() => undefined))?.outcome === "applied") return (await already()) ?? c.redirect(SITES_PATH, 303);
      if (r.error.kind !== "invalid") return respond(c, r.error, toList, sentNewOf(form));
      const back = shown(form, hadCredentials(r.error));
      return newForm(c, back, retype(strippedNote(r.error.problems, form, back), sent));
    }
    const { site } = r.value;
    if (site === undefined) return c.redirect(SITES_PATH, 303);
    const to = (...done: readonly NoticeKey[]) => c.redirect(`${sitePath(site.id)}?done=${done.join(".")}`, 303);
    if (!(await prepare(site, sent, c.get("user"), sent.kind === "given"))) return to("added", "prepare_failed");
    if (form.url === "") return to("added");
    const run = await capture(site.id, `ops-${key.slice("ui-".length)}`, c.get("user").email);
    return Result.isFailure(run) ? to("added", "capture_failed") : c.redirect(run.value, 303);
  }, async (c) => {
    const body = await bodyOf(c, newFormSchema);
    return body === undefined ? undefined : sentNewOf(body, true);
  }));

  // ---- サイトの画面 ----

  const siteScreen = async (c: Context, siteId: string, over: Readonly<{ form?: SiteForm; hash?: string; problems?: FormProblems; befores?: readonly PendingBefore[] }> = {}) => {
    const active = await readActive(deps);
    if (active === undefined) return over.form === undefined ? page(c, showFailedPage(c, CONFIG_UNREADABLE_TEXT), 503) : respond(c, UNREADABLE, toList, sentOf(over.form, true));
    const site = active.generation.sites.find((s) => s.id === siteId);
    const source = sourceFor(active.generation, siteId);
    if (site === undefined) return page(c, notFoundPage(), 404);
    const record = await deps.preparations.read(site.slot);
    const lastRuns = site.state === "onboarding" ? await deps.data.latestDailyRuns(siteId, 1).catch(() => undefined) : [];
    const lastRun = lastRuns?.[0];
    return page(c, sitePage({
      prepared: slotPrepared(record, site), basic: basicStatus(record, site), ...(lastRun === undefined ? {} : { lastRunId: lastRun.id }),
      // 読めなかったときに勧めないのは、撮影済みでも撮り直させてしまうため
      shootNext: lastRuns !== undefined && (lastRun === undefined || lastRun.run.state === "failed" || lastRun.run.state === "rejected"),
      site, form: over.form ?? formOf(source), hash: over.hash ?? sourceHash(source), captureKey: newCaptureKey(), beforeSlots: active.beforeSlots, notices: noticesOf(c.req.query("done")),
      ...(over.problems === undefined ? {} : { problems: over.problems }), ...(over.befores === undefined ? {} : { befores: over.befores }),
    }), over.befores !== undefined ? 409 : over.problems === undefined ? 200 : 400);
  };

  app.get("/sites/:siteId/settings", (c) => siteScreen(c, c.req.param("siteId")));

  /** 画面を開いた後に、同じサイトが変わっていれば断る */
  const current = (g: Generation, siteId: string, hash: string): Result.Result<Readonly<{ site: SiteConfig; source: unknown }>, Refusal> => {
    const site = g.sites.find((s) => s.id === siteId);
    if (site === undefined) return Result.fail({ kind: "not_found" });
    const source = sourceFor(g, siteId);
    return sourceHash(source) === hash ? Result.succeed({ site, source }) : Result.fail(STALE);
  };

  const planEdit = (siteId: string, hash: string, form: SiteForm, sent: SentCredentials) => (g: Generation): Result.Result<Planned, Refusal> => {
    const now = current(g, siteId, hash);
    if (Result.isFailure(now)) return now;
    const { site, source: before } = now.value;
    const { prod } = site.environments;
    const problem = credentialsProblem(form, sent, prod?.basicAuthSecret === undefined ? "new" : originOf(form.url) !== originOf(prod.baseUrl) ? "moved" : undefined);
    if (problem !== undefined) return Result.fail(invalid([problem]));
    // 欄が落とす前後の空白と改行だけの違いで、設定が変わったことにしない
    const { name: nameBefore } = formOf(before);
    const name = nameBefore.replace(/[\r\n]/g, "").trim() === form.name ? nameBefore : form.name;
    const source = sourceOf({ ...form, name }, { id: site.id, dataClass: site.dataClass, state: site.state, slot: site.slot }, before);
    if (Result.isFailure(source)) return Result.fail(formErrorTexts(source.error));
    const checked = checkSite(source.value, deps.allowPrivateHosts);
    if (Result.isFailure(checked)) return checked;
    if (sourceHash(source.value) === hash) return Result.succeed(undefined);
    const edit = replaceSite(g, siteId, source.value, new Date(deps.now()));
    return Result.succeed({ siteId, edit, before, after: sourceFor(edit, siteId) });
  };

  const editSchema = siteFormSchema.extend({ ...credentialsSchema.shape, ...beforesSchema.shape, hash: HASH });
  app.post("/sites/:siteId/settings", keepingSent(async (c) => {
    const siteId = c.req.param("siteId") ?? "";
    const body = await bodyOf(c, editSchema);
    if (body === undefined) return malformed(c);
    const { hash, dropBefores, shownBefores, basicUser, basicPassword, ...form } = body;
    const sent = credentialsOf({ basicUser, basicPassword });
    let was: SiteConfig | undefined;
    const plan = planEdit(siteId, hash, form, sent);
    const r = await change(deps, c.get("user"), `ui-${randomUUID()}`, "edit", (g) => {
      was = g.sites.find((s) => s.id === siteId);
      return plan(g);
    }, acceptedOf({ dropBefores, shownBefores }));
    if (Result.isFailure(r)) {
      if (r.error === "duplicate") return respond(c, UNCERTAIN, toSite(siteId), sentOf(form));
      if (r.error.kind === "befores") return siteScreen(c, siteId, { form: shown(form), hash, problems: retype({ texts: [BEFORES_TEXT], detailsOpen: false }, sent), befores: r.error.befores });
      if (r.error.kind !== "invalid") return respond(c, r.error, toSite(siteId), sentOf(form));
      const back = shown(form, hadCredentials(r.error));
      return siteScreen(c, siteId, { form: back, hash, problems: retype(strippedNote(r.error.problems, form, back), sent) });
    }
    const { applied, tasks } = r.value;
    const site = r.value.site ?? was;
    const usesBasic = (s: SiteConfig | undefined) => s?.environments.prod?.basicAuthSecret !== undefined;
    const dropped = usesBasic(was) && !usesBasic(site);
    const prodAdded = was?.environments.prod === undefined && site?.environments.prod !== undefined;
    // 使えなくする操作が前に途中で失敗していれば、保存のたびにやり直す
    const leftover = site !== undefined && !usesBasic(site) && (await statusOf(site)) === "unfinished";
    const secret: NoticeKey[] = [];
    if (site !== undefined && (sent.kind === "given" || dropped || prodAdded || leftover)) {
      const written = await prepare(site, sent, c.get("user"), sent.kind === "given" || dropped || leftover);
      if (written && (sent.kind === "given" || dropped || leftover)) secret.push(sent.kind === "given" ? "secret_saved" : "secret_cleared");
      // 前の記録が残っていれば、準備中のサイトの画面にも「準備をやり直す」は出ない
      if (!written) secret.push(!(await slotReady(deps.preparations, site).catch(() => false)) ? "prepare_failed" : sent.kind === "given" ? "secret_failed" : "clear_failed");
    }
    const done: readonly NoticeKey[] = applied === undefined ? (secret.length > 0 ? secret : ["unchanged"]) : ["saved", ...secret, ...(formOf(applied.before).url === "" && form.url !== "" ? ["prod_added" as const] : []), ...(formOf(applied.before).url !== "" && form.url === "" ? ["prod_removed" as const] : []), ...tasks];
    return c.redirect(`${sitePath(siteId)}?done=${done.join(".")}`, 303);
  }, async (c) => {
    const body = await bodyOf(c, editSchema);
    return body === undefined ? undefined : sentOf(body, true);
  }));

  app.post("/sites/:siteId/first-capture", async (c) => {
    const siteId = c.req.param("siteId");
    const body = await bodyOf(c, z.object({ key: CAPTURE_KEY }));
    if (body === undefined) return malformed(c);
    const active = await readActive(deps);
    if (active === undefined) return respond(c, UNREADABLE, toSite(siteId));
    const site = active.generation.sites.find((s) => s.id === siteId);
    if (site === undefined) return page(c, notFoundPage(), 404);
    if (site.state !== "onboarding" || site.environments.prod === undefined) return respond(c, refused(409, "最初の撮影は、本番の URL のある、準備中のサイトだけで使えます。"), toSite(siteId));
    const run = await capture(siteId, body.key, c.get("user").email);
    if (Result.isSuccess(run)) return c.redirect(run.value, 303);
    if (run.error === "not_prepared") return page(c, notPreparedPage(siteId), 409);
    return page(c, refusedPage({ title: START_FAILED_TITLE, text: `撮影を始められませんでした。しばらくしてから押し直してください。${CHECK_STARTED_TEXT}`, next: toSite(siteId), also: TO_TOP }), 502);
  });

  app.post("/sites/:siteId/prepare", async (c) => {
    const siteId = c.req.param("siteId");
    const body = await bodyOf(c, credentialsSchema.extend({ hash: HASH }));
    if (body === undefined) return malformed(c);
    const active = await readActive(deps);
    if (active === undefined) return respond(c, UNREADABLE, toSite(siteId));
    if (active.beforeSlots) return respond(c, refused(409, MIGRATING_TEXT), toSite(siteId));
    // 開いた後に URL が変わっていれば、入れた値を別の送り先に結び付けることになる
    const now = current(active.generation, siteId, body.hash);
    if (Result.isFailure(now)) return respond(c, now.error, toSite(siteId));
    const { site, source } = now.value;
    if (site.state !== "onboarding") return respond(c, refused(409, "準備のやり直しは、準備中のサイトだけで使えます。"), toSite(siteId));
    const sent = credentialsOf(body);
    const problem = !deps.allowPrivateHosts && sendsBasicInClear(site) ? BASIC_NEEDS_HTTPS : credentialsProblem(formOf(source), sent, "new");
    if (problem !== undefined) return respond(c, invalid([problem]), toSite(siteId));
    return c.redirect(`${sitePath(siteId)}?done=${(await prepare(site, sent, c.get("user"), sent.kind === "given")) ? "prepared" : "prepare_failed"}`, 303);
  });

  app.post("/sites/:siteId/state", async (c) => {
    const siteId = c.req.param("siteId");
    const body = await bodyOf(c, z.object({ hash: HASH, state: z.enum(["active", "paused"]) }));
    if (body === undefined) return malformed(c);
    if (body.state === "active") {
      const active = await readActive(deps);
      // 読めないときに確かめずに進めないのは、見守り中になった後は、準備を確かめる所が無いため
      if (active === undefined) return respond(c, UNREADABLE, toSite(siteId));
      const site = active.generation.sites.find((s) => s.id === siteId);
      if (site !== undefined && !(await slotReady(deps.preparations, site))) return respond(c, NOT_PREPARED, toSite(siteId));
    }
    let prod = true;
    const r = await change(deps, c.get("user"), `ui-${randomUUID()}`, "state", (g) => {
      const now = current(g, siteId, body.hash);
      if (Result.isFailure(now)) return now;
      const { site, source: before } = now.value;
      prod = site.environments.prod !== undefined;
      if (site.state === body.state) return Result.succeed(undefined);
      const edit = setSiteState(g, siteId, body.state, new Date(deps.now()));
      if (Result.isFailure(edit)) return Result.fail(refused(409, "準備中のサイトは止められません（もともと毎朝は撮りません）。使わないなら、サイトを外してください。"));
      return Result.succeed({ siteId, edit: edit.value, before, after: sourceFor(edit.value, siteId) });
    });
    if (Result.isFailure(r)) return respond(c, r.error === "duplicate" ? UNCERTAIN : r.error, toSite(siteId));
    const done: NoticeKey = !r.value.changed ? "unchanged" : body.state === "paused" ? "paused" : prod ? "started" : "used";
    return c.redirect(`${sitePath(siteId)}?done=${done}`, 303);
  });

  // ---- 外す ----

  app.get("/sites/:siteId/remove", async (c) => {
    const siteId = c.req.param("siteId");
    const active = await readActive(deps);
    if (active === undefined) return page(c, showFailedPage(c, CONFIG_UNREADABLE_TEXT), 503);
    if (active.beforeSlots) return page(c, refusedPage({ title: SHOW_FAILED_TITLE, text: MIGRATING_TEXT, next: toList }), 409);
    const site = active.generation.sites.find((s) => s.id === siteId);
    return site === undefined ? page(c, notFoundPage(), 404) : page(c, removePage({ site, hash: sourceHash(sourceFor(active.generation, siteId)) }));
  });

  app.post("/sites/:siteId/remove", async (c) => {
    const siteId = c.req.param("siteId");
    const body = await bodyOf(c, beforesSchema.extend({ hash: HASH }));
    if (body === undefined) return malformed(c);
    let site: SiteConfig | undefined;
    const r = await change(deps, c.get("user"), `ui-${randomUUID()}`, "remove", (g) => {
      const now = current(g, siteId, body.hash);
      if (Result.isFailure(now)) return now;
      site = now.value.site;
      return Result.succeed({ siteId, edit: removeSite(g, siteId, new Date(deps.now())), before: now.value.source });
    }, acceptedOf(body));
    if (Result.isFailure(r) && r.error !== "duplicate") {
      if (r.error.kind === "not_found") return c.redirect(`${SITES_PATH}?done=gone`, 303);
      if (r.error.kind === "befores" && site !== undefined) return page(c, removePage({ site, hash: body.hash, befores: r.error.befores }), 409);
    }
    if (Result.isFailure(r)) return respond(c, r.error === "duplicate" ? UNCERTAIN : r.error, toList);
    // 失敗しても外したことにするのは、この枠を次に使うサイトの準備で、もう一度無効にするため
    if (site === undefined) return c.redirect(`${SITES_PATH}?done=removed`, 303);
    const { slot } = site;
    const work = async () => {
      const r = await clearBasicAuth(deps.secrets, slot);
      if (Result.isFailure(r)) secretFailed(siteId, r.error);
      return r;
    };
    // 使っていなかったサイトでも行うが、変えた値が無いので監査には残さない
    const cleared = (await statusOf(site)) === "unused" ? Result.isSuccess(await work()) : await audited(siteId, c.get("user"), work, false);
    return c.redirect(`${SITES_PATH}?done=${cleared ? "removed" : "removed_secret_left"}`, 303);
  });

  return app;
}
