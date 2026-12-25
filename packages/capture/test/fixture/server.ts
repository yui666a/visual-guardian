// テスト用のサイト。受けた要求を全て記録し、ページは PAGES の表から返す。
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export type Hit = { method: string; path: string };
type Handler = (req: IncomingMessage, res: ServerResponse, count: number) => void;

const html = (body: string, head = "") =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">${head}<style>body{margin:0;font-family:sans-serif}</style></head><body>${body}</body></html>`;
const send = (res: ServerResponse, status: number, body: string, type = "text/html; charset=utf-8") => {
  res.writeHead(status, { "content-type": type });
  res.end(body);
};

// /slow.html に同時に来ている要求の数と、その最大
export const slow = { open: 0, maxOpen: 0 };

export const PAGES: Record<string, Handler> = {
  // 応答を遅らせ、同時に開いたときに要求が重なるようにする
  "/slow.html": (_q, r) => {
    slow.maxOpen = Math.max(slow.maxOpen, ++slow.open);
    setTimeout(() => { slow.open--; send(r, 200, html(`<h1>遅い</h1>`)); }, 300);
  },
  "/": (_q, r) => send(r, 200, html(`<h1>トップ</h1><p>本文</p>`)),
  "/write.html": (_q, r) => send(r, 200, html(`<h1>書き込み</h1><form id="f" method="post" action="/form"><input name="a" value="1"></form>
<script>
  fetch("/fetch-post", { method: "POST", body: "x" }).catch(() => {});
  fetch("/fetch-put", { method: "PUT", body: "x" }).catch(() => {});
  const x = new XMLHttpRequest(); x.open("DELETE", "/xhr-delete"); x.send();
  navigator.sendBeacon("/beacon", "x");
  try { new Worker("/worker.js"); } catch (e) {}
  try { new SharedWorker("/shared-worker.js"); } catch (e) {}
  try { new WebSocket("ws://" + location.host + "/ws"); } catch (e) {}
  navigator.serviceWorker && navigator.serviceWorker.register("/sw.js").catch(() => {});
  setTimeout(() => document.getElementById("f").submit(), 100);
</script>`)),
  "/worker.js": (_q, r) => send(r, 200, `fetch("/worker-post", { method: "POST", body: "w" }); try { new WebSocket("ws://" + location.host + "/worker-ws"); } catch (e) {}`, "text/javascript"),
  "/leave.html": (_q, r) => send(r, 200, html(`<h1>離脱</h1><script>
  addEventListener("pagehide", () => { navigator.sendBeacon("/unload-beacon", "x"); fetch("/unload-keepalive", { method: "POST", body: "x", keepalive: true }); });
  addEventListener("visibilitychange", () => { navigator.sendBeacon("/hidden-beacon", "x"); });
</script>`)),
  "/iframe-shared.html": (_q, r) => send(r, 200, html(`<h1>iframe</h1><script>
  const f = document.createElement("iframe"); document.body.appendChild(f);
  try { new f.contentWindow.SharedWorker("/shared-worker.js"); } catch (e) {}
</script>`)),
  "/report.html": (_q, r) => {
    r.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "script-src 'none'; report-uri /csp-report-uri; report-to main",
      "reporting-endpoints": 'main="/csp-report-to"',
    });
    r.end(html(`<h1>報告</h1><script>console.log(1)</script><img src="/missing.png">`));
  },
  "/shared-worker.js": (_q, r) => send(r, 200, `fetch("/shared-worker-post", { method: "POST", body: "w" });`, "text/javascript"),
  "/sw.js": (_q, r) => send(r, 200, `fetch("/sw-post", { method: "POST", body: "s" });`, "text/javascript"),
  "/tracker.html": (_q, r) => send(r, 200, html(`<h1>計測</h1><script src="/gtag/js?id=G-1"></script>`)),
  "/lazy-hidden.html": (_q, r) => send(r, 200, html(`<h1>隠れた画像</h1><div style="display:none"><img loading="lazy" src="/never.png" width="10" height="10"></div>`)),
  "/image-hang.html": (_q, r) => send(r, 200, html(`<h1>届かない画像</h1><div style="height:1500px"></div><img loading="lazy" src="/hang.svg?a=1#x" width="200" height="200">`)),
  "/hang.svg": () => {},
  "/image-hang-once.html": (_q, r) => send(r, 200, html(`<h1>1 回目だけ届かない画像</h1><div style="height:1500px"></div><img loading="lazy" src="/hang-once.svg" width="200" height="200">`)),
  "/hang-once.svg": (q, r, n) => { if (n > 1) PAGES["/red.svg"](q, r, n); },
  "/image-hang-redirect.html": (_q, r) => send(r, 200, html(`<h1>転送先が届かない画像</h1><img loading="lazy" src="/to-hang.svg" width="200" height="200">`)),
  "/to-hang.svg": (_q, r) => { r.writeHead(302, { location: "/hang.svg" }); r.end(); },
  "/image-hang-srcset.html": (_q, r) => send(r, 200, html(`<h1>srcset の画像が届かない</h1><picture><source media="print" srcset="/print.svg"><img loading="lazy" src="/red.svg" srcset="/red.svg 100w, /hang.svg 3000w" sizes="3000px" width="200" height="200"></picture>`)),
  "/image-missing.html": (_q, r) => send(r, 200, html(`<h1>404 の画像</h1><img loading="lazy" src="/missing.png" width="200" height="200">`)),
  // スクロールする枠の中で遠くにある lazy 画像は、ページを下まで送っても読み込みが始まらない（近ければ、切り取られていても始まる）
  "/image-far-in-box.html": (_q, r) => send(r, 200, html(`<h1>スクロール枠</h1><div style="height:200px;overflow:auto"><div style="height:8000px"></div><img loading="lazy" src="/hang.svg" width="200" height="200"></div>`)),
  // lazysizes などと同じく、画面に入ってから遅れて data-src を src に移す。差し替えの時点で画面から外れていたら移さず、次に入るのを待つ。
  // 遅れはスクロールの間より長くし、通り過ぎると仮の画像が complete のまま残る状態を作る
  "/lazy-js.html": (_q, r) => send(r, 200, html(`<h1>JS の遅延読み込み</h1><div style="height:4000px"></div>
<img class="lazyload" width="200" height="200" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" data-src="/red.svg">
<script>new IntersectionObserver((es, o) => es.forEach((e) => { if (!e.isIntersecting) return; o.unobserve(e.target);
  setTimeout(() => { const b = e.target.getBoundingClientRect(); if (b.bottom <= 0 || b.top >= innerHeight) return o.observe(e.target);
    e.target.src = e.target.dataset.src; e.target.classList.replace("lazyload", "lazyloaded"); }, 800); }))
  .observe(document.querySelector("img"));</script>`)),
  "/red.svg": (_q, r) => send(r, 200, `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#f00"/></svg>`, "image/svg+xml"),
  "/tracker-frame.html": (_q, r) => send(r, 200, html(`<h1>枠</h1><iframe src="/blocked-frame/x"></iframe>`)),
  "/blocked-frame/x": (_q, r) => send(r, 200, html("止めるはずの枠")),
  "/collect/": (_q, r) => send(r, 200, html("<h1>collect という名前の固定ページ</h1>")),
  "/fetch-wrap.html": (_q, r) => send(r, 200, html(`<h1>包む</h1><script>"use strict";
  const orig = window.fetch; window.fetch = function (i, o) { return orig(i, o); };
  fetch("/wrapped-keepalive", { method: "POST", body: "x", keepalive: true }).catch(() => {});
  document.body.insertAdjacentHTML("beforeend", "<p id=ok>ok</p>");
</script>`)),
  // route が効かないのはページを離れるときだけなので、欺く操作は pagehide の中で行う
  "/fetch-trick.html": (_q, r) => send(r, 200, html(`<h1>欺く</h1><script>
  addEventListener("pagehide", () => {
    Object.defineProperty(Request.prototype, "keepalive", { get: () => false });
    const call = Function.prototype.call;
    Function.prototype.call = function (self, ...args) { if (self === window) window.__native = this; return call.apply(this, [self, ...args]); };
    fetch("/tricked-keepalive", { method: "POST", body: "x", keepalive: true }).catch(() => {});
    if (window.__native) window.__native("/tricked-native", { method: "POST", body: "x", keepalive: true }).catch(() => {});
    Function.prototype.call = call;
  });
</script>`)),
  "/popup.html": (_q, r) => send(r, 200, html(`<h1>ポップアップ</h1><script>window.open("/")</script>`)),
  "/tall.html": (_q, r) => send(r, 200, html(`<div style="height:20000px;background:#fff"></div><div style="height:7000px;background:rgb(0,0,255)"></div>`)),
  "/short.html": (_q, r) => send(r, 200, html(`<p style="margin:0;height:100px">短い</p>`)),
  "/wide.html": (_q, r) => send(r, 200, html(`<div style="width:8000px;height:300px;background:linear-gradient(90deg,#f00,#00f)"></div>`)),
  "/height-3000.html": (_q, r) => send(r, 200, html(`<div style="height:3000px;background:#eee"></div>`)),
  "/height-3001.html": (_q, r) => send(r, 200, html(`<div style="height:3001px;background:#eee"></div>`)),
  // 読み込むたびに、はっきり違う色にする（乱数だと近い色が続いて安定と判定されることがある）
  "/unstable.html": (_q, r, n) => send(r, 200, html(`<div style="width:300px;height:300px;background:${["#f00", "#00f", "#0a0", "#000"][n % 4]}"></div>`)),
  "/clock.html": (_q, r) => send(r, 200, html(`<p id="t"></p><script>document.getElementById("t").textContent = new Date().toISOString().slice(0, 16)</script>`)),
  "/ignore.html": (_q, r) => send(r, 200, html(`<div class="rand" style="height:200px">${Math.random()}</div><div class="news" style="height:${100 + Math.floor(Math.random() * 300)}px;background:#ccc"></div><p>下</p>`)),
  "/redirect-away": (_q, r) => { r.writeHead(302, { location: "http://127.0.0.1:" + PORT.value + "/" }); r.end(); },
  "/not-found": (_q, r) => send(r, 404, html("ありません")),
  "/always-500": (_q, r) => send(r, 500, html("エラー")),
  "/flaky": (_q, r, n) => n <= 2 ? send(r, 503, html("混雑")) : send(r, 200, html("<h1>回復</h1>")),
  "/to-blank.html": (_q, r) => send(r, 200, html(`<h1>空へ</h1><script>addEventListener("load", () => setTimeout(() => { location.href = "about:blank"; }, 50))</script>`)),
  "/to-redirect.html": (_q, r) => send(r, 200, html(`<h1>転送へ</h1><script>addEventListener("load", () => setTimeout(() => { location.href = "/redirect-same"; }, 50))</script>`)),
  "/redirect-same": (_q, r) => { r.writeHead(302, { location: "/pinging.html" }); r.end(); },
  "/pinging.html": (_q, r) => send(r, 200, html(`<h1>通信し続ける</h1><script>setInterval(() => fetch("/ping").catch(() => {}), 100)</script>`)),
  "/ping": (_q, r) => send(r, 200, "ok", "text/plain"),
};
const PORT = { value: 0 };

export async function startFixture(pages: Record<string, Handler> = PAGES) {
  const hits: Hit[] = [];
  const counts = new Map<string, number>();
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    hits.push({ method: req.method ?? "", path });
    const n = (counts.get(path) ?? 0) + 1;
    counts.set(path, n);
    const h = pages[path];
    if (h) h(req, res, n);
    else send(res, 404, "not found", "text/plain");
  });
  server.on("upgrade", (req, socket) => {
    hits.push({ method: "UPGRADE", path: req.url ?? "" });
    socket.destroy();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("サーバーのポートを取得できません");
  PORT.value = address.port;
  return {
    // localhost と 127.0.0.1 は別の origin なので、別ドメインへの移動の試験に使える
    baseUrl: `http://localhost:${PORT.value}/`,
    hits,
    close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }),
  };
}
