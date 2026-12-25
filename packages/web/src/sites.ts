import { randomUUID } from "node:crypto";
import { Result } from "@praha/byethrow";
import type { Decider } from "@vg/shared/approvals";
import type { BlobStore } from "@vg/shared/blob";
import { configHash, isProdBasicSecret, siteSchema, type SiteConfig } from "@vg/shared/config";
import { publishGeneration, readActiveGeneration, type ActiveGeneration } from "@vg/shared/config-store";
import { dateOf } from "@vg/shared/models";
import { opsRunId } from "@vg/shared/run-input";
import type { SiteChangeAction, SiteChanges } from "@vg/shared/site-changes";
import {
  addSite, deployerTasks, formOf, freeSlots, manualSecrets, needsCleanup, privateHosts, removeSite, replaceSite, setSiteState, siteIdFromUrl, sourceFor, sourceHash, sourceOf, withoutCredentials,
  type DeployerTask, type EditResult, type FormError, type SiteForm,
} from "@vg/shared/site-edit";
import { buildGeneration, generationErrorText, type Generation } from "@vg/shared/site-generation";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Warn, WebData } from "./data.ts";
import { page, type WebEnv } from "./http.ts";
import { KEY_PATTERN, type Launcher } from "./launch.ts";
import {
  CONFIG_UNREADABLE_TEXT, lockText, MIGRATING_TEXT, newSitePage, BEFORES_TEXT, refusedPage, removePage, sitePage, sitePath, SITES_PATH, sitesPage, viewportText, type FormProblems, type NewSiteForm, type PendingBefore,
} from "./site-views.ts";
import { releasePairing } from "./release-check.ts";
import { updatePairing } from "./update-views.ts";
import { notFoundPage } from "./views.ts";

export type SitesPort = Readonly<{
  config: Pick<BlobStore, "read" | "createOnce" | "replaceIf">;
  changes: SiteChanges;
  deployLock: () => Promise<Readonly<{ holder: string; acquiredAt: Date }> | undefined>;
  slots: readonly string[];
  staticEgressSlots: readonly string[];
  /** 手元で動かすときだけ真。撮る対象が compose の中の名前のため */
  allowPrivateHosts: boolean;
  /** 設定を切り替えた後に呼ぶ。ほかの画面が使う、サイト設定の写しを捨てる */
  forgetSites: () => void;
}>;

type Deps = SitesPort & Readonly<{ data: Pick<WebData, "befores" | "beforeDocs" | "afterRunsOf" | "summary" | "latestDeployment">; launch: Launcher; now: () => number; warn: Warn }>;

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
const NO_SLOT = refused(409, "空いている枠がありません。エンジニアに枠の追加を頼んでください。");
const NOT_RECORDED = refused(503, "変更の記録を書けなかったので、何も変えていません。しばらくしてからやり直してください。");
const BEFORES_UNREADABLE = refused(503, "更新前・デプロイ前の撮影が残っているかを確かめられなかったので、何も変えていません。しばらくしてからやり直してください。");
const UNCERTAIN = refused(502, "変更できたか確かめられませんでした。サイトの一覧を開き直して確かめてください。");

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ---- 設定の検査 ----

/** 上の欄にある項目。ほかは詳細の欄の誤り */
const FIELD_LABELS: ReadonlyMap<string, string> = new Map([["id", "サイト id"], ["name", "名前"], ["environments.prod.baseUrl", "URL"], ["viewports", "画面の幅"]]);
const errorMap = z.locales.ja().localeError;

const NAME_MAX = 200;
/** 変更の前後の設定を監査ログの 1 行に入れるので、2 つ分が Cloud Logging の 1 行の上限（256 KB）に収まる大きさまでにする */
const SOURCE_MAX_BYTES = 50_000;

/** 項目ごとの誤りの文にする。設定の世代を作るときの検査（buildGeneration）と同じスキーマを使う */
function checkSite(source: unknown, allowPrivateHosts: boolean): Result.Result<SiteConfig, Refusal> {
  if (Buffer.byteLength(JSON.stringify(source)) > SOURCE_MAX_BYTES) return Result.fail(invalid([`設定が大きすぎます。全体で ${SOURCE_MAX_BYTES / 1000} KB までにしてください`], true));
  const parsed = siteSchema.safeParse(source, { error: errorMap });
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
    return Result.fail(invalid(
      issues.map((i) => `${FIELD_LABELS.get(i.path) ?? `詳細の ${i.path === "" ? "全体" : i.path}`}：${i.message}`),
      issues.some((i) => !FIELD_LABELS.has(i.path)),
    ));
  }
  if (parsed.data.name.length > NAME_MAX) return Result.fail(invalid([`名前：${NAME_MAX} 文字までにしてください`]));
  const hosts = allowPrivateHosts ? [] : privateHosts(parsed.data);
  if (hosts.length > 0) return Result.fail(invalid([`公開されていない宛先は撮れません：${hosts.join("、")}。https:// で始まる、公開のドメインの URL を書いてください`], true));
  return Result.succeed(parsed.data);
}

function formErrorTexts(e: FormError): Refusal {
  switch (e.kind) {
    case "broken_yaml": return invalid([`詳細を YAML として読めません：${withoutCredentials(e.message)}`], true);
    case "not_a_mapping": return invalid(["詳細は「項目: 値」の形で書いてください"], true);
    case "field_in_details": return invalid([`${e.path} は詳細に書けません。上の欄で変えるか、画面が決める項目です`], true);
    case "credentials_in_url": return invalid([`${e.path === "url" ? "URL" : `詳細の ${e.path}`}に、ユーザー名やパスワードを含む URL は書けません。その部分を消しました`], e.path !== "url");
  }
}

/** デプロイ担当が作るシークレット（ログインのロールと、本番以外の Basic 認証）を使うか */
const usesDeployerSecrets = (source: unknown): boolean => manualSecrets(source).some((name) => !isProdBasicSecret(name));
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

/** その「前」との比較が済んだか。撮れなかった部分や変化のあった「後」は、同じ「前」で撮り直すか、直した版を確かめ直すので数えない */
async function isCompared(data: Deps["data"], beforeRunId: string): Promise<boolean> {
  const afters = (await data.afterRunsOf(beforeRunId)).filter((a) => a.state === "finalized" || a.state === "notified");
  const summaries = await Promise.all(afters.map((a) => data.summary(a.id)));
  return summaries.some((s) => s !== undefined && s.failedShards.length === 0 && Object.values(s.needsDecision).every((ids) => ids.length === 0));
}

/**
 * 設定を変えて、新しい世代に切り替える。plan は、別のサイトの変更と重なるたびに今の世代で呼び直す。
 * changed が偽なら、設定に差が無く、世代も記録も作っていない。dropBefores は、使えなくなる「前」があることを承知しているか
 */
async function change(
  deps: Deps, by: Decider, key: string, action: SiteChangeAction, plan: (g: Generation) => Result.Result<Planned, Refusal>, dropBefores = true,
): Promise<Result.Result<Readonly<{ changed: boolean; applied?: Applied; tasks: readonly DeployerTask[] }>, Refusal | "duplicate">> {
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
    const siteIn = (sites: readonly SiteConfig[]) => sites.find((s) => s.id === siteId);
    const [was, now] = [siteIn(active.generation.sites), siteIn(built.value.sites)];
    if (!dropBefores && was !== undefined && (now === undefined || configHash(was) !== configHash(now))) {
      const befores = await pendingBefores(deps, was).catch((e: unknown) => {
        deps.warn("site_befores_unreadable", { severity: "WARNING", siteId, message: messageOf(e) });
        return undefined;
      });
      if (befores === undefined) return stop(BEFORES_UNREADABLE);
      if (befores.length > 0) return stop({ kind: "befores", befores });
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
    deps.forgetSites();
    const tasks = now === undefined ? [] : deployerTasks(was, now, deps.staticEgressSlots);
    // 枠を使っているあいだに知らせないのは、消してよいシークレットを、使用中のものと見分けて消させないため
    const cleanup = now === undefined && edit.retired.some((r) => r.slot === was?.slot && needsCleanup(r));
    for (const reason of [...tasks, ...(cleanup ? ["cleanup"] : [])]) deps.warn("site_needs_deployer", { severity: "WARNING", siteId, reason });
    return Result.succeed({ changed: true, applied: content, tasks });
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
  // フォームの送信は改行を CRLF にする
  details: text.transform((v) => v.replaceAll("\r\n", "\n")),
});
const newFormSchema = siteFormSchema.extend({ key: z.string().regex(KEY_PATTERN), siteId: text.pipe(z.string().trim()), dataClass: z.enum(["public", "confidential"]) });
const HASH = z.string().regex(/^[0-9a-f]{64}$/);
const DROP_BEFORES = z.literal("yes").optional().catch(undefined);
const CAPTURE_KEY = z.string().regex(/^ops-[0-9a-f-]{36}$/);

const bodyOf = async <T>(c: Context, schema: z.ZodType<T>): Promise<T | undefined> => schema.safeParse(await c.req.parseBody({ all: true }).catch(() => undefined)).data;

/** 画面に戻す形。パスワードを含む URL は、その部分を消してから戻す（strict は、含んでいたと分かっているとき） */
const shown = <F extends SiteForm>(form: F, strict = false): F => ({ ...form, url: withoutCredentials(form.url, true), details: withoutCredentials(form.details, strict) });
const sentOf = (form: SiteForm): Readonly<Record<string, string>> => {
  const f = shown(form);
  return { 名前: f.name, URL: f.url, 画面の幅: f.viewports.map(viewportText).join("、"), 詳細: f.details };
};
const sentNewOf = (form: NewSiteForm): Readonly<Record<string, string>> => ({ "サイト id": form.siteId === "" ? "（URL から作る）" : form.siteId, ログインした人しか見られない情報: form.dataClass === "confidential" ? "写る" : "写らない", ...sentOf(form) });
const hadCredentials = (r: Refusal): boolean => r.kind === "invalid" && r.problems.texts.some((t) => t.endsWith("その部分を消しました"));

// ---- 保存の後の案内 ----

const NOTICES = {
  saved: "保存しました。",
  unchanged: "変わった項目はありません。",
  added: "足しました。",
  already_added: "前の送信で、このサイトを足してあります。今送った内容は使っていません。",
  capture_failed: "最初の撮影を始められませんでした。「最初の撮影をする」を押してください。",
  prod_added: "本番の URL を足したので、準備中に戻りました。最初の撮影と承認の後に「見守りを始める」を押すまで、毎朝の撮影と通知チャンネルへの投稿はありません。",
  started: "始めました。次の毎朝の撮影（3:00）から見守ります。",
  used: "使用中にしました。",
  paused: "止めました。枠とシークレットは残っています。",
  pin: "ログインか STG の Basic 認証に関わる設定が変わりました。デプロイ担当が確かめるまで、そのロール（STG の Basic 認証では、STG の全てのページ）は撮れません。",
  egress: "固定の IP から撮るサイトの URL が変わりました。デプロイ担当が新しい URL を許すまで、その URL は撮れません。",
} as const;
type Notice = keyof typeof NOTICES;
const isNotice = (v: string): v is Notice => Object.hasOwn(NOTICES, v);
const noticesOf = (done: string | undefined): readonly string[] => (done ?? "").split(".").filter(isNotice).map((n) => NOTICES[n]);
const LIST_NOTICES: ReadonlyMap<string, string> = new Map([
  ["removed", "サイトを外しました。"],
  ["gone", "そのサイトは、もう一覧にありません。"],
  ["not_added", "前の送信では足せていないか、処理の途中です。下の一覧に出なければ、「サイトを足す」を開き直してください。"],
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
  const malformed = (c: Context) => respond(c, invalid(["送った内容を読めませんでした。画面を開き直してください"]), toList);

  const freeOf = (g: Generation): readonly string[] => freeSlots({ slots: deps.slots, staticEgressSlots: deps.staticEgressSlots, generation: g, now: new Date(deps.now()) });

  /** 最初の撮影を始めて、その run の画面の URL を返す */
  const capture = async (siteId: string, key: string, email: string): Promise<string | undefined> => {
    try {
      const execId = await deps.launch({ kind: "daily", siteId, env: "prod", idempotencyKey: key, triggeredBy: `ops:${email}` });
      return `/runs/${opsRunId(siteId, key)}?exec=${encodeURIComponent(execId)}`;
    } catch (e) {
      deps.warn("launch_failed", { severity: "ERROR", siteId, kind: "daily", message: messageOf(e) });
      return undefined;
    }
  };

  app.get(SITES_PATH, async (c) => {
    const active = await readActive(deps);
    if (active === undefined) return respond(c, UNREADABLE, toList);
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
    const blocked = active === undefined ? CONFIG_UNREADABLE_TEXT : active.beforeSlots ? MIGRATING_TEXT : undefined;
    return page(c, newSitePage({
      form, key: `ui-${randomUUID()}`, free: active === undefined ? 0 : freeOf(active.generation).length, ...(problems === undefined ? {} : { problems }), ...(blocked === undefined ? {} : { blocked }),
    }), problems === undefined ? 200 : 400);
  };

  app.get("/sites/new", (c) => newForm(c, { name: "", url: "", basicAuth: false, viewports: ["desktop", "mobile"], details: "", siteId: "", dataClass: "public" }));

  const planAdd = (form: NewSiteForm) => (g: Generation): Result.Result<Planned, Refusal> => {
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

  app.post("/sites/new", async (c) => {
    const body = await bodyOf(c, newFormSchema);
    if (body === undefined) return malformed(c);
    const { key, ...fields } = body;
    const form: NewSiteForm = { ...fields, basicAuth: false };
    // 検査より先に見るのは、1 回目が済んだ後に届いた 2 回目を、id や URL の重なりで断らないため
    const already = async () => {
      const found = await deps.changes.find(key);
      return found === undefined ? undefined : c.redirect(found.outcome === "applied" ? `${sitePath(found.siteId)}?done=already_added` : `${SITES_PATH}?done=not_added`, 303);
    };
    const seen = await already();
    if (seen !== undefined) return seen;
    const r = await change(deps, c.get("user"), key, "add", planAdd(form));
    if (Result.isFailure(r)) {
      if (r.error === "duplicate") return (await already()) ?? c.redirect(`${SITES_PATH}?done=not_added`, 303);
      // 1 回目の切り替えの後に世代を読んだ 2 回目は、記録が重なる前に、id か URL の重なりで断られる
      if ((await deps.changes.find(key))?.outcome === "applied") return (await already()) ?? c.redirect(SITES_PATH, 303);
      return r.error.kind === "invalid" ? newForm(c, shown(form, hadCredentials(r.error)), r.error.problems) : respond(c, r.error, toList, sentNewOf(form));
    }
    const added = r.value.applied;
    if (added === undefined) return c.redirect(SITES_PATH, 303);
    if (form.url === "") return c.redirect(`${sitePath(added.siteId)}?done=added`, 303);
    const run = await capture(added.siteId, `ops-${key.slice("ui-".length)}`, c.get("user").email);
    return c.redirect(run ?? `${sitePath(added.siteId)}?done=added.capture_failed`, 303);
  });

  // ---- サイトの画面 ----

  const siteScreen = async (c: Context, siteId: string, over: Readonly<{ form?: SiteForm; hash?: string; problems?: FormProblems; befores?: readonly PendingBefore[] }> = {}) => {
    const active = await readActive(deps);
    if (active === undefined) return respond(c, UNREADABLE, toList);
    const site = active.generation.sites.find((s) => s.id === siteId);
    const source = sourceFor(active.generation, siteId);
    if (site === undefined) return page(c, notFoundPage(), 404);
    return page(c, sitePage({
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

  const planEdit = (siteId: string, hash: string, form: Omit<SiteForm, "basicAuth">) => (g: Generation): Result.Result<Planned, Refusal> => {
    const now = current(g, siteId, hash);
    if (Result.isFailure(now)) return now;
    const { site, source: before } = now.value;
    const basicAuth = site.environments.prod?.basicAuthSecret !== undefined;
    const source = sourceOf({ ...form, basicAuth }, { id: site.id, dataClass: site.dataClass, state: site.state, slot: site.slot }, before);
    if (Result.isFailure(source)) return Result.fail(formErrorTexts(source.error));
    const checked = checkSite(source.value, deps.allowPrivateHosts);
    if (Result.isFailure(checked)) return checked;
    if (basicAuth && originOf(form.url) !== originOf(site.environments.prod?.baseUrl)) {
      return Result.fail(invalid(["Basic 認証のあるサイトの URL は、まだ画面から変えられません。エンジニアに頼んでください"]));
    }
    if (sourceHash(source.value) === hash) return Result.succeed(undefined);
    const edit = replaceSite(g, siteId, source.value, new Date(deps.now()));
    return Result.succeed({ siteId, edit, before, after: sourceFor(edit, siteId) });
  };

  app.post("/sites/:siteId/settings", async (c) => {
    const siteId = c.req.param("siteId");
    const body = await bodyOf(c, siteFormSchema.extend({ hash: HASH, dropBefores: DROP_BEFORES }));
    if (body === undefined) return malformed(c);
    const { hash, dropBefores, ...form } = body;
    const r = await change(deps, c.get("user"), `ui-${randomUUID()}`, "edit", planEdit(siteId, hash, form), dropBefores === "yes");
    if (Result.isFailure(r)) {
      const sent = { ...form, basicAuth: false };
      if (r.error === "duplicate") return respond(c, UNCERTAIN, toSite(siteId), sentOf(sent));
      if (r.error.kind === "befores") return siteScreen(c, siteId, { form: shown(sent), hash, problems: { texts: [BEFORES_TEXT], detailsOpen: false }, befores: r.error.befores });
      return r.error.kind === "invalid" ? siteScreen(c, siteId, { form: shown(sent, hadCredentials(r.error)), hash, problems: r.error.problems }) : respond(c, r.error, toSite(siteId), sentOf(sent));
    }
    const { applied, tasks } = r.value;
    const done: readonly Notice[] = applied === undefined ? ["unchanged"] : ["saved", ...(formOf(applied.before).url === "" && form.url !== "" ? ["prod_added" as const] : []), ...tasks];
    return c.redirect(`${sitePath(siteId)}?done=${done.join(".")}`, 303);
  });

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
    return run === undefined ? respond(c, refused(502, "撮影を始められませんでした。しばらくしてから押し直してください。"), toSite(siteId)) : c.redirect(run, 303);
  });

  app.post("/sites/:siteId/state", async (c) => {
    const siteId = c.req.param("siteId");
    const body = await bodyOf(c, z.object({ hash: HASH, state: z.enum(["active", "paused"]) }));
    if (body === undefined) return malformed(c);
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
    const done: Notice = !r.value.changed ? "unchanged" : body.state === "paused" ? "paused" : prod ? "started" : "used";
    return c.redirect(`${sitePath(siteId)}?done=${done}`, 303);
  });

  // ---- 外す ----

  app.get("/sites/:siteId/remove", async (c) => {
    const siteId = c.req.param("siteId");
    const active = await readActive(deps);
    if (active === undefined) return respond(c, UNREADABLE, toList);
    if (active.beforeSlots) return respond(c, refused(409, MIGRATING_TEXT), toList);
    const site = active.generation.sites.find((s) => s.id === siteId);
    return site === undefined ? page(c, notFoundPage(), 404) : page(c, removePage({ site, hash: sourceHash(sourceFor(active.generation, siteId)) }));
  });

  app.post("/sites/:siteId/remove", async (c) => {
    const siteId = c.req.param("siteId");
    const body = await bodyOf(c, z.object({ hash: HASH, dropBefores: DROP_BEFORES }));
    if (body === undefined) return malformed(c);
    let site: SiteConfig | undefined;
    const r = await change(deps, c.get("user"), `ui-${randomUUID()}`, "remove", (g) => {
      const now = current(g, siteId, body.hash);
      if (Result.isFailure(now)) return now;
      site = now.value.site;
      return Result.succeed({ siteId, edit: removeSite(g, siteId, new Date(deps.now())), before: now.value.source });
    }, body.dropBefores === "yes");
    if (Result.isFailure(r) && r.error !== "duplicate") {
      if (r.error.kind === "not_found") return c.redirect(`${SITES_PATH}?done=gone`, 303);
      if (r.error.kind === "befores" && site !== undefined) return page(c, removePage({ site, hash: body.hash, befores: r.error.befores }), 409);
    }
    if (Result.isFailure(r)) return respond(c, r.error === "duplicate" ? UNCERTAIN : r.error, toList);
    return c.redirect(`${SITES_PATH}?done=removed`, 303);
  });

  return app;
}
