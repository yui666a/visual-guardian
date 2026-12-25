import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { launch, newContext, type RequestLogEntry } from "../src/browser.ts";
import type { Viewport } from "@vg/shared/config";
import { decodePng, type Image } from "@vg/shared/diff";
import { healthIssues, matchesVersion, shootAll, shootPage, versionHeaderName, versionHeaders, type Shot, type ShootOptions, type VersionCheck } from "../src/shoot.ts";
import { slow, startFixture } from "./fixture/server.ts";
import { testSite, type TestSiteInput } from "./site.ts";

let fx: Awaited<ReturnType<typeof startFixture>>;
let browser: Browser;
before(async () => { fx = await startFixture(); browser = await launch(); });
// before で起動に失敗しても、サーバーを閉じてテストのプロセスを終わらせる
after(async () => { await browser?.close(); await fx?.close(); });

const site = (extra: Partial<TestSiteInput> = {}) => testSite({ id: "t", name: "t", kind: "app", baseUrl: fx.baseUrl, pages: { include: ["/"] }, ...extra });

async function shoot(path: string, opts: { viewport?: Viewport; extra?: Partial<TestSiteInput>; baseline?: Image; options?: ShootOptions } = {}): Promise<Shot> {
  const s = site(opts.extra);
  const { context, log } = await newContext(browser, s, opts.viewport ?? "desktop");
  try {
    return await shootPage(context, log, s, opts.viewport ?? "desktop", new URL(path, fx.baseUrl).href, opts.baseline, opts.options);
  } finally {
    await context.close();
  }
}
const imageOf = (s: Shot) => {
  assert.ok("image" in s, `画像が無い: ${s.kind}`);
  return s.image;
};
const reasonOf = (s: Shot) => s.kind === "unconfirmed" ? s.reason : undefined;
const size = (s: Shot) => { const i = decodePng(imageOf(s)); return [i.width, i.height]; };

/** path を撮り、コンテキストを閉じて少し待ってから、その間にサーバーに届いた GET・HEAD 以外の要求を返す。 */
async function writesDuring(path: string): Promise<{ writes: typeof fx.hits; hits: typeof fx.hits; shot: Shot }> {
  const from = fx.hits.length;
  const shot = await shoot(path);
  await new Promise((r) => setTimeout(r, 1000));
  const hits = fx.hits.slice(from);
  return { writes: hits.filter((h) => h.method !== "GET" && h.method !== "HEAD"), hits, shot };
}

test("書き込みの通信（fetch・XHR・sendBeacon・Worker・SharedWorker・フォーム送信・WebSocket・Service Worker）がサーバーに 1 件も届かない", async () => {
  const { writes, hits, shot: s } = await writesDuring("/write.html");
  assert.deepEqual(writes, []);
  assert.ok(!hits.some((h) => ["/sw.js", "/worker.js", "/shared-worker.js"].includes(h.path)), "Service Worker と Worker のスクリプトも取得しない");
  const kinds = new Set(s.blocked.items.map((b) => `${b.method} ${new URL(b.url).pathname}`));
  // sendBeacon は初期化スクリプトで捨てるので、記録には出ない
  for (const k of ["POST /fetch-post", "PUT /fetch-put", "DELETE /xhr-delete", "POST /form", "WEBSOCKET /ws"]) assert.ok(kinds.has(k), k);
  // 読み込みの後にフォームを送るページは、送信の遷移で測定が中断されて error になる（書き込みは届かない）
});

test("ページを離れるときの beacon と keepalive の fetch も、閉じた後に届かない", async () => {
  assert.deepEqual((await writesDuring("/leave.html")).writes, []);
});

test("JS で作った iframe から SharedWorker を作っても届かない", async () => {
  const { writes, hits } = await writesDuring("/iframe-shared.html");
  assert.deepEqual(writes, []);
  assert.ok(!hits.some((h) => h.path === "/shared-worker.js"));
});

test("CSP 違反の報告（report-uri・report-to）は送らない", async () => {
  assert.deepEqual((await writesDuring("/report.html")).writes, []);
});

test("隠れた lazy 画像があっても、待ちの期限で撮り終える", async () => {
  const t0 = Date.now();
  const s = await shoot("/lazy-hidden.html");
  assert.equal(s.kind, "ok");
  assert.ok(Date.now() - t0 < 60_000);
});

test("JS で遅れて差し替わる画像（data-src）も、読み込まれてから撮る", async () => {
  const s = await shoot("/lazy-js.html");
  assert.equal(s.kind, "ok");
  assert.equal(s.shots, 2, "1 枚目から読み込まれている");
  const img = decodePng(imageOf(s));
  let red = 0;
  for (let i = 0; i < img.data.length; i += 4) if (img.data[i] > 200 && img.data[i + 1] < 50 && img.data[i + 2] < 50) red++;
  assert.ok(red > 30_000, `赤い画素 ${red}`);
});

const imageWait = { options: { imagesMs: 500 } };
const redPixels = (s: Shot) => {
  const { data } = decodePng(imageOf(s));
  let red = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i] > 200 && data[i + 1] < 50 && data[i + 2] < 50) red++;
  return red;
};

for (const [name, path, src] of [["届かない", "/image-hang.html", "/hang.svg?a=1#x"], ["転送先が届かない", "/image-hang-redirect.html", "/to-hang.svg"], ["srcset で選ばれた画像が届かない", "/image-hang-srcset.html", "/hang.svg"]] as const) {
  test(`見えている画像が${name}ページは、空白のまま撮らずに時間切れにし、画像の URL を「注意あり」に残す`, async () => {
    const s = await shoot(path, imageWait);
    assert.deepEqual([s.kind, reasonOf(s), s.timedOut, "image" in s], ["unconfirmed", "error", true, false]);
    const url = new URL(src, fx.baseUrl);
    url.hash = "";
    assert.deepEqual(healthIssues(s.net!, site()).map((i) => [i.cause, i.url]), [["request_failed", url.href]]);
  });
}

test("1 回目に届かなかった画像が開き直して届けば、画像の写った 1 枚を結果にする", async () => {
  const s = await shoot("/image-hang-once.html", imageWait);
  assert.equal(s.kind, "ok");
  assert.equal(s.shots, 2, "空白の 1 枚を数えない");
  assert.ok(redPixels(s) > 30_000);
  assert.equal(s.failedResources.total, 0);
});

test("404 の画像、枠の中の遠くにあって読み込みの始まらない画像、ignore した画像では、時間切れにしない", async () => {
  assert.equal((await shoot("/image-missing.html", imageWait)).kind, "ok");
  assert.equal((await shoot("/image-far-in-box.html", imageWait)).kind, "ok");
  for (const mode of ["mask", "remove"] as const) {
    assert.equal((await shoot("/image-hang.html", { ...imageWait, extra: { ignore: [{ selector: "img", mode }] } })).kind, "ok", mode);
  }
});

test("block.paths は iframe の文書にも当て、撮るページの本文の文書には当てない", async () => {
  const from = fx.hits.length;
  const s = await shoot("/tracker-frame.html", { extra: { block: { paths: ["/blocked-frame/"] } } });
  assert.ok(!fx.hits.slice(from).some((h) => h.path === "/blocked-frame/x"));
  assert.ok(s.blocked.items.some((b) => b.kind === "tracker"));
  assert.equal((await shoot("/collect/")).kind, "ok", "/collect は解析タグのパスの一覧にあるが、本文の文書なので撮る");
});

test("fetch を包むスクリプトは例外を投げずに動き、包んだ後の keepalive の書き込みも届かない", async () => {
  const { writes, shot } = await writesDuring("/fetch-wrap.html");
  assert.deepEqual(writes, []);
  assert.deepEqual(shot.consoleErrors.items, []);
});

test("Request.prototype や Function.prototype.call を差し替えても、keepalive の書き込みは届かない", async () => {
  assert.deepEqual((await writesDuring("/fetch-trick.html")).writes, []);
});

test("window.open で開かれたページも、撮り終えたら閉じる", async () => {
  const s = site();
  const { context, log } = await newContext(browser, s, "desktop");
  const shot = await shootPage(context, log, s, "desktop", new URL("/popup.html", fx.baseUrl).href);
  const left = context.pages().length;
  await context.close();
  assert.equal(shot.kind, "ok");
  assert.equal(left, 0);
});

test("撮れたページにも HTTP ステータスを記録する", async () => {
  assert.equal((await shoot("/")).httpStatus, 200);
});

test("解析タグは取得せず、止めた記録に tracker として残す", async () => {
  const from = fx.hits.length;
  const s = await shoot("/tracker.html");
  assert.ok(!fx.hits.slice(from).some((h) => h.path === "/gtag/js"));
  assert.ok(s.blocked.items.some((b) => b.kind === "tracker"));
});

test("User-Agent に visual-guardian を含め、スマホ幅はスマホの UA で撮る", async () => {
  const s = site();
  const { context } = await newContext(browser, s, "mobile");
  const p = await context.newPage();
  const ua = await p.evaluate(() => navigator.userAgent);
  await context.close();
  assert.match(ua, /Mobile.*visual-guardian$/);
});

test("時計を 2026-01-01 12:00 JST に固定するので、時刻を出すページも安定し、fixedClock: false なら固定しない", async () => {
  const fixed = await shoot("/clock.html");
  assert.equal(fixed.kind, "ok");
  assert.equal(fixed.shots, 2);
  const read = async (fixedClock: boolean) => {
    const s = site({ fixedClock });
    const { context } = await newContext(browser, s, "desktop");
    const p = await context.newPage();
    if (fixedClock) await p.clock.setSystemTime("2026-01-01T12:00:00+09:00");
    await p.goto(new URL("/clock.html", fx.baseUrl).href);
    const t = await p.textContent("#t");
    await context.close();
    return t;
  };
  assert.equal(await read(true), "2026-01-01T03:00");
  assert.notEqual(await read(false), "2026-01-01T03:00");
});

test("高さ 27,000px のページを上限ちょうどで撮り、16,384px より下も正しく写る", async () => {
  const s = await shoot("/tall.html");
  assert.equal(s.kind, "ok");
  const img = decodePng(imageOf(s));
  assert.deepEqual([img.width, img.height], [1440, 27000]);
  const px = (y: number) => [...img.data.subarray((y * 1440 + 700) * 4, (y * 1440 + 700) * 4 + 3)];
  assert.deepEqual(px(19_000), [255, 255, 255]);
  assert.deepEqual(px(26_000), [0, 0, 255], "20,000px より下は青");
});

test("画面より短いページは画面の高さで写る", async () => {
  assert.deepEqual(size(await shoot("/short.html")), [1440, 900]);
  assert.deepEqual(size(await shoot("/short.html", { viewport: "mobile" })), [390, 844]);
});

test("maxHeightPx ちょうどは撮れ、1px 超えると too_tall", async () => {
  const extra = { threshold: { maxHeightPx: { desktop: 3000 } } } as const satisfies Partial<TestSiteInput>;
  const ok = await shoot("/height-3000.html", { extra });
  assert.equal(ok.kind, "ok");
  assert.deepEqual(size(ok), [1440, 3000]);
  const tall = await shoot("/height-3001.html", { extra });
  assert.equal(reasonOf(tall), "too_tall");
  assert.deepEqual(size(tall), [1440, 3000], "上限で切った画像は残す");
});

test("幅が画面幅の 4 倍を超えると too_large で、幅の上限で切る", async () => {
  const s = await shoot("/wide.html");
  assert.equal(reasonOf(s), "too_large");
  assert.equal(size(s)[0], 1440 * 4);
});

test("毎回変わるページは 4 枚撮って unstable にし、最後の 1 枚と差分画像を残す", async () => {
  const s = await shoot("/unstable.html");
  assert.equal(reasonOf(s), "unstable");
  assert.equal(s.shots, 4);
  assert.ok("unstableDiff" in s && s.image.length > 0 && s.unstableDiff.length > 0);
});

test("基準画像と同じに写ったら、開き直さずに 1 枚で終える", async () => {
  const baseline = decodePng(imageOf(await shoot("/")));
  const s = await shoot("/", { baseline });
  assert.equal(s.kind, "ok");
  assert.equal(s.shots, 1);
});

test("基準画像と違って写ったら、開き直して揺れていないかを確かめる", async () => {
  const baseline = decodePng(imageOf(await shoot("/wide.html")));
  const s = await shoot("/", { baseline });
  assert.equal(s.kind, "ok");
  assert.equal(s.shots, 2);
});

test("ignore の mask と remove で、毎回変わる部分を消して安定させる", async () => {
  const s = await shoot("/ignore.html", { extra: { ignore: [{ selector: ".rand" }, { selector: ".news", mode: "remove" }] } });
  assert.equal(s.kind, "ok");
  assert.equal(s.shots, 2);
});

test("別の origin へ移ったページは撮らずに off_origin", async () => {
  const s = await shoot("/redirect-away");
  assert.equal(reasonOf(s), "off_origin");
  assert.ok(!("image" in s));
});

const within = <T>(work: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what}が ${ms}ms で終わらない`)), ms).unref())]);

/** 遷移の確定で evaluate が落ちた直後に閉じる。時機をつくれなかった（evaluate が移った先の文書で動き始めた）ときは false を返す。 */
async function closeWhileNavigating(path: string, afterClose: (entries: RequestLogEntry[]) => Promise<void> = async () => {}): Promise<boolean> {
  const entries: RequestLogEntry[] = [];
  const { context } = await newContext(browser, site(), "desktop", { onRequest: (e) => entries.push(e) });
  try {
    const page = await context.newPage();
    await page.goto(new URL(path, fx.baseUrl).href, { waitUntil: "load" });
    const raced = await within(page.evaluate(() => new Promise(() => {})).then(() => true, () => true), 1_000, "遷移の待ち").catch(() => false);
    if (!raced) return false;
    await within(page.close(), 5_000, "ページを閉じる処理");
    await afterClose(entries);
    return true;
  } finally {
    await context.close();
  }
}

// 負荷で goto から evaluate までに遷移が済んだ回を数えずにやり直すのは、競合の時機をつくれなかっただけで落とさないため
async function raceFiveTimes(path: string, afterClose?: (entries: RequestLogEntry[]) => Promise<void>): Promise<void> {
  let count = 0;
  for (let i = 0; i < 20 && count < 5; i++) if (await closeWhileNavigating(path, afterClose)) count++;
  assert.equal(count, 5, "競合の時機を 5 回つくれた");
}

test("ページの JS が about:blank へ移るのと同時に閉じても、ページが閉じる", async () => {
  await raceFiveTimes("/to-blank.html");
});

test("ページの JS が同じ origin のリダイレクトへ移るのと同時に閉じたページは、閉じた後に通信を出さず、通信の記録にも残さない", async () => {
  await raceFiveTimes("/to-redirect.html", async (entries) => {
    await new Promise((r) => setTimeout(r, 200));
    const from = fx.hits.length;
    const logged = entries.length;
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(fx.hits.slice(from).filter((h) => h.path === "/ping"), []);
    assert.deepEqual(entries.slice(logged), []);
  });
});

test("load の直後に about:blank へ移るページを撮ると、閉じる処理の上限（10 秒）に 1 度も当たらずに error を返す", async () => {
  const t0 = Date.now();
  const s = await shoot("/to-blank.html");
  assert.equal(reasonOf(s), "error", "文書が入れ替わって撮る途中の処理が落ちる");
  assert.ok(Date.now() - t0 < 8_000, `${Date.now() - t0}ms`);
});

test("4xx は再試行せず http_error、5xx は 2 回まで再試行する", async () => {
  const count = (p: string) => fx.hits.filter((h) => h.path === p).length;
  const nf = await shoot("/not-found");
  assert.deepEqual([reasonOf(nf), nf.httpStatus, count("/not-found")], ["http_error", 404, 1]);
  const e = await shoot("/always-500");
  assert.deepEqual([reasonOf(e), e.httpStatus, count("/always-500")], ["http_error", 500, 3]);
  const flaky = await shoot("/flaky");
  assert.equal(flaky.kind, "ok", "3 回目で 200 になれば撮れる");
});

test("1 つのページを、全ての画面幅で同時に撮る", async () => {
  const s = site({ viewports: ["desktop", "mobile"] });
  const contexts = new Map(await Promise.all(s.viewports.map(async (v) => [v, await newContext(browser, s, v)] as const)));
  const shots: Shot[] = [];
  try {
    slow.maxOpen = 0;
    await shootAll(contexts, s, [new URL("/slow.html", fx.baseUrl).href], async () => undefined, async (shot) => { shots.push(shot); });
  } finally {
    for (const c of contexts.values()) await c.context.close();
  }
  assert.equal(slow.maxOpen, 2);
  assert.deepEqual(shots.map((x) => [x.viewport, x.kind]), [["desktop", "ok"], ["mobile", "ok"]]);
});

test("版のヘッダーを確かめる応答は、確かめる origin の 2xx で、フォント・画像・動画以外のもので、その origin のヘッダーの名前を返す", () => {
  const headers = new Map([["https://stg.example.com", "X-App-Version"], ["https://api.example.com", "X-Api-Version"]]);
  const at = (url: string, status = 200, resourceType = "fetch") => versionHeaderName({ url, status, resourceType }, headers);
  assert.equal(at("https://stg.example.com/app.js", 200, "script"), "X-App-Version");
  assert.equal(at("https://api.example.com/v1/x", 204), "X-Api-Version");
  assert.equal(at("https://api.example.com/sse", 200, "eventsource"), "X-Api-Version");
  assert.equal(at("https://other.example.com/x"), undefined, "versionHeader の無い origin は見ない");
  for (const t of ["font", "image", "media"]) assert.equal(at("https://stg.example.com/f", 200, t), undefined, t);
  for (const status of [199, 301, 304, 401, 500]) assert.equal(at("https://stg.example.com/x", status), undefined, String(status));
  assert.equal(at("not a url"), undefined);
  assert.equal(at("blob:https://stg.example.com/0b7e"), undefined, "blob: は見ない");
});

test("版のヘッダーを確かめる origin は、baseUrl の origin（versionHeader があれば）と、apiOrigins のうち versionHeader を書いたもの", () => {
  const env = { baseUrl: "https://stg.example.com/", versionHeader: "X-App-Version", apiOrigins: ["https://plain.example.com", { origin: "https://api.example.com", versionHeader: "X-Api-Version" }, { origin: "https://noheader.example.com" }], expectedErrors: [] };
  assert.deepEqual([...versionHeaders(env)], [["https://stg.example.com", "X-App-Version"], ["https://api.example.com", "X-Api-Version"]]);
  assert.deepEqual([...versionHeaders({ ...env, versionHeader: undefined, apiOrigins: [] })], []);
});

test("版のヘッダーの読み取りが失敗するか上限までに返らなければ、版が違うものとして印を付け、全て読めて一致すれば付けない", async (t) => {
  const v = "a".repeat(40);
  const cases: [string, VersionCheck["readHeader"], boolean | undefined][] = [
    ["全て一致", async () => v, undefined],
    ["読み取りが失敗", async () => { throw new Error("closed"); }, true],
    ["上限までに返らない", () => new Promise(() => {}), true],
  ];
  for (const [name, readHeader, expected] of cases) {
    await t.test(name, async () => {
      const s = site();
      const { context, log } = await newContext(browser, s, "desktop");
      try {
        const check: VersionCheck = { headers: new Map([[new URL(fx.baseUrl).origin, "X-V"]]), expected: v, waitMs: 100, ...(readHeader ? { readHeader } : {}) };
        const shot = await shootPage(context, log, s, "desktop", fx.baseUrl, undefined, { versionCheck: check });
        assert.equal(shot.versionMismatch, expected);
      } finally {
        await context.close();
      }
    });
  }
});

test("版のヘッダーの値は、連結された値も含めて全てが期待する版と同じときだけ一致とする", () => {
  const v = "a".repeat(40);
  assert.equal(matchesVersion(v, v), true);
  assert.equal(matchesVersion(` ${v} `, v), true);
  assert.equal(matchesVersion(`${v}, ${v}`, v), true);
  assert.equal(matchesVersion(`${v}, ${"b".repeat(40)}`, v), false);
  assert.equal(matchesVersion(v.toUpperCase(), v), false, "大文字は版と認めない");
  assert.equal(matchesVersion(null, v), false, "ヘッダーが無い");
  assert.equal(matchesVersion("", v), false);
});
