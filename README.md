# visual-guardian（POC）

Web サイトを撮って前回と比べ、見た目が崩れていないかを確かめる仕組みの POC です。範囲と仕様は `docs/poc.md`、v1 の仕様は `docs/spec.md`、開発の前提と設計の規範は `docs/development.md` にあります。

## 導入

```sh
pnpm install
pnpm --filter @vg/capture exec playwright install chromium   # 初回だけ
```

Node 24.12 以上（TypeScript を型ストリップで直接動かします）と、`package.json` の `packageManager` の版の pnpm が要ります。npm は使いません。公開から 1 週間経っていない版の依存は、`pnpm-workspace.yaml` の `minimumReleaseAge` で入れません。

## サイトを登録する

`config/sites/<id>.yaml` を作ります。使うのは、手元の POC と、最初の設定の世代を作るときです（世代を作った後の本番の設定は、YAML を直しても変わりません。`docs/runbook.md` 4 章「枠に移す」）。項目と既定値は `docs/spec.md` の §4.1（v1 の書式）にあります（比較のしきい値の既定値は `docs/implementation-plan.md` の P1）。§4.1 に既定値の無い項目は、省くと `pages.maxPages` が 100、`viewports` が `[desktop, mobile]`、`include`・`exclude`・`ignore`・`allowPost`・`roles`・`block`・`apiOrigins`・`expectedErrors` が空、`keepAllImages` が false になります。ファイル名と `id` はそろえます。顧客の名前と URL が入るので、`config/sites/` は `example.yaml` 以外を git の管理から外しています。

```sh
pnpm check:config
```

POC が撮るのは `environments.prod`（本番）だけです。基準画像をサイトごとに 1 組しか持たず、環境で分けていないためです。`prod` の無いサイトは、撮る前に止まります。v1 の項目のうち、`roles`（ログイン）、`basicAuthSecret`、`versionUrl`・`versionHeader`、`apiOrigins`・`expectedErrors`、`allowPost`、`keepAllImages`、`notify`、`dataClass` は、POC では使いません（`confidential` のサイトの画像も `data/` に残ります）。`roles` を書いたサイトも、ログインせずに撮ります。

`example.yaml` はサンプルです。`pnpm check:config` では検証しますが、本番の設定（`config migrate` の出力）には入れません。そのため `example` はサイト id に使えません。

`pnpm check:config` は `pnpm vg config check` と同じです。`--sites <dir>` と `--users <path>` で、読む場所を変えられます。

### Mattermost の対応表

v1 は、Mattermost でメールから利用者を引けないサーバーのとき、`config/mattermost-users.yaml` の対応表で本人あての DM の宛先を決めます（画面のログインを Mattermost にした環境では、ログインした人の分は要りません）。社員のメールが入るので、git の管理から外しています。

```yaml
users:
  someone@example.com: abcdefghijklmnopqrstuvwxyz   # Mattermost の利用者 ID（英小文字と数字 26 文字）
```

対応表が無くても `pnpm check:config` は通ります。デプロイで使う `pnpm vg config rebuild`・`pnpm vg config migrate` の出力には、社員のメールと全サイトの設定が入るので、リポジトリの外（`mktemp` で作った場所など）に書きます。どちらも、対応表が無いと失敗します。対応表を持たない端末からデプロイして、本番の対応表が空に置き換わらないためです。空でよいときは `users: {}` と書いたファイルを置きます。

### POC の書式の設定を移す

v1 の書式では、`baseUrl` を環境ごとに書き、`kind` と `dataClass` が必須になりました。POC の書式のままの設定は `pnpm check:config` で弾かれるので、次のように書き換えます。

```yaml
# 前（POC の書式）
id: corphp
name: 会社 HP
baseUrl: https://www.example.co.jp
pages:
  sitemap: /wp-sitemap.xml

# 後（v1 の書式）
id: corphp
name: 会社 HP
kind: wordpress           # WordPress のサイト
dataClass: public         # 顧客情報が写らない公開のサイト
environments:
  prod:
    baseUrl: https://www.example.co.jp
pages:
  sitemap: /wp-sitemap.xml
```

- `sitemap` を書かずに `include` だけで撮っていたサイトは、`kind: wordpress` にすると既定の `/wp-sitemap.xml` を取りに行くようになり、取れなければ撮りません。そのサイトに WordPress のサイトマップがあるかを確かめます。サイトマップを使わずに `include` だけを撮るなら、`kind: app` にします。
- ほかの項目（`pages`・`viewports`・`ignore`・`threshold` など）は、そのまま使えます。

`exclude` の glob は Node の `path.matchesGlob` で当てます。macOS では、`*` などを含む部分が大文字と小文字を区別しません（Linux では区別します）。

毎回変わる部分は `ignore` で隠します。`mask` は塗るだけで場所は残すので、高さが変わりうる要素（ランダムな記事の一覧など）は `remove` で消します。`mask` で塗ると、その下がずれて「変化あり」になります。

## 使う

```sh
pnpm shoot --site corphp   # 撮って比べる
pnpm adopt --site corphp   # 最新の run を基準画像にする
```

- 結果は `data/<id>/runs/<runId>/report.html` にできます（`data/` は git の管理外）。実行の最後に、その場所を表示します。フォルダごと渡せば、他の端末でも開けます。
- 初回は全てのページが「新しいページ」になります。結果を見て問題が無ければ `adopt` で基準画像にします。2 回目からは基準画像と比べます。
- `pnpm shoot` は数十分かかります。macOS では `caffeinate` でスリープを止めながら撮ります（ノート型は蓋を開けたままにします）。`caffeinate` の無い環境では、そのまま撮ります。
- `adopt` は、その実行の「新しいページ」と「変化あり」を基準画像にし、「見つからなくなった」を外します。採用するのは最新の run だけにします。古い run を採用すると、基準画像が古い画像に戻ります。`--run` を省くと、名前が最も新しい run を採用します。その run が途中で止まっていれば、1 つ前の run には回さずに止まります。特定の run を採用するときは `--run 20261103-090000` のように書きます。
- `pnpm shoot` と `pnpm adopt` は、`pnpm vg run` と `pnpm vg adopt` の短い書き方です。
- `exclude` に足したページは、次の run で「見つからなくなった」になり、adopt で基準画像から外れます。
- 終了コードは、全てのページが「異常なし」で、通知も送れたときだけ 0 です。「変化あり」などでも 1 になります。1 で終わっても、結果の画面ができていれば仕組みとしては正常です。

### 環境変数

POC が対応している通知先は Mattermost です（v1 の通知先は `docs/spec.md` の 5.7）。

| 名前 | 意味 |
|---|---|
| `VG_MATTERMOST_WEBHOOK` | Mattermost の incoming webhook の URL。無ければ、通知の文を標準出力に出す。http か https の URL でなければ、撮る前に止まる |
| `VG_MATTERMOST_CHANNEL` | 投稿先。`@ユーザー名`（webhook を作った人とそのユーザーの DM。同じチームのユーザーに限る）か、チャンネルの URL 名（表示名ではない）。無ければ webhook の既定のチャンネル。webhook の「このチャンネルに固定する」は外しておく（既定で外れている） |

### 採用を取り消す

`adopt` は、書き換える前の基準画像を `data/<id>/runs/<runId>/baselines.bak-<時刻>/` に写します。戻すときは次のようにします。

```sh
cd data/<id>
rm -rf baselines baselines.json
cp -R runs/<runId>/baselines.bak-<時刻>/baselines runs/<runId>/baselines.bak-<時刻>/baselines.json .
```

同じ run を続けて採用すると退避が複数できます。採用前の状態は、時刻が最も早い退避です。

退避は `adopt` のたびに基準画像の全体を写し、run のフォルダにも毎回全ページの画像が残るので、繰り返すと容量が増えます。要らなくなった run のフォルダは消してかまいませんが、`baselines.bak-*` を含む run のフォルダを消すと、その採用は戻せなくなります。

## テスト

```sh
pnpm test
pnpm typecheck
```

比較の処理の時間とメモリは `node packages/shared/scripts/bench-diff.ts full taller` で測れます（比較だけを測ります）。

## ライセンス

Copyright (C) 2026 yui666a

[GNU Affero General Public License v3.0](LICENSE) のみ（`AGPL-3.0-only`）で公開します。

ただし、`.claude/skills/kamae` と `.claude/skills/kamae-review` は [kamae-ts](https://github.com/iwasa-kosui/kamae-ts)（MIT）から写したもので、それぞれのフォルダの LICENSE に従います。
