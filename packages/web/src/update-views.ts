import type { RejectReason } from "@vg/shared/models";
import { html } from "hono/html";
import { layout, REJECT_TEXT } from "./views.ts";

type Html = ReturnType<typeof html>;

// ---- 起動した直後（run がまだ無い）の画面（計画 2.3、spec §5.8） ----

export type Pending = Readonly<{ kind: "preparing" } | { kind: "not_started" } | { kind: "rejected"; reason: RejectReason | undefined }>;

export function pendingPage(p: Pending): Html {
  switch (p.kind) {
    case "preparing":
      return layout("準備しています", html`<h1>受け付けました</h1><p class="box">準備しています。しばらくしてから開き直してください。</p>`);
    case "not_started":
      return layout("始められませんでした", html`<h1>始められませんでした</h1><p class="box warn">押し直してください。続くときは運用チームに連絡してください。</p>`);
    case "rejected": {
      const t = p.reason === undefined ? undefined : REJECT_TEXT[p.reason];
      return layout("受け付けられませんでした", html`<h1>受け付けられませんでした</h1>
<section class="box warn">${t === undefined ? html`<p>受け付けられませんでした。</p>` : html`<p><strong>${t.text}</strong></p><p>次にすること：${t.next}</p>`}</section>`);
    }
  }
}
