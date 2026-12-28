# 開発の手引き

visual-guardian のコードを書く人とレビューする人に向けて、開発の前提と設計の規範をまとめる。
使い方（サイトの登録、run と adopt）は `README.md` に、POC の範囲と仕様は `docs/poc.md` にある。

## 開発の前提

- Node 24.12 以上で、TypeScript を型ストリップで直接動かす。ビルドの工程は無い。
- パッケージ管理は pnpm で、版は `package.json` の `packageManager` に固定している。npm と npx は使わない。
- 公開から 1 週間（10080 分）経っていない版は、`pnpm-workspace.yaml` の `minimumReleaseAge` で、推移的な依存まで入らない。
  公開直後に乗っ取られた版を入れる事故を、依存の全体で止めるためである。
- 依存は、使うパッケージに `pnpm --filter @vg/<パッケージ> add -E <名前>@<版>` で、版を固定して足す。ルートの package.json には、型検査の道具（typescript と型定義）だけを置く。
- GitHub Actions の外部の action は commit SHA で参照し、版をコメントに残す。

```sh
pnpm install
pnpm --filter @vg/capture exec playwright install chromium   # 初回だけ
pnpm --filter @vg/web exec playwright install chromium       # 初回だけ（web の e2e。capture と同じ版なら何もしない）
pnpm typecheck
pnpm test                               # 全体で 1 分ほど。撮影のテストが Chromium を動かす
node --test packages/shared/test/diff.test.ts   # 1 ファイルだけ
packages/shared/scripts/firestore-emulator.sh pnpm test   # Firestore emulator を使うテストも流す（Docker が要る。スクリプトを通さない pnpm test では、emulator のテストが skip になる）
```

## コードの配置

pnpm workspace で、3 つのパッケージに分けている（`packages/stub` はスタブのイメージだけで使うもので、パッケージではない）。
`pnpm test` などのコマンドはリポジトリのルートで打つ（パッケージのフォルダの中では、その package.json が選ばれて scripts が見つからない。中から打つときは `pnpm -w`）。
パッケージをまたぐ import は `@vg/shared/<名前>`（`packages/shared/package.json` の `exports`）で、パッケージの中の import は相対パスで `.ts` まで書く。
tsconfig の `paths` は使わない。Node が解釈しないためである。
テスト用の共通部品（Firestore emulator の接続を作る `packages/shared/test/emulator.ts`）は、ほかのパッケージのテストから相対パスで import してよい。`exports` に出すと、本番のコードからも import できてしまうためである。

- `packages/shared`：撮影ジョブ・取り込み・画面で共通に使うもの
- `packages/capture`：ブラウザを動かす撮影と、その出力の取り込み（`ingest.ts`。ブラウザは使わず Firestore と GCS を読み書きする）。`src/poc/` は POC のコマンド（`pnpm vg`）が使うもので、`poc/cli.ts` は v1 で運用チームが手元で使うコマンド（`vg config`・`vg rediff`）の入口も兼ねる
- `packages/web`：画面
- ルートの `local/` と `compose.yaml`：手元の docker compose で使うもの（イメージの Dockerfile とビルドのスクリプト、撮る対象の固定サイト、その設定）。本番のビルドとデプロイからは使わない（`scripts/test/local-compose.test.ts` で固定）
- ルートの `scripts/`：デプロイ担当が手元で使う道具（`deploy.sh`・`build-base.sh` と、それが呼ぶ `deploy-firestore.ts`）。テストは `scripts/test/` に置く。パッケージではないので、道具は実行時に `@vg/shared` を import しない（型と、テストでの値の照合だけに使う）。パッケージの中の道具（計測など）は `packages/<名前>/scripts/` に置く

各パッケージの中は、処理の段階ごとに 1 ファイルにしている。
入出力の欄には、呼び出す先で行うものも含める。

| ファイル | 役割 | 入出力 |
|---|---|---|
| `shared/src/config.ts` | サイト設定と Mattermost の対応表のスキーマ、YAML の読み込み、`slot` の無い設定への枠の割り当て | ファイルを読む |
| `shared/src/site-generation.ts` | 設定の世代のスキーマと組み立て（id・枠の重複、無い枠、外した id を拒む）、移行の前の世代の読み替え | 無し |
| `shared/src/site-edit.ts` | 空き枠の選び方、サイトの足す・直す・外す・前の世代に戻すの計算、画面のフォームと設定の変換、公開でない宛先の見分け、サイト id の作り方 | 無し |
| `web/src/site-secrets.ts` | 枠の本番の Basic 認証の値と送り先の書き込み、枠の準備の記録（`slotPreparations`） | Secret Manager、Firestore、手元のファイル |
| `shared/src/site-changes.ts` | 画面からのサイトの変更の記録（`siteChanges`）と、監査ログの 1 行 | Firestore、標準出力 |
| `shared/src/config-store.ts` | 今の設定の世代の読み取りと、版を条件にした切り替え | `blob.ts` の口 |
| `shared/src/models.ts` | Firestore の文書の型、時刻の形の検査と `Date` への変換、URL の正規化と `pageKey`、文書 ID と GCS のパスの組み立て（v1。計画 3 章） | 無し |
| `shared/src/manifest.ts` | 撮影の出力（`manifest.json`）のスキーマと上限、一覧の切り方、書く前と取り込むときの検証（計画 2.1-4・2.1-5） | 無し |
| `shared/src/diff.ts` | 2 枚の画像の比較と、変化の領域の算出 | 無し |
| `shared/src/missing-file.ts` | ファイルかフォルダが無い（ENOENT）例外かどうかの判定 | 無し |
| `shared/src/assert-never.ts` | 判別共用体の枝を全て扱ったことを確かめる関数 | 無し |
| `shared/src/capture-input.ts` | 撮影ジョブへの入力（`config.json`）のスキーマとバイト列 | 無し |
| `shared/src/run-input.ts` | `vg-run` の入力の検証と runId の組み立て（`vg-run.yaml` の `validate_input` と同じもの。手元の実行役が使い、画面はキーの形と runId の組み立てだけを使う） | 無し |
| `shared/src/store.ts` | 実行の記録とロック（prepare・後始末・取り込みのフェンシング・finalize・完了確認）、通知と取り込みが読む文書、Workflows が直接行う読み書きと同じ条件の関数、Workflows・Cloud Run の差し替え口と本物の実装 | Firestore、Workflows・Cloud Run の API、`blob.ts` の口 |
| `shared/src/blob.ts` | ストレージの口（読む・上書きしない作成・上書き・版を条件にした上書き・有無・中継・写し）の型。版の形は実装が決める | 無し |
| `shared/src/blob-gcs.ts` | ストレージの口の Cloud Storage の実装。世代・412・404・再試行の扱いはここだけに置く | GCS |
| `shared/src/blob-local.ts` | ストレージの口の手元のフォルダの実装（開発用） | ファイルを読み書きする |
| `shared/src/platform.ts` | 基盤の選択（`VG_PLATFORM`）と、GCP のクライアントと手元の代わりの組み立て。プロジェクト ID・バケット名・region・Workflow の名前はここで決める。手元の Workflows の代わり（実行役の起動、実行 ID の形、pid での生存の確認）もここに置く | Firestore、GCS、Workflows・Cloud Run の API（クライアントを作る）、子プロセス（手元だけ） |
| `shared/src/runtime-env.ts` | 撮影と取り込みが自分を見分ける値（枠・実行名・task の番号）を環境変数から取る関数 | 無し |
| `shared/src/approvals.ts` | 承認・差し戻し・確認不要の判定（純粋関数）と記録（基準画像の CAS、ファイルの写し）、最新の判断、監査ログの 1 行と出し直し | Firestore、`blob.ts` の口、標準出力 |
| `shared/src/release.ts` | 本番デプロイの判定と「前」「後」の組の条件（純粋関数） | 無し |
| `shared/src/deployments.ts` | 本番デプロイの記録の部品（SHA の正規化、迂回の投稿の本文、迂回の投稿の送り直し） | Firestore |
| `shared/src/notifier.ts` | 通知の口。宛先の方針（人でなければ通知チャンネル、本人に届かなければ宛先を付けて通知チャンネル）と、環境変数（`VG_NOTIFY_KIND` で通知先の種類を選ぶ。無ければ Mattermost。`VG_PLATFORM=local` では投稿せずにログに出す）からの組み立て。vg-ops（集計・拒否の通知）と vg-web（迂回の投稿と記録の後の DM。計画 2.5）が使う | 通信する、標準出力 |
| `shared/src/login-records.ts` | Mattermost でログインした人の利用者 ID の記録（DM の宛先に使う） | Firestore |
| `shared/src/mattermost.ts` | Mattermost の配送（通知チャンネルへの投稿、本人あての DM、本文のエスケープ） | 通信する |
| `shared/src/webhook.ts` | `{ text }` を受ける webhook の配送（Slack と Mattermost の Incoming Webhook など。画像と本人あては無い）。PoC の投稿も、送る部分はこれを使う | 通信する |
| `capture/src/main.ts` | v1 の Job の入口。モードの振り分け（prepare・capture・ingest・finalize・check-daily・unlock・cleanup）、引数の検証、依存の組み立て（Secret Manager のほかの GCP のクライアントは `shared/src/platform.ts`）、`--self-check` | Firestore、GCS、Workflows・Cloud Run の API、通知先、ブラウザ、標準出力 |
| `capture/src/local-run.ts` | 手元の実行役。`vg-run.yaml` の代わりに、1 つの run を準備から集計まで動かす（`VG_PLATFORM=local` でだけ動く） | `main.ts` のモードと子プロセス、Firestore、標準出力・標準エラー |
| `capture/src/notify.ts` | 集計・拒否・止まりましたの文の組み立て（投稿は `shared/src/notifier.ts`） | 無し |
| `capture/src/urls.ts` | サイトマップの取得と解析、撮る URL の選び方 | 通信する |
| `capture/src/browser.ts` | ブラウザの起動と、書き込みの通信を止める設定。撮影の引数の型（`ShootSite`） | ブラウザ |
| `capture/src/shoot.ts` | 1 ページずつ開いて安定するまで撮る | ブラウザ |
| `capture/src/ingest.ts` | 撮影の出力の取り込み（vg-ingest の 1 つの task。manifest の検証、比較、results と shards の作成、artifacts への写し、通知用の画像） | Firestore、ストレージ（`blob.ts` の口） |
| `capture/src/notify-image.ts` | 通知に添付する画像（違いの周りの切り出しと、「前」「後」「違い」の並べ方） | 無し |
| `capture/src/rediff.ts` | `vg rediff`。保存済みの画像を、run を取り込んだときの閾値に上書きを重ねて比べ直し、判定が変わるページを数える（何も書き込まない） | Firestore とストレージ（`blob.ts` の口）を読む、プロセスの環境変数（`GOOGLE_CLOUD_QUOTA_PROJECT`）を書く、標準出力・標準エラー |
| `capture/src/poc/judge.ts` | ページの結果、見つからなくなったページ、採用で行うことの判定 | 無し |
| `capture/src/poc/result.ts` | ページの結果と run の結果の型、結果の並び | 無し |
| `capture/src/poc/run-id.ts` | `runId`（日本時間の `YYYYMMDD-HHmmss`）の型、組み立て、文字列の検査 | 無し |
| `capture/src/poc/baseline-key.ts` | 基準画像の鍵の型と組み立て | 無し |
| `capture/src/poc/site.ts` | サイト設定から、POC が撮る本番の設定を取り出す | 無し |
| `capture/src/poc/run.ts` | 撮る、比べる、結果を書くまでの流れ | ファイルを読み書きする、ブラウザ、通信する |
| `capture/src/poc/store.ts` | `data/` の置き場所、基準画像、採用（adopt） | ファイルを読み書きする |
| `capture/src/poc/report.ts` | 結果の画面（`report.html`）の組み立て | 無し |
| `capture/src/poc/notify.ts` | 通知の文と終了コード、Mattermost への投稿 | 通信する、標準出力 |
| `capture/src/poc/cli.ts` | コマンドの入口（`run`・`adopt`・`config check`・`config rebuild`・`config migrate`・`rediff`） | ファイルを読み書きする、ブラウザ、通信する、Firestore と GCS を読む、標準出力・標準エラー |
| `stub/stub.js` | 最初の構築で Cloud Run の Job と service を作るためのスタブ（イメージだけで使う） | 通信を受ける、標準出力 |
| `web/src/app.ts` | 本番の画面の入口と、手元用の入口も使う組み立て（利用者を確かめた後に、トップ・チェック結果・比較・本番デプロイの判定の画面と画像の中継を返す。状態を変える要求の `Origin` の検査と、判断の記録・一括承認・「本番に出した」の受け口。`--self-check`） | 通信を受ける、Firestore、ストレージ（`blob.ts` の口）、通知先、標準出力 |
| `web/local/reset-stale.ts` | docker compose の `vg` が画面より先に流す片付け。エミュレーターに run が無ければ、手元のフォルダの run のファイルを消す | Firestore を読む、ファイルを消す、標準出力・標準エラー |
| `web/local/bind.ts` | 手元用の画面が待ち受けるアドレスの決め方（`VG_LOCAL_BIND`）と、コンテナの中かの見分け | ファイルの有無を見る |
| `web/local/main.ts` | 手元用の画面の入口。ログインが無く、固定の利用者と http で動く。本番のイメージに入れないよう `src/` の外に置き、`src/` からは import しない | `web/src/app.ts` と同じ（通知先を除く）、子プロセス（実行役の起動） |
| `web/src/auth.ts` | 確かめた利用者の型と、メールの形 | しない |
| `web/src/iap.ts` | ヘッダーで利用者を確かめる口の型と、IAP の JWT の検証、公開鍵の取得・キャッシュ | 通信する |
| `web/src/login.ts` | Mattermost のログインの入口（ログインの前に答える経路、セッションと `Origin` の検査）。これより後に足した経路には、確かめた利用者のある要求だけが届く | しない |
| `web/src/login-token.ts`・`login-env.ts` | セッションと `state` の署名、起動のときのログインの方法の決定 | しない |
| `web/src/login-views.ts` | ログインの前に出す画面 | しない |
| `web/src/mattermost-login.ts` | Mattermost の code から、チームのメンバーかを確かめる | 通信する |
| `web/src/data.ts` | 画面が読む Firestore・GCS・サイト設定の口と、読む欄のスキーマ | Firestore、ストレージ（`blob.ts` の口） |
| `web/src/views.ts` | 画面の HTML と文言（`hono/html`。エスケープを外す書き方は使わない） | 無し |
| `web/src/deploy.ts` | 本番デプロイの判定に使う文書の読み取り（読み取り専用のトランザクション）、「本番に出した」の入力の検証と記録、記録の後の監査ログ・迂回の投稿・DM | Firestore、通知先、標準出力 |
| `web/src/release-page.ts` | 判定の画面（リリース前チェック：本番デプロイの判定）の描画 | 無し |
| `web/src/sites.ts` | サイトの一覧・足す・直す・状態・外すのルートと、設定を変える共通の手順（断る条件、記録、切り替え、重なったときのやり直し） | 通信を受ける、ストレージ（`blob.ts` の口）、Firestore、チェックの起動 |
| `web/src/site-views.ts` | サイトの画面の HTML と文言 | 無し |
| `web/src/http.ts` | 画面の応答のヘッダーと、HTML を返す関数 | 無し |
| `web/src/readable-url.ts` | 画面に出す URL の文字を、パーセントエンコードから読める文字に戻す（リンク先には使わない） | 無し |
| `web/src/static.ts` | 画面の CSS と、画面のスクリプト（スライダー、一括承認の送信、判断のフォームの二度押しの防止と書きかけの保存・離れるときの確認、比較の画面の前後の移動・画像の表示の切り替え・違いの色付けと注目） | 無し |

テストは各パッケージの `test/` に置く（`capture/test/poc/` は `src/poc/` のテスト）。

サイト設定は `config/sites/`、撮った画像と結果は `data/` に置く。
どちらも顧客の名前や URL を含むので、git の管理から外している（`config/sites/example.yaml` だけを管理する）。
社員のメールを含む Mattermost の対応表（`config/mattermost-users.yaml`）と、`vg config migrate` の出力をルートに置いたとき（`sites.json`）も外している。

## 手元のフォルダで v1 のジョブを動かす

`VG_PLATFORM=local` にすると、vg-ops・撮影・取り込み（`capture/src/main.ts`）と画面（`web/local/main.ts`）が、Cloud Storage の代わりに手元のフォルダを、Firestore の代わりにエミュレーターを使う。
`VG_PLATFORM` が無ければ GCP で動く。
エミュレーターと撮る対象のサイトまでまとめて起動するなら、「docker compose で動かす」の節を使う。

| 環境変数 | 値 |
|---|---|
| `VG_PLATFORM` | `local` |
| `VG_LOCAL_DIR` | 手元のフォルダ。ログイン情報と撮影画像が入るので、git が無視する `data/local` を使う |
| `FIRESTORE_EMULATOR_HOST` | Firestore のエミュレーター。`packages/shared/scripts/firestore-emulator.sh <コマンド>` が設定する |
| `VG_IMAGE_DIGEST` | 撮影のイメージの識別子。手元では何でもよいが、準備と撮影で同じ値にする（違うと撮らない） |
| `VG_SLOT`・`VG_JOB_EXECUTION`・`VG_TASK_INDEX` | 撮影と取り込みが、自分の枠・実行名・task の番号として読む（Cloud Run では自動で入る値を使う） |
| `VG_WEB_URL` | vg-ops だけ。通知の本文に付ける、結果画面へのリンクの origin（例: `http://localhost:8080`）。無ければリンクを付けない。http を受けるのは手元だけ |
| `PORT` | 画面だけ。待ち受けるポート。無ければ 8080 |
| `VG_LOCAL_BIND` | 手元用の画面だけ。待ち受けるアドレス。`127.0.0.1`（既定）か `0.0.0.0`。`0.0.0.0` は、コンテナの中（`/.dockerenv` か `/run/.containerenv` がある）でだけ受け付け、ホストの側で 127.0.0.1 にだけ公開して使う（`compose.yaml`）。コンテナの外では起動しない |
| `VG_LOCAL_EXEC_SUFFIX` | 画面が、起動した実行役に渡す値（実行 ID の後ろの部分）。手で設定しない |
| `VG_IAP_AUDIENCE`・`VG_IAP_PUBLIC_KEYS` | 本番の画面の入口（`web/src/app.ts`）を手元で試すときだけ。JWT の宛先（`/projects/<番号>/locations/<region>/services/<名前>` の形）と、確かめる公開鍵の JSON（`{"<kid>": "<PEM>"}`） |
| `VG_LOGIN_MATTERMOST_URL`・`VG_LOGIN_CLIENT_ID`・`VG_LOGIN_CLIENT_SECRET`・`VG_LOGIN_TEAM_ID`・`VG_LOGIN_ORIGIN`・`VG_LOGIN_SESSION_KEY` | 本番の画面の入口を、Mattermost のログインで起動するとき。6 つ全てが要り、`VG_IAP_AUDIENCE` とは一緒に渡せない。URL と origin は https だけなので、手元ではテスト（`web/test/login*.test.ts`。偽の Mattermost を使う）で確かめる |

`firestore-emulator.sh` はコマンドが終わるとエミュレーターを止め、中身も消えるが、`VG_LOCAL_DIR` のファイルは残る。
一連のモードは、1 回の起動の中で流す（例: `packages/shared/scripts/firestore-emulator.sh "$SHELL"` で開いたシェルの中）。
起動し直したら、フォルダの `capture/`・`artifacts/`・`baselines/` も消す（`config/` と `secrets/` は残してよい）。残すと、前の回の基準画像や config.json とぶつかって、承認や準備が失敗する。
通知は投稿せず、送るはずの本文と宛先を event `notify_local` のログに出す。`VG_NOTIFY_KIND`・`VG_MATTERMOST_*`・`VG_NOTIFY_WEBHOOK_URL` がシェルに残っていても読まない。
PoC のコマンド（`pnpm vg run`）は `VG_PLATFORM` を見ないので、`VG_MATTERMOST_WEBHOOK` があれば投稿する。
`VG_LOCAL_DIR` か `FIRESTORE_EMULATOR_HOST` があるのに `VG_PLATFORM` が無いか `gcp` のときは、本番につながないよう、v1 の入口（vg-ops・撮影・取り込み・画面）は起動せずに失敗する。
`vg rediff` にはこの検査が無く、エミュレーターのシェルでは、Firestore だけがエミュレーターにつながり、画像は `--project` の本物の Cloud Storage から読む。
「run が見つからない」などの結果が本番の状態に見えるので、エミュレーターのシェルでは使わない。

フォルダの中は、Cloud Storage のバケットと同じ配置を用途ごとに分けたものになる。

```
data/local/
  config/sites/active        今の設定の世代の名前
  config/sites/<世代>.json   設定（pnpm vg config migrate の出力）
  capture/ artifacts/ baselines/
  secrets/<名前>.json        撮るサイトのログイン情報（形は capture/src/secrets.ts の fileSource）
```

設定は次のように置く。
`config migrate` には、自分のサイト設定（`config/sites/` の `example.yaml` のほかのファイル）と、対応表（`config/mattermost-users.yaml`。空なら `users: {}`）が要る。

```sh
mkdir -p data/local/config/sites data/local/secrets
pnpm vg config migrate --slots s01,s02,s03 --out data/local/config/sites/g1.json
echo g1 > data/local/config/sites/active
```

`config migrate` は、サイト id の順に `s01` から枠を割り当て、`枠   <サイト id> → <枠>` を出す。YAML を直したら、もう一度流す。
ログイン情報のファイルの名前は、枠で始まるシークレットの名前にする（YAML に `vg-<サイト id>-stg-admin` と書いていても、`secrets/vg-<枠>-stg-admin.json`。対応は `作る <前> → <後>` に出る）。
本番の Basic 認証（`vg-<枠>-prod-basic.json`）は、画面でユーザー名とパスワードを入れると書かれる。手で書くなら、`value` に送り先の `origin` も書く（`{"vg-origin": "http://site", "value": {"username": "…", "password": "…", "origin": "http://site"}}`）。

モードを順に呼ぶのは、次の節の実行役が行う。
準備から承認と画像の表示までを通す例は `packages/web/test/local.test.ts` にある。

画面は、エミュレーターのシェルの中で次のように起動し、`http://localhost:8080` を開く。

```sh
VG_PLATFORM=local VG_LOCAL_DIR=data/local VG_CAPTURE_SLOTS=s01,s02,s03 node packages/web/local/main.ts
```

`VG_CAPTURE_SLOTS` は、サイトを割り当てる枠の一覧。渡さないと、画面でサイトを足すことも直すこともできない。

ログインは無く、判断は `dev@example.com`（記録の利用者 ID は `local:dev@example.com`）として記録される。
待ち受けは、既定では 127.0.0.1 だけで、`localhost` か `127.0.0.1` のほかの名前で開くと 403 になる。
画面からチェックを始めるボタンは、次の節の実行役を子プロセスで起動する。実行役のログは、画面のログに混ざって出る。
画面を止めても、動いている実行役は止まらない（端末の Ctrl-C は実行役にも届く）。残った run の片付け方は、次の節にある。

### 手元の実行役

`capture/src/local-run.ts` は、Workflows（`infra/workflows/vg-run.yaml`）の代わりに、準備 → 撮影 → 取り込み → 集計を順に動かす。
引数は `vg-run` と同じ JSON の入力で、検証も同じである。

```sh
packages/shared/scripts/firestore-emulator.sh "$SHELL"   # 開いたシェルの中で、次を打つ
export VG_PLATFORM=local VG_LOCAL_DIR=data/local
node packages/capture/src/local-run.ts '{"kind":"daily","env":"prod"}'
node packages/capture/src/local-run.ts '{"kind":"daily","siteId":"<サイト id>","env":"prod","idempotencyKey":"ops-try-1","triggeredBy":"ops:<メール>"}'
```

`VG_IMAGE_DIGEST` は無くてよい（`local` を使う）。
別の端末からも動かすときは、`firestore-emulator.sh` をもう一度起動せず、最初のシェルの `FIRESTORE_EMULATOR_HOST` と同じ値を設定する。エミュレーターが別になると、ロックが効かずに同じサイトを二重に撮り、落ちた run も見つからない。
同じエミュレーターを、別のコンテナや別の PC の実行役と共有しない。pid が見えないので、動いている run を落ちたとみなして片付けてしまう。

撮影の入力での終了コードは、途中の失敗で後始末に回ったときが 1（`sites/active` の置き忘れなど、サイトの設定を読めないときを含む）、入力か環境変数の誤りが 2、ほかは 0（拒否と、既にある run も 0）。結果は最後の `local_run_done` の行に出る。
`check-daily` と `unlock` の入力では、`main.ts` のそのモードの終了コードで終わり、`local_run_done` は出ない。
キーの無い `daily` の runId は日ごとに 1 つなので、同じ日の 2 回目は、既にある run として何も撮らずに終わる。撮り直すときは、新しい `ops-` のキーを使う。

Ctrl-C などで落ちた run は、動作中のまま残る。
確実に片付くのは、run を指定した `unlock` である。

- `node packages/capture/src/local-run.ts '{"kind":"unlock","runId":"<runId>"}'`。持ち主が動いているとみなしたときは、`unlock_skipped` を出し、何も外さずに 0 で終わる
- 別の runId で、同じサイトの同じ環境を撮っても片付く。ただし、落ちた run がそのサイトのロックを持っているときだけで、ロックを取る前に落ちた run は残る
- `check-daily` の入力も、落ちた run をまとめて片付ける（動いているとみなした run は残る）

実行役だけを `kill` したときは、撮影や取り込みの子プロセス（`main.ts capture`・`main.ts ingest`）が残る。残っていれば止めてから片付ける。残したまま撮り直すと、同じサイトを同時に撮ることになる（残った子の結果は取り込まれない）。

`main.ts unlock` を直接打っても、動作中のままの run は外れない。持ち主が動いているとみなせば `unlock_skipped` を出して 0 で終わり、止まっているとみなせば、撮影ジョブの取り消しで「手元では Cloud Run のジョブを操作できません」と失敗する。片付けには、上の実行役の `unlock` の入力を使う。

Workflows と違うのは次の点である。

| Workflows | 手元 | 理由 |
|---|---|---|
| サイトの撮影と取り込みの task を並べて動かす | 1 つの実行役の中では、1 つずつ順に動かす | 1 台の PC で全サイトのブラウザを同時に動かすと、重さで撮影が崩れる。画面から続けて起動すれば、実行役ごとに並んで動く |
| 起動してから実行名を記録する | 記録してから起動する | 名前を自分で決められるので、ロックを失っていれば撮り始めずに済む |
| サイトの失敗では、撮影ジョブを取り消してから次へ進む。取り消しも失敗すれば、起動を拒まれたときを除いて run を片付ける | 取り消さずに次へ進む | 失敗した時点で、子プロセスは起動していないか終わっている |
| サイトごとに、重複した撮影ジョブを取り消す | 最後の 1 回だけ | 二重の起動が起きない |
| 撮影は 4 時間、取り込みは 2 時間、vg-ops のモードは約 3 時間で待つのをやめる | 上限が無い | 撮影は自分の締め切りを持つ。ほかが固まったら手で止める |
| 取り込む一覧と取り込みの実行名の書き込みを、5 回までやり直す | 自分ではやり直さない | 相手が同じ PC のエミュレーターで、通信の失敗がまず起きない |
| `unlock` の結果に、run の状態と残ったロックを返す | 返さない（ログの `unlock_skipped` で見る） | 手元では Firestore を直接見られる |
| 実行が動いているかを Workflows に聞く | 実行 ID に入れた pid で見分ける | 使い回された pid は動作中とみなす（画面を起動し直した後は、古い実行の画面が「準備中」のままになることがある）。別のコンテナの pid は見えない |

エミュレーターは複合インデックスを検査しないので、手元で通っても、本番でインデックスが足りないことがある。

## docker compose で動かす

`compose.yaml` は、Firestore のエミュレーター・撮る対象の固定サイト・画面と実行役（`vg`）を起動する。
GCP のプロジェクトが無くても、撮影から承認の画面までを通して動かせる。

前提は次のとおりである。

- macOS の、コンテナを VM の中で動かす Docker（Docker Desktop・OrbStack）。Linux では Docker Engine 28.3.3 以上。
  28.0.0 より前の Linux の Engine では、同じ LAN の隣の端末が、127.0.0.1 に公開したポートに届く。28.3.3 より前では、firewalld の再読み込みの後に、同じことが起きることがある（CVE-2025-54388）。この画面にはログインが無い。
- ディスクの空き。イメージは合わせて 4 GB ほどになる（ベースのイメージ（OS・ブラウザ・フォント）が 2.6 GB、エミュレーターが 1.0 GB、残りが 0.2 GB）。
- TLS を中継する CA の下の端末では、`NODE_EXTRA_CA_CERTS` にその CA のファイルを設定しておく（無いと、ビルドの中の依存の取得が証明書のエラーになる）。
  撮影の Chromium は、その CA を信頼しない。中継される https のサイトは撮れない。

Node と pnpm、`pnpm install` は要らない（依存はイメージの中で入れる）。
確かめた環境は macOS の OrbStack（Docker Engine 29.8.2、Compose v5.5.0）だけである。Windows では確かめていない（`local/build.sh` は sh のスクリプトである）。

```sh
local/build.sh              # ベースのイメージと vg-local:dev を作る
docker compose up -d
docker compose logs -f vg   # 設定の検証の結果と、画面と、画面から起動した実行役のログ
```

`local/build.sh` を流す前に `up` すると、`vg-local:dev` が無いというエラーで止まる。

`http://localhost:8080` を開く（ポートは `VG_PORT` で変えられる）。
`vg` は起動のたびに、設定（既定は `local/config`）から設定の世代を作って `/data/config/sites/` に置き、エミュレーターに run が無ければ前の回のファイル（`capture/`・`artifacts/`・`baselines/`）を消してから、画面を起動する（`packages/web/local/reset-stale.ts`）。
設定の検証に落ちると、`up -d` は成功するが画面は起動せず、ブラウザは接続できない。理由は `docker compose logs vg` に出る。設定を直して `docker compose up -d` を打ち直す。
枠も、起動のたびに id の順で割り当て直す。サイトを足して後ろのサイトの枠がずれたら、ログの `枠   <サイト id> → <枠>` を見て、`/data/secrets/` のログイン情報のファイルの名前を直す。
画面の「サイト」で足した・直した設定は、`vg` を起動し直すと消え、`VG_CONFIG_DIR` のフォルダの設定に戻る。枠の数は `compose.yaml` の `VG_CAPTURE_SLOTS`（10 個）で決まる。
手元では、公開でない宛先（`http://site` や `host.docker.internal`）も画面から足せる。

変えた後に打つものは、次のとおりである。打たなければ、エラーは出ずに古いもので動き続ける。

| 変えたもの | 打つもの |
|---|---|
| `packages/*/src` | `local/build.sh && docker compose up -d` |
| ブランチ | `local/build.sh && docker compose up -d && docker compose restart vg`（違いが設定や `packages/web/local` だけだと、`up -d` は `vg` を作り直さない） |
| サイトの設定（`local/config` か `VG_CONFIG_DIR` の先）、`packages/web/local` | `docker compose restart vg` |
| `local/site` | 何も要らない（撮り直す） |

`VG_PORT` と `VG_CONFIG_DIR` は、付けた 1 回の `docker compose` にしか効かない。付けずに `up -d` を打つと、既定の値で `vg` が作り直される。続けて使うなら、ルートの `.env`（git の管理外）に書く。

撮影は、画面の「更新前を撮る」「デプロイ前を撮る」か、次のコマンドで始める。
実行役は `vg` のコンテナの中でだけ動かす（`docker compose exec` を使い、別のコンテナを作る `docker compose run` は使わない）。落ちた実行を pid で見分けるので、別のコンテナやホストの実行役とは、同じエミュレーターを使えない。

```sh
docker compose exec vg node packages/capture/src/local-run.ts '{"kind":"daily","env":"prod"}'
docker compose exec vg node packages/capture/src/local-run.ts '{"kind":"daily","siteId":"local","env":"prod","idempotencyKey":"ops-try-1","triggeredBy":"ops:dev@example.com"}'
```

`docker compose exec` で動かした実行役のログは、打った端末にだけ出る（`docker compose logs` には出ない）。
入力と終了コードは「手元の実行役」と同じである。
撮影の途中で落ちた run は、動作中のまま残る。runId は、実行役のログの `runId` か、画面の URL（`/runs/<runId>`）で分かる。次のように片付ける。

```sh
docker compose exec vg node packages/capture/src/local-run.ts '{"kind":"unlock","runId":"<runId>"}'
```

コマンドの `daily` では、最初の撮影は全て「新しいページ」になる。結果の画面で承認すると基準の画像になり、`local/site/` のファイルを書き換えて撮り直す（2 つ目のコマンドの `idempotencyKey` を変える）と、違いが出る。
画面から進めるなら、「更新前を撮る」→ `local/site/` のファイルを書き換える →「更新後を撮って比べる」の順に押すと、「後」の結果の画面に「変化あり」が出て、承認できる（「前」の結果には承認の操作が無い）。
リリース前チェックの「デプロイ後を撮って比べる」は、`local/site/version.txt` を別の 40 桁の 16 進に書き換え、その値をリリース ID に入力して押す（「前」と同じ版では組にならず、入力と違う版では 10 分待って拒否される）。

自分のサイトを撮るときは、設定のフォルダを `VG_CONFIG_DIR` で指す（`local/config` は git の管理下なので、自分のサイトの設定を置かない）。
フォルダの形は `config/` と同じ（`sites/*.yaml` と `mattermost-users.yaml`。`example.yaml` は除かれる）で、読み取り専用でマウントされる。
`mattermost-users.yaml` は clone に無いので、無ければ `users: {}` の 1 行で作る。
PC で動かしている開発中のサイトを撮るときは、`baseUrl` に `localhost` を書かない（コンテナの中では、コンテナ自身を指す）。Docker Desktop と OrbStack では `host.docker.internal` を使う。
ログイン情報は、環境変数や `compose.yaml` に書かず、コンテナの中のファイルとして置く（ファイルの名前は枠で始まる。枠は `docker compose logs vg` の `枠   <サイト id> → <枠>` に出る。形は上の節と同じ。`docker compose cp` は使わない。置き先の持ち主が合わず、実行役が読めないことがある）。
元のファイルは、リポジトリの外か、git が無視する `data/` に置き、入れた後に消す。

```sh
VG_CONFIG_DIR=./config docker compose up -d
docker compose exec -T vg sh -c 'umask 077; cat > /data/secrets/<名前>.json' < <ファイル>
```

撮った結果と承認は、エミュレーターが止まるまでのものである。
エミュレーターは止めると中身が消えるので、`down`・PC の再起動・`docker compose restart firestore` の後は、次の `vg` の起動で、撮った画像と基準の画像も消える（run の記録が無いのに画像だけが残ると、承認や準備が失敗するため）。最初の撮影からやり直しになる。
残るのは、設定の世代と、置いたログイン情報だけである（名前付きボリューム `vg-local_vg-data`）。

エミュレーターだけが落ちたとき（`docker compose ps -a` で `firestore` が止まっている）は、`docker compose up -d && docker compose restart vg` で戻す。`up -d` はエミュレーターを起こすだけで、`vg` を起動し直さない。
`vg` を起動し直す前に撮ってしまうと、前の回の基準の画像が残ったままになり、承認が失敗する。そのときは `docker compose down` の後に `up -d` でやり直す。

撮影の途中で `vg` を起動し直すと（`restart vg` など）、動いていた run が残る。起動し直した後は pid が振り直されるので、`unlock` が「持ち主が動いている」とみなして外さないことがある。そのときも `docker compose down` の後に `up -d` でやり直す。
止めたコンテナを起こすときも、`docker compose start` ではなく `up -d` を使う（エミュレーターが応答するまで `vg` の起動を待つ）。

片付けは次のとおりである。

```sh
docker compose down -v                                    # コンテナと、ログイン情報を含むボリュームを消す
docker image rm vg-local:dev vg-capture-base:local        # 手元で作ったイメージ（下の手順で vg-capture:local を作ったなら、それも）
docker system df                                          # 残りの使用量。作り直しでタグの外れたイメージは docker image prune で消える
```

エミュレーターと nginx のイメージも消すなら、`down -v` に `--rmi all` を付ける。
ビルドキャッシュは `docker builder prune` で消える（ほかのプロジェクトのキャッシュも消える）。

知っておく限界は次のとおりである。

- `vg` は `seccomp=unconfined` で動く。撮影は、非 root で sandbox 付きの Chromium を起動し、Docker の既定の seccomp ではこれが起動しないためである。
  Chromium の sandbox は本番と同じく有効で、コンテナの権限は `cap_drop: ALL` と `no-new-privileges` で絞っている。
  Linux では、Chromium の sandbox を破られた後の守りが、既定より薄い（Docker Desktop と OrbStack では、コンテナの外は VM である）。信頼できないサイトを撮るなら、VM の中で動かす。
- 自分だけが使う端末で動かす。画面にはログインが無く、同じ端末のほかの利用者も、承認と撮影の開始ができる。
- `compose.override.yaml` で公開するポートを足さない。画面にはログインが無く、エミュレーターには認証が無い。`VG_LOCAL_BIND=0.0.0.0` は、コンテナの外では受け付けない。Docker と Podman の目印のファイルで見分けるので、目印を置かない基盤のコンテナでは `0.0.0.0` を使えず、ホストのブラウザからこの画面を開けない。目印は、ネットワークがホストと分かれていることまでは示さない。ホストのネットワークを共有するコンテナ（`network_mode: host` など）では `0.0.0.0` を使わない。
- ポートを公開していないエミュレーターにも、ホストからは、コンテナの IP アドレスや名前で届く（Linux と OrbStack）。ホストの実行役やほかの道具を、そこに向けない。
- Ubuntu 23.10 以降のように、AppArmor が権限の無いユーザー名前空間を止める Linux では、撮影の Chromium が起動しないことがある（確かめていない）。
- `docker-container` ドライバーの builder を既定にしていると、`local/build.sh` の 2 つ目のビルドが、手元のベースのイメージを参照できないことがある。
- 手元の入口（`packages/web/local`）は作業ツリーのもの、`src` はイメージのものが動く。ブランチを替えたら、上の表のとおりに打つ。
- エミュレーターは複合インデックスを検査しない（「手元の実行役」の最後の段落）。

本番の撮影のイメージ（`packages/capture/Dockerfile`）は、compose では使わない。
このイメージを Artifact Registry 無しでビルドして確かめるときは、ベースを `BASE_IMAGE` で渡す。

```sh
docker build -f packages/capture/Dockerfile.base -t vg-capture-base:local packages/capture
docker build -f packages/capture/Dockerfile --build-arg BASE_IMAGE=vg-capture-base:local -t vg-capture:local .   # CA の下では --secret id=ca,src="$NODE_EXTRA_CA_CERTS" を足す
docker run --rm --security-opt seccomp=unconfined vg-capture:local node packages/capture/src/main.ts --self-check
```

## 設計の規範

設計の規範には [kamae-ts](https://github.com/iwasa-kosui/kamae-ts) を採用している。
kamae-ts は、関数型のドメインモデリングの原則を Claude Code のスキルとしてまとめたものである。
コードを書くときの `kamae` と、レビューするときの `kamae-review` を、v1.4.0 に固定して `.claude/skills/` に置いている。
人が読むときは、[原則の解説](https://iwasa-kosui.github.io/kamae-ts/ja/)を参照する。

このプロジェクトでの当てはめ方は次のとおりである。

- **状態は判別共用体で表す**：ページの結果や撮影の成否のように、取りうる状態が決まっているものは、クラスを使わず判別共用体で表す。
- **判定は純粋関数にし、入出力は端に寄せる**：比較、URL の選び方、通知の文、結果の画面のように、入力から結果が決まる処理は入出力を持たない関数にする。
  ブラウザ、ファイル、通信は、それを読んで判定に値を渡す側（`run.ts`、`store.ts`、`shoot.ts` など）に置く。
  判定を純粋関数に分けておくと、ブラウザもファイルも使わずに全ての分岐を単体テストで確かめられる。
- **予想される失敗は Result 型で返す**：サイトマップを取得できなかった、設定が規則に合わない、のように、利用者に伝えて扱いを決める失敗は Result 型で返す。
  Result 型には [byethrow](https://github.com/praha-inc/byethrow) を使う。
  Result をただのオブジェクトと関数で扱うので、kamae の「クラスを避ける」とそろうためである。
  使うパッケージの `package.json` にまだ無ければ、Result を返す変更で足す。
  1 ページの撮影は、ページの失敗（タイムアウトを含む）と 5xx なら 2 回まで再試行する。
  `docs/poc.md` 3.2-7 で「それでも失敗したら、5xx は `http_error`、それ以外は `error` にして次のページへ進む」と決めているので、その失敗は例外にせずページの結果にする。
  ファイルが壊れている、のような予想していない失敗は例外のまま投げ、`cli.ts` の入口で受ける。
- **外から来る値は境界でスキーマに通す**：サイト設定、`data/` から読み戻す JSON、環境変数、HTTP の応答は、zod のスキーマで検証してから使う。
  内側では型を信じ、`as` による型の表明は `as const` と `as const satisfies` に限る。
- **テストのデータは `as const satisfies` で書く**：判別子のリテラル型が広がらず、型の変更にテストが追従する。

個人情報は扱わないので、kamae の PII の保護（`Sensitive<T>`）は使わない。
この 2 つの決定（byethrow と PII の確認の停止）は `.claude/rules/` に書いてある。
Claude Code が起動時に読み込み、kamae のスキルも最初の手順（Step 0）で読んで解釈する。
rules の書式は、原典の [`rules/README.md`](https://github.com/iwasa-kosui/kamae-ts/blob/v1.4.0/rules/README.md) を見る（スキルの中の `../../rules/` へのリンク先は写していない）。

### 規範から外すとき

kamae の原則は推奨であり、外すときはその箇所に理由をコメントで書く。
たとえば `diff.ts` は、40MP の画像を画素ごとに扱うので、命令的なループと変更可能な配列を使う。
`map` や `filter` で書くと画素の数だけ関数を呼び、中間の配列を作るので、40MP の画像では時間とメモリが増えるためである。

既存のコードには、この規範から外れている箇所が残っている。
一覧はラベル `kamae` の issue にあり、該当の箇所に手を入れるときに合わせて直す。

### kamae-ts の版を上げる

```sh
find .claude/skills/kamae .claude/skills/kamae-review -mindepth 1 ! -name LICENSE -delete
gh skill install iwasa-kosui/kamae-ts kamae --pin <版> --agent claude-code --scope project -f
gh skill install iwasa-kosui/kamae-ts kamae-review --pin <版> --agent claude-code --scope project -f
```

依存と同じく、公開から 1 週間経った版を選ぶ。
先に消すのは、`gh skill install` が上書きするだけで、新しい版で無くなったファイルを消さないためである。
`-f` は、フォルダが残っているとインストール済みとみなされ、何も入らないために付ける。
`--pin` で入れたスキルは `gh skill update` の対象から外れるので、版は上げる PR でだけ変わる。

`gh skill install` は kamae-ts の LICENSE を写さないので、2 つのスキルのフォルダの `LICENSE` は消さずに残す。
上げた版のルートの LICENSE と著作権表示・本文を見比べ、変わっていれば合わせたうえで、1 行目の版を上げた版に書き換える。
上げる PR では、差分のうち原則が変わった箇所を確かめ、既存のコードの扱いを変える必要があるかを書く。

## コメントとコミットの書き方

- **コード**：どう動くか（How）が読み取れるように書く。
- **テスト**：何をするものか（What）を、仕様として日本語のテスト名で書く。
- **コミットメッセージ**：なぜその変更をするか（Why）を書く。形式は日本語の conventional commits（`feat:`、`fix:`、`refactor:`、`docs:`、`chore:`）。
- **コードコメント**：なぜその実装を採らなかったか、あえてしていないこと（Why not）を書く。次の行の説明や変更の経緯は書かない。

## レビュー

- レビューは「課題がある前提で反証を試みる」形で行い、指摘には判定と根拠を付ける。
  コードの設計は `kamae-review` のチェック項目で確かめる。
- その場で直さないと決めた指摘は、low や nits も含めて全て issue にする。
  issue が無いと、着手するかを判断する機会すら生まれないためである。
  ただし、攻撃の手順か、動いている環境の弱点を含む指摘は、重大度によらず issue にせず、`SECURITY.md` の「メンテナーの扱い」に従う。
  このリポジトリは公開なので、issue にすると直る前に攻撃の手がかりを公開するためである。
