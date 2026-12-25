import assert from "node:assert/strict";
import { test } from "node:test";
import { Result } from "@praha/byethrow";
import { testSite, type TestSiteInput } from "./site.ts";
import { sitemapErrorOf, collectUrls, fetchVersion, rejectsBasicAuth, isExcluded, normalizeUrl, orderUrls, parseSitemap, sitemapFailureText, V1_COLLECT, withBasicAuth, type Fetcher, type SitemapFailure } from "../src/urls.ts";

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

test("auto は、/sitemap.xml に一覧が無ければ（404・410・一覧でない中身）、/sitemap_index.xml、/wp-sitemap.xml の順に探す", async () => {
  const wp = { [BASE + "wp-sitemap.xml"]: new Response(urlset("/wp")) };
  for (const absent of [undefined, new Response("gone", { status: 410 }), new Response("<html>top</html>")]) {
    const { fetcher, requested } = fakeFetch({ ...wp, ...(absent === undefined ? {} : { [BASE + "sitemap.xml"]: absent }) });
    assert.deepEqual(Result.unwrap(await collectUrls(site({ sitemap: "auto" }), new Set(), fetcher)).all, [BASE + "wp"]);
    assert.deepEqual(requested, [BASE + "sitemap.xml", BASE + "sitemap_index.xml", BASE + "wp-sitemap.xml"]);
  }
  const { fetcher } = fakeFetch({ ...wp, [BASE + "sitemap_index.xml"]: new Response(index(BASE + "post.xml")), [BASE + "post.xml"]: new Response(urlset("/post")) });
  assert.deepEqual(Result.unwrap(await collectUrls(site({ sitemap: "auto" }), new Set(), fetcher)).all, [BASE + "post"]);
});

const movedTo = (location: string, status = 301) => new Response(null, { status, headers: { location } });

test("auto は、同じ origin への転送を 3 回まで追う", async () => {
  const chain = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [BASE + (i === 0 ? "sitemap.xml" : `m${i}.xml`), movedTo(i === n - 1 ? "/last.xml?a=1" : `/m${i + 1}.xml`, 302)]));
  const last = { [BASE + "last.xml?a=1"]: new Response(urlset("/a")) };
  for (const mode of [undefined, V1_COLLECT]) {
    const { fetcher, requested } = fakeFetch({ ...chain(3), ...last });
    assert.deepEqual(Result.unwrap(await collectUrls(site({ sitemap: "auto" }), new Set(), fetcher, ...(mode === undefined ? [] : [mode]))).all, [BASE + "a"]);
    assert.equal(requested.length, 4);
  }
  await failsWith({ sitemap: "auto" }, { ...chain(4), ...last }, { kind: "http_status", status: 302, url: BASE + "m3.xml" });
});

test("auto は、転送の輪で止まり、次の候補を見る", async () => {
  const { fetcher } = fakeFetch({ [BASE + "sitemap.xml"]: movedTo("/sitemap.xml"), [BASE + "wp-sitemap.xml"]: new Response(urlset("/wp")) });
  assert.deepEqual(Result.unwrap(await collectUrls(site({ sitemap: "auto" }), new Set(), fetcher)).all, [BASE + "wp"]);
});

test("auto は、別の origin への転送を追わずに次の候補を見て、どこにも無ければその転送を失敗の理由にする", async () => {
  const away = movedTo("https://example.co.jp/sitemap.xml");
  const { fetcher, requested } = fakeFetch({ [BASE + "sitemap.xml"]: away, [BASE + "wp-sitemap.xml"]: new Response(urlset("/wp")) });
  assert.deepEqual(Result.unwrap(await collectUrls(site({ sitemap: "auto" }), new Set(), fetcher)).all, [BASE + "wp"]);
  assert.ok(requested.every((u) => u.startsWith(BASE)));
  await failsWith({ sitemap: "auto" }, { [BASE + "wp-sitemap.xml"]: away }, { kind: "http_status", status: 301, url: BASE + "wp-sitemap.xml", location: "https://example.co.jp/sitemap.xml" });
});

test("auto は、転送先が一時的に失敗したら、別の一覧に切り替えない", async () => {
  await failsWith({ sitemap: "auto" }, { [BASE + "sitemap.xml"]: movedTo("/s.xml"), [BASE + "s.xml"]: new Response("err", { status: 503 }), [BASE + "wp-sitemap.xml"]: new Response(urlset("/wp")) }, { kind: "http_status", status: 503, url: BASE + "s.xml" });
});

test("取得の失敗のうち、別の origin への転送と 401 だけを見分ける", () => {
  const base = "https://www.example.com";
  const status = (code: number, location?: string) => sitemapErrorOf({ kind: "http_status", url: `${base}/sitemap.xml`, status: code, ...(location === undefined ? {} : { location }) }, base);
  assert.deepEqual([status(301, "https://example.com/sitemap.xml"), status(401), status(301, `${base}/other.xml`), status(302, "(読めない転送先)"), status(404)], ["moved_origin", "auth_required", "fetch_failed", "fetch_failed", "fetch_failed"]);
  assert.equal(sitemapErrorOf({ kind: "network", url: base }, base), "fetch_failed");
});

test("sitemap を書いたサイトでは、同じ origin への転送も追わずに失敗にする", async () => {
  await failsWith({ sitemap: "/s.xml" }, { [BASE + "s.xml"]: movedTo("/t.xml"), [BASE + "t.xml"]: new Response(urlset("/a")) }, { kind: "http_status", status: 301, url: BASE + "s.xml" });
});

test("auto は、転送先の /wp-sitemap.xml が壊れていれば、その失敗を残す", async () => {
  const moved = { [BASE + "sitemap.xml"]: new Response(null, { status: 301, headers: { location: "/wp-sitemap.xml" } }) };
  await failsWith({ sitemap: "auto" }, { ...moved, [BASE + "wp-sitemap.xml"]: new Response("<html>保守中</html>") }, { kind: "not_sitemap", url: BASE + "wp-sitemap.xml" });
});

test("auto は、v1 の撮影で、一覧の中に読めない子サイトマップの URL があっても、別の一覧に切り替えない", async () => {
  const { fetcher, requested } = fakeFetch({ [BASE + "sitemap.xml"]: new Response(index("mailto:x")), [BASE + "wp-sitemap.xml"]: new Response(urlset("/wp")) });
  const r = await collectUrls(site({ sitemap: "auto" }), new Set(), fetcher, V1_COLLECT);
  assert.ok(Result.isFailure(r));
  assert.deepEqual(r.error, { kind: "not_sitemap", url: BASE + "sitemap.xml", badChild: true });
  assert.deepEqual(requested, [BASE + "sitemap.xml"]);
});

test("auto は、/sitemap.xml が空か、途中で切れた一覧なら、別の一覧に切り替えない", async () => {
  const wp = { [BASE + "wp-sitemap.xml"]: new Response(urlset("/wp")) };
  for (const body of ["", " \n", `<?xml version="1.0"?><urlset><url><loc>${BASE}a</loc></url><url><loc>https://e.te`, "<sm:sitemapindex><sm:sitemap><sm:loc>/c", '<?xml version="1.0"?>\n', '<?xml version="1.0"?>\n<urls', "<urls", "<?xm"]) {
    await failsWith({ sitemap: "auto" }, { ...wp, [BASE + "sitemap.xml"]: new Response(body) }, { kind: "not_sitemap", url: BASE + "sitemap.xml" });
  }
});

test("auto は、/sitemap.xml が最後まで届いた別の XML（XHTML の 404・RSS・エラー）なら、/wp-sitemap.xml を使う", async () => {
  for (const root of ['<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"></html>', '<rss version="2.0"><channel/></rss>', "<error/>"]) {
    const { fetcher } = fakeFetch({ [BASE + "sitemap.xml"]: new Response(`<?xml version="1.0"?>${root}`), [BASE + "wp-sitemap.xml"]: new Response(urlset("/wp")) });
    assert.deepEqual(Result.unwrap(await collectUrls(site({ sitemap: "auto" }), new Set(), fetcher)).all, [BASE + "wp"], root);
  }
});

test("auto は、/sitemap.xml が取れれば /wp-sitemap.xml を見ない", async () => {
  const { fetcher, requested } = fakeFetch({ [BASE + "sitemap.xml"]: new Response(urlset("/a")), [BASE + "wp-sitemap.xml"]: new Response(urlset("/wp")) });
  assert.deepEqual(Result.unwrap(await collectUrls(site({ sitemap: "auto" }), new Set(), fetcher)).all, [BASE + "a"]);
  assert.deepEqual(requested, [BASE + "sitemap.xml"]);
});

test("auto は、一時的な失敗や子サイトマップの失敗では別の一覧に切り替えず、どちらにも無ければ失敗にする", async () => {
  const wp = { [BASE + "wp-sitemap.xml"]: new Response(urlset("/wp")) };
  await failsWith({ sitemap: "auto" }, { ...wp, [BASE + "sitemap.xml"]: new Response("err", { status: 503 }) }, { kind: "http_status", status: 503 });
  await failsWith({ sitemap: "auto" }, { ...wp, [BASE + "sitemap.xml"]: new Error("ECONNRESET") }, { kind: "network" });
  await failsWith({ sitemap: "auto" }, { ...wp, [BASE + "sitemap.xml"]: new Response(index(BASE + "child.xml")) }, { kind: "http_status", status: 404, url: BASE + "child.xml" });
  // どちらにも無いときに 1 つ目の失敗を残すのは、壊れた /sitemap.xml を、無い /wp-sitemap.xml の 404 で隠さないため
  await failsWith({ sitemap: "auto" }, { [BASE + "sitemap.xml"]: new Response("<html>top</html>") }, { kind: "not_sitemap", url: BASE + "sitemap.xml" });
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
    [{ kind: "too_many_urls", url, count: 5_001 }, "ページが多すぎます（5,000 件超）"],
  ] as const satisfies readonly (readonly [SitemapFailure, string])[];
  for (const [failure, text] of texts) assert.equal(sitemapFailureText(failure), text);
});

const v1 = (pages: TestSiteInput["pages"], table: Record<string, Response | (() => Response) | Error>, baselines = new Set<string>()) =>
  collectUrls(site(pages), baselines, fakeFetch(table).fetcher, V1_COLLECT);

test("v1 の収集は、非予約文字の %xx を戻し、ほかの %xx を大文字にし、空のクエリとフラグメントを落とす", async () => {
  const r = await v1({ sitemap: "/s.xml" }, { [BASE + "s.xml"]: new Response(urlset("/a%7Eb?", "/%e4%bc%9a#top", "/q?x=%2f")) });
  assert.ok(Result.isSuccess(r));
  assert.deepEqual(r.value.all.sort(), [BASE + "%E4%BC%9A", BASE + "a~b", BASE + "q?x=%2F"]);
});

test("v1 の収集は、壊れた % と UTF-8 で 2,048 バイトを超える URL を、数えずに除く", async () => {
  const long = "/" + "a".repeat(2_048 - BASE.length);
  const r = await v1({ sitemap: "/s.xml" }, { [BASE + "s.xml"]: new Response(urlset("/ok", "/%4%31", long, long + "b")) });
  assert.ok(Result.isSuccess(r));
  assert.deepEqual(r.value.all.sort(), [BASE + "a".repeat(2_048 - BASE.length), BASE + "ok"]);
  assert.equal(r.value.offOriginCount, 0);
});

test("v1 の収集は、%xx に符号化すると 2,048 バイトを超える非 ASCII の URL も、数えずに除く", async () => {
  const r = await v1({ sitemap: "/s.xml" }, { [BASE + "s.xml"]: new Response(urlset("/ok", "/" + "あ".repeat(300))) });
  assert.ok(Result.isSuccess(r));
  assert.deepEqual(r.value.all, [BASE + "ok"]);
});

test("v1 の収集は、子サイトマップとページの相対の <loc> を、サイトマップの URL ではなく baseUrl を基準に解決する", async () => {
  const r = await v1({ sitemap: "/maps/index.xml" }, {
    [BASE + "maps/index.xml"]: new Response(index("child-a.xml", "/maps/child-b.xml")),
    [BASE + "child-a.xml"]: new Response(urlset("a")),
    [BASE + "maps/child-b.xml"]: new Response(urlset("b")),
  });
  assert.ok(Result.isSuccess(r));
  assert.deepEqual(r.value.all.sort(), [BASE + "a", BASE + "b"]);
});

test("v1 の収集は、読めない子サイトマップを読み飛ばさずにサイトマップの失敗にする。% の壊れた子サイトマップは取得する", async () => {
  const bad = await v1({ sitemap: "/i.xml" }, { [BASE + "i.xml"]: new Response(index("/ok.xml", "http://[bad")), [BASE + "ok.xml"]: new Response(urlset("/a")) });
  assert.ok(Result.isFailure(bad));
  assert.deepEqual(bad.error, { kind: "not_sitemap", url: BASE + "i.xml", badChild: true }, "読めない子サイトマップが載っていたサイトマップを返す");
  const percent = await v1({ sitemap: "/i.xml" }, { [BASE + "i.xml"]: new Response(index("/s-%zz.xml")), [BASE + "s-%zz.xml"]: new Response(urlset("/a")) });
  assert.ok(Result.isSuccess(percent));
  assert.deepEqual(percent.value.all, [BASE + "a"]);
});

test("v1 の収集は、基準画像がある URL をパスとクエリで突き合わせ、origin の書き換えの後も先に取る", async () => {
  const r = await v1({ sitemap: "/s.xml", maxPages: 1 }, { [BASE + "s.xml"]: new Response(urlset("/a", "/b", "/%7ec")) }, new Set(["http://old.example.co.jp/%7Ec"]));
  assert.ok(Result.isSuccess(r));
  assert.deepEqual(r.value.selected, [BASE + "~c"]);
});

test("v1 の収集は、5,000 件の上限を exclude で絞った後に数え、超えたら絞った後の件数を返す", async () => {
  const locs = [...Array.from({ length: 5_000 }, (_, i) => `/p${i}`), ...Array.from({ length: 10 }, (_, i) => `/tag/${i}`)];
  const table = { [BASE + "s.xml"]: new Response(urlset(...locs)) };
  const narrowed = await v1({ sitemap: "/s.xml", exclude: ["/tag/*"], maxPages: 100 }, table);
  assert.ok(Result.isSuccess(narrowed), "exclude で 5,000 件に絞れば通る");
  assert.equal(narrowed.value.all.length, 5_000);
  assert.equal(narrowed.value.skippedCount, 4_900);
  const overInSitemap = await v1({ sitemap: "/s.xml", exclude: ["/tag/*"] }, { [BASE + "s.xml"]: new Response(urlset(...locs, "/p0", "/p5000")) });
  assert.ok(Result.isFailure(overInSitemap));
  assert.partialDeepStrictEqual(overInSitemap.error, { kind: "too_many_urls", count: 5_001 }, "サイトマップを読む途中の打ち切りも、絞った後に数える");
  const wide = await v1({ sitemap: "/s.xml" }, table);
  assert.ok(Result.isFailure(wide));
  assert.partialDeepStrictEqual(wide.error, { kind: "too_many_urls", count: 5_010 });
});

test("v1 の収集の打ち切りの件数は、exclude・別の origin・重複を除いた後で、include も数える", async () => {
  const locs = [...Array.from({ length: 5_000 }, (_, i) => `/p${i}`), ...Array.from({ length: 10 }, (_, i) => `/tag/${i}`), ...Array.from({ length: 10 }, (_, i) => `https://other.example/x${i}`), "/p0"];
  const table = { [BASE + "s.xml"]: new Response(urlset(...locs)) };
  const r = await v1({ sitemap: "/s.xml", exclude: ["/tag/*"], include: ["/extra", "/tag/z"] }, table);
  assert.ok(Result.isFailure(r));
  assert.partialDeepStrictEqual(r.error, { kind: "too_many_urls", count: 5_001 });
});

test("v1 の収集でも、exclude ですべて除いた後ではなく、サイトマップに同じ origin の URL が無いときだけ empty にする", async () => {
  const r = await v1({ sitemap: "/s.xml", include: ["/top"], exclude: ["/p/*"] }, { [BASE + "s.xml"]: new Response(urlset("/p/1", "/p/2")) });
  assert.ok(Result.isSuccess(r));
  assert.deepEqual(r.value.all, [BASE + "top"]);
});

const CREDS = { username: "shooter", password: "pw:secret" };
const BASIC = `Basic ${Buffer.from("shooter:pw:secret").toString("base64")}`;

/**
 * 要求ごとに Authorization ヘッダーを記録する偽の fetch（表に無い URL は 404）。応答は要求ごとに作る。clone した本文は tee されるので、
 * 読み手が途中でやめたときの取り消しが、もう一方の読み手を待って終わらないため
 */
function authRecorder(table: Record<string, () => Response | Error>) {
  const seen: { url: string; authorization: string | null; redirect: RequestRedirect | undefined }[] = [];
  const fetcher: Fetcher = async (url, init) => {
    seen.push({ url, authorization: new Headers(init.headers).get("authorization"), redirect: init.redirect });
    const r = table[url]?.();
    if (r instanceof Error) throw r;
    return r ?? new Response("not found", { status: 404 });
  };
  return { fetcher, seen };
}

test("サイトマップの取得で、Basic 認証の値は baseUrl と同じ origin の要求にだけ付き、別の origin への 3xx は追わずに失敗にする", async () => {
  const other = "https://evil.example.com/s.xml";
  const { fetcher, seen } = authRecorder({
    [BASE + "i.xml"]: () => new Response(index("/a.xml", "/moved.xml")),
    [BASE + "a.xml"]: () => new Response(urlset("/p1")),
    [BASE + "moved.xml"]: () => new Response(null, { status: 302, headers: { location: other } }),
    [other]: () => new Response(urlset("/p2")),
  });
  const r = await collectUrls(site({ sitemap: "/i.xml" }), new Set(), withBasicAuth(fetcher, new URL(BASE).origin, CREDS), V1_COLLECT);
  assert.ok(Result.isFailure(r) && r.error.kind === "http_status" && r.error.status === 302);
  assert.deepEqual(seen.map((s) => [s.url, s.authorization, s.redirect]), [
    [BASE + "i.xml", BASIC, "manual"], [BASE + "a.xml", BASIC, "manual"], [BASE + "moved.xml", BASIC, "manual"],
  ]);
});

test("withBasicAuth は、別の origin の要求には Authorization を付けず、元のヘッダーを残す", async () => {
  const { fetcher, seen } = authRecorder({});
  const authed = withBasicAuth(fetcher, new URL(BASE).origin, CREDS);
  await authed("https://evil.example.com/x", { headers: { "user-agent": "vg" } });
  await authed("http://www.example.co.jp/x", { headers: { "user-agent": "vg" } });
  await authed(BASE + "x", { headers: { "user-agent": "vg" } });
  assert.deepEqual(seen.map((s) => s.authorization), [null, null, BASIC], "スキームの違う同じホストにも送らない");
});

test("fetchVersion は、2xx の本文をそのまま返し、Basic 認証は同じ origin にだけ付けて、リダイレクトを追わない", async () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const { fetcher, seen } = authRecorder({ [BASE + "version.txt"]: () => new Response(` ${sha}\n`) });
  const got = await fetchVersion(BASE + "version.txt", fetcher, { origin: new URL(BASE).origin, credentials: CREDS });
  assert.deepEqual(got, Result.succeed(` ${sha}\n`));
  await fetchVersion("https://evil.example.com/version.txt", fetcher, { origin: new URL(BASE).origin, credentials: CREDS });
  assert.deepEqual(seen.map((s) => [s.url, s.authorization, s.redirect]), [
    [BASE + "version.txt", BASIC, "manual"], ["https://evil.example.com/version.txt", null, "manual"],
  ]);
});

test("withBasicAuth は、書き方の違う origin でも同じ origin として扱い、値を付けた要求はリダイレクトを追わせない", async () => {
  const { fetcher, seen } = authRecorder({});
  await withBasicAuth(fetcher, "https://www.example.co.jp:443/", CREDS)(BASE + "x", { redirect: "follow" });
  assert.deepEqual(seen.map((s) => [s.authorization, s.redirect]), [[BASIC, "manual"]]);
});

test("fetchVersion は、本文の無い 2xx に空の文字列を返し、本文を読む途中の失敗は network にする", async () => {
  const empty = authRecorder({ [BASE + "v"]: () => new Response(null, { status: 204 }) });
  assert.deepEqual(await fetchVersion(BASE + "v", empty.fetcher), Result.succeed(""));
  const broken = authRecorder({ [BASE + "v"]: () => new Response(new ReadableStream({ pull: (c) => c.error(new Error("reset")) })) });
  assert.deepEqual(await fetchVersion(BASE + "v", broken.fetcher), Result.fail({ kind: "network" }));
});

test("fetchVersion は、3xx・4xx・5xx・通信の失敗・4KiB を超える本文を失敗にし、本文を切って返さない", async () => {
  const cases: [string, () => Response | Error, unknown][] = [
    ["302", () => new Response(null, { status: 302, headers: { location: "https://evil.example.com/v" } }), { kind: "http_status", status: 302 }],
    ["401", () => new Response("unauthorized", { status: 401 }), { kind: "http_status", status: 401 }],
    ["503", () => new Response("busy", { status: 503 }), { kind: "http_status", status: 503 }],
    ["通信の失敗", () => new Error("ECONNRESET"), { kind: "network" }],
    ["4KiB 超", () => new Response("a".repeat(4 * 1024 + 1)), { kind: "too_large" }],
  ];
  for (const [what, res, error] of cases) {
    const { fetcher, seen } = authRecorder({ [BASE + "v"]: res });
    assert.deepEqual(await fetchVersion(BASE + "v", fetcher), Result.fail(error), what);
    assert.deepEqual(seen.map((s) => s.url), [BASE + "v"], `${what}: 転送先を取りに行かない`);
  }
  const { fetcher } = authRecorder({ [BASE + "v"]: () => new Response("a".repeat(4 * 1024)) });
  assert.ok(Result.isSuccess(await fetchVersion(BASE + "v", fetcher)), "4KiB ちょうどは読む");
});

test("rejectsBasicAuth は、Basic の challenge（大文字小文字を区別せず、複数の challenge の中を含む）の付いた 401 だけを拒否とみなし、リダイレクトを追わない", async () => {
  const cases: [string, () => Response | Error, boolean][] = [
    ["Basic の 401", () => new Response(null, { status: 401, headers: { "www-authenticate": 'Basic realm="stg"' } }), true],
    ["小文字の basic", () => new Response(null, { status: 401, headers: { "www-authenticate": 'basic realm="stg"' } }), true],
    ["複数の challenge の 2 つ目", () => new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer realm="api", Basic realm="stg"' } }), true],
    ["アプリ自身の 401（Basic 以外）", () => new Response("login", { status: 401, headers: { "www-authenticate": 'FormBased realm="app"' } }), false],
    ["challenge の無い 401", () => new Response(null, { status: 401 }), false],
    ["名前に basic を含む別のスキーム", () => new Response(null, { status: 401, headers: { "www-authenticate": 'BasicPlus realm="x"' } }), false],
    ["引用符の中のカンマと basic", () => new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer realm="a, basic b"' } }), false],
    ["302", () => new Response(null, { status: 302, headers: { location: "https://evil.example.com/" } }), false],
    ["通信の失敗", () => new Error("ECONNRESET"), false],
  ];
  for (const [what, res, expected] of cases) {
    const { fetcher, seen } = authRecorder({ [BASE]: res });
    assert.equal(await rejectsBasicAuth(BASE, fetcher), expected, what);
    assert.deepEqual(seen.map((s) => s.redirect), ["manual"], what);
  }
});
