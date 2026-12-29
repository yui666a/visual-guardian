# POC：撮影と比較の核を 1 台で動かす

v1（`spec.md`）の作り込みに入る前に、仕組みの核である「撮る」「比べる」「知らせる」が実際のサイトで使い物になるかを、手元の 1 台で確かめる。本書は POC の範囲・仕様・PR の分け方を定める。POC の規則は本書で完結させ、v1 の仕様と食い違う箇所は本書に従う。

## 1. 確かめること

POC の成果は、次の問いへの答えである。答えは `docs/poc-results.md` に実測値で残す。

| # | 問い | 確かめ方 |
|---|---|---|
| Q1 | 変更の無いサイトを続けて撮ったとき、「変化あり」がどれだけ出るか | run → adopt → 時間をおいて run し、2 回目の「変化あり」と「確認できなかった」の件数と原因を数える。原因ごとに ignore を足し、run → adopt → run で消えたかを確かめる（ignore を変えた直後の run は、そのページが「変化あり」になるため） |
| Q2 | 崩れを見逃さないか。1px のずれは無視し、2px 以上のずれと細い線を拾うか | 比較の単体テスト（合成画像。5 章）と、CSS を壊したフィクスチャのページで確かめる。1px の線は、領域の外接矩形が `minRegionPx` 未満なら拾わない（3.3-4）。この取りこぼしの寸法をテストで固定し、v1 の閾値の見直しの材料にする |
| Q3 | ブラウザ側で書き込みの通信を止めきれるか | POST・`sendBeacon`・Web Worker からの fetch・WebSocket・Service Worker を出すフィクスチャのページを撮り、フィクスチャのサーバーに GET と HEAD 以外が 1 件も届かないことを確かめる |
| Q4 | 長いページと、画面より短いページを正しく撮れるか | 高さ 27,000px のページで 16,384px より下が正しく写るか、画面より短いページで画像の高さが画面の高さ（3.2-2）になるかを確かめる |
| Q5 | 1 サイト 100 ページ × 2 画面幅にかかる時間とメモリ | 実サイトの撮影で所要時間を、40MP の画像 2 枚の比較でメモリの最大値と時間を測る。`route` を使うとブラウザの HTTP キャッシュが効かないので、時間はキャッシュ無しの値である |
| Q6 | 通知と結果の画面を、技術がわからない人が読めるか | 技術がわからない人に Mattermost の通知と、run のフォルダごと渡した `report.html` を見てもらい、意味が通じたかを記録する |

## 2. 範囲

POC は「1 サイト・本番・ログインなし・手元の 1 台」に絞る。v1 の仕組みのうち、上の問いに答えるのに要らないものは作らない。

| 作る | 作らない（v1 で作る） |
|---|---|
| サイト設定の読み込みと検証（3.1 の項目だけ） | ログイン・ロール、STG、リリース前チェック、更新前後チェック |
| 撮影（URL の収集、ブラウザの条件の固定、書き込みの遮断、安定化、撮影の上限） | `allowPost`、`versionUrl`、`apiOrigins`、`expectedErrors`、「注意あり」の判定 |
| 比較（位置ずれの許容、膨張、連結成分、大きさの違う 2 枚） | Firestore・GCS・Cloud Workflows・Cloud Run・IAP・Terraform |
| 手元のフォルダへの保存と、基準画像の採用のコマンド | ロック、冪等な実行、サイトごとの権限の分離 |
| 結果の HTML（前・後・違い） | 承認の画面、監査ログ、確認待ちの持ち越し、ignore の候補の自動の抽出 |
| Mattermost の incoming webhook へのテキストの投稿 | bot の投稿、本人あての DM、画像の添付 |

POC は手元の端末で手動で動かす。毎日の自動実行は試さない。Q1 は時間をおいた手動の実行で答えられるためである。

## 3. 仕様

### 3.1 サイト設定

> 設定の書式は v1 の書式（`docs/spec.md` §4.1）に移した。POC は `environments.prod` の `baseUrl` を撮る。`kind` はサイトマップの扱いを変える（`wordpress` は既定で `/wp-sitemap.xml` を読み、`app` は `include` だけを撮る）。使わない項目は README に挙げている。移し方は README にある。この節の例は、POC を作ったときの書式の記録である。

`config/sites/<id>.yaml`（`example.yaml` 以外は git の管理外）に書き、zod の strict スキーマで検証する。次の例の値が既定値である（`id`・`name`・`baseUrl` と、`sitemap` か `include` の少なくとも一方は必須）。

```yaml
id: corphp
name: 会社 HP
baseUrl: https://www.example.co.jp
pages:
  sitemap: /wp-sitemap.xml   # 既定は無し。Yoast SEO などを使うサイトは /sitemap_index.xml
  include: []                # 先頭に並べる
  exclude: []                # デコードしたパスに当てる glob（Node の path.matchesGlob。* は / をまたがない、** はまたぐ）
  maxPages: 100
viewports: [desktop, mobile]
ignore: []                   # 例 { selector: ".date" }（mode の既定は mask）、{ selector: ".news-list", mode: remove }
block: { hosts: [], paths: [] }
fixedClock: true
threshold: { pixelThreshold: 0.1, shiftTolerancePx: 1, dilatePx: 8, minRegionPx: 400, maxHeightPx: { desktop: 27000, mobile: 60000, tablet: 48000 } }
```

- 弾くもの: 未知のキー、`id` が `^[a-z0-9]+$` に合わないか 20 文字を超える、`baseUrl` が http(s) の origin（パスが `/` だけ）でない、`sitemap` が無く `include` が空、`viewports` が空か重複している、`maxPages` × 画面幅の数が 600 を超える、画面幅 × `maxHeightPx` が `MAX_PIXELS` を超える。
- 省略したものには既定値を補う。`maxHeightPx` は画面幅ごとに補う。
- `MAX_WIDTH_FACTOR`（4）、`MAX_PIXELS`（40,000,000）、`MAX_SHOTS`（4）はコードの定数とし、設定では変えない。

### 3.2 撮影

1. **URL を集める**
   - サイトマップ（子サイトマップを再帰的にたどる）と `include` の URL を集める。各 URL は `new URL(loc.trim(), baseUrl)` で直列化し、フラグメントを落とし、パスとクエリの `%xx` を大文字にそろえてから、重複を除く。WordPress は日本語のスラッグを小文字の `%xx` で出し、`new URL` は手書きの日本語を大文字の `%xx` にするので、そろえないと同じページが 2 つになる。
   - サイトマップの `<loc>` は、CDATA と実体参照を解いてから直列化する。解くのは XML の定義済みの 5 つ（`&amp;` など）と数値の参照だけで、DTD は読まない。
   - origin が `baseUrl` と違う URL は除いて件数を数える。子サイトマップも `baseUrl` と同じ origin のものだけをたどり、違うものは取得しない。
   - `exclude` は、デコードしたパス名に当てる。デコードできないパス（壊れた `%xx`）は、デコードせずにそのまま当てる。
   - `include`、基準画像がある URL（パスの辞書順）、残り（パスの辞書順）の順に並べ、先頭から `maxPages` 件を撮る。
   - サイトマップの取得で次のどれかに当たったら、撮らずに実行を「サイトマップを取得できなかった」で終える: 2xx 以外（3xx を含む。リダイレクトは追わない）、通信の失敗かタイムアウト（30 秒）、応答が 10MB を超える、ルート要素が `sitemapindex` でも `urlset` でもない、`urlset` の `<loc>` が 0 件、origin で除いた後の URL が 0 件、たどったサイトマップが 50 件を超える。WAF の確認画面や保守画面が 200 で HTML を返したときに、全ページを「見つからなくなった」にしないためである。訪問済みのサイトマップは 2 回取得しない。
   - 集めた URL が 5,000 件を超えたときも「サイトマップを取得できなかった」で終える。
2. **ブラウザの条件を固定する**
   - Chromium は `chromium.launch({ chromiumSandbox: true })` で起動する。撮るサイトの JS は信頼しない入力なので、レンダラーを OS のサンドボックスに閉じ込める。
   - 画面幅ごとの画面の大きさは、desktop 1440×900、mobile 390×844（`isMobile`・`hasTouch` を付ける）、tablet 820×1180（`isMobile`・`hasTouch` を付ける）とする。
   - locale `ja-JP`、timezone `Asia/Tokyo`、deviceScaleFactor 1、`reducedMotion: "reduce"`、User-Agent に `visual-guardian` を含める。
   - `fixedClock: true` なら、コンテキストに 1 回 `clock.install` で `2026-01-01T12:00:00+09:00` を入れ、各ページを開く前に `clock.setSystemTime` で同じ日時に戻す。時計は止めずに流す。`Date.now()` で進み具合を計る JS のアニメーションが、止めると透明のまま写るためである。
3. **書き込みを止める**
   - コンテキスト全体の `route` で GET と HEAD 以外を中断する。
   - `serviceWorkers: "block"` にする。
   - `routeWebSocket` で全ての WebSocket を受け、`ws.close()` で閉じる（サーバーにはつながない）。
   - 解析タグ・広告の一覧と `block` に当たるリクエストも止める。
   - Web Worker の中からの POST が `route` で止まらなければ、初期化スクリプトで `Worker` と `SharedWorker` の生成を止める（Q3 で確かめる）。
   - 止めたリクエストは件数と URL を記録する。
4. **撮る**
   - 最下部までスクロールして戻り、`document.fonts.ready` と画像の読み込み完了を待ち、`animations: "disabled"` で撮る。
   - ignore の `mask` は `mask` で塗り、`remove` は screenshot の `style` で `display: none !important` にする。`remove` に CSS の selector として読めないものがあれば、サイトを開かず、ページの失敗にする（7）。
   - 撮る前に remove を当てた状態でページの幅と高さを測る。幅は `body` と `documentElement` の `scrollWidth`・`offsetWidth`・`clientWidth` の最大値、高さは同じく `scrollHeight`・`offsetHeight`・`clientHeight` の最大値とする（Playwright の全画面の撮影と同じ式。このため画面より短いページは画面の高さで写る）。
   - `clipW = min(幅, MAX_WIDTH_FACTOR × 画面幅)`、`clipH = min(maxHeightPx, floor(MAX_PIXELS / clipW))` の `clip` を、`fullPage: true` と合わせて常に渡す。
   - 撮った後に remove を当て直して測り直す。画像が `clipW`・`clipH` に達していて実寸がそれを超えていれば、切れたものとする。高さの上限だけに当たったら `too_tall`、それ以外は `too_large` にする。
5. **安定を確かめる**: 撮った 1 枚が 3.3 の比較で基準画像と「変化なし」なら、その 1 枚で終える（基準画像どおりに写った時点で「異常なし」と決まり、開き直して確かめても結果が変わらないため）。そうでなければ開き直してもう 1 枚撮り、1 枚目と 3.3 の比較で「変化なし」なら 2 枚目を使う。変化があれば開き直して撮り、直前の 1 枚と比べる。`MAX_SHOTS` 枚で安定しなければ `unstable` にし、最後の 1 枚と、直前の 1 枚との差分画像を残す（どこが揺れたかを人が見て ignore を決めるため）。
6. **記録する**: HTTP ステータス、最終 URL、止めたリクエスト、読み込めなかったリソース、コンソールエラーをページごとに記録する。一覧は各 50 件までにし、総件数を残す。最終 URL の origin が `baseUrl` と違えば撮らずに `off_origin`、ステータスが 400 以上なら撮らずに `http_error` にする。
7. **失敗したら**: ページの失敗（ブラウザの操作の失敗と、タイムアウト。ページの読み込みと撮影は、それぞれ 60 秒。撮る範囲に見えている画像の読み込みが、待っても終わらないときを含む）と 5xx は、2 回まで再試行する。それでも失敗したら、5xx は `http_error`、それ以外は `error` にして次のページへ進む。4xx は再試行しない。ページを操作する処理の中で出た例外は、原因を問わずページの失敗として扱う（Playwright のエラーは種類で見分けられないため）。ブラウザが落ちたときと、撮った画像の処理（復号・比較・書き出し）で例外が出たときは、再試行せずに run を止める。`result.json` を書かないので、その run は採用できない。
8. **負荷**: 1 つのページを全ての画面幅で同時に撮る（同時に開くのは画面幅の数まで）。ページ間に 1 秒待つ。

### 3.3 比較

1. pixelmatch（版を固定する）で、色の差が `pixelThreshold` を超えた画素を「差のある画素」とする。アンチエイリアスは無視する。
2. 差のある画素のうち、A のその画素と色の差が閾値以下の画素が B の ±`shiftTolerancePx` にあり、かつ B のその画素と色の差が閾値以下の画素が A の ±`shiftTolerancePx` にあるものを、差から外す。色の差には、固定した版の pixelmatch の `colorDelta`（不透明の画素の式）と同じ式を使う。
3. 残った差を `dilatePx` だけ膨張させて連結成分にまとめ、各成分に含まれる元の差の画素の外接矩形を領域とする。膨張は縦と横の 1 次元に分けて行い、連結成分は再帰を使わずに求める（40MP で全面に差が出ても時間とスタックが尽きないため）。
4. 領域の差のある画素のうち、画素を中心とする 7×7 の平均の色の差が `pixelThreshold` の 1/7 を超えるものが半分以下なら、その領域を捨てる（縮小した画像の輪郭の鮮明さが、撮るたびに変わりうるため）。
5. 外接矩形の面積が `minRegionPx` 以上の領域が 1 つでもあれば「変化あり」。
6. 大きさの違う 2 枚は、重なる範囲を両方から切り出して 1〜5 で比べ、はみ出した右と下の帯をそのまま領域にする。帯は `minRegionPx` に関わらず残す。右下の角は右の帯に含める。1px でも大きさが違えば「変化あり」。
7. 差分画像は「後」の画像に領域の赤枠を描いて作る。「前」にしかない帯は、「後」の下端（右端）に接する幅 1px 以上の帯として描く。

### 3.4 ページの結果

| 結果 | 意味 |
|---|---|
| `unchanged` 異常なし | 基準画像と比べて変化が無い |
| `changed` 変化あり | 基準画像と比べて変化がある |
| `new` 新しいページ | 基準画像が無い |
| `missing` 見つからなくなったページ | 基準画像はあるが、今回集めた URL（`maxPages` で切る前）に無い。または、基準画像の画面幅が今の `viewports` に無い |
| `unconfirmed` 確認できなかったページ | 理由は `http_error`・`off_origin`・`unstable`・`too_tall`・`too_large`・`error` のどれか |

- 撮れなかったページは、基準画像の有無にかかわらず `unconfirmed` にする。
- サイトマップを取得できなかった実行は、ページの結果を作らず、`missing` も作らない。

### 3.5 保存と基準画像

保存先は `./data`（git の管理外）である。

```
data/<siteId>/
├─ baselines/<pageKey>_<viewport>.png
├─ baselines.json                       # "<pageKey>_<viewport>" → URL、画面幅、採用した runId
└─ runs/<runId>/
   ├─ <pageKey>_<viewport>.png          # 今回の画像
   ├─ <pageKey>_<viewport>.before.png   # 基準画像の写し（changed と missing のとき）
   ├─ <pageKey>_<viewport>.diff.png     # 差分画像（changed と unstable のとき）
   ├─ result.json                       # ページごとの結果と記録
   ├─ report.html                       # 結果の画面
   └─ baselines.bak-<時刻>/             # adopt の直前の baselines/ と baselines.json
```

- `pageKey` は、直列化した URL の SHA-256 の先頭 32 桁（16 進）とする。
- `runId` は JST の開始時刻 `YYYYMMDD-HHmmss` とする。同じ秒に 2 回起動したときは、後の実行がフォルダの作成で失敗して終わる。
- 基準画像は、`adopt` のコマンドで実行を指定して採用する。実行を省くと名前が最も新しい実行を採り、それが途中で止まっていれば 1 つ前に回さずに止まる（古い実行を採用すると基準画像が古い画像に戻るため）。`new` と `changed` の画像を基準画像にし、`missing` の基準画像を外す。`unchanged` と `unconfirmed` は変えない。サイトマップを取得できなかった実行は採用できない。採用の直前に、その時点の `baselines/` と `baselines.json` を `baselines.bak-<採用の時刻>/` に写す。同じ run を 2 回採用しても基準画像は同じ結果になり、退避も別の名前になるので、二度押しは拒まない。POC は 1 人が手元で使うので、ページごとの承認や、採用の取り消しのコマンドは作らない（戻すときは `baselines.bak-<時刻>/` を手で戻す。手順は README に書く）。

### 3.6 結果の画面と通知

- `report.html` は、外部のファイルを読まない 1 枚の HTML とする。
  - 上に件数の要約、続いて `changed`・`unconfirmed`・`new`・`missing`・`unchanged` の順にページを並べる。
  - `changed` は「前・後・違い」の 3 枚を横に並べる（スマホ幅では縦）。`unstable` は最後の 1 枚と差分画像を並べる。
  - 画像は run のフォルダの中だけを相対パスで参照する。run のフォルダを丸ごと渡せば、他の端末でも開ける。
  - 埋め込む文字列（URL、コンソールエラー、止めたリクエストなど、撮ったサイトに由来するもの）は全て HTML エスケープする。`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; style-src 'unsafe-inline'">` を付け、スクリプトを動かさない。`file://` で開いた文書の origin は不透明で、`'self'` だけでは同じフォルダの画像が止まるブラウザがあるため、`file:` を足す。
  - 画面の文言に専門用語を出さない。
- 実行の終わりに、次の文を 1 件作る。
  - 「異常なし」は、ページの結果が 1 件以上あり、全てが `unchanged` のときだけである。このとき「チェック結果（会社 HP、11/3 09:00）：全 N 件異常なし ✅」（N はページ × 画面幅の件数）。
  - それ以外は、結果ごとの件数と、`changed` と `unconfirmed` のページの URL（合わせて最大 10 件。各 URL は `` ` `` を `%60` に、`@` を `%40` に置き換えてからコードスパンで囲む。メンションにならないため）と、`<siteId>/runs/<runId>/report.html`（データの置き場所からの相対パス）を書く。
  - サイトマップを取得できなかったときは、「チェックできませんでした（会社 HP）：ページの一覧を取得できませんでした」と、失敗したサイトマップの URL と理由（ステータスと、3xx なら直列化した転送先）を書く。URL はどれもコードスパンで囲む。
- 環境変数 `VG_MATTERMOST_WEBHOOK` があれば、incoming webhook にその文を投稿する。無ければ標準出力に出す。`VG_MATTERMOST_CHANNEL` があれば、webhook の既定のチャンネルの代わりにそこへ投稿する。投稿に失敗したら、同じ文と失敗の理由を標準出力に出す。webhook が http か https の URL でなければ、撮り始める前に止まる。
- 終了コードは、「異常なし」なら 0、それ以外（変化あり、サイトマップの取得の失敗、投稿の失敗を含む）は 1 とする。

### 3.7 コマンドと導入

```
pnpm --filter @vg/capture exec playwright install chromium   # 初回だけ
pnpm shoot --site corphp                # 撮って比べ、report.html を作り、通知する（pnpm vg run の短い書き方）
pnpm adopt --site corphp                # 最新の run を基準画像にする（--run <runId> で指定もできる）
pnpm check:config                       # config/sites の *.yaml と、あれば config/mattermost-users.yaml を検証する（v1 の pnpm vg config check と同じ）
```

- Node は 24.12 以上（`engines` に書く。型ストリップと `path.matchesGlob` が stable になった版）。パッケージ管理は pnpm で、`pnpm-workspace.yaml` の `minimumReleaseAge` で公開から 1 週間経っていない版を入れない。
- 1 回の run は数十分かかる。`pnpm shoot` は、`caffeinate` があれば（macOS）それでスリープを止めて撮る。
- 導入の手順、`baselines.bak-<時刻>/` からの戻し方、退避が adopt のたびに基準画像の全体を写すので容量が増えることは `README.md` に書く。

## 4. 技術の選択

v1 の計画（`implementation-plan.md` 0 章）に合わせ、POC のコードをそのまま v1 に持ち込めるようにする。

- TypeScript を Node の型ストリップで直接動かし、ビルドはしない。`tsc --noEmit` は型検査にだけ使う。tsconfig は `erasableSyntaxOnly: true`、`verbatimModuleSyntax: true`。
- テストは `node:test`。依存は `playwright` `pixelmatch` `pngjs` `zod` `yaml` `@praha/byethrow` だけにする。連結成分とサイトマップの読み取り（3.2-1 の範囲だけ）は自前で書き、glob は Node 標準の `path.matchesGlob` を使う。
- パッケージは 1 つにし、ファイル名は v1 の計画（`config.ts`・`diff.ts`・`browser.ts`・`shoot.ts`・`notify.ts`）に合わせる。v1 で workspaces に分けるときは、ファイルを移すだけで済む。
- CI は GitHub Actions で、`on: pull_request` と `push`（main）、`permissions: contents: read` とし、テスト・型検査・設定の検証だけを行う。Playwright の Chromium は CI の中で入れる。ubuntu の runner で `chromiumSandbox: true` の Chromium が起動しなければ、CI の中だけで AppArmor の制限を外す（サンドボックスは外さない）。外部の action は commit SHA で参照する。

## 5. PR の分け方

5 つの PR を順に積む（gh-stack）。各 PR は、テストと型検査を通し、観点別のレビューで medium 以上の指摘が 0 件になってから次に進む。

| PR | 中身 | テストで確かめること |
|---|---|---|
| 1 | 本書 | — |
| 2 | 骨格（`package.json`、`tsconfig.json`、CI）、`src/config.ts`、`config/sites/example.yaml`、`check:config`、`src/urls.ts`（3.2-1） | 3.1 の弾くもの・補うもの。URL の直列化（`%xx` の大文字化、フラグメント、実体参照と CDATA）、origin の除外、exclude、並べ方、サイトマップの取得の失敗の各条件、循環する index（取得の関数を差し替えてテストする） |
| 3 | `src/diff.ts`（3.3） | 1px のずれを外す、2px のずれを拾う、1px の線の取りこぼしの寸法（1×399 は拾わず 1×400 は拾う）、2 色の境界に加わった中間色の線、`minRegionPx` の境界、高さだけ・幅だけ・両方が違う 2 枚と右下の角、「前」にしかない帯の描き方。40MP の 2 枚の比較のメモリと時間（Q5） |
| 4 | `src/browser.ts`（3.2-2・3）、`src/shoot.ts`（3.2-4〜8）と、フィクスチャのサーバー | Q3 の遮断。Q4 の長いページ（27,000px）と短いページ。`maxHeightPx` ちょうどと +1、幅の上限。安定化と `unstable`。`off_origin`、`http_error`、再試行 |
| 5 | `src/store.ts`、`src/run.ts`、`src/report.ts`、`src/notify.ts`、`src/cli.ts`、`README.md` | フィクスチャのサイトで run → adopt → run が「異常なし」になり、CSS を壊すと「変化あり」になる。adopt の規則（`missing` を外す、`unchanged`・`unconfirmed` は変えない、`baselines.bak-<時刻>/` を残す、サイトマップを取得できなかった実行は採用できない）。サイトマップを取得できなかった実行で `missing` を作らないこと。通知の文の分岐と終了コード。`report.html` で `<script>` を含むコンソールエラーがエスケープされること。`report.html` を Chromium で `file://` として開き、画像が読み込まれること |

PR 5 の後、実サイトで Q1・Q5・Q6 を測り（Q6 では Safari と Chrome で `report.html` の画像が出ることも確かめる）、`docs/poc-results.md` に書く。実サイトの URL と Mattermost の webhook は運用チームが用意する。
