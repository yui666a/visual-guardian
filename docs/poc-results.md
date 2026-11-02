# POC の結果

`docs/poc.md` 1 章の問いへの答えを、測った値で残す。テスト用のサイト（`test/fixture/`）で確かめた分と、実サイトで測る分に分けて書く。実サイトの分は、運用チームが対象サイトの URL と Mattermost の webhook を用意してから測る。

環境: macOS、Node 26.12（手元）、Playwright 1.64.1（Chromium）、pixelmatch 8.0.0。CI は Node 24 で同じテストを通す。

## Q1 変更の無いサイトで「変化あり」がどれだけ出るか

実サイトで測る（未）。テスト用のサイトでは、時刻を出すページ（時計を固定）と、毎回変わる部分を ignore の `mask`・`remove` で消したページが、2 枚目で安定した。

## Q2 崩れを見逃さないか

既定値（`pixelThreshold` 0.1、`shiftTolerancePx` 1、`dilatePx` 8、`minRegionPx` 400）での境界を、`test/diff.test.ts` で固定した。

| 変化 | 結果 |
|---|---|
| 1px のずれ（縦・横・斜め） | 拾わない（狙いどおり） |
| 2px のずれ | ずれの向きの幅が 16px（2 × `dilatePx`）を超える要素では、ずれと垂直な辺が 200px 以上なら拾い、200px 未満なら拾わない。差が 2px 幅の帯 2 本に分かれ、膨張でつながらないため |
| 白地に加わった 1px の線 | 長さ 400px 以上なら拾い、399px 以下は拾わない |
| 2 色の境界に加わった中間色の 1px の線 | 拾わない（pixelmatch がアンチエイリアスとみなして外す） |
| 20×20 の塊 | 拾う。20×19 は拾わない |
| ページの高さか幅が 1px でも変わる | 拾う |

小さな要素のずれと、本文の 1 文字の差し替え（外接矩形が 400px² に届かない）は、既定値では見逃す。v1 の判定方式（面積を元の差の画素の外接矩形で測る）を見直す材料にする。実サイトで、見逃した崩れが実際にあったかを Q1 と合わせて記録する。

## Q3 ブラウザ側で書き込みの通信を止めきれるか

`context.route` だけでは止まらず、テスト用のサーバーに届いた経路があった。

| 経路 | `context.route` だけのとき | 対策 |
|---|---|---|
| ページの fetch・XHR の POST・PUT・DELETE、フォームの送信、読み込み中の `sendBeacon` | 止まる | — |
| Dedicated Worker の中の fetch | 止まる | — |
| SharedWorker の中の fetch | **届いた** | 初期化スクリプトで `SharedWorker` を消す |
| Dedicated Worker の中の WebSocket | **接続が届いた**（`routeWebSocket` はページの中だけ） | 初期化スクリプトで `Worker` を消す |
| ページを離れるとき（開き直し・閉じる）の `sendBeacon` と keepalive の fetch | **届いた**（`about:blank` に移ってから閉じても同じ） | 初期化スクリプトで `sendBeacon` を捨て、keepalive の書き込みを拒否し、`fetchLater` を消す |
| JS で作った iframe からの SharedWorker | 届かない | — |
| CSP の `report-uri`・`report-to`（75 秒待った） | 届かない | — |
| JS で click した `<a ping>` | 届かない | — |
| Speculation Rules の prerender で開かれたページの POST と `sendBeacon` | 届かない（手で確かめた。テストは無い） | — |
| `window.open` で開かれたページの POST と離脱時の `sendBeacon` | 届かない（手で確かめた。テストは開いたページが残らないことだけを見る） | 撮り終えたら閉じる |

v1 の撮影ジョブにも、この初期化スクリプトをそのまま入れる。Playwright の版を上げるときは、`test/shoot.test.ts` の遮断のテストで同じ結果になることを確かめる。

## Q4 長いページと短いページ

- 高さ 27,000px のページで、16,384px より下（y = 26,000）も正しく写った。headless Chromium で 16,384px より下が崩れるという報告は、この環境では再現しなかった。
- 画面より短いページは、画面の高さ（desktop 900px、mobile 844px）で写る。Playwright の全画面の撮影が `clientHeight` を含めて測るため。

## Q5 時間とメモリ

比較だけを `scripts/bench-diff.ts` で測った（撮影・PNG の読み書き・赤枠の描画は含まない）。

| 組 | 時間 | 最大の常駐メモリ |
|---|---|---|
| 40MP（1440×27,777）同じ大きさ、差がまばら | 0.5 秒 | 668MiB |
| 40MP 同じ大きさ、全面に差 | 9.5 秒 | 668MiB |
| 40MP 高さが 1px 違う、全面に差 | 9.5 秒 | 821MiB |

比較だけなら最大 821MiB で、v1 の 1 task 2GiB の半分以下に収まる。Chromium を動かしたまま撮り、PNG を読み書きする撮影ジョブ全体のメモリは、v1 の計画（P2 の完了条件）で測る。1 サイト 100 ページ × 2 画面幅の撮影にかかる時間は、実サイトで測る（未）。`route` を使うのでブラウザの HTTP キャッシュは効かない。

## Q6 通知と結果の画面

実サイトの結果で、技術がわからない利用者に見てもらう（未）。あわせて次を確かめる。

- Safari と Chrome で `report.html` の画像が出るか（Chromium の `file://` ではテストで確かめた）
- `maxPages` で撮らなかったページがあっても、通知が「全 N 件異常なし ✅」になることを、読み手が誤解しないか
