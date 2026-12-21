import { Kind, parse, type DocumentNode } from "graphql";
import type { SiteConfig } from "@vg/shared/config";

export type AllowPostRule = SiteConfig["allowPost"][number];
/** cookieNames は、送られる Cookie の名前（値は持たない）。 */
export type PostRequest = Readonly<{ url: string; headers: Readonly<Record<string, string>>; body: string | null; cookieNames?: readonly string[] }>;

// Playwright の request.headers() は名前を小文字で返す。メソッドとパスを上書きさせるヘッダーは、判定と違う処理に回りうるので止める
const OVERRIDE_HEADERS = ["x-http-method-override", "x-http-method", "x-method-override", "x-original-url", "x-rewrite-url"];
const MAX_GRAPHQL_TOKENS = 50_000;

/**
 * フィールド名を、サーバーが読み替えうる名前の候補に直す。PHP（NUL で切る、閉じない [ を _ にする、空白と . を _ にする。php_variables.c）や
 * Rack 2（先頭の [ ] を捨てる。query_parser.rb）の規則を 1 つずつ写さず、英数字だけを小文字で残した「骨格」で比べる。
 * 規則を写すと、写し漏らした読み替え（フレームワークごとに違う）で判定とサーバーの値が食い違うため。止めすぎても「注意あり」になるだけで、本番には書かない。
 */
export function nameSkeletons(raw: string): string[] {
  const skeleton = (s: string) => s.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  const name = raw.split("\0")[0];
  const head = name.split(/[[\]]/).find((part) => part !== "") ?? "";
  return [skeleton(name), skeleton(head)];
}

const METHOD_SKELETON = "method";
const isMethodOverride = (key: string) => nameSkeletons(key).includes(METHOD_SKELETON);

// Rack 2 はクエリを & と ; の両方で区切るので、両方で区切った名前を調べる
const queryKeys = (url: URL) => url.search.slice(1).split(/[&;]/).filter((p) => p !== "").map((p) => [...new URLSearchParams(p).keys()][0] ?? "");

const GRAPHQL_KEYS = new Set(["operationname", "query", "variables", "extensions"]);

// 壊れた % があっても残りの %xx を戻す（古い PHP と同じく、名前の全体を戻せなくても部分は戻す）
const loosePercentDecode = (s: string) => s.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
const cookieNames = (req: PostRequest) => (req.cookieNames ?? []).flatMap((n) => [n, loosePercentDecode(n)]);

// パスに書ける文字（RFC 3986 の pchar と / と %xx）と、非 ASCII の文字だけを許す。URL のパーサーが読む前に捨てる文字（タブ・改行・
// 末尾の空白や制御文字）や \ を、弾く文字として 1 つずつ並べないのは、並べ漏らした文字で下の // や .. の確認を抜けられるため
const PATH_CHARS = /^\/(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/]|%[0-9A-Fa-f]{2}|[^\x00-\x7f])*$/u;

/**
 * 設定のパスを、要求の pathname と同じ形（非 ASCII は %xx）にそろえる。読み直すと別の場所を指す値（`//` で始まるもの、`.`・`..` の
 * セグメント、`?` や `#` を含むもの）と、パスに書けない文字を含む値は null にして、どの要求にも当てない。設定の書き損じで、許可が
 * 広がったりジョブが落ちたりしないため。書いてある %xx はそのまま残す（通信の一覧から写した値を、そのまま書けるように）。
 */
export function rulePath(path: string, origin: string): string | null {
  if (!path.isWellFormed() || !PATH_CHARS.test(path) || path.startsWith("//") || path.split("/").some((seg) => /^(?:\.|%2e){1,2}$/i.test(seg))) return null;
  const u = URL.parse(path, origin);
  return u && u.origin === origin && u.search === "" && u.hash === "" ? u.pathname : null;
}

const mediaType = (contentType: string | undefined) => (contentType ?? "").split(";")[0].trim().toLowerCase();

/** 本文を UTF-8 の素のバイト列としてしか読まないので、圧縮や別の文字コードを宣言した本文は、判定とサーバーの読み方が食い違いうるとして止める。 */
function plainUtf8(headers: PostRequest["headers"]): boolean {
  if ("content-encoding" in headers) return false;
  const charsets = [...(headers["content-type"] ?? "").matchAll(/;\s*charset\s*=\s*"?([^";\s]+)/gi)].map((m) => m[1].toLowerCase());
  return charsets.length === 0 || (charsets.length === 1 && charsets[0] === "utf-8");
}

/**
 * JSON の文字列（JSON.parse が通ったもの）から、トップレベルのオブジェクトのキーをデコードした名前で順に返す。
 * JSON.parse の結果で数えないのは、重複したキーが最後の値の 1 つにまとめられ、最初の値を採るサーバーとの食い違いを見落とすため。
 */
function topLevelKeys(json: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let expectKey = false;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (c === '"') {
      let j = i + 1;
      while (json[j] !== '"') j += json[j] === "\\" ? 2 : 1;
      if (depth === 1 && expectKey) {
        keys.push(JSON.parse(json.slice(i, j + 1)) as string);
        expectKey = false;
      }
      i = j;
    } else if (c === "{" || c === "[") {
      depth++;
      if (depth === 1) expectKey = c === "{";
    } else if (c === "}" || c === "]") {
      depth--;
    } else if (c === "," && depth === 1) {
      expectKey = true;
    }
  }
  return keys;
}

function matchGraphql(operations: readonly string[], url: URL, req: PostRequest): string | null {
  if (mediaType(req.headers["content-type"]) !== "application/json" || url.search !== "" || req.body === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(req.body);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  // 大文字と小文字を区別せずにキーを読むサーバー（ASP.NET など）もあるので、小文字に直して重複を数える
  const keys = topLevelKeys(req.body).map((k) => k.toLowerCase());
  if (new Set(keys).size !== keys.length || !keys.every((k) => GRAPHQL_KEYS.has(k))) return null;
  const { operationName, query } = value as Record<string, unknown>;
  const extensions = Object.entries(value).find(([k]) => k.toLowerCase() === "extensions")?.[1];
  // 保存済みの文書を query より優先して実行するサーバーでは、判定した query と実際に動く文書が食い違う
  if (typeof extensions === "object" && extensions !== null && Object.keys(extensions).some((k) => k.toLowerCase() === "persistedquery")) return null;
  if (typeof operationName !== "string" || !operations.includes(operationName) || typeof query !== "string") return null;
  let doc: DocumentNode;
  try {
    doc = parse(query, { noLocation: true, maxTokens: MAX_GRAPHQL_TOKENS });
  } catch {
    return null;
  }
  const readOnly = doc.definitions.every((d) => d.kind === Kind.FRAGMENT_DEFINITION || (d.kind === Kind.OPERATION_DEFINITION && d.operation === "query"));
  return readOnly ? operationName : null;
}

function matchForm(field: string, values: readonly string[], url: URL, req: PostRequest): string | null {
  if (mediaType(req.headers["content-type"]) !== "application/x-www-form-urlencoded" || req.body === null) return null;
  const body = [...new URLSearchParams(req.body)];
  // 判定は & で区切った値で行い、名前を調べるときは ; でも区切る（区切り方の違うサーバーで、隠れた 2 つ目のフィールドを見落とさないため）
  const bodyKeys = req.body.split(/[&;]/).filter((p) => p !== "").map((p) => [...new URLSearchParams(p).keys()][0] ?? "");
  const query = queryKeys(url);
  // PHP の $_REQUEST は、php.ini の request_order が空なら Cookie も混ぜ、Cookie が本文の値を上書きする（variables_order の既定 EGPCS）
  // 古い PHP（7.4.32・8.0.24 より前）は Cookie の名前も %xx を戻して読むので、戻した形でも比べる
  const cookies = cookieNames(req);
  if ([...bodyKeys, ...query, ...cookies].some(isMethodOverride)) return null;
  const target = nameSkeletons(field)[0];
  const sameName = (k: string) => nameSkeletons(k).includes(target);
  if (query.some(sameName) || cookies.some(sameName) || bodyKeys.filter(sameName).length !== 1) return null;
  const hits = body.filter(([k]) => sameName(k));
  if (hits.length !== 1 || hits[0][0] !== field || !values.includes(hits[0][1])) return null;
  return hits[0][1];
}

function mentions(field: string, url: URL, req: PostRequest): boolean {
  const target = nameSkeletons(field)[0];
  const keys = [...(req.body ?? "").split(/[&;]/).map((p) => [...new URLSearchParams(p).keys()][0] ?? ""), ...queryKeys(url), ...cookieNames(req)];
  return keys.some((k) => nameSkeletons(k).includes(target));
}

/**
 * Cookie ヘッダーの文字列から、サーバーが読む Cookie の名前を取り出す。名前の空の Cookie はブラウザが値だけで送り、
 * PHP はその値（最初の = より前）を名前として読むので、= の前（無ければ全体）を名前とする
 */
export const cookieNamesFromHeader = (header: string): string[] =>
  header.split(";").map((part) => part.trim()).filter((part) => part !== "").map((part) => part.split("=")[0]!.trim());

/** allowPost のどれかに合う POST なら、判定に使った値（GraphQL の operationName か、フォームのフィールドの値）を返す（spec §5.3）。 */
export function matchAllowPost(rules: readonly AllowPostRule[], baseUrl: string, req: PostRequest): { matchedBy: string } | null {
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return null;
  }
  if (url.origin !== new URL(baseUrl).origin) return null;
  if (OVERRIDE_HEADERS.some((h) => h in req.headers) || !plainUtf8(req.headers)) return null;
  // 設定のパスも要求と同じ形（非 ASCII は %xx）にそろえてから比べる。パスに書けない文字（生の空白など）を含む値は当てない
  const samePath = rules.filter((rule) => rulePath(rule.path, url.origin) === url.pathname);
  for (const rule of samePath) {
    if ("graphql" in rule) {
      const matchedBy = matchGraphql(rule.graphql.operations, url, req);
      if (matchedBy !== null) return { matchedBy };
      continue;
    }
    const matchedBy = matchForm(rule.form.field, rule.form.values, url, req);
    // 同じパスのほかのフォームのルールのフィールドが本文やクエリにあれば、その値も許可リストにあることを求める。
    // どれか 1 つに合えば通すと、action=delete&mode=read のように、サーバーが使う方のフィールドを判定に使わずに通すため
    // 同じフィールドのルールは、値の許可リストを足し合わせたものとして働くので、ほかのルールに数えない
    const field = nameSkeletons(rule.form.field)[0];
    const others = samePath.flatMap((r) => ("form" in r && nameSkeletons(r.form.field)[0] !== field ? [r.form] : []));
    if (matchedBy !== null && others.every((o) => !mentions(o.field, url, req) || matchForm(o.field, o.values, url, req) !== null)) return { matchedBy };
  }
  return null;
}
