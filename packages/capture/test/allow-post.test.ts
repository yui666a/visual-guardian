import assert from "node:assert/strict";
import { test } from "node:test";
import { cookieNamesFromHeader, matchAllowPost, nameSkeletons, type AllowPostRule, type PostRequest } from "../src/allow-post.ts";

const BASE = "https://www.example.com/";
const RULES: AllowPostRule[] = [
  { path: "/graphql", graphql: { operations: ["SearchCustomers", "ListOrders"] } },
  { path: "/wp-admin/admin-ajax.php", form: { field: "action", values: ["search"] } },
  { path: "/search", form: { field: "my_action", values: ["search"] } },
  { path: "/multi", form: { field: "action", values: ["search"] } },
  { path: "/multi", form: { field: "mode", values: ["read"] } },
  { path: "/お知らせ", form: { field: "action", values: ["search"] } },
  { path: "/two", form: { field: "action", values: ["search"] } },
  { path: "/two", form: { field: "action", values: ["load_more"] } },
  { path: "//www.example.com/odd", form: { field: "action", values: ["search"] } },
  { path: "/odd?x", form: { field: "action", values: ["search"] } },
  { path: "//[", form: { field: "action", values: ["search"] } },
];
const json = { "content-type": "application/json" };
const form = { "content-type": "application/x-www-form-urlencoded; charset=UTF-8" };

const gql = (body: unknown, extra: Partial<PostRequest> = {}): PostRequest =>
  ({ url: `${BASE}graphql`, headers: json, body: typeof body === "string" ? body : JSON.stringify(body), ...extra });
const ajax = (body: string, extra: Partial<PostRequest> = {}): PostRequest =>
  ({ url: `${BASE}wp-admin/admin-ajax.php`, headers: form, body, ...extra });
const match = (req: PostRequest) => matchAllowPost(RULES, BASE, req);

const query = { operationName: "SearchCustomers", query: "query SearchCustomers { customers { id } }" };

test("許可した operation の query だけを、operationName を添えて通す", () => {
  assert.deepEqual(match(gql(query)), { matchedBy: "SearchCustomers" });
  assert.deepEqual(match(gql({ ...query, query: "query SearchCustomers { ...F } fragment F on Q { id }" })), { matchedBy: "SearchCustomers" });
  assert.deepEqual(match(gql(query, { headers: { "content-type": "Application/JSON; charset=utf-8" } })), { matchedBy: "SearchCustomers" });
});

test("GraphQL で通さないもの", async (t) => {
  const cases: [string, PostRequest][] = [
    ["許可していない operation", gql({ ...query, operationName: "DeleteCustomer" })],
    ["mutation", gql({ operationName: "SearchCustomers", query: "mutation SearchCustomers { deleteAll }" })],
    ["query と mutation の混在", gql({ operationName: "SearchCustomers", query: "query SearchCustomers { a } mutation M { b }" })],
    ["subscription", gql({ operationName: "SearchCustomers", query: "subscription SearchCustomers { a }" })],
    ["型の定義", gql({ operationName: "SearchCustomers", query: "query SearchCustomers { a } type T { a: Int }" })],
    ["読めない query", gql({ operationName: "SearchCustomers", query: "query {" })],
    ["operationName が無い", gql({ query: query.query })],
    ["配列のバッチ", gql([query])],
    ["JSON でない本文", gql("operationName=SearchCustomers")],
    ["本文が無い", gql(query, { body: null })],
    ["Content-Type が JSON でない", gql(query, { headers: form })],
    ["URL にクエリがある", gql(query, { url: `${BASE}graphql?query=mutation%7Ba%7D` })],
    ["トップレベルのキーの重複", gql(`{"operationName":"SearchCustomers","query":"mutation { a }","query":"query SearchCustomers { a }"}`)],
    ["エスケープで書いた重複", gql(`{"operationName":"SearchCustomers","\\u0071uery":"mutation { a }","query":"query SearchCustomers { a }"}`)],
    ["大文字と小文字だけが違うキーの重複", gql(`{"operationName":"SearchCustomers","Query":"mutation { a }","query":"query SearchCustomers { a }"}`)],
    ["本文の _method", gql({ ...query, _method: "DELETE" })],
    ["決めた 4 つ以外のトップレベルのキー", gql({ ...query, id: "abc" })],
    ["persisted query", gql({ ...query, extensions: { persistedQuery: { version: 1, sha256Hash: "x" } } })],
    ["大文字を混ぜたキーの persisted query", gql({ ...query, Extensions: { persistedQuery: { version: 1, sha256Hash: "x" } } })],
    ["X-HTTP-Method-Override", gql(query, { headers: { ...json, "x-http-method-override": "DELETE" } })],
    ["X-HTTP-Method", gql(query, { headers: { ...json, "x-http-method": "DELETE" } })],
    ["X-Method-Override", gql(query, { headers: { ...json, "x-method-override": "DELETE" } })],
    ["Content-Encoding", gql(query, { headers: { ...json, "content-encoding": "br" } })],
    ["UTF-8 でない charset", gql(query, { headers: { "content-type": "application/json; charset=utf-16" } })],
    ["charset が 2 つ", gql(query, { headers: { "content-type": "application/json; charset=utf-8; charset=utf-16" } })],
    ["別の origin", gql(query, { url: "https://api.example.com/graphql" })],
    ["別のパス", gql(query, { url: `${BASE}graphql/` })],
  ];
  for (const [name, req] of cases) await t.test(name, () => assert.equal(match(req), null));
});

test("入れ子のオブジェクトの同じ名前のキーは、トップレベルの重複にしない", () => {
  const body = `{"operationName":"SearchCustomers","variables":{"query":1,"x":[{"query":2}]},"query":"query SearchCustomers { a }"}`;
  assert.deepEqual(match(gql(body)), { matchedBy: "SearchCustomers" });
});

test("フォームは、指定のフィールドがちょうど 1 回で値が許可リストにあるときだけ、その値を添えて通す", () => {
  assert.deepEqual(match(ajax("action=search&q=%E9%9D%B4")), { matchedBy: "search" });
  assert.deepEqual(match(ajax("action=search&action_nonce=1&filter[cat]=2")), { matchedBy: "search" }, "名前の一部が同じだけのフィールドは止めない");
  assert.deepEqual(match(ajax("action=search", { cookieNames: ["wordpress_logged_in", "session"] })), { matchedBy: "search" }, "別の名前の Cookie は止めない");
  assert.deepEqual(match(ajax("action=search&mode=read", { url: `${BASE}multi` })), { matchedBy: "search" }, "同じパスの全てのルールに合えば通す");
  assert.deepEqual(match(ajax("mode=read", { url: `${BASE}multi` })), { matchedBy: "read" });
  assert.deepEqual(match(ajax("action=search", { url: `${BASE}two` })), { matchedBy: "search" }, "同じフィールドのルールは許可リストを足し合わせる");
  assert.deepEqual(match(ajax("action=load_more", { url: `${BASE}two` })), { matchedBy: "load_more" });
  assert.deepEqual(match(ajax("action=search", { url: `${BASE}%E3%81%8A%E7%9F%A5%E3%82%89%E3%81%9B` })), { matchedBy: "search" }, "設定の日本語のパスも、要求の %xx の形にそろえて比べる");
  assert.deepEqual(match(gql({ ...query, variables: { q: 1 }, extensions: { tracing: true } })), { matchedBy: "SearchCustomers" });
  assert.deepEqual(match(ajax("action=search", { headers: { "content-type": "application/x-www-form-urlencoded; charset=UTF-8" } })), { matchedBy: "search" });
});

test("フォームで通さないもの", async (t) => {
  const cases: [string, PostRequest][] = [
    ["許可していない値", ajax("action=delete")],
    ["同じフィールドが 2 回", ajax("action=search&action=delete")],
    ["フィールドが無い", ajax("q=1")],
    ["クエリにも同じフィールド", ajax("action=search", { url: `${BASE}wp-admin/admin-ajax.php?action=delete` })],
    ["PHP で同じ名前になる先頭の空白", ajax("action=search&%20action=delete")],
    ["PHP で同じ名前になる配列", ajax("action=search&action[]=delete")],
    ["PHP で同じ名前になる NUL の後ろ", ajax("action=search&action%00x=delete")],
    ["Rack 2 で同じ名前になる先頭の括弧", ajax("action=search&[action]=delete")],
    ["; で区切った本文の 2 つ目", ajax("action=search&x=1;action=delete")],
    ["; で区切ったクエリ", ajax("action=search", { url: `${BASE}wp-admin/admin-ajax.php?x=1;action=delete` })],
    ["大文字だけが違う名前", ajax("action=search&Action=delete")],
    ["PHP で閉じない [ が _ になる名前", ajax("my_action=search&my[action=delete", { url: `${BASE}search` })],
    ["本文の _method", ajax("action=search&_method=DELETE")],
    ["PHP で _method になる名前", ajax("action=search&.method=DELETE")],
    ["先頭の空白の _method", ajax("action=search&%20_method=DELETE")],
    ["Rack 2 で _method になる名前", ajax("action=search&]_method=DELETE")],
    ["クエリの _method", ajax("action=search", { url: `${BASE}wp-admin/admin-ajax.php?_method=DELETE` })],
    ["; で区切ったクエリの _method", ajax("action=search", { url: `${BASE}wp-admin/admin-ajax.php?x=1;_method=DELETE` })],
    ["X-HTTP-Method", ajax("action=search", { headers: { ...form, "x-http-method": "DELETE" } })],
    ["X-Original-URL", ajax("action=search", { headers: { ...form, "x-original-url": "/wp-admin/post.php" } })],
    ["X-Rewrite-URL", ajax("action=search", { headers: { ...form, "x-rewrite-url": "/wp-admin/post.php" } })],
    ["同じ名前の Cookie", ajax("action=search", { cookieNames: ["action"] })],
    ["_method の Cookie", ajax("action=search", { cookieNames: ["_method"] })],
    ["%xx を戻すと同じ名前になる Cookie", ajax("action=search", { cookieNames: ["%61ction"] })],
    ["壊れた % を含み、残りの %xx を戻すと同じ名前になる Cookie", ajax("action=search", { cookieNames: ["%61ction[x]%"] })],
    ["同じパスのほかのルールのフィールドを、%xx の Cookie で置いた", ajax("action=search", { url: `${BASE}multi`, cookieNames: ["%6Dode"] })],
    ["読み直すとトップページになる設定のパス", ajax("action=search", { url: BASE })],
    ["クエリを含む設定のパス", ajax("action=search", { url: `${BASE}odd` })],
    ["同じパスのほかのルールのフィールドの値が許可リストに無い", ajax("action=delete&mode=read", { url: `${BASE}multi` })],
    ["同じパスのほかのルールのフィールドの値がクエリにある", ajax("action=search", { url: `${BASE}multi?mode=write` })],
    ["Content-Encoding", ajax("action=search", { headers: { ...form, "content-encoding": "gzip" } })],
    ["Content-Type がフォームでない", ajax("action=search", { headers: { "content-type": "multipart/form-data; boundary=x" } })],
    ["本文が無い", ajax("action=search", { body: null })],
  ];
  for (const [name, req] of cases) await t.test(name, () => assert.equal(match(req), null));
});

test("フィールド名の骨格は、記号を除いた英数字の小文字で、NUL より後と括弧の中を除いた形も候補にする", () => {
  assert.deepEqual(nameSkeletons(" a.b c[d]"), ["abcd", "abc"]);
  assert.deepEqual(nameSkeletons("[Action]x"), ["actionx", "action"]);
  assert.deepEqual(nameSkeletons("a\0b"), ["a", "a"]);
});

test("設定のパスは要求と同じ形にそろえ、読み直すと別の場所を指す値と読めない値は、どの要求にも当てない", async () => {
  const { rulePath } = await import("../src/allow-post.ts");
  const origin = "https://www.example.com";
  const cases: [string, string | null][] = [
    ["/graphql", "/graphql"], ["/お知らせ", "/%E3%81%8A%E7%9F%A5%E3%82%89%E3%81%9B"], ["/a b", null], ["/\t/www.example.com/odd", null], ["/\n/www.example.com/odd", null], ["/a/.\t./b", null], ["/a/.. ", null], ["/a/..\u0001", null],
    ["/%E3%81%8A%E7%9F%A5", "/%E3%81%8A%E7%9F%A5"], ["/a%20b", "/a%20b"], ["/a%2Fb", "/a%2Fb"],
    ["/wp-admin/admin-ajax.php", "/wp-admin/admin-ajax.php"], ["/api/v1;x=1/a:b@c", "/api/v1;x=1/a:b@c"],
    ["//graphql", null], ["//www.example.com/graphql", null], ["graphql", null], ["/search?x", null], ["/a#x", null], ["/a/../b", null], ["/a/%2e%2E/b", null], ["/a/./b", null], ["//[", null],
    ["/\\evil.example/api", null], ["/a\\b", null], ["/\uD800", null],
  ];
  for (const [path, want] of cases) assert.equal(rulePath(path, origin), want, path);
});

test("Cookie ヘッダーの文字列から、サーバーが読む名前を取り出す（名前の空の Cookie は値の = より前を名前にする）", () => {
  assert.deepEqual(cookieNamesFromHeader("sess=http-only; pref=1"), ["sess", "pref"]);
  assert.deepEqual(cookieNamesFromHeader("action"), ["action"]);
  assert.deepEqual(cookieNamesFromHeader("a=b=c;  ; x="), ["a", "x"]);
  assert.deepEqual(cookieNamesFromHeader(""), []);
});
