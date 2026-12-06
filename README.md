# visual-guardian（POC）

Web サイトを撮って前回と比べ、見た目が崩れていないかを確かめる仕組みの POC です。範囲と仕様は `docs/poc.md`、v1 の仕様は `docs/spec.md`、開発の前提と設計の規範は `docs/development.md` にあります。

## 導入

```sh
pnpm install
pnpm --filter @vg/capture exec playwright install chromium   # 初回だけ
```

Node 24.12 以上（TypeScript を型ストリップで直接動かします）と、`package.json` の `packageManager` の版の pnpm が要ります。npm は使いません。公開から 1 週間経っていない版の依存は、`pnpm-workspace.yaml` の `minimumReleaseAge` で入れません。

## サイトを登録する

`config/sites/<id>.yaml` を作ります。項目と既定値は `docs/poc.md` の 3.1 にあります。ファイル名と `id` はそろえます。顧客の名前と URL が入るので、`config/sites/` は `example.yaml` 以外を git の管理から外しています。

```sh
pnpm check:config
```

`exclude` の glob は Node の `path.matchesGlob` で当てます。macOS では、`*` などを含む部分が大文字と小文字を区別しません（Linux では区別します）。

毎回変わる部分は `ignore` で隠します。`mask` は塗るだけで場所は残すので、高さが変わりうる要素（ランダムな記事の一覧など）は `remove` で消します。`mask` で塗ると、その下がずれて「変化あり」になります。

## 使う

```sh
caffeinate -i pnpm vg run --site corphp   # 撮って比べる（数十分かかるので、Mac のスリープを止める。ノート型は蓋を開けたままにする）
pnpm vg adopt --site corphp --run 20261103-090000
```

- 結果は `data/<id>/runs/<runId>/report.html` にできます（`data/` は git の管理外）。実行の最後に、その場所を表示します。フォルダごと渡せば、他の端末でも開けます。
- 初回は全てのページが「新しいページ」になります。結果を見て問題が無ければ `adopt` で基準画像にします。2 回目からは基準画像と比べます。
- `adopt` は、その実行の「新しいページ」と「変化あり」を基準画像にし、「見つからなくなった」を外します。採用するのは最新の run だけにします。古い run を採用すると、基準画像が古い画像に戻ります。
- `exclude` に足したページは、次の run で「見つからなくなった」になり、adopt で基準画像から外れます。
- 終了コードは、全てのページが「異常なし」で、通知も送れたときだけ 0 です。「変化あり」などでも 1 になります。1 で終わっても、結果の画面ができていれば仕組みとしては正常です。

### 環境変数

今対応している通知先は Mattermost です。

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
