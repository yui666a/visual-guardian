import assert from "node:assert/strict";
import { test } from "node:test";
import { Result } from "@praha/byethrow";
import { testSite, type TestSiteInput } from "./site.ts";
import { collectUrls, isExcluded, normalizeUrl, orderUrls, parseSitemap, sitemapFailureText, type Fetcher, type SitemapFailure } from "../src/urls.ts";

const BASE = "https://www.example.co.jp/";
// サイトマップを書かないサイトは kind: app（include だけを撮る）にする。wordpress は既定のサイトマップを取りに行くため
const site = (pages: TestSiteInput["pages"]) => testSite({ id: "t", name: "t", kind: pages?.sitemap === undefined ? "app" : "wordpress", baseUrl: BASE, pages });

const urlset = (...locs: string[]) =>
  `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs.map((l) => `<url><loc>${l}</loc></url>`).join("")}</urlset>`;
const index = (...locs: string[]) =>
  `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs.map((l) => `<sitemap><loc>${l}</loc></sitemap>`).join("")}</sitemapindex>`;

/** URL → 応答の表で fetch を差し替える。表に無い URL は 404。取得した URL を記録する。 */
function fakeFetch(table: Record<string, Response | (() => Response) | Error>) {
  const requested: string[] = [];
  const fetcher: Fetcher = async (url, init) => {
    requested.push(url);
    assert.equal(init.redirect, "manual");
    const r = table[url];
    if (r instanceof Error) throw r;
    if (!r) return new Response("not found", { status: 404 });
    return typeof r === "function" ? r() : r.clone();
  };
  return { fetcher, requested };
}

test("normalizeUrl はフラグメントを落とし %xx を大文字にそろえる", () => {
  assert.equal(normalizeUrl(" /a#x ", BASE), "https://www.example.co.jp/a");
  assert.equal(normalizeUrl("/%e4%bc%9a%e7%a4%be/", BASE), "https://www.example.co.jp/%E4%BC%9A%E7%A4%BE/");
  assert.equal(normalizeUrl("/会社/", BASE), "https://www.example.co.jp/%E4%BC%9A%E7%A4%BE/");
  assert.equal(normalizeUrl("/?q=%e3%81%82", BASE), "https://www.example.co.jp/?q=%E3%81%82");
  assert.equal(normalizeUrl("javascript:alert(1)", BASE), null);
  assert.equal(normalizeUrl("http://[bad", BASE), null);
});

test("exclude はデコードしたパスに glob を当てる。* は / をまたがず ** はまたぐ", () => {
  const u = (p: string) => normalizeUrl(p, BASE)!;
  assert.ok(isExcluded(u("/tag/a"), ["/tag/*"]));
  assert.ok(!isExcluded(u("/tag/a/b"), ["/tag/*"]));
  assert.ok(isExcluded(u("/tag/a/b"), ["/tag/**"]));
  assert.ok(isExcluded(u("/お知らせ/1"), ["/お知らせ/*"]));
  assert.ok(!isExcluded(u("/a?tag=1"), ["/tag/*"]));
  assert.ok(!isExcluded(u("/%E3%81"), ["/tag/*"]), "デコードできないパスでも例外にならない");
});

test("並べ方は include、基準画像がある URL、残りの順で、後の 2 つは辞書順", () => {
  const all = ["https://h/c", "https://h/a", "https://h/b", "https://h/z", "https://h/y"];
  assert.deepEqual(orderUrls(all, ["https://h/z"], new Set(["https://h/y", "https://h/b"])), [
    "https://h/z", "https://h/b", "https://h/y", "https://h/a", "https://h/c",
  ]);
});

test("parseSitemap は CDATA と定義済み・数値の実体参照を解き、独自の実体は解かない", () => {
  const p = parseSitemap(urlset("<![CDATA[/a?x=1&y=2]]>", "/b?x=1&amp;y=2", "/c&#x3042;&#12354;", "/d&custom;"));
  assert.deepEqual(p, { kind: "urlset", locs: ["/a?x=1&y=2", "/b?x=1&y=2", "/cああ", "/d&custom;"] });
  assert.equal(parseSitemap("<html><body>maintenance</body></html>"), null);
  assert.equal(parseSitemap(""), null);
  assert.deepEqual(parseSitemap(`<!-- c --><ns:urlset xmlns:ns="x"><ns:url><ns:loc>/a</ns:loc></ns:url></ns:urlset>`)?.locs, ["/a"]);
});

test("サイトマップを再帰的にたどり、origin の違う URL と子サイトマップを除いて数え、maxPages で切る", async () => {
  const { fetcher, requested } = fakeFetch({
    [BASE + "wp-sitemap.xml"]: new Response(index(BASE + "s1.xml", "https://other.example/s2.xml", BASE + "s3.xml")),
    [BASE + "s1.xml"]: new Response(urlset(BASE + "a", BASE + "b#top", "https://other.example/x", BASE + "a")),
    [BASE + "s3.xml"]: new Response(urlset("/c", "/tag/1")),
  });
  const r = await collectUrls(site({ sitemap: "/wp-sitemap.xml", include: ["/z"], exclude: ["/tag/*"], maxPages: 3 }), new Set([BASE + "c"]), fetcher);
  assert.ok(Result.isSuccess(r));
  assert.deepEqual(new Set(r.value.all), new Set([BASE + "a", BASE + "b", BASE + "c", BASE + "z"]));
  assert.deepEqual(r.value.selected, [BASE + "z", BASE + "c", BASE + "a"]);
  assert.equal(r.value.skippedCount, 1);
  assert.equal(r.value.offOriginCount, 2);
  assert.ok(!requested.some((u) => u.startsWith("https://other.example")), "別 origin の子サイトマップは取得しない");
});

test("循環する index は 2 回取得しない", async () => {
  const { fetcher, requested } = fakeFetch({
    [BASE + "i.xml"]: new Response(index(BASE + "i.xml", BASE + "j.xml")),
    [BASE + "j.xml"]: new Response(index(BASE + "i.xml", BASE + "u.xml")),
    [BASE + "u.xml"]: new Response(urlset("/a")),
  });
  const r = await collectUrls(site({ sitemap: "/i.xml" }), new Set(), fetcher);
  assert.ok(Result.isSuccess(r));
  assert.deepEqual(requested, [BASE + "i.xml", BASE + "j.xml", BASE + "u.xml"]);
});

const failsWith = async (pages: TestSiteInput["pages"], table: Parameters<typeof fakeFetch>[0], expected: Partial<SitemapFailure>) => {
  const r = await collectUrls(site(pages), new Set(), fakeFetch(table).fetcher);
  assert.ok(Result.isFailure(r), "失敗になるはず");
  assert.partialDeepStrictEqual(r.error, expected);
};

test("サイトマップの取得の失敗: 2xx 以外（子サイトマップの 1 つでも）、3xx は転送先を直列化して残す", async () => {
  await failsWith({ sitemap: "/s.xml" }, {}, { kind: "http_status", status: 404 });
  await failsWith({ sitemap: "/s.xml" }, {
    [BASE + "s.xml"]: new Response(index(BASE + "a.xml", BASE + "b.xml")),
    [BASE + "a.xml"]: new Response(urlset("/a")),
    [BASE + "b.xml"]: new Response("err", { status: 503 }),
  }, { url: BASE + "b.xml", kind: "http_status", status: 503 });
  await failsWith({ sitemap: "/wp-sitemap.xml" }, {
    [BASE + "wp-sitemap.xml"]: new Response(null, { status: 301, headers: { location: "/sitemap_index.xml#x" } }),
  }, { kind: "http_status", status: 301, location: BASE + "sitemap_index.xml" });
});

test("サイトマップの取得の失敗: 通信の失敗、10MB 超、XML でない、loc が 0 件、同じ origin の URL が 0 件", async () => {
  await failsWith({ sitemap: "/s.xml" }, { [BASE + "s.xml"]: new Error("ECONNRESET") }, { kind: "network" });
  await failsWith({ sitemap: "/s.xml" }, { [BASE + "s.xml"]: () => new Response("x".repeat(10 * 1024 * 1024 + 1)) }, { kind: "too_large" });
  await failsWith({ sitemap: "/s.xml" }, { [BASE + "s.xml"]: new Response("<html>Just a moment...</html>") }, { kind: "not_sitemap" });
  await failsWith({ sitemap: "/s.xml" }, { [BASE + "s.xml"]: new Response(urlset()) }, { kind: "empty" });
  await failsWith({ sitemap: "/s.xml" }, { [BASE + "s.xml"]: new Response(urlset("https://example.co.jp/a")) }, { kind: "empty" });
});

test("サイトマップの取得の失敗: 51 件目のサイトマップ（50 件までは取得する）、5,001 件目の URL", async () => {
  const tableWith = (children: number) => {
    const many = Array.from({ length: children }, (_, i) => BASE + `s${i}.xml`);
    const table: Parameters<typeof fakeFetch>[0] = { [BASE + "i.xml"]: new Response(index(...many)) };
    for (const u of many) table[u] = new Response(urlset("/a"));
    return table;
  };
  assert.ok(Result.isSuccess(await collectUrls(site({ sitemap: "/i.xml" }), new Set(), fakeFetch(tableWith(49)).fetcher)));
  await failsWith({ sitemap: "/i.xml" }, tableWith(50), { kind: "too_many_sitemaps" });

  const ok = await collectUrls(site({ sitemap: "/s.xml" }), new Set(), fakeFetch({ [BASE + "s.xml"]: new Response(urlset(...Array.from({ length: 5000 }, (_, i) => `/p${i}`))) }).fetcher);
  assert.ok(Result.isSuccess(ok));
  await failsWith({ sitemap: "/s.xml" }, { [BASE + "s.xml"]: new Response(urlset(...Array.from({ length: 5001 }, (_, i) => `/p${i}`))) }, { kind: "too_many_urls" });
});

test("画像サイトマップの image:loc はページとして拾わない", () => {
  const xml = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
    <url><loc>/a</loc><image:image><image:loc>/wp-content/uploads/a.jpg</image:loc></image:image></url>
    <url><loc>/b</loc><locale>ja</locale></url></urlset>`;
  assert.deepEqual(parseSitemap(xml)?.locs, ["/a", "/b"]);
});

test("閉じないコメントや loc は線形の時間で失敗にする", () => {
  const t0 = performance.now();
  assert.equal(parseSitemap("<!--".repeat(500_000)), null);
  assert.equal(parseSitemap("<urlset>" + "<loc>".repeat(500_000)), null);
  assert.ok(performance.now() - t0 < 2000);
});

test("定義済みでない実体は、Object のプロトタイプの名前でも展開しない", () => {
  assert.deepEqual(parseSitemap(urlset("/a&constructor;", "/b&__proto__;"))?.locs, ["/a&constructor;", "/b&__proto__;"]);
});

test("userinfo の付いた URL は捨てる", () => {
  assert.equal(normalizeUrl("https://u:p@www.example.co.jp/a", BASE), null);
});

test("sitemap と include を併用していても、サイトマップから同じ origin の URL が取れなければ失敗にする", async () => {
  await failsWith({ sitemap: "/s.xml", include: ["/"] }, { [BASE + "s.xml"]: new Response(urlset("https://example.co.jp/a", "http://www.example.co.jp/b")) }, { kind: "empty" });
});

test("include の重複は直列化した後で 1 つにする", async () => {
  const r = await collectUrls(site({ include: ["/会社/", "/%e4%bc%9a%e7%a4%be/#x"] }), new Set(), fakeFetch({}).fetcher);
  assert.ok(Result.isSuccess(r));
  assert.deepEqual(r.value.selected, [BASE + "%E4%BC%9A%E7%A4%BE/"]);
});

test("サイトマップが無ければ include だけを撮る", async () => {
  const r = await collectUrls(site({ include: ["/b", "/a", "https://other.example/x"] }), new Set(), fakeFetch({}).fetcher);
  assert.ok(Result.isSuccess(r));
  assert.deepEqual(r.value.selected, [BASE + "b", BASE + "a"]);
  assert.equal(r.value.offOriginCount, 1);
});

test("サイトマップの失敗の文は、種類ごとに決まり、転送先があれば添える", () => {
  const url = BASE + "s.xml";
  const texts = [
    [{ kind: "http_status", url, status: 503 }, "サーバーがエラーを返しました（503）"],
    [{ kind: "http_status", url, status: 301, location: BASE + "x.xml" }, `サーバーがエラーを返しました（301 → ${BASE}x.xml）`],
    [{ kind: "network", url }, "つながりませんでした"],
    [{ kind: "too_large", url }, "一覧が大きすぎます"],
    [{ kind: "not_sitemap", url }, "ページの一覧の形式ではありません"],
    [{ kind: "empty", url }, "このサイトのページが 1 件も載っていません"],
    [{ kind: "too_many_sitemaps", url }, "一覧のファイルが多すぎます"],
    [{ kind: "too_many_urls", url }, "ページが多すぎます（5,000 件超）"],
  ] as const satisfies readonly (readonly [SitemapFailure, string])[];
  for (const [failure, text] of texts) assert.equal(sitemapFailureText(failure), text);
});
