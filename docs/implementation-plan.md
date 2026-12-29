# visual-guardian 実装計画（v1）

この計画は、`docs/spec.md`（v1 仕様）をどう実装するかを定めます。仕様と食い違う場合は仕様に従います。本書では仕様の章を「§」で表します。通知の記述は、断りが無ければ Mattermost に送る環境のものです（webhook に送る環境での違いは §5.7）。読み手は、このリポジトリを保守する運用チームです。

## 0. 方針

- まず、1 サイトを本番で毎日撮影し、Mattermost に通知するところまでを一通り動かします（P2）。ログイン、リリース前チェック、承認画面はその後に足します。
- 本番を壊さないための制約（§5.3）は、最初の段階から入れます。最初に撮るのが本番サイトだからです。
- コードは TypeScript で書きます。
  - Node の型ストリップを使い、ビルドはしません。Node 22.18 以上か 24 なら、`node src/x.ts` がそのまま動きます。
  - `tsc --noEmit` は型チェックにだけ使います。
  - tsconfig には `erasableSyntaxOnly: true` を指定し、enum と JSX は使いません。
  - 画面の HTML は、`hono/html` のタグ付きテンプレートで組みます。
- テストには Node 標準の `node:test` を使います。テスト用のフレームワークは入れません。
- 依存するパッケージは次に限ります。連結成分（近い差分をまとめる処理）と glob は数十行で書けるので、自前で書きます。
  - `playwright` `pixelmatch` `pngjs` `zod` `yaml`
  - `@praha/byethrow`（Result 型。`docs/development.md`）
  - `@google-cloud/firestore` `@google-cloud/storage` `@google-cloud/workflows` `@google-cloud/secret-manager`
  - `graphql`（`allowPost` の本文の解析。§5.3）
  - `google-auth-library` `hono` `@hono/node-server`
- パッケージ管理は pnpm workspace にします。`pnpm-workspace.yaml` の `minimumReleaseAge` で、公開から 1 週間（10080 分）経っていない版を推移的な依存まで入れないためです。npm は使いません。イメージと GitHub Actions には、`package.json` の `packageManager` の版の pnpm を入れます。

## 1. リポジトリ構成

```
visual-guardian/
├─ package.json                 # packageManager, scripts (test / typecheck / check:config)
├─ pnpm-workspace.yaml          # packages, minimumReleaseAge
├─ pnpm-lock.yaml
├─ tsconfig.json                # module nodenext, noEmit, erasableSyntaxOnly, allowImportingTsExtensions
├─ config/sites/*.yaml          # 最初の設定の世代を作るためのサイト設定（§4.1。このリポジトリは example.yaml だけ。実際の設定は運用する組織の複製で git add -f して追跡する）
├─ packages/
│  ├─ shared/src/
│  │  ├─ config.ts              # zod スキーマ、YAML 読み込み、サイト単位の configHash
│  │  ├─ models.ts              # Firestore の型、URL の正規化と pageKey、文書 ID と GCS パスの組み立て
│  │  ├─ diff.ts                # pixelmatch → 位置ずれの許容 → 膨張 → 連結成分 → 判定 → 赤枠画像
│  │  ├─ manifest.ts            # 撮影の出力（manifest.json）のスキーマと上限の検証。撮影ジョブが書き、vg-ops が検証する
│  │  ├─ blob.ts                # ストレージの口（実装は blob-gcs.ts と、手元のフォルダの blob-local.ts）
│  │  ├─ platform.ts            # 基盤の選択と、GCP のクライアントの組み立て
│  │  ├─ store.ts               # ロックと共通の後始末、冪等な run の作成、finalize
│  │  ├─ approvals.ts           # 承認・差し戻し・確認不要の記録と基準画像の CAS、監査ログの 1 行と出し直し
│  │  ├─ release.ts             # リリース前チェックの組み合わせと、本番デプロイの判定（純粋関数）
│  │  ├─ notifier.ts            # 通知の口と宛先の方針。vg-ops と vg-web が投稿に使う
│  │  ├─ mattermost.ts          # Mattermost の配送（fetch + FormData）
│  │  ├─ webhook.ts             # `{ text }` を受ける webhook の配送（Slack の Incoming Webhook など）
│  │  └─ deployments.ts         # 本番デプロイの記録の部品（SHA の正規化、迂回の投稿の本文と送り直し）
│  │  test/*.test.ts
│  ├─ capture/
│  │  ├─ Dockerfile.base        # Playwright 公式イメージ@digest + fonts-noto-cjk（基盤の更新のときだけビルド）
│  │  ├─ Dockerfile             # FROM <ベースイメージ>@sha256:<d>（ダイジェストはこのファイルに書く）
│  │  ├─ src/main.ts            # Job のエントリ。args[0] = prepare|capture|ingest|finalize|check-daily|unlock|cleanup（capture は枠別の vg-cap-<枠>、他は vg-ops で動く。イメージは同じ）
│  │  ├─ src/ingest.ts          # ingest モード。シャードごとの task で撮影の出力を取り込む（検証、比較、results の作成、artifacts への写し。vg-ops）
│  │  ├─ src/browser.ts         # コンテキストの生成（§5.2-3 と §5.3 の制約一式）
│  │  ├─ src/secrets.ts         # シークレットの読み込みと、vg-pin・vg-origin の検証（§6）
│  │  ├─ src/shoot.ts           # URL 収集、ログイン、安定化、撮影、記録（capture バケットにだけ書く。Firestore には触れない）
│  │  ├─ src/notify.ts          # 通知の文の組み立て（投稿は shared/src/notifier.ts）
│  │  ├─ src/rediff.ts          # 保存済みの画像を別の閾値で比べ直す（vg rediff。運用チームが手元で使う）
│  │  ├─ src/poc/cli.ts         # pnpm vg の入口（PoC の run・adopt と、運用チームが手元で使う config・rediff）
│  │  └─ test/fixture/*, test/*.test.ts
│  └─ web/
│     ├─ Dockerfile             # node:24-slim
│     ├─ src/app.ts, iap.ts, login*.ts・mattermost-login.ts（Mattermost のログイン）, data.ts, views.ts, static.ts, deploy.ts（本番デプロイの判定の読み取りと記録）, release-page.ts（判定の画面）
│     ├─ local/main.ts         # 手元用の画面の入口（本番のイメージに入れない。§5.8）
│     └─ test/*.test.ts（e2e.test.ts を含む）
├─ infra/                       # main.tf iam.tf data.tf run.tf audit.tf monitoring.tf budget.tf variables.tf versions.tf terraform.tfvars
│  └─ workflows/vg-run.yaml
├─ scripts/deploy.sh            # 本システムのデプロイ（デプロイ担当が手元で実行。10 章）
├─ scripts/delete-site.sh       # サイトの削除の掃除（デプロイ担当が手元で実行。P7 の runbook）
├─ .github/workflows/ci.yml     # テストと静的検査だけ。GCP の権限を持たない
└─ docs/spec.md concept.md implementation-plan.md runbook.md
```

import の規約は次のとおりです。tsconfig の `paths` は使いません。Node が解釈しないためです。

- パッケージをまたぐときは、`@vg/shared` の package `exports` から `.ts` を直接指します。
- 相対 import は、拡張子 `.ts` まで書きます。

## 2. 実行の仕組み

撮影を起動する経路は、Cloud Workflows の `vg-run` を通るものだけです。ジョブ（共通の `vg-ops`・`vg-ingest` と、枠別の撮影ジョブ `vg-cap-<枠>`。同じイメージで、サービスアカウントと Job の定義が違う）を引数の上書き付きで起動できるのは、`vg-run` のサービスアカウント `vg-launcher` だけです（4 章）。

ブラウザを動かす `vg-cap-<枠>` は、撮影して出力を capture バケットの自分の枠のフォルダに置くだけで、Firestore、artifacts、baselines には触れません。比較、results の作成、Firestore への書き込み、通知は、ブラウザを持たない `vg-ops` が、その出力を検証してから行います（§4、§5.5）。

`vg-run` を起動するのは、Scheduler、Web 画面、運用チームの手動操作だけです。リリース前チェックも画面から起動します。GitHub Actions は GCP の権限を持たず、`vg-run` を起動しません（§3、§7）。

### 2.1 `vg-run` の手順

1. **入力を検証する**
   - `kind` は `daily | release-before | release-after | update-before | update-after | check-daily | unlock` のどれかに限ります。本番デプロイの記録は撮影を伴わないので、`vg-run` を通さず画面が直接書きます（2.5）。
   - `siteId` と `siteIds` の各要素は `^[a-z0-9]+$`、`env` は `prod|stg` に限ります。`daily` は `env: prod` だけを、`release-before` と `release-after` は `env: stg` だけを受け付けます。本番で撮った `release-after` が判定の集計に混ざらないようにするためです。サイトが `kind: app` であることは、設定を読む prepare で確かめます（2.1-2）。`daily` では `environments` に `prod` が無いサイトを対象から外します。`all` はサイト id に使えない予約語です（§4.1）。`unlock` は `runId` か、`siteIds`（1 件以上）と `env` の組を必須にします。`unlock` だけは `assumeNotFoundEnded`（真偽値。運用チームが明示したときだけ、開始から 90 日以内の `NOT_FOUND` も終わったとみなす。2.2）を受け付けます。
   - `siteId` と `siteIds` の各要素は 20 文字までです（§4.1）。
   - `idempotencyKey` は、`ops-` なら `^ops-[A-Za-z0-9-]{1,66}$`（キー全体を 70 文字以内）、`ui-` なら `^ui-[0-9a-f-]{36}$`（画面が作る UUID）に限る（接頭辞を必須にし、runId 全体を 100 文字以内に収める。3.1 の表）。`daily-` のキーは入力では受け付けません。`releaseId` は `^[0-9a-f]{40}$`（vg-web は前後の空白を除き、小文字に直してから検証して起動する。判定の対象の SHA も同じ）、`beforeRunId` は `^[A-Za-z0-9-]{1,100}$` に限ります。
   - `update-after` と `release-after` は `beforeRunId` を、`release-after` は `releaseId`（STG に入れた commit SHA）を必須にします。`release-before` は `releaseId` を受け付けません（「前」は STG の版を記録するだけ。§5.1）。`daily`・`check-daily`・`unlock` 以外は `idempotencyKey` を必須にします。runId は、`vg-run` がこの段階で組み立てて（3.1）、prepare に渡します。Cloud Run Jobs は値を返せないので、Workflows が `runs/{runId}` を読み、例外経路で後始末を起動するには、runId を先に知っている必要があるためです。
   - `daily` の要求は、キーで次のように扱います。
     - キーが無い（Scheduler）: `vg-run` が JST の日付で `daily-<YYYYMMDD>-1` を作ります。番号が 2 以上の `daily-` キーは作りません。
     - `ops-` のキーがある（運用チームの撮り直し）: runId は、`siteId` を 1 つ指定すれば `ops-<siteId>-<キーの ops- 以降>`（そのサイトだけを撮り直す）、指定しなければ `ops-all-<キーの ops- 以降>` です（3.1 の表）。
     - `ui-` のキー: 拒否します。
     - `acceptShrink: true`（縮小を受け入れる。§5.2-1）は、`ops-` のキーがあり、`siteId` を 1 つ指定した `daily` だけで受け付けます。それ以外の要求に付いていれば、入力の検証で拒否します。
   - `triggeredBy` は、`check-daily`・`unlock` とキーの無い `daily`（Scheduler）以外で必須にします。画面からの起動では vg-web が、ログインで確かめたメール（IAP か Mattermost）を入れます。運用チームが `gcloud` で起動するときは `ops:<実行者のメール>`（`^ops:[^@\s]+@[^@\s]+$`）を必須にします。画面からの値は `^[^@\s]+@[^@\s]+$` に限ります。§5.1 の「既定の前」は、リリース前チェックでこの値を使って本人の「前」を選びます。Scheduler の `daily` は `system:scheduler` を `vg-run` が入れます。
     
     `daily-` のキーは入力では受け付けません。外から未来の日付の `daily-` キーを作って、その日の毎日の見守りを止められないようにするためです。
   - 種類ごとに受け付けるキーを決め、表に無いキーが付いている要求と、必須のキーが欠けた要求を拒否します（`infra/workflows/vg-run.yaml` の `keySets`）。書き間違えたキーを黙って無視しないためです。入力を組み立てる側（vg-web、運用チームの `gcloud`）は、この表のキーだけを付けます。Workflows を通らない手元の実行役のために、同じ検証と runId の組み立てを `packages/shared/src/run-input.ts` にも持ち、`scripts/test/vg-run.test.ts` が YAML と照合します。

     | 種類 | 必須のキー | 必須でなく受け付けるキー |
     |---|---|---|
     | `daily`（キー無し。Scheduler） | `kind`, `env` | 無し |
     | `daily`（`ops-` のキー） | `kind`, `env`, `idempotencyKey`, `triggeredBy` | `siteId`, `acceptShrink` |
     | `release-before`・`update-before` | `kind`, `siteId`, `env`, `idempotencyKey`, `triggeredBy` | 無し |
     | `release-after` | `kind`, `siteId`, `env`, `idempotencyKey`, `triggeredBy`, `releaseId`, `beforeRunId` | 無し |
     | `update-after` | `kind`, `siteId`, `env`, `idempotencyKey`, `triggeredBy`, `beforeRunId` | 無し |
     | `check-daily` | `kind` | `env`（受け付けるが使わない） |
     | `unlock` | `kind` | `runId`, `siteIds`, `env`, `assumeNotFoundEnded` |

     - 値が `null` のキーは、表に無いキーの判定では付いているものとして拒否し、必須のキーの判定では欠けているものとして拒否します。入力を組み立てる側は、使わないキーを `null` で残さず、付けません。
     - キーの無い `daily` は `siteId` を受け付けません。`siteId` を受け付ける `daily` は `ops-` のキーのものだけで、`acceptShrink: true` は `siteId` も要ります。
     - `release-*`・`update-*` は `siteId` を必須にします。
     - `unlock` は表のキーに加えて、`runId` か、`siteIds` と `env` の組のどちらか一方を必須にします（入力の検証の 2 つ目の項目）。
   - 撮影ジョブに渡すのは、検証した値と、この Workflows の実行 ID（`sys.get_env("GOOGLE_CLOUD_WORKFLOW_EXECUTION_ID")`）から組み立てた `args` だけです。環境変数は上書きしません。実行 ID はロックのフェンシングトークンと、撮影ジョブの実行の見分け（2.2 の手順 2）に使います。
   - `check-daily` と `unlock` は、ここから先の prepare・capture・finalize を通りません。`vg-ops` を `args: [check-daily, --exec=<execId>]` か `args: [unlock, --run=<runId>, --sites=<siteIds>, --env=<env>, --exec=<execId>, --assume-not-found-ended?]`（task 1 つ。`--run` か `--sites` と `--env` のどちらかを指定。入力の `assumeNotFoundEnded` が真のときだけ最後の引数を付ける）で起動し、終わるのを待って、その結果を返すだけです。run は作りません。
   - どちらも、二重に起動されても害はありません。check-daily の各処理（2.4）と共通の後始末（2.2）は、状態を確かめてから書くトランザクションなので、2 つ目は何もしないか、同じ結果になります。
2. **prepare**（`vg-ops` を `args: [prepare, kind, runId, siteId, env, execId, triggeredBy, releaseId, beforeRunId, acceptShrink]`、task は 1 つで起動する。引数はいつも 10 個で、無い値（`siteId`・`releaseId`・`beforeRunId`）は `_`、`acceptShrink` は `true` か `false` を入れる。`_` はどの値の書式にも当たらない）
   - 最初に、要求の対象が設定（`sites/active` が指す世代）にあることを確かめます。設定に無い `siteId`、そのサイトの `environments` に無い `env`、本番の無いサイトだけを指定した `daily`、`kind: app` でないサイトの `release-*` は、`rejectReason: unknown_target` で拒否します（Workflows の入力検証は書式しか見ないため、運用チームが `gcloud` から送った要求をここで止めます）。
   - `vg-run` から受け取った runId を使います。既にある `runs/{runId}` の `kind` か環境が要求と違えば、`rejectReason: key_conflict` で拒否します（§5.5。サイトは runId に含まれるので比べません。キーの無い毎日の見守りの `daily-` はサイトを指定できません）。このとき既にある run には書かず、`prepareOutcomes/{execId}` に拒否を書きます（2.1-3）。
   - 同じ runId の run が既にあれば、何もせず、その `state` と `rejectReason` を返します（§5.5「排他制御と冪等」）。`active` の run もそのまま返すので、同じ要求が重なっても撮影は 1 回だけです。Workflows が止まって `active` のまま残った run は、check-daily と unlock が `failed` にします（2.2）。
   - 無ければ `create()` で `state: active` の run を作り、撮影に進みます。run を作るトランザクションの中で `systemLocks/deploy` を読み、デプロイのロックがあれば run を作らず `rejectReason: deploying` で拒否します（`prepareOutcomes` に書く。§5.5、10.2）。

   - prepare は、run の状態（`runId`、`state`、`rejectReason`、結果画面の URL）を `runs/{runId}` に書き、あわせて、この prepare の結果（`runId`、`outcome`: created / existing / rejected、`rejectReason`）を `prepareOutcomes/{execId}` に書きます。run の作成と `prepareOutcomes/{execId}` の作成は同じトランザクションで行い、トランザクションの最初に `prepareOutcomes/{execId}` が既にあれば、run と `prepareOutcomes` は書きません。コネクタが prepare の起動を再試行して、同じ `execId` の prepare が二重に動くことがあるためです（2 つ目が「既にある run」と見て別の結果を書いたり、`create()` の衝突で失敗したりしないようにする）。後から動いた prepare も、続くロックの取得と `config.json` の作成を最後まで行ってから、その内容を返します。どちらも同じ run と同じ実行 ID に対しては何度行っても同じ結果になります。先に返った方で Workflows が進んでも、ロックと `config.json` が揃う前に撮影ジョブを起動しないためです。Workflows はこの 2 つを読みます（2.1-3）。`vg-run` は、どの経路で終わっても、この状態を戻り値として返します。画面は、この状態と `runs/{runId}` を読んで表示します。

   - シャード（サイト × 環境）ごとにロックを取ります。ロックに期限は持たせず、持ち主の生存で判断します（2.2）。ロックが無いか、`runId` が自分の run なら取り、`workflowExecution` に自分の実行 ID を書きます。別の run が持っているときは、先にその run の `state` を見ます。`active` でなければ、Workflows API を呼ばずに、その run に共通の後始末（2.2 の手順 2〜4）を行ってから取ります。`active` なら、その run の `workflowExecution` を Workflows API（`workflows.viewer`）で調べ、状態が `SUCCEEDED`・`FAILED`・`CANCELLED` か、`NOT_FOUND` で run の `startedAt` から 90 日を過ぎているときだけ（実行の履歴は完了から 90 日保持されるので、開始から数えれば安全側）終わったとみなして、後始末をしてから取ります。`ACTIVE`・`QUEUED` は動作中なので取りません（`running`。毎日の見守りでは `busy`）。`UNAVAILABLE`・未知の値・呼び出しの失敗も動作中とみなして取らず、`lock_check_failed` にします（安全側。https://docs.cloud.google.com/workflows/docs/reference/executions/rest/v1/projects.locations.workflows.executions ）。この判定は `store.ts` の 1 つの関数（`workflowLiveness`）で行い、check-daily と手動の unlock の手順 1（2.2）も同じ関数を使います。取るトランザクションでは `runs/{runId}.state` が `active` であることも確かめ、違えば取らずに終わります（後始末が先に `failed` にした run の prepare が、止まり損ねて後からロックを取るのを防ぐ）。
     - 毎日の見守りは、取れなかったシャードを撮影の対象から外し、`shards/{shardId}` を `status: busy`（確かめられなかったときは `status: lock_check_failed`）で書きます。finalize は、このシャードを「確認できなかった（別のチェックが実行中／ロックの状態を確かめられなかった）」として集計し、`lock_check_failed` のシャードがあれば `event="lock_check_failed"` を出します（アラート。§7）。
     - それ以外の種類は、取れなければ `state: rejected`、`rejectReason: running`（確かめられなかったときは `lock_check_failed`）を書いて終了します。
   - `no_valid_before` は、run を作るトランザクションの中で組の条件を確かめた時点で決まります（2.3）。このときは run を `state: rejected`、`rejectReason: no_valid_before`（満たさなかった条件を `failedCondition` に入れる）で作って終わり、ロックを作りません。後始末は要りません。
   - `runs/{runId}` を最初に終わりの状態（`finalized`・`failed`・`rejected`）にする書き込みでは、同じ書き込みで `completedAt` にサーバーの時刻（`serverTimestamp`）を入れます（§5.6）。`completedAt` は以後変えません。`finalized` から `notified` への書き込みでも変えません。
   - `update-after` と `release-after` は、run を作るトランザクションの中で、指定した「前」が組の条件（2.3）を満たすことを確かめます。1 つの「前」を何度でも使えるので、「前」と「後」の対応を縛る記録は作りません（§5.1）。
   - シャード（サイト × 環境）の一覧を、設定から `runs/{runId}.shards` に書きます。URL の収集、サイトマップの確認、`versionUrl` の確認は、そのサイトの認証情報が要るので、prepare ではなく撮影ジョブの最初に行います（2.1-4）。`vg-ops` はログイン情報のシークレットを読めないためです。
   - 撮影ジョブに渡す設定を、サイトごとに入力フォルダの `gs://<p>-capture/<枠>/in/runs/<runId>/config.json` に、上書きできない作成（`ifGenerationMatch: 0`）で書きます。412（既にある）なら、そのオブジェクトを読んで中身が同じことを確かめ、同じならその generation を使い、違えば prepare を例外で終えます。コネクタが prepare の起動を再試行して prepare が二重に動いても、片方が書いた世代をもう片方が上書きして無効にしないためです（https://docs.cloud.google.com/workflows/docs/connectors ）。中身は同じ run の設定から決まるので、二重に動いた prepare は同じ中身を書きます。書いた（または使う）オブジェクトの generation を `runs/{runId}.configGenerations.<siteId>` に記録し、撮影ジョブには引数で渡します。入力フォルダは撮影ジョブからは読むだけなので、侵害された撮影ジョブが予測できる runId の `config.json` を先に置くことはできません（§4.1）。中身は、`runs.configSnapshot` のそのサイトの分、`runId`、`kind`、`env`、`imageDigest`、`fixedTime`、`releaseId` と「前」の `stgVersionBefore`（`release-after` のときだけ必須で、ほかの種類は持てない。`update-after` は版を確かめないので持たない）、そのサイト・環境で基準画像がある URL の一覧（§5.2-1 の並べ方に使う。撮影ジョブは baselines を読めないため）です。この一覧はトランザクションの外でスナップショットとして読み（トランザクションの中で数千件の `baselines` を読むと、承認の CAS と競合するため）、run を作るトランザクションの中で `runs/{runId}/baselineUrlChunks/{siteId}_{n}`（正規化した後の UTF-8 で 1 文書 900KiB 以下になるように分ける。Firestore は文書の大きさを UTF-8 のバイト数で数え、上限は 1MiB のため。https://firebase.google.com/docs/firestore/storage-size ）に保存し、run には件数とハッシュ（`baselineUrlCount.<siteId>`、`baselineUrlHash.<siteId>`）だけを記録します。`config.json` は必ずこの保存した一覧から作ります。prepare が run のコミットの後、`config.json` を作る前に落ちて再試行されても、あいだに入った承認で一覧が変わらないためです（https://firebase.google.com/docs/firestore/manage-data/transactions ）。全サイトの一覧を run の文書そのものに入れると、Firestore の 1 文書の上限（1MiB）や、Workflows がその文書を読んだときの変数の上限（512KB）を超えうるためです（https://docs.cloud.google.com/workflows/quotas ）。`config.json` の作成で 412 が返ったときは、既にある `config.json` の中身が run と `baselineUrlChunks` から作った中身と同じことを（一覧はハッシュで）確かめてその generation を使い、違えば prepare を例外で終えます。撮影ジョブは設定のバケットを読まず、これだけを使います。
3. **シャード一覧を読む**
   - Workflows は、Firestore コネクタ（`googleapis.firestore.v1.projects.databases.documents.get`）で、まず `prepareOutcomes/{execId}` を読みます。Firestore の文書を読むときは、いつも `mask.fieldPaths` で使うフィールド（`state`、`rejectReason`、`workflowExecution`、`shards`、`jobExecutions`、`ingestShards`、`ingestExecution` など）だけを読みます。文書全体を変数に読むと、Workflows の変数の上限（512KB）に当たりうるためです。`outcome: rejected`（`key_conflict` を含む）なら、その拒否を返して終わります。そうでなければ `runs/{runId}` を読みます。
   - `runs/{runId}.workflowExecution` が自分の実行 ID と一致すれば、prepare が新しく作った run です。一致しなければ（既にあった run）、ここでその状態を返して終わります。`state: rejected` なら、その状態を返して終わります。
   - 撮る `shards` が 0 件（全てのシャードが別のチェックの実行中）なら、capture を飛ばして finalize に進みます。Cloud Run Jobs の task 数は 1 以上でなければならないためです。
   - そうでなければ、撮るシャードをサイトごとにまとめます。
4. **capture**（サイトごとに、そのサイトの枠のジョブ `vg-cap-<枠>`（枠は、prepare が run に書いた `slots` から取る）を `args: [capture, runId, execId, configGeneration]`、`taskCount` はそのサイトのシャードの件数、`parallelism` は 1 で起動する。サイトが複数のとき（毎日の見守り）は、Workflows の `parallel` の `for` で同時に起動し、それぞれを待つ）
   - `parallel` の `for` の枝ごとに `try/except` を書きます。ある枝で起動・実行名の記録・ポーリングが失敗したら（Job が無い、API のエラー、待ちの上限（4 時間）など）、その枝の `except` で、その枝のサイトの撮影ジョブだけを取り消します（`args: [cleanup, --run=<runId>, --sites=<siteId>, --exec=<execId>, --steps=cancel]`。`executions.list` による掃除を含む。2.2 の手順 2）。`--sites` を付けるので、同じ実行で撮影中の他のサイトの撮影ジョブは取り消しません。実行名の記録やポーリングに失敗した枝でも、撮影ジョブは動き続けていることがあり、コネクタが起動の要求を再試行して記録されない撮影ジョブが残ることもあるためです（https://docs.cloud.google.com/workflows/docs/connectors ）。取り消せたら、そのサイトのシャードもほかのシャードと同じく取り込みに回し（撮影ジョブの出力が無ければ、取り込みが「撮影ジョブの失敗」にする）、例外を外に出しません。1 つのサイトの障害で、他のサイトの撮影を取り消して run 全体を `failed` にしないためです（§5.5「撮影に失敗したシャードがあっても、実行は最後まで集計する」）。この `cleanup` が失敗したら、例外を枝の外に出し、集計せずに 6 の全ての手順の後始末（`unlock`）に回します（§5.5「手順 2 が失敗したら、撮影ジョブが動いているかもしれないので、全ての手順の後始末に回し、集計はしない」）。撮影ジョブが動いているかもしれないまま finalize がロックを外し、次の実行と同じサイトを同時に撮らないためです。`parallel` は枝の例外を全ての枝が終わってから外に出すので、他のサイトの撮影は最後まで待ってから後始末に入ります（https://docs.cloud.google.com/workflows/docs/reference/syntax/parallel-steps ）。ただし、起動の要求が受け付けられなかったとき（`jobs.run` が 408・429 以外の 4xx。Job が無い場合など）は撮影ジョブが動いていないので、`cleanup` が失敗しても `event="cleanup_failed"` を `severity: ERROR` で記録して先に進みます（Workflows の実行の失敗のアラート（`severity>=ERROR`）で拾う）。
   - Cloud Run Jobs コネクタ（`googleapis.run.v2.projects.locations.jobs.run`）を `connector_params: { skip_polling: true }` で呼びます。`skip_polling` は、最初の要求が受け付けられたら、長時間処理の完了を待たずに戻るコネクタの設定です（https://cloud.google.com/workflows/docs/reference/googleapis の `connector_params`）。戻り値の Operation のメタデータ（Execution）から実行名を取り、名前の末尾（`projects/.../executions/` を除いた短い実行名。`CLOUD_RUN_EXECUTION` と同じ形）に正規化します。Firestore コネクタのトランザクションで、ロックの `workflowExecution` が自分の実行 ID と一致することを確かめてから、そのシャードのロックの `jobExecution` と `runs/{runId}.jobExecutions.<siteId>` に書きます。書いた直後に、`vg-ops` を `args: [cleanup, --run=<runId>, --sites=<siteId>, --exec=<execId>, --steps=dedupe]` で起動し、そのサイトの記録した名前ではない撮影ジョブの実行（コネクタの再試行で二重に起動したもの）を取り消します。待ちの終わり（2.1-5）まで残すと、重複した撮影ジョブが数時間、本番の業務システムを重ねて撮り、ログインも重ねて送るためです（§5.5）。この起動の失敗は記録だけして先に進み、待ちの終わりの重複の取り消し（2.1-5）でもう一度拾います。
   - その後、`googleapis.run.v2.projects.locations.jobs.executions.get` を 30 秒おきに呼び、Execution が終わるまで待ちます。終わりの判定は、`completionTime` が入っているか、`conditions` の `Completed` の `state` が `CONDITION_SUCCEEDED`・`CONDITION_FAILED` のどちらかであるかで行います。取り消した Execution に `completionTime` が入るかは公式に記載が無いため、両方を見ます。ただし、`conditions` のどれかの `executionReason` が `CANCELLING`（取り消しの途中）の間は、`completionTime` や `Completed` の終わりの状態が先に見えても、終わっていないとみなします。取り消しの途中で終わったと読むと、撮影ジョブが動いているうちにロックを外すためです（取り消しで終わったことは `executionReason: CANCELLED` で表され、`state` に取り消しの値はありません。https://docs.cloud.google.com/run/docs/reference/rest/v2/Condition ）。待ちの上限は 4 時間です。撮影ジョブの task が失敗しても、Execution が終わるだけで例外にはなりません。例外になるのは、待ちの上限に達したときだけです。この方式なら、起動直後に実行名が残るので、Workflows がどの時点で止まっても、後始末で撮影ジョブを取り消せます。
   - `skip_polling` で Operation のメタデータから実行名を取れることは、P1 のスタブで確かめます。取れなければ、Cloud Run Admin API の `jobs.run` を `http.post`（`auth: { type: OAuth2 }`）で呼び、返る Operation のメタデータから同じように実行名を取ります。
   - 1 つの task が 1 つのシャードを受け持ちます。task の中では、ロールを順に撮ります。ログインの無いサイトは 1 つのページを全ての画面幅で同時に撮り、ログインのあるロールは画面幅も順に撮ります（§4 の並列化）。ジョブはサイトごとで `parallelism` は 1 なので、同じサイトへの同時アクセスは画面幅の数までです。
   - 撮影ジョブは Firestore を読み書きしません。入力は `gs://<p>-capture/<枠>/in/runs/<runId>/config.json` の、引数で受け取った generation だけ（2.1-2）で、出力は `gs://<p>-capture/<枠>/out/runs/<runId>/<CLOUD_RUN_EXECUTION>/<shardId>/` の下に置く画像（PNG）と `manifest.json` と `requests.ndjson` だけです。画像は 1 ページにつき結果に使う 1 枚だけを `<pageKey>_<role>_<viewport>.png` で出力し、`manifest.json` にはパスを書きません。安定化の途中の画像（最大 `MAX_SHOTS` = 4 枚。§5.2-5）はメモリの中で比べ、出力しません。ページの再試行も出力の前に行うので、同じ名前を 2 回作らず、上書きできない作成（`ifGenerationMatch: 0`）が 412 で失敗することはありません。枠・実行名・task の番号は `shared/src/runtime-env.ts` で環境変数から取ります。`VG_SLOT`・`VG_JOB_EXECUTION`・`VG_TASK_INDEX` があればそれを、無ければ Cloud Run が入れる `CLOUD_RUN_JOB`（`vg-cap-<枠>`）・`CLOUD_RUN_EXECUTION`・`CLOUD_RUN_TASK_INDEX` を使います。Terraform は `VG_*` のほうを設定しないので、この計画で `CLOUD_RUN_*` と書いた所は、本番ではそのとおりの値です。
   - task は起動したら、環境変数 `VG_IMAGE_DIGEST` が `config.json` の `imageDigest` と一致することを確かめ、違えば撮影せずに直ちに終わります。prepare の後に本システムがデプロイされた場合に起きます（§5.5）。
   - フェンシングは取り込む側（`vg-ops`）で行います。撮影ジョブの出力のフォルダ名は自分の実行名なので、ロックと `runs/{runId}.jobExecutions` に記録された実行名と違う撮影ジョブ（取り消し損ねた古い実行や、Workflows が実行名を記録する前に止まって残った実行）の出力は、ingest が取り込みません（2.1-5）。撮り続けているそうした実行は、後始末の手順 2（2.2）が取り消します。
   - task は撮影の前に、そのシャードの URL を集めます。
     - サイトマップの `<loc>` と `include` の URL は、`canonicalUrl(loc, baseUrl)`（`shared/src/models.ts`。§5.2-1 の正規化）に通し、origin が `baseUrl` と違う URL を除いてから、`pageKey` で重複を除きます（重複を先に除くと、STG のサイトマップに本番と STG の同じパスが混ざったとき、残った本番の URL が除外されて STG のページが消えるため）。正規化できない URL と、2,048 バイトを超える URL は除き、件数は数えません。ingest は正規化した値だけを受け付ける（2.1-5）ので、改行や非 ASCII の文字や子サイトマップをまたぐ重複で、シャードが毎日 `ingest_failed` にならないためです。
     - origin が `baseUrl` と違う URL は除外し、件数を `manifest.json` の `offOriginUrlCount` に入れます（§5.2-1）。上限で省いた件数は `skippedUrlCount` に入れます。集めた URL の一覧（`maxPages` で切る前）も `manifest.json` に入れます。
     - 並べ方は §5.2-1 のとおりで、「基準画像がある URL」は `config.json` の一覧を使います。
     - サイトマップを取得できなかったら、撮らずに `manifest.json` を `status: sitemap_failed` で書いて終わります。集めた URL が 5,000 件を超えたときも、撮らずに `status: sitemap_failed`、`error: too_many_urls` で書いて終わります（§5.2-1。通知に理由を出す）。このときの `manifest.json` は URL の一覧を入れず、`urlCount` だけを入れます。`manifest.ts` のスキーマは `status` で分ける判別共用体にし、`sitemap_failed` の `manifest.json` は `urlCount` と理由だけを許して、通常の `manifest.json` の上限の検査（URL 5,000 件まで）とは別に検証します。ingest はこれを `ingest_failed` ではなく `sitemap_failed`（`too_many_urls`）として扱います。判別共用体の 4 つの形は次のとおりです。共通の項目（`runId`、`shardId`、`imageDigest`、`status`）はどれにもあります。
       - `ok`: `urls[]`（集めた URL の一覧。`exclude` と origin の除外の後、`maxPages` で切る前。5,000 件まで）、`urlCount`、`offOriginUrlCount`、`skippedUrlCount`、`shootSeconds`（最初のページを開き始めてから最後のページを撮り終えるまでの秒数。ingest が `shards.pageSeconds` を作る）、`pages[]`、`stgVersionBefore`（`release-before` のとき）
       - `sitemap_failed`: `error`（取得の失敗 `fetch_failed`、別の origin への転送 `moved_origin`、401 の `auth_required`、`too_many_urls`）、`urlCount`（`too_many_urls` のとき。`exclude` と origin の除外の後に数える）。`urls[]` と `pages[]` は持たない
       - `prereject`: `error`（`version_mismatch`・`bad_version`）、`observedVersion`（「後」の版の待ち合わせで最後に読んだ、入力した版と一致しなかった版（一致が続く途中で上限に達したときに、入力した版を「STG が返した版」として出さないため。その読み取りが取得の失敗なら持たない）。ingest が `^[0-9a-f]{40}$` と確かめ、合えばその値を、合わなければ固定値 `unreadable` を `shards.observedVersion` に書く。画面と投稿はこのフィールドだけを使い、ingest の前に後始末が拒否を書いてフィールドが無いときも「読めない値」と出す）。`urls[]` と `pages[]` は持たない
       - `version_changed`: `ok` と同じ項目に、閉じる直前に読んだ版 `versionAtClose`（`observedVersion` と同じく ingest が確かめ、`shards.versionAtClose` に値か `unreadable` を書く）を足したもの（撮った分の `pages[]` を持つ。シャードは失敗として集計し、results は作らない）
     - サイトマップの取得と `versionUrl` の GET には、その環境の `basicAuthSecret` の値を使います。値を読む前に `vg-origin` が `baseUrl` の origin と一致すること（本番以外では、先に `vg-pin` が使い道のハッシュと一致すること）を確かめ（§6、`secrets.ts`）、Authorization ヘッダーは `baseUrl` と同じ origin への要求にだけ付けます。
     - リリース前チェックでは、ここで `versionUrl` を確かめます（2.3）。読んだ値は `releaseVersion`（前後の空白を除いて 40 桁の 16 進か）で確かめ、`manifest.json` に入れる版（`stgVersionBefore`・`observedVersion`・`versionAtClose`）は、`releaseVersion` が返した値か、返らなければ前後の空白を除いて `truncateText(v, TEXT_MAX.version)` で切った値にします。「前」で版が読めない（`bad_version`）か、「後」で版の待ち合わせが失敗した（`version_mismatch`。読めない値も一致しないものとして待つ）ら、撮らずに `manifest.json` を `status: prereject`、`error` に理由を入れて書いて終わります。「前」の撮影を始めたときの版は `manifest.json` の `stgVersionBefore` に入れます。run を `rejected` にするのは finalize です（2.1-5）。
   - 撮影の結果は、ページごとに `manifest.json` の `pages[]` に入れます（URL、画面幅、ロール、HTTP ステータス（応答が無ければ書かない）、`unconfirmedReason`、エラー（`error`）、止めた通信の要約、`healthIssues`、安定化で見つけた ignore の候補。版の違う応答を受けたページは候補を入れない。旧版と新版の違いを指しうるため）。撮らなかったページも理由付きで全て入れます。可変の一覧は §5.2-6 の上限と `manifest.json` の一覧の合計の予算（7.5MB）で `capList` に切らせ（引数は予算の残りで、1 つの一覧は `capList` が 64KB までに丸める）、総件数（`total`）を付けます。予算は、ページを撮った順に、ページの中では `healthIssues`・`blockedRequests`・`failedResources`・`console`・`ignoreCandidates` の順に使います（「注意あり」の原因を先に残すため）。results の `truncated` は、ingest が `total` から作ります。形と切り方は `shared/src/manifest.ts` を使い（文字列は `truncateText(s, TEXT_MAX.<名前>)`、一覧の URL は `listUrl`）、書く前に `encodeManifest` で検証します。
   - 最後に `manifest.json` を `status: ok` で書いて、シャードの完了とします。リリース前チェックでは、その直前に `versionUrl` をもう一度読みます。「前」は撮影を始めたときの版、「後」は `releaseId` と違っていれば、`status: version_changed` で書きます（撮影の途中で STG の版が入れ替わった。§5.1）。リリース前チェックで `versionHeader` を設定した環境では、各ページを開いてから撮り終えるまでの `page.on('response')` で、同じ origin（と `apiOrigins` のうち `versionHeader` を書いた origin）の 2xx の応答のうち、resourceType が font・image・media 以外の全て（document・script・stylesheet・fetch・xhr・eventsource・manifest など）のそのヘッダーを `response.headerValue()`（名前の大文字小文字を区別しない）で読み、欠けているか違う応答が 1 つでもあれば、そのページを `unconfirmedReason: version_changed` にします（2.3）。読み取りはページを閉じる前に上限 10 秒で待ち、失敗したか上限までに返らなかった応答も違う版として扱います。更新前後チェックは、業務システムの STG でも版を確かめません（spec §4.1）。
   - 全画面の高さが上限（設定値）を超えるページは上限で打ち切って撮り、`unconfirmedReason: too_tall` にします。幅が画面幅の `MAX_WIDTH_FACTOR` 倍を超えるページと、画素数（幅 × 高さ）が `MAX_PIXELS` を超えるページは `too_large` にします。どちらも画像は出力し、そのページだけの扱いにします（§5.2-4）。
   - task の timeout は 3 時間、`max_retries` は 0 です。`manifest.json` を書かずに落ちたシャードは、その実行では「撮影ジョブの失敗」になります（§5.2-7）。
   - task は開始時刻を覚えておき、timeout の 10 分前を過ぎたら残りのページを `unconfirmedReason: timeout` として `manifest.json` に入れ、`status: ok` で閉じます。
   - 比較（基準画像や「前」との比較、`captured` の記録、`beforeMatchesBaseline`、持ち越し、`new`・`missing` と 50% の確認）は撮影ジョブでは行わず、ingest が行います（2.1-5）。安定化の 2 回撮り（§5.2-5）だけは、撮影ジョブが自分の撮った 2 枚を `diff.ts` で比べます。
5. **ingest と finalize**
   - 全てのサイトの撮影ジョブの Execution が終わったら（task の失敗、枝の `except` を含む）、取り込むシャードの順序つきの一覧を `runs/{runId}.ingestShards` に書きます（`busy`・`lock_check_failed` で撮らなかったシャードは含めない）。続けて取り込みの Job `vg-ingest` を `args: [ingest, runId, execId]`、`taskCount` は `ingestShards` の件数で、撮影ジョブと同じく `skip_polling` で起動します。戻り値から実行名を取って `runs/{runId}.ingestExecution` に書いてから、`executions.get` のポーリングで終わるまで待ちます（待ちの上限は 2 時間）。コネクタは起動の要求を再試行することがあり、Cloud Run は要求のたびに新しい Execution を作るので（https://docs.cloud.google.com/workflows/docs/connectors 、https://docs.cloud.google.com/run/docs/reference/rest/v2/projects.locations.jobs/run ）、取り込みにも書いてよい実行を 1 つに決める記録が要ります。各 task は `CLOUD_RUN_TASK_INDEX` で `ingestShards` の 1 つを選び、そのシャードだけを取り込みます。`runs.shards` を直接引かないのは、`busy`・`lock_check_failed` のシャードが混ざると番号がずれるためです。枝の `except` で落ちたシャードは `ingestShards` に入れます。実行名の記録（`runs.jobExecutions.<siteId>`）が無いシャードは、取り込みが `manifest.json` の無いシャードと同じく「撮影ジョブの失敗」にします。
   - `vg-ingest` は `vg-ops` と同じイメージ・同じサービスアカウントの別の Job で、`parallelism` は 5、task timeout は 90 分です。`parallelism` は起動時に上書きできない（上書きできるのは args・env・taskCount・timeout だけ。https://docs.cloud.google.com/run/docs/reference/rest/v2/projects.locations.jobs/run ）ので、`vg-ops`（`parallelism` 1）とは Job を分けます。task timeout を待ちの上限（2 時間）より短くするので、シャードの件数が `parallelism` の 5 以下なら、待ちが切れる前に全ての task が終わります。毎日の見守りのシャード数は本番を持つサイトの数で、v1 の規模（5 サイト）ではこの前提に収まります。6 サイト以上にするときは、`parallelism` か待ちの上限を見直します。起動の後に例外になったら（待ちの上限、実行名の記録や `executions.get` の失敗）、`except` で起動した `vg-ingest` の Execution を取り消し（`googleapis.run.v2.projects.locations.jobs.executions.cancel`）、終わったことを確かめてから finalize に進みます。動いたままの取り込みと finalize を重ねないためです。1 つの task がメモリの不足やタイムアウトで落ちても、他の task は進みます（§5.5）。`vg-ingest` の起動の要求の例外は記録だけして、起動の後の例外は上のとおり取り消して、どちらも finalize に進みます。起動の前の `ingestShards` の書き込みが、やり直しても失敗したら、6 の後始末に回します（取り込む一覧の無い run を finalize に渡さないため）。取り消しに失敗しても finalize に進みます（取り込みの task は書く前に run が `active` であることを確かめるので、finalize の後には書きません）。取り込みの task が失敗しても、Execution が終わるだけで例外にはしません。撮るシャードが 0 件なら ingest を飛ばします。
   - 撮影と取り込みの待ちが終わったら、正常な経路でも（記録の直後の取り消しで拾えなかったものと、取り込みの重複を拾うため） `vg-ops` を `args: [cleanup, --run=<runId>, --exec=<execId>, --steps=dedupe]` で起動し、その run の ID を引数に持ち、`runs.jobExecutions`・`runs.ingestExecution` に記録した名前ではない `vg-cap-<枠>` と `vg-ingest` の Execution を `executions.list` で探して取り消します（コネクタの再試行で記録されずに起動したもの）。この起動の失敗は記録だけして先に進みます。
   - 続けて `vg-ops` を `args: [finalize, runId, execId]`（task 1 つ）で起動します。finalize は画像を扱わず、`shards/{shardId}.ingest` を集計し、通知し、ロックを外すだけです。
   - 撮影の待ちの上限は、撮影の枝の `except`（2.1-4）で扱います。撮影ジョブの取り消しは `vg-ops` のサービスアカウントの `vgExecCanceller` で行います。`vg-launcher` に付ける `run.jobsExecutorWithOverrides` は `run.executions.cancel` を含むので、`vg-launcher` も撮影ジョブを取り消せますが、撮影ジョブの取り消しの経路は `vg-ops` にまとめます。Workflows が `vg-launcher` のこの権限で取り消すのは、自分が起動して待ちを諦めた `vg-ingest`（上）と `vg-ops` の実行だけです。`vg-ops` の実行を止めるのは、待ちを諦めたまま動かしておくと、遅れた prepare が後始末の後に run とロックを作るためです（https://docs.cloud.google.com/run/docs/reference/iam/roles ）。枝の外に出た `cleanup` の例外や finalize の例外は、Workflows の手順全体を囲む `except`（6）で受け、run の状態を読まずに、いつも `args: [unlock, --run=<runId>, --exec=<execId>]` に回します。run が `finalized`・`notified` ならロックの削除だけ、run が無ければ何もしない、という分け方は unlock が行います（6）。
   - ingest と finalize は、Firestore に書くトランザクションの中で、run が `active` であることを確かめます。`active` でなければ（check-daily や unlock が先に `failed` にした）、何も書かずに終わります。
   - **撮影の出力の取り込み**（`ingest.ts`。シャードごとの task）: そのシャードについて、`runs/{runId}.jobExecutions.<siteId>`（ロックにも記録した撮影ジョブの実行名）のフォルダ `gs://<p>-capture/<枠>/out/runs/<runId>/<実行名>/<shardId>/` だけを読みます。別の実行名のフォルダは読みません（フェンシング）。
     - 各 task は書き込む前に、`CLOUD_RUN_EXECUTION` が `runs/{runId}.ingestExecution` と一致することを確かめます。一致すれば続け、別の名前なら何も書かずに直ちに終わります。まだ書かれていなければ、5 秒おきに最大 2 分読み直して待ち、それでも無ければ何も書かずに失敗で終わります（そのシャードは finalize が `ingest_failed` にする）。Cloud Run は起動を受け付けるとすぐに task を始めるので、Workflows が実行名を書く前に task が確かめに来ることがあり、特に `prereject` や `sitemap_failed` のように数秒で終わるシャードで、正しい実行まで終わってしまうのを防ぐためです（https://docs.cloud.google.com/run/docs/resource-model ）。撮影ジョブは Firestore を読めないので、この待ちは行いません（取り込む側が実行名のフォルダで選ぶ。2.1-4）。results の `create()` が既にある文書に当たったら、内容が同じなら成功として扱い、違えば `ingest: failed` にします（冪等）。
     - task の中の例外（GCS の読み取りの失敗、壊れた PNG、上限の超過）は `try/catch` で受け、`shards/{shardId}.ingest` を `failed`（理由付き）にして `event="shard_failed"` を出します。メモリの不足やタイムアウトで task ごと落ちたときは `ingest` が書かれないので、finalize が `ingest_failed` として集計します（§5.5）。`ingest_failed` とするのは `ingestShards` に入っているシャードだけです。`busy`・`lock_check_failed` のシャードは `ingestShards` に入らないので、そのまま集計し、`shard_failed` も出しません。成功したら最後に、`shards/{shardId}` の `status` と `ingest: ok` を同じ書き込みで書きます（`status` を先に書くと、途中で落ちたシャードが成功に見えるため）。
     - 読むオブジェクトの名前は、`vg-ops` が組み立てます。`manifest.json` には `gs://<p>-capture/<枠>/out/runs/<runId>/<実行名>/<shardId>/manifest.json`、画像には同じフォルダの `<pageKey>_<role>_<viewport>.png`、`requests.ndjson` には同じフォルダの `requests.ndjson` を使います。`pageKey` は `manifest.json` の URL から計算し直し、`role` と `viewport` は `config.json` にあるものだけを許します。`manifest.json` からパスを受け取らないので、別のサイト・実行・撮影ジョブの実行のオブジェクトや、`..` や絶対 URI を指させることはできません（§5.5）。
     - 読む前に、`manifest.json` の大きさをオブジェクトのメタデータで確かめます（20MB まで）。画像も読む前にメタデータで大きさを確かめます。1 枚 50MB を超える画像はそのページだけを `unconfirmed`（`too_large`）にして読まず、シャードの合計が 6GB（600 枚 × 10MB を見込む）を超えたら、そのシャードを `ingest_failed` にします。デコードする前に PNG の先頭（IHDR）を読み、幅・高さと展開後の画素数（幅 × 高さ × 4 バイト）を確かめます。上限（§5.2-4 と同じ。幅は画面幅の `MAX_WIDTH_FACTOR` 倍、高さはその画面幅の `threshold.maxHeightPx`、画素数（幅 × 高さ）は `MAX_PIXELS`）を超える画像は、そのページだけを `unconfirmed`（`too_large`）にしてデコードしません。画像は 1 枚ずつ順に読んで比べます（メモリに溜めない）。大きさの違う 2 枚は重なる範囲だけを切り出して比べ（§5.4-6）、切り出したら元の画像を手放します。最悪の場合（比べる 2 枚・差分・膨張マスクを同時に持つ。幅の違う組では切り出しの複製を作る間、元の 2 枚も持つ）のメモリが 1 task の 2GiB に収まることを P2 で実測します。
     - `manifest.json` は信頼しない入力として、`manifest.ts` のスキーマで検証します。ページ数が 600 以下、同じ `pageKey`・`role`・`viewport` の組が 2 回以上現れない、ページの URL が集めた URL にある、`status: ok` ではロールと画面幅の組ごとのページの数と撮った URL の数がどちらも `urlCount − skippedUrlCount` と等しい、`skippedUrlCount` が `max(0, urlCount − maxPages)` と等しい（`maxPages` は `config.json` の設定から取る）、可変の一覧が §5.2-6 の上限内で全ページの合計が 7.5MB 以下、`imageDigest` が `runs.imageDigest` と一致、`runId`・`shardId` が自分と一致、URL の件数が 5,000 以下で 1 件が正規化した後の UTF-8 で 2,048 バイト以下、URL が `isCanonicalUrl(u)` を満たす（正規化しても変わらない）、URL の origin が `baseUrl` と一致、run の種類と `manifest.json` の `status` の組み合わせが許されたもの（`prereject` は `release-before`・`release-after` で、シャードが 1 つの run だけ。`error` は「前」なら `bad_version`、「後」なら `version_mismatch`。シャードの状態の `version_changed` は `release-*` だけ。ページの理由の `version_changed` は種類で絞らない）、を確かめます（`parseManifest`）。1 つでも外れれば、そのシャードを「撮影ジョブの失敗」として取り込まず（`ingest: failed`、`shards.error` は `invalid_manifest`）、`event="shard_failed"` を出します（外れた理由はログにだけ出す）。画像を読むのは、`unconfirmedReason` が無いページと `unstable`・`too_tall`・`too_large` のページだけです（`pageHasImage`）。画像の寸法の超過と 1 枚 50MB の超過だけは、シャードではなくそのページの `too_large` にします。
     - 取り込んだシャードについて、`shards/{shardId}` を書きます（`status`、`offOriginUrlCount`、`skippedUrlCount`、`urlCount`、`manifestPath`）。`release-before` の `stgVersionBefore` は、`status: ok` と `version_changed` の `manifest.json` では必須（`prereject` は「前」で版を読めずに終わったものなので持たない）とし、ingest が `^[0-9a-f]{40}$` と確かめてから `shards/{shardId}.stgVersionBefore` に書き（合わなければ `ingest: failed`）、finalize の終わりのトランザクションで `runs/{runId}.stgVersionBefore` に写します。URL の一覧そのものは Firestore に入れません（3.1）。
     - 比べます（`diff.ts`）。毎日の見守りは基準画像と、`release-after`・`update-after` は「前」の画像と比べます（§5.1「前後比較でのページの結果」）。`release-before`・`update-before` は判定せず `captured` にし、その時点の基準のバージョンを `baselineVersion` に記録します。`update-after` では、「前」の画像を「前」の時点の基準画像とも比べ、同じなら `beforeMatchesBaseline: true` にします（§5.5）。
     - `missing` と 50% の確認（§5.2-1）も、ここで行います。毎日の見守りで、集めた URL に無い基準画像（`retired` を除く）が、そのサイト・環境の基準画像の 50% を超えるシャードは、`status: sitemap_failed`（`error: sitemap_shrunk`）にして `missing` を作りません。`acceptShrink: true` の run では、この確認を飛ばして `missing` を作ります。
     - 確認待ちの持ち越し（3.1）も、ここで判定します。
     - 保存する画像（3.2）を capture バケットから artifacts に写し、results を `create()` します。写すときは `contentType` を明示します（png は `image/png`、ndjson は `application/x-ndjson`）。GCS は本文を指定せずに写すと元のメタデータを引き継ぐので、撮影ジョブが付けた型（`text/html` など）をそのまま使わないためです（https://docs.cloud.google.com/storage/docs/json_api/v1/objects/rewrite ）。
     - 通知に添付する画像（「前」「後」「違い」の、違いの周りを切り出して 1 枚に並べたもの。§5.7）も、ここで作って artifacts に `notify.png`（毎日の見守りで、`notify: true` のサイトの、持ち越していない `changed` の結果ごとに 1 枚。1 シャード 10 枚まで）として置き、results の `images.notify` にパスを書きます。finalize は画像を扱わず、通知のときはこれを添付するだけです。
   - シャードが `status: prereject` のとき（リリース前チェックの版の確認で、撮らずに終わった。記録した実行名のフォルダの `manifest.json` だけで判断する）は、run が `release-before`・`release-after` でシャードが 1 つの場合に限り、集計の代わりに、run を `state: rejected`・`rejectReason` をそのシャードの `error` にする書き込みと、自分のロックの削除を、同じトランザクションで行って終わります。撮影していないので、判定の対象にはなりません（§5.6-2）。
   - 撮影ジョブが落ちたシャード（`manifest.json` が無い、検証で取り込まなかった、`ingestShards` に入っていて `ingest` が書かれていない）があれば、`event="shard_failed"` のログを出します。`busy`・`sitemap_failed`・`version_changed` では出しません（§7）。`version_changed` のシャードは、押した本人あてに投稿します（開発者どうしの操作の重なりで起きるため）。`lock_check_failed` のシャードは `event="lock_check_failed"` を出します。
   - `status: ok` ではないシャード（`manifest.json` が無いシャードを含む）は、results を作らず、shards から「確認できなかった」（撮影ジョブの失敗・別のチェックが実行中・ロックの状態を確かめられなかった・サイトマップを取得できなかった）として集計します。
   - `runSummaries/{runId}` を作り（判断が要る結果の ID の一覧 `needsDecision`、サイトごとの画像の期限 `imagesExpireAt.<siteId>`、shards の `offOriginUrlCount`・`skippedUrlCount` の合計を含む。3.1）、失敗したシャードがあってもなくても `state: finalized` にする書き込みと、自分の実行 ID を持つロックの削除を、同じトランザクションで行います。集計済みになった後にロックだけが残ることはありません。毎日の見守りのときは、古い基準画像も削除します。
   - 最後に Mattermost に投稿し、`runSummaries/{runId}.notifiedAt` を書き、`state: notified` にします。`release-before` と `update-before` の完了の投稿は（見出しにサイト名を添える）、起動した本人（`runs.triggeredBy`）に 2.3「拒否の投稿」と同じ方法で DM を送ります。`release-before` では、組にできるか（`failedShards` が空で、`deploymentGuards` の最新の記録 1 件を読んで `deployed_since_before` と同じ条件に当たらないか。当たれば「この撮影は使えません（撮った後に本番に別の版が出ました）」と書く）・確認できなかったページの件数・有効期限（`completedAt` から 24 時間）・`stgVersionBefore` を書きます（§5.1）。`prereject` で `rejected` にした run も、本人あてに理由（`version_mismatch` なら `observedVersion`）を投稿します（2.3「拒否の投稿」）。毎日の見守り以外の「後」で撮影に失敗したシャードがあれば、変化が 0 件でも見出しを「撮影できなかった部分があります」にします（見出しだけを読んで確認が通ったと受け取らないため）。投稿してから記録するまでのあいだに落ちると、`finalized` のまま残った run に check-daily が通知を送るので、同じ投稿が 2 回届くことがあります。§5.7 はこれを許容しています。
6. **失敗したとき**
   - Workflows の手順全体を `try/except` で囲みます。Workflows には `finally` が無いので、ロックの解放は、成功の経路（finalize）と `except` の経路の両方に書きます。
   - 手順全体を囲む `except` に届いた例外（prepare、finalize、枝の外に出した `cleanup` の失敗など）では、`except` で `args: [unlock, --run=<runId>, --exec=<execId>]` の `vg-ops` を起動します。この経路では集計はしません。`vg-ops` は、その run について共通の後始末（2.2）の全ての手順を行い、run を `failed`（`failReason: error`）にします。撮影の待ちの上限の後に取り消しが失敗した場合もこの経路に入りますが、`vg-ops` に理由を渡さないので `error` にします。続けて「撮影が途中で止まりました」を投稿し、`event="run_failed"` のログを出し、失敗を戻り値として返します。
   - run が既に `finalized` か `notified` なら（通知の後で例外になった場合など）、共通の後始末の手順 4（その run が持つロックの削除）だけを行います。「途中で止まりました」の投稿はせず、その状態を返します。
   - prepare が run を作る前に落ちた場合は、`unlock` が対象の run を見つけられないので、何もせずに終わります（ロックは run を作った後でしか取らないため、残るロックもありません）。

### 2.2 所要時間とロック

- 1 シャードあたりの所要時間は、100 ページ × 2 画面幅 × 10 秒で約 33 分です。5 シャードを同時に撮るので、毎日の見守りは 40 分前後で終わります。
- 1 シャードの上限は 600 枚で、600 枚 × 10 秒 = 100 分です。設定のスキーマで、これを超える設定を弾きます。
- task の timeout（3 時間）は、上限の 100 分に余裕を持たせた値です。撮影ジョブの完了を待つポーリングの上限（4 時間）は、task の timeout に起動の時間を足した長さです。
- ロックに期限は持たせず、持ち主の生存で判断します（§5.5）。撮影の待ち（最大 4 時間）と取り込みの待ち（最大 2 時間）がどれだけかかっても、動いている run のロックは切れません。止まった run のロックは、次にロックを取ろうとした prepare（2.1-2）、check-daily（2.4）、手動の unlock のどれかが、共通の後始末で外します。生存の判断に使う Workflows API が使えないときは、prepare はロックを取らずに拒否します。
- **共通の後始末**（`store.ts` の 1 つの関数。入力は run。§5.5）: 撮影ジョブの版の確認による拒否（`prereject`）、`except`、手動の unlock、check-daily、持ち主の止まったロックを取るときの prepare が使います。次の順に行います。
  1. 手動の unlock と check-daily では、run の `workflowExecution` を `workflowLiveness`（2.1-2 と同じ関数）で調べ、動作中（`ACTIVE`・`QUEUED`・`UNAVAILABLE`・未知の値・呼び出しの失敗）なら何もせず、その旨を返します。終わったとみなすのは `SUCCEEDED`・`FAILED`・`CANCELLED` と、run の `startedAt` から 90 日を過ぎた `NOT_FOUND` だけです。90 日以内の `NOT_FOUND` は実行名の組み立ての誤りなどでしか起きないので、`lock_check_failed` にします（誤りを fail-open にしないため）。運用チームが `vg-run` の入力に `assumeNotFoundEnded: true` を付けて unlock を起動したとき（`vg-ops` に `--assume-not-found-ended` が渡る。2.1-1）だけ、90 日以内の `NOT_FOUND` も終わったとみなします（Workflows を削除して作り直したときなど。runbook）。`vg-ops` に渡された `execId` が run の `workflowExecution` と一致するとき（`except` の経路。呼び出し元の Workflows は、この撮影ジョブの完了を待っているので `ACTIVE` です）は、この手順を飛ばします。
  2. run の `jobExecutions` の各実行を Cloud Run Admin API で調べ、終わっていなければ取り消し（`executions.cancel`）、終わったことを確かめます（`completionTime` と `conditions` の両方を見て、`executionReason` が `CANCELLING` の間は終わっていないとみなす。2.1-4）。`cleanup --steps=cancel` は、この手順だけを行います。`--sites=<siteId>` を付けたときは、そのサイトの `jobExecutions` と、そのサイトの `vg-cap-<枠>` の `executions.list` だけを対象にします（並列の枝の `except`。2.1-4）。Workflows の実行が止まっても、撮影ジョブは動き続けていることがあるためです。あわせて、その run のサイトの `vg-cap-<枠>` の実行を `executions.list` で一覧し、終わっていない実行のうち引数に自分の `runId` を持つもの（Workflows が実行名を記録する前に止まった場合に残る）も取り消します。実行の引数が Execution のリソースから読めることは P1 で確かめ、読めなければ、終わっていない実行を起動時刻が run の `startedAt` 以後のものに限って取り消します。どちらの場合も、ほかの `active` な run の `jobExecutions` に記録された実行は取り消しの対象から除きます（同じサイトの別の環境の run の撮影を止めないため）。
  3. run がまだ `active` なら、終わりの状態（撮影の前の拒否なら `rejected`、それ以外は `failed`）にし、`completedAt` を入れます。撮影ジョブが `manifest.json` を `status: prereject` で書いたシャード（記録した実行名のフォルダのものだけを見る）がある run も、run が `release-before`・`release-after` でシャードが 1 つのときに限り `rejected`（`rejectReason` はそのシャードの `error`）にします。それ以外の run の `prereject` は撮影ジョブの失敗として扱い、run 全体は拒否しません（侵害されたサイトの撮影ジョブが、全サイトの毎日の見守りを毎晩「拒否」で終わらせないため）。finalize の前に例外の経路へ入った場合でも、版の確認で撮らなかった「後」を `failed` ではなく `rejected` にして、判定の対象に入れないためです（§5.6-2）。
  4. その run のシャードのロックのうち、`lock.runId` がその run のものだけを消します。
- 運用チームが手動で解放するときは、`vg-run` を `kind: unlock` で起動します。`runId` を指定するか、サイトの一覧（`siteIds`）と環境を指定します。サイトを指定したときは、そのロックが指す run を起点に後始末を行います。

### 2.3 リリース前チェックと更新前後チェックの「前」と「後」（§5.1）

- **冪等キー**: 「前」も「後」も、画面を描いたときに作る `ui-` キーで起動します（3.1）。二度押しや要求の重なりでも run は 1 つです。画面を開き直して押すと新しい run になります。
- **`versionUrl` が無い環境**: `release-before` と `release-after` は `kind: app` のサイトの `stg` だけを入力検証で受け付けます（2.1-1）。それでも `versionUrl` が無ければ、`rejectReason: no_version_url` で拒否します（§5.1）。
- **版の値**: `versionUrl` の応答は、前後の空白を除いた値が `^[0-9a-f]{40}$` のときだけ版として扱います（§5.1）。撮影の前の確認で読めなければ `bad_version` で撮らずに終わり、run は `rejected` になります（2.1-4、2.1-5）。「後」の待ち合わせでは読めない値は一致しないものとして待ち続け、シャードを閉じる直前の読み直しで読めなければ `version_changed` にします。
- **「前」の確認**: 新しく「前」を撮るときは、`versionUrl` を GET し（リダイレクトは追わず、3xx は取得の失敗。§6）、返ってきた版を `runs/{runId}.stgVersionBefore` に記録します。「前」はリリース ID を受け取らないので、ここで版を比べることはしません。「後」の状態を「前」として撮っていないかは、「後」の組の条件（`stgVersionBefore` と「後」の `releaseId` が違う）で確かめます。`rejected` と `failed` の「前」は使えないので、画面の「デプロイ前を撮る」からやり直します（§7 の戻し方）。「前」が集計済みになったら、画面と本人あての投稿で、組にできるか（`failedShards` が空で、`deployed_since_before` に当たらないか）、確認できなかったページの件数、有効期限（集計済みになった `completedAt` から 24 時間）、`stgVersionBefore` を示し、組にできれば「STG にデプロイしてよい」と出します（§5.1）。
- **「後」の確認**: `versionUrl` を 5 秒おきに読み、`releaseId`（「後」で入力した SHA）が返り続け、その続きの最初の一致から 30 秒以上たった読み取りでも一致したら撮影を始めます（5 秒おきなら 7 回。回数でなく時間で数えるのは、読み取りにかかる時間で間隔が延びても続いた時間をそろえるため）。1 回でも違う値が返れば数え直します。最大 10 分待ち、たっても条件を満たさなければ、撮らずに `version_mismatch` で終わり（`manifest.json` に最後に読んだ、一致しなかった版を `observedVersion` として入れる。その読み取りが取得の失敗なら入れない）、run は `rejected` になります。拒否の文言と投稿に STG が返した版を出し、同じ「前」を選んで正しい SHA で押し直せます（1 つの「前」を何度でも使えるため。§5.1）。
- **撮影中の確認**（リリース前チェックだけ。spec §4.1）: 「前」も「後」も、各シャードを閉じる直前に `versionUrl` を読み直し、版が変わっていればシャードを `version_changed` にします（2.1-4）。`versionHeader` を設定した環境では、各ページで受けた同じ origin の 2xx の応答（resourceType が font・image・media 以外の全て。401 や 3xx はヘッダーが付かないことがあるので見ない）のそのヘッダー（`response.headerValue()`。名前の大文字小文字を区別しない）が、「前」は `stgVersionBefore`、「後」は `releaseId` と一致することを確かめ、欠けているか違う応答があるページを `unconfirmed`（`version_changed`）にします（§5.1）。`apiOrigins` のうち `versionHeader` を書いた origin の 2xx の応答も、その名前のヘッダーで同じように確かめます。`versionHeader` を書いていない別の origin の API は確かめません（既知の制約。§5.1）。更新前後チェックでは版を確かめません（§4.1。WP は plugin やテーマの更新を検出できる値が無いため。§5.1）。画面は「前」が集計済みになるまで「撮影中です。終わるまで更新しないでください」（リリース前チェックは「…STG にデプロイしないでください」）と出し、完了を画面と Mattermost で知らせます。
- **組み合わせ**: 「後」の prepare は、run を作るトランザクションの中で、次の条件を全て満たす「前」と組にします。1 つの「前」は、条件を満たす間なら何度でも使えます（§5.1）。満たさなければ、run を `rejectReason: no_valid_before`（満たさなかった条件を `failedCondition` に入れる）で作って終わります。ロックは取りません。
  - 同じサイト・同じ環境である
  - 「前」は画面で選んだ `beforeRunId` の run で、種類が「後」と対になる（`release-after` には `release-before`、`update-after` には `update-before`）
  - 「前」の `state` が `finalized` か `notified` で、`runSummaries/{beforeRunId}.failedShards` が空である（§5.1）
  - 「前」の `completedAt`（集計済みになった時刻）から 24 時間以内である
  - `release-*` では、「前」の `stgVersionBefore` が「後」の `releaseId` と違う。同じなら `failedCondition: same_version`（「前」を撮ったときに STG に今回の版が既に入っていた）
  - サイトの `configHash` が一致する
  - `release-*` だけは、`imageDigest` も一致する。`update-*` は、基盤の更新の前後を比べるために一致を求めない（§5.1）
  - `release-*` では、同じトランザクションの中で `deploymentGuards/{siteId}` が指す最新のデプロイ記録 1 件を読み、「その `recordedAt` が『前』の `startedAt` 以後で、かつ記録の `sha` が『前』の `stgVersionBefore` と違う」なら `failedCondition: deployed_since_before`（記録が無い、記録が撮影の開始より前、記録の版が「前」の版と同じ、のどれかなら満たす）。撮影を始めた後に本番に別の版が出た「前」を使うと、本番に入った変化を消しても差が出ないため（§5.1）。本番に出す前の撮り直し、SHA の入れ直し、直した版（A1 の次の A2）の確かめ直しは通る。クエリも複合インデックスも要らない
  - （「前」と「後」を 1 対 1 に縛る記録は持たない。`update-*` は、`runs` を `beforeRunId ==` の等価だけで引き、種類と `state` はコードで絞る（複合インデックスは要らない）。`rejected` 以外の別の「後」が既に使っていれば、vg-web が「後を撮って比べる」の画面を描くときに「この『前』は既に別の更新の比較に使われています。間の更新で起きた変化を見逃すおそれがあります」と警告するだけで、組は拒否しない（既知の制約。§5.1）。「同じ『前』で撮り直す」から開いた画面では「撮り直しなら問題ありません。別の更新の後なら『更新前を撮る』から」と出す。prepare は確かめず、投稿もしない。`gcloud` から起動したときは警告が出ない）
- **拒否・失敗した「後」**: 「後」が `rejected` か `failed` で終わっても、「前」には何も残らないので、同じ「前」をそのまま選んで押し直せます。
- **同じ「前」での撮り直し**: `runSummaries.failedShards` が空でないか、`needsDecision.unconfirmed` が空でない `finalized`・`notified` の `update-after` と `release-after` には、画面に「同じ『前』で撮り直す」を出します。これは同じ `beforeRunId` を入れて「後」を起動し直すだけの操作で、専用の仕組みはありません（組の条件は改めて確かめる）。「前」の有効期限（`completedAt` から 24 時間）が過ぎていれば、ボタンを出さず、「STG を前の版に戻して『デプロイ前を撮る』から」と表示します（更新前後チェックでは 3.1 の `update-after` の `expired` の案内を出します）。撮った後に本番に別の版が出た「前」（`deployed_since_before` に当たる）でも、ボタンを出さず 3.1 の `deployed_since_before` の案内を出します。更新前後チェックで、ほかの組の条件（設定の違い、「前」の撮影の失敗など）を満たさない「前」でも、ボタンを出さずに満たさなかった条件を示し、指定の誤り（`not_found`・`site_env_mismatch`・`kind_mismatch`）でなければ `expired` と同じ案内を添えます（更新済みで「前」を撮り直せないため）。`failedShards` が空で、`needsDecision.unconfirmed` が 1 件以上あり、その全ての理由が `no_before`（「前」で撮れなかった）の「後」にも、同じ「前」では直らないので出しません（理由は `results` の `unconfirmedReason` から読む。`needsDecision` には ID しか無いため）。新しい「後」の `releaseId` は押すときに入力します。`version_changed` で失敗したシャードのある「後」では、`shards.versionAtClose`（検証済みの値か `unreadable`）を示し、「自分の版を STG に入れ直してから（デプロイした人と調整して）、同じ『前』で同じ SHA を入れて押す」と案内します。STG に他の人の版が入ったままでは、版の待ち合わせで `version_mismatch` になるためです（§5.1、§7）。`release-after` の古い「後」は判定の対象に残るので、撮り直した後で `scope: run` の確認不要（理由必須。3.1）で完了にします。確認不要で完了にした「後」は条件 3 に数えないので、判定は緩みません（§5.6）。「前」の完了の通知と画面には、その「前」が組の条件を満たすか（`failedShards` が空で、`release-*` では `deployed_since_before` に当たらないか）と、確認できなかったページの件数を出し、満たさなければ「この撮影は使えません。更新（デプロイ）せずに撮り直してください」と出します。`deployed_since_before` に当たるときは、3.1 の `deployed_since_before` と同じ案内（本番に出た版を含む版に戻してから「デプロイ前を撮る」）を出します。
- **拒否の投稿**（§5.7）: prepare で決まる拒否（`running`・`lock_check_failed`・`no_valid_before`・`deploying` など）は、拒否を書いた prepare（`vg-ops`）が本人あてに投稿し、画面は `prepareOutcomes/{execId}` を読んで出します。撮影ジョブの版の確認で決まる拒否（`version_mismatch`・`bad_version`）は、finalize（`vg-ops`）が投稿します。共通の後始末（unlock・check-daily・`except` の経路）が拒否を書いた場合も、書いた `vg-ops` が投稿します。宛先は `runs.triggeredBy`（`ops:` で始まるものは `ops:` を外す）で、そのメールで、Mattermost のログインの記録（`mattermostLogins`。7 日たっていないもの）があればその利用者 ID を使い、無ければメールを `encodeURIComponent` してから Mattermost の `GET /api/v4/users/email/{email}` で利用者の `id` を引き（403・404 なら `config/mattermost-users.yaml` の対応表（メール → Mattermost の利用者 ID）で引く）、`POST /api/v4/channels/direct` に `[botUserId, userId]` を渡して DM のチャンネルを作り、その後に `POST /api/v4/posts` で送ります。`botUserId` は、`vg-ops` と `vg-web` が起動時に `GET /api/v4/users/me` で取得してキャッシュします（DM の作成には 2 人の利用者 ID が要り、呼ぶ側はその 1 人であるため。https://docs.mattermost.com/api/reference/create-direct-channel ）。対応表は zod の strict スキーマで検証し、`deploy.sh` がサイト設定と一緒に同じ世代の設定ファイル `sites/<generation>.json` の `mattermostUsers` に入れて GCS に同期します（別のオブジェクトにしない。PR のレビューの対象。3.2、10.2）。利用者名ではなく ID で持つのは、利用者名は本人が変えられるためです。通知チャンネルでのメンションは、本人がそのチャンネルに入っていなければ届かないためです（https://docs.mattermost.com/api/reference/get-user-by-email ）。どちらでも引けないとき、または DM の作成か投稿に失敗したときは、メンションなしで通知チャンネルに投稿し、本文に宛先のメール（ログインで確かめた値か運用チームが入れた値で、撮影からは来ないので §5.7 の一般則の例外）を入れ、`event="dm_unresolved"` の警告ログを出します（アラートの対象。4 章）。`notify: false` のサイトでも、本人あての手段がある通知先では本人あての DM は送ります（webhook での扱いは §5.7）。拒否の投稿は送り直さず、失敗は `notify_post_failed` のログだけを出します（拒否は画面にも出る）。
- **「前」の指定**: 画面の「後を撮って比べる」は、そのサイト・環境の、上の組の条件（24 時間以内、`configHash` の一致、`release-*` では `imageDigest` の一致と `deployed_since_before` に当たらないこと、`failedShards` が空）を全て満たす「前」のうち最新のものを既定で選び、`beforeRunId` に入れて起動します。既定を本人の「前」に限るのはリリース前チェック（「デプロイ後を撮って比べる」）だけで、起動した本人（ログインで確かめたメール。`runs.triggeredBy`）が撮った最新のものを選び、本人の「前」が無ければ既定は空にします。更新前後チェックは撮った人を問いません（基盤の更新を `gcloud` で撮ると `ops:` 付きになり、画面の本人と一致しないため）。どちらも他人の「前」を選べます（§5.1）。`triggeredBy` での絞り込みはコードで行い、クエリには入れません（3.1 の複合インデックスで足りるようにするため）。

### 2.4 毎朝の完了確認

- Scheduler `vg-check-daily` が、毎日 5:00 と 17:00（JST）に `vg-run` を `kind: check-daily` で起動します。どちらの回も同じ処理を行います。各処理は状態を確かめてから書くので、2 回動いても同じ結果になります。17:00 の回でも今日の毎日の見守りが終わっていなければ、もう一度 `daily_overdue` を出します。
- `vg-ops`（`args: [check-daily]`）は、次の順に行います。
  1. `active` のまま残った run を起点に、共通の後始末（2.2）を行います。`workflowExecution` が `ACTIVE` のものは、手順 1 でそのまま残ります。
  2. `finalized` のまま 1 時間以上たった run の通知を送り、`notified` にします。送るたびに `runSummaries/{runId}.notifyAttempts` を 1 増やし、3 回失敗したら `notifyFailed: true` を書いて送り直しをやめます（`notifyFailed` の run は手順 2 の対象から外す。アラートは `notify_post_failed` で届く）。迂回の投稿（`deployments` の `notifyPending: true`）も、`recordedAt` から 1 時間以上たったものを同じく 3 回まで送り直します（2.5。集計の通知の送り直しと例外を分け、片方の失敗でもう片方を止めない）。
  3. 本番を持つ `active` の全サイトについて、今日の結果が揃っているかを確かめます。`kind: daily` で `startedAt` が JST の今日の run（運用チームの `ops-` キーでの撮り直しを含む）のうち `finalized` か `notified` のものを集め、その `siteIds` の和集合が、本番を持つ `active` の全サイトを含んでいれば揃っています。`ops-` で 1 サイトだけ撮り直しても、他のサイトが揃っていなければ揃っていません。揃っていなければ、`event="daily_overdue"` のログを出し、Mattermost に「今朝のチェックが完了していません」と投稿します。
  4. 本番を持つサイトごとに、直近 3 日の毎日の見守りでそのサイトのシャードが続けて `sitemap_failed` なら、`event="sitemap_failed_repeated"`（サイト id 付き）のログを出します（§7）。同じく、サイト・ロールごとに、直近 3 日の毎日の見守りでそのロールの全ページが `login_failed` か `pin_mismatch` なら、`event="login_failed_repeated"`（サイト id とロール id 付き）のログを出します。ロールごとの判定には、ingest が `shards/{shardId}.loginFailedRoles[]`（ページが 1 件以上あり、その全てが `login_failed` か `pin_mismatch` だったロール。ページが 0 件のロール（`sitemap_failed` のシャードなど）は入れない）に書いた値を使い、results は読みません。どちらも、直近 3 日は今日を含む JST の 3 日で、日は run の `startedAt` で決め（手順 3 と同じ）、日ごとに見るのはその日の集計済みの `kind: daily` の run のうち、そのサイトを含む最新のものです（`ops-` の撮り直しで直っていれば続いたとみなさない。集計済みの run が無い日は続いたとみなさない）。
  5. `approvals`・`deployments`・`siteChanges` のうち `auditPending: true` のもの（`siteChanges` の、結果が `unknown` で 5 分たっていないものは、画面が処理している途中なので除く）を、`reemitted: true` 付きで監査ログに出し直し、`auditPending` だけを外します（3.1「承認と監査ログ」、2.5）。出し直しは `vg-ops` のログとして出るので、監査ログのシンクは vg-web と vg-ops の両方のログを受け取ります（4 章）。形の崩れた文書は中身を出さずに `unreadable: true` の 1 行を出し、印を残します。失敗した 1 件ごとに `event="audit_resend_failed"`（コレクション、文書 ID、理由のコード。コレクションの問い合わせそのものの失敗は、文書 ID を `*`、理由を `query_failed` にして例外の文を添える）を出し、手順の失敗（`check_daily_step_failed` の `step: 5`）にします。
  6. 最後に、毎回 `event="check_daily_alive"` のログを出します。
- アラートは、ログに一致したら通知する条件（`jsonPayload.event="daily_overdue"`）で作ります。metric-absence の条件は「最後のデータ点からの経過時間」でしか判定できず、毎日の締め切りを表せないので、締め切りには使いません。
- 完了確認そのものが止まった（`vg-check-daily` の一時停止・削除、起動の失敗）ことは、`check_daily_alive` のログベースの指標に、13 時間の metric-absence 条件を付けて検知します。metric-absence の途絶の時間は最大 23.5 時間なので（https://docs.cloud.google.com/monitoring/alerts/metric-absence ）、1 日 1 回の起動では誤報なしに検知できません。1 日 2 回（12 時間おき）起動するのはこのためです。経過時間で判定する条件は締め切りには使えませんが、生存の確認には使えます。

### 2.5 本番デプロイの判定と記録（画面）

本番デプロイの判定（§5.6）と記録は、撮影を伴わないので、`vg-run` を通さずに画面（`vg-web`）が Firestore を直接読み書きします。

- **判定**: `release.ts` の `releaseStatus(siteId, sha, docs, now)` は、読み込んだ文書と現在時刻（画像の保存期間と比べる）から判定を返す純粋関数です。画面の「リリース前チェック」は、表示するたびに判定します。画面には判定の結果と、画面を開いたときの最新のデプロイ記録（SHA・時刻・記録した人）を表示し、「本番に出した」のフォームにその記録の ID を hidden で持たせます。
  1. `deploymentGuards/{siteId}.latestDeploymentId` が無ければ「本番デプロイの記録がありません」
  2. 区切りは、最新のデプロイ記録の `recordedAt`（サーバーの時刻）
  3. 対象の SHA の `release-after` のうち、`finalized`・`notified` で `failedShards` が空で、比べたページ（`perSite.unchanged` か、`scope: visual` の最新の判断が `approve` の結果）が 1 件以上あり、`scope: run` の確認不要を使わずに 4 の完了の条件を満たすものが 1 つ以上ある（区切りの前に完了したものでもよい。`scope: run` の確認不要が無ければ完了の条件を満たさなかったものは、確認不要の理由を問わず数えない。§5.6-3）
  4. `completedAt` が区切りより後の `release-after`（`finalized`・`notified`）と、`startedAt` が区切りより後の `failed` の `release-after` と、全ての `active` の `release-after`（`startedAt` を問わない）が全て完了している。`rejected` は対象にしない。完了の条件は §5.6-4 で、`runSummaries.needsDecision` と `approvals` の最新の判断で決める（visual の ID は `scope: visual`、health の ID は `scope: health`、unconfirmed の ID は `scope: unconfirmed` の判断だけを見る。`scope: run` の確認不要がある run は完了）。見た目の結果ごとの状態は、`scope: visual` の最新の判断が `approve` なら判断済み、`reject` か判断が無ければ「残っている」とする（`resultState` の 1 つの関数で決め、結果画面と判定が共通で使う）。見た目の判断が残っているとは、`needsDecision.visual` に「残っている」結果があることをいう
- **読み取りの量**: 判定は `results` を読まず、`runSummaries.needsDecision` と `approvals` だけを見ます。読むのは、対象の SHA の `release-after` と、区切りより後の `release-after` と、`active` の `release-after` だけなので、1 回の判定は数十件の読み取りで済みます。
- **記録**（「本番に出した」）: 入力はサイト、commit SHA（前後の空白を除き、小文字に直してから `^[0-9a-f]{40}$` で検証し、記録する）、画面を開いたときの最新の記録の ID、冪等キー（`ui-`。画面を描いたときに作り、hidden で持たせる。記録の処理が例外になって記録できたか分からないときは、戻り先に `?key=` で送ったキーを付けて `done=unknown` の画面だけがそれを引き継ぐ。そのキーの記録が既にあれば、それが最新で SHA が画面の SHA と同じときだけ引き継ぐ。§5.6）、迂回の理由（任意。CRLF を LF にそろえて前後の空白を除き、1,000 コードポイントまで）です。フォームから判定の結果は受け取りません。
  1. `deployments/{siteId}_{キーの ui- 以降}` を読む。既にあって内容が同じなら、判定をせずに成功として返す。違えば失敗とする（二度押し）
  2. 判定に使う文書を、読み取り専用のトランザクションで同じ時点の状態として読む（`deployments/{siteId}_{キーの ui- 以降}` も読み直し、あれば 1 と同じく扱う）。`deploymentGuards/{siteId}.latestDeploymentId` がフォームの「最新の記録の ID」と違えば、判定をせずに 4 と同じく拒否する（別の人の記録の後に、そのことではなく理由の入力を求めて、重ねて記録させないため）。`releaseStatus` を計算し、未完了で迂回の理由が空なら、記録せず理由の入力を求める
  3. ここから 1 つの読み書きのトランザクションで行う。もう一度 `deployments/{siteId}_{キーの ui- 以降}` を読み、既にあれば 1 と同じく扱う
  4. `deploymentGuards/{siteId}.latestDeploymentId` が、フォームの「最新の記録の ID」と、2 で判定に使った最新の記録の ID の両方と一致することを確かめる。一致しなければ記録せず、「別の人が先に記録しました。判定を見直してください」と表示する
  5. 記録を作り（`recordedAt` は `serverTimestamp`。2 が未完了なら `bypassReason` と `notifyPending: true` を入れる）、`deploymentGuards/{siteId}` を更新する

  2 とトランザクションのあいだに承認や「後」の終わりが入ることはあります。判定は読んだ時点のものとし、その後の変化は次の判定で扱います（§5.6）。判定は強制力の無い自主的な確認なので、この幅を詰める仕組みは持ちません。

  記録を作るトランザクションでは、記録に `auditPending: true` を付けます（導入時の記録を含む）。トランザクションが成功したら、`{"severity":"NOTICE","event":"deployment","auditId":...}`（欄は 3.1「承認と監査ログ」の `deploymentAuditLine` が組み立てる）を stdout に出して監査ログのバケットに送り（4 章）、`auditPending` を外します。その間で落ちたものは、check-daily が承認と同じく出し直します（2.4）。

  記録したら、そのサイトで期限内（「前」の `completedAt` から 24 時間以内）の `release-before` のうち、この記録で `deployed_since_before` に当たるようになったものを引き（`triggeredBy` が記録した人のメールと同じ「前」は外す。本人には画面と本人あての投稿で知らせるため（§5.6）。3.1 の `kind` + `siteIds` + `env` + `startedAt` のインデックスで引き、条件はコードで確かめる）、撮った人（`triggeredBy`）に 2.3「拒否の投稿」と同じ方法で「この『前』は使えなくなりました（本番に別の版が出ました）。本番に出た版を含む版に戻してから『デプロイ前を撮る』から」と DM を送ります。導入時の記録では、本番の版が変わったことを表さないので「導入時の記録の版と違うため使えません。本番の版を含む版で『デプロイ前を撮る』から」と送ります。記録の後の投稿と DM は並行に送り、120 秒で打ち切って応答します（要求の時間の上限に収めるため。打ち切られた迂回の投稿と監査ログは印が残り、check-daily が送り直す）。送れなくても記録は取り消しません。記録の後、DM を送る前に `vg-web` が落ちたときも送り直しません。その「前」で「後」を押すと `deployed_since_before` で拒否され、そこで気づけるためです。

  判定が未完了のときの記録（迂回）は、理由を記録に残し、通知チャンネルに「判定を見ずに本番に出しました：〈サイト名〉 〈SHA〉（理由: …）」と投稿し（理由の `@` と改行は効かせない）、`notifyPending` を外します。投稿に失敗したものは、check-daily が送り直します（2.4）。
- **導入時の記録**: 記録が 1 件も無いサイトでは、「本番に出した」を「導入時の記録」として受け付けます（判定はしない）。通常の記録と同じく、まず `deployments/{siteId}_{キーの ui- 以降}` が既にあれば成功として返します（二度押し）。無ければトランザクションで `deploymentGuards/{siteId}` を読み、`latestDeploymentId` が無ければ（文書そのものが無い場合を含む）、`deployments/{siteId}_{キーの ui- 以降}` を `initial: true` で作って `deploymentGuards/{siteId}` に `latestDeploymentId` を merge で書きます。`latestDeploymentId` があれば拒否します。通常の記録も同じトランザクションの中で `latestDeploymentId` を更新するので、導入時の記録は記録が 0 件のときにしか通りません。

## 3. データモデル

### 3.1 Firestore（Native、asia-northeast1）

| コレクション / 文書 ID | 書き換え | 主なフィールド |
|---|---|---|
| `runs/{runId}` | 実行中に `shards`、`jobExecutions`、`ingestShards`、`ingestExecution` を書く。終わりの状態にするときに `state`、`completedAt`、`failReason` を書く。その後に許すのは `state: finalized → notified` だけ | `kind`, `env`, `siteIds[]`, `slots{siteId: 枠}`（prepare が設定の写しから書く。撮影ジョブの名前と capture のフォルダは、これで決める）, `shards[]`, `ingestShards[]`（取り込むシャードの順序つきの一覧。ingest の task 番号はこれだけで決める。2.1-5）, `workflowExecution`（作った Workflows の実行 ID。新しく作った run かどうかの見分けにも使う）, `jobExecutions{siteId: 実行名}`（サイトごとの撮影ジョブの実行名。Workflows が起動直後に書く）, `ingestExecution`（取り込みの Job の実行名。Workflows が起動直後に書く。ingest の task はこれと自分の実行名が一致するときだけ書く）, `idempotencyKey`, `releaseId`, `stgVersionBefore`（ingest が 40 桁の 16 進と確かめ、finalize が写す）, `imageDigest`, `configHashes{site:hash}`, `configGenerations{siteId: generation}`（prepare が書いた `config.json` の世代番号）, `configSnapshot`, `baselineUrlCount{siteId}`・`baselineUrlHash{siteId}`（基準画像がある URL の件数とハッシュ。一覧そのものは `baselineUrlChunks` に置き、`config.json` はそこから作る。2.1-2）, `fixedTime`, `startedAt`（run を作るトランザクションの `serverTimestamp`。判定の区切りとサーバーの時計で比べるため）, `completedAt`（最初に終わりの状態にした書き込みの `serverTimestamp`。以後変えない）, `triggeredBy`, `beforeRunId`（「後」の比較元の「前」。prepare が入力から書き、ingest と画面が読む）, `afterDeployment{siteId: sha}`（毎日の見守りで、前回の見守りの後に本番デプロイを記録したサイトとその SHA。1 つの run が複数のサイトを撮るのでサイトごとに持つ）, `state`（active / finalized / notified / failed / rejected。§5.5）, `rejectReason`（running / lock_check_failed / deploying / version_mismatch / no_valid_before / key_conflict / no_version_url / bad_version / unknown_target）, `failedCondition`（no_valid_before のとき、満たさなかった組の条件。識別子は site_env_mismatch / kind_mismatch / not_found / before_failed / not_finished / failed_shards / expired / config_mismatch / digest_mismatch / same_version / deployed_since_before）, `failReason`（cancelled / timeout / error）, `acceptShrink`（縮小を受け入れる。§5.2-1。true のときだけ書く。prepare が入力から写し、ingest が 50% の確認を飛ばすかを読む） |
| `runs/{runId}/baselineUrlChunks/{siteId}_{n}` | run を作るトランザクションで作り、書き換えない | `siteId`, `n`（チャンクの番号。文書 ID の辞書順では `_10` が `_2` より前に来るので、読むときはこれで並べる）, `urls[]`（基準画像がある URL。`baselines.url` から作る。正規化した後の UTF-8 で 1 文書 900KiB 以下） |
| `runs/{runId}/shards/{siteId}_{env}` | prepare（`busy` のとき）か ingest が書く。ingest は最後に `ingest` を 1 回だけ書く。書くのは `vg-ops` | `status`（ok / busy / lock_check_failed / sitemap_failed / version_changed / prereject / failed（`manifest.json` が無いか検証で取り込まなかった、または取り込みに失敗した））, `ingest`（ok / failed。`ingestShards` に入っていて無ければ、finalize が ingest_failed として集計する）, `stgVersionBefore`（`release-before` のとき。ingest が検証してから書く）, `observedVersion`・`versionAtClose`（manifest の値の前後の空白を除いた値が `^[0-9a-f]{40}$` に合えばその値、合わなければ `unreadable`。画面と投稿はこれだけを使い、manifest の生の値は使わない）, `urlCount`（集めた URL の件数。一覧そのものは `manifest.json` にあり、Firestore には入れない）, `manifestPath`, `offOriginUrlCount`（origin が `baseUrl` と違うため除外した URL の件数）, `skippedUrlCount`, `blockedCount`, `loginFailedRoles[]`（全ページが `login_failed` か `pin_mismatch` だったロール。2.4-4）, `requestLogPath`（GCS）, `error`（sitemap_failed の理由（取得の失敗 fetch_failed・別の origin への転送 moved_origin・401 の auth_required・sitemap_shrunk・too_many_urls）、prereject の拒否の理由（version_mismatch / bad_version）、撮影ジョブの失敗（`manifest.json` か `jobExecutions.<siteId>` が無い no_manifest・manifest の検証で外れた invalid_manifest）、取り込みの失敗（ingest_failed。壊れた画像、画像の合計の超過、取り込みの例外））, `pageSeconds`（`manifest.json` の `shootSeconds` を、画像を出力したページの数で割った値。0 件なら書かない）, `workflowExecution` |
| `runs/{runId}/results/{resultId}` | `create()` だけで作り、書き換えない。作るのは ingest の `vg-ops` | `url`, `siteId`, `env`, `role`, `viewport`, `status`（captured / unchanged / changed / new / missing / unconfirmed）, `unconfirmedReason`（timeout / denied（403）/ http_4xx（403 以外の 4xx）/ http_5xx / page_error（ページを開く・撮る途中の時間切れ以外の例外が、再試行の後も解消しなかった。または本文の文書が 600 以上のステータスを返し、再試行の後も続いた）/ login_failed / pin_mismatch（ログインに関わる設定の変更を、デプロイ担当がまだ確かめていない。§6） / logged_out / unstable / no_before / off_origin / version_changed / too_tall / too_large）。シャード単位の失敗（撮影ジョブの失敗・別のチェックが実行中・サイトマップを取得できなかった）は results を作らず、shards から集計する, `healthIssues[]`（§5.4 の「注意あり」の原因。同じ origin の fetch・XHR の 4xx/5xx と `requestfailed` を含み、`expectedErrors` に当たるものは除く。空でないか `truncated.healthIssues` なら注意あり。一覧が上限で空になっても、総件数で判定する）, `regions[{x,y,w,h}]`, `heightDelta`, `widthDelta`, `baselineKey`, `baselineVersion`（毎日の見守りでは比較に使った版、`retired` の基準画像の上に出た `new` ではその `retired` の版、`release-before`・`update-before` と「後」では「前」を撮った時点の版。「後」の `new`（「前」に無いページ）は版を持たない。results は書き換えないので、承認の CAS の期待値をここで持つ）, `beforeMatchesBaseline`（`update-after` のみ。§5.5）, `images{shot,base,diff,notify}`（GCS のパス。unchanged では空。`keepAllImages` のサイトは shot を持つ。notify は通知用の切り出し画像）, `errors{httpStatus,pageError,console[],failedResources[]}`（`pageError` は `manifest.json` の `pages[].error` を写す）, `blockedRequests`, `ignoreCandidates[]`, `firstSeenAt`, `carriedFrom`。可変の配列（`regions`、`healthIssues`、`ignoreCandidates`、`console`、`failedResources`、`blockedRequests`）は、一覧ごとに 50 件・64KB までで、超えたら総件数（`<名前>Total`）と `truncated.<名前>: true` を付ける。要素の型は `shared/src/manifest.ts`（`HealthIssue`・`FailedResource`・`BlockedRequest`・`IgnoreCandidate`。コンソールエラーは文字列）で、一覧の URL はクエリ・フラグメント・利用者名・パスワードを落として 2,048 文字で切った値で、http(s)・ws(s) 以外は scheme だけ、解析できない URL は空文字（`listUrl`。取り込みもこの形だけを受け付ける）。`regions` は面積の大きい順に残す（はみ出した帯の領域は上限の対象外で必ず残す）。1 文書が 1 MiB を超えないため（https://docs.cloud.google.com/firestore/quotas ）。止めた通信の全件は capture バケットの `requests.ndjson` に残る（コンソールエラー・差分の領域・ignore の候補の全件は残さない） |
| `runSummaries/{runId}` | `notifiedAt`・`notifyAttempts`・`notifyFailed` の書き込みだけ | `perSite{captured,unchanged,changed,new,missing,unconfirmed,carried,attention}`, `offOriginUrlCount`, `skippedUrlCount`（shards の合計）, `needsDecision{visual[],health[],unconfirmed[]}`（判断が要る結果の ID。visual は「変化あり」「新しいページ」「見つからなくなったページ」、health は「注意あり」、unconfirmed は「確認できなかった」。finalize が results から作る。本番デプロイの判定は results を読まず、これと `approvals` だけを見る）, `imagesExpireAt{siteId}`（サイトごとの、画像の保存期間が切れる時刻。毎日の見守りには public と confidential のサイトが混ざるので、サイトごとに持つ。`completedAt` は `serverTimestamp` でコミットまで値が決まらないので、finalize が自分の時計の現在時刻に、そのサイトの `dataClass` の保存期間（public 90 日、confidential 30 日）から 1 日引いた日数を足して入れる。GCS の lifecycle は画像を作った時刻（取り込みのとき）から数えるので、finalize が取り込みから 1 日以内なら、期限より前に画像が消えないため。§5.5）, `failedShards[]`（`shards/{shardId}` が無いか、`status` が `ok` でないか、`ingestShards` に入っていて `ingest` が `ok` でないシャード。`sitemap_failed`・`busy`・`lock_check_failed`・撮影ジョブの失敗・取り込みの失敗を含む）, `notifiedAt` |
| `baselines/{baselineKey}` | CAS で更新する | `url`（正規化した URL。基準画像を作るときに元の result の `url` を写す。prepare が基準画像がある URL の一覧を作るのに使う）, `version`, `object`, `generation`, `sourceResultPath`, `approvedBy`, `updatedAt`, `retired`（見つからなくなったページを承認したら true。外すときは `version` を 1 つ上げ、`object`・`generation`・`url` は外す前の版のまま残す。`version` の番号のファイルは作らない（前に落ちた承認の孤児が残っていることはある）） |
| `approvals/{auditId}` | 内容は書き換えない。`auditPending` を外すときだけ更新する | `auditId`（文書 ID と同じ）, `auditPending`, `runId`, `resultId`（`scope: run` のときは書かない）, `siteId`, `env`, `kind`, `scope`（visual / health / unconfirmed / run）, `decision`（approve / reject / waive。`unconfirmed` と `run` は `waive` だけ、`visual` は `approve`・`reject` だけ）, `comment`, `userSub`, `userEmail`, `at`, `baselineVersionFrom`, `baselineVersionTo`（基準画像を作った・版を上げた・外したときだけ）, `baselineKept`（本番の `update-after` で承認だけを記録したときの理由。before_mismatch / advanced / exists / missing_after） |
| `prepareOutcomes/{execId}` | トランザクションで、無ければ作る。既にあれば書き換えず、その内容を返す（同じ `execId` の prepare が二重に動いても、同じ結果を返す） | `runId`, `outcome`（created / existing / rejected）, `rejectReason`, `createdAt` |
| `deployments/{siteId}_{キーの ui- 以降}`（導入時の記録も同じ形。`initial: true`） | 内容は書き換えない。`auditPending` と `notifyPending` を外すときと、`notifyAttempts`・`notifyFailed`（迂回の投稿の送り直し。3 回まで）を書くときだけ更新する | `auditId`, `auditPending`, `notifyPending`（迂回の投稿がまだ）, `notifyAttempts`, `notifyFailed`, `siteId`, `sha`（利用者が入力した SHA）, `recordedAt`（記録した時刻。`serverTimestamp`。次の判定の区切り）, `recordedBy`（ログインで確かめた利用者 ID とメール。手元用の入口では `local:` で始まる固定の利用者）, `bypassReason`（判定が未完了のまま出したときの理由。1,000 コードポイントまで）, `initial`（サイト導入時の記録なら true） |
| `deploymentGuards/{siteId}` | デプロイ記録のたびに更新する。導入時の記録の可否は `latestDeploymentId` の有無で決める（2.5） | `latestDeploymentId` |
| `siteChanges/{ui- のキー}` | 切り替えの前に `outcome: unknown` で作り、結果が分かったら `outcome` と `generation` を、監査ログに出したら `auditPending` を書く。書くのは `vg-web`（`auditPending` は出し直しの `vg-ops` も） | 画面からのサイトの設定の変更。`auditId`, `auditPending`, `siteId`, `action`（add / edit / state / remove / basic_auth）, `by{sub,email}`, `at`, `before`・`after`（書いた形の設定の JSON。パスワードは入らない）, `generation`, `outcome`（unknown / applied / not_applied） |
| `slotPreparations/{枠}` | 枠のシークレットを書く前に `pending` に、書き終えたら `ready` に、文書ごと置き換える。書くのは `vg-web` | `state`, `siteId`, `preparedAt`, `origin`（本番の Basic 認証の送り先）, `by`（値を入れた人のメール）。準備中のサイトの撮影は、`ready` で今のサイトと送り先に一致するときだけ始められる |
| `mattermostLogins/m:{小文字のメールをエンコードしたもの}` | Mattermost でログインするたびに `vg-web` が上書きする。通常の運用では消さない | `userId`（Mattermost の利用者 ID）, `at`（ログインした時刻）。DM の宛先に、`at` から 7 日のあいだだけ使う（2.3） |
| `systemLocks/deploy` | `scripts/deploy.sh` が取り、終わりに（失敗しても `trap` で）消す | `holder`（デプロイ担当のメール）, `token`（デプロイごとの UUID）, `acquiredAt`。期限は持たない。解放は `token` が一致するときだけトランザクションで行う。外れ損ねたら、デプロイ担当が `scripts/deploy.sh --unlock` で消す。prepare は run を作るトランザクションの中でこれを読み、あれば `deploying` で拒否する（10.2） |
| `locks/{siteId}_{env}`（シャードごと） | 更新する | `runId`, `workflowExecution`（フェンシングトークン）, `jobExecution`（Cloud Run Jobs の短い実行名。Workflows が起動直後に書く）。期限は持たない（持ち主の生存で判断する。2.2） |

- **拒否の理由と画面の文言**（§5.8）: `rejectReason` ごとに、画面と通知に出す文言と次の操作を決めます。

  | rejectReason | 画面の文言 | 次の操作 |
  |---|---|---|
  | running | 別のチェックが実行中です | 終わってから押し直す（「後」なら、「前」はそのまま使える） |
  | lock_check_failed | 実行中のチェックの状態を確かめられませんでした | 時間をおいて押し直す。続くときは運用チームに連絡する（ロックの解放） |
  | deploying | 本システムのデプロイ中です（`systemLocks/deploy` の `holder` と `acquiredAt` を出す） | しばらくおいて押し直す（`--infra-only` は最大 60 分待つ）。長く続くときは表示されたデプロイ担当に連絡する（`deploy.sh --unlock`） |
  | version_mismatch | STG の版が入力した版になりませんでした（10 分待ちました。STG が返した版: `observedVersion`） | STG のデプロイと入力した SHA を確かめ、同じ「前」を選んで正しい SHA で「デプロイ後を撮って比べる」を押し直す |
  | bad_version | STG の版を読めませんでした | `versionUrl` が 40 桁の SHA を返すかを開発者が確かめる |
  | no_version_url | この環境には版を確かめる URL がありません | 設定に `versionUrl` を足す（運用チーム） |
  | no_valid_before | 組にできる「前」がありません（満たさなかった条件: `failedCondition`。期限切れ、イメージの違い、設定の違い、撮影できなかった部分がある、「前」を撮ったときに STG に今回の版が既に入っていた、「前」が撮影できなかった・受け付けられなかった（before_failed）、「前」がまだ撮影中（not_finished）、サイト・環境が違う、種類が対にならない、指定した「前」が無い、撮った後に本番に別の版が出た「前」（deployed_since_before）） | 条件に応じて「前」を撮り直す（§7）。「前」の版と入力した SHA を並べて出し、`same_version` のときは「入力の誤りなら、同じ『前』で正しい SHA を入れて押し直す」を先に案内する。`deployed_since_before` のときは「STG を、本番に出た版を含む版（多くは本番の版。他の人の未リリースの版が入っていればその版）に戻して『デプロイ前を撮る』から。戻せなければ迂回」と案内する。`update-after` の `expired` は「前」を撮り直せないので、本番なら「WP は更新済みなので、今から『前』を撮っても比べられません。次の毎日の見守りで確認されます」、STG なら「更新済みなので『前』を撮り直せません」と案内する（§5.1）。`update-after` の `failed_shards`・`before_failed`・`config_mismatch`（と、条件が分からない拒否）は「更新の前なら『更新前を撮る』から撮り直す。更新済みなら、」に続けて、本番なら「今から『前』を撮っても比べられません。次の毎日の見守りで確認されます」、STG なら「『前』を撮り直せません」と案内する。`release-after` の `expired`・`failed_shards`・`before_failed`・`config_mismatch`・`digest_mismatch` は「STG を前の版に戻して『デプロイ前を撮る』から」と案内する（STG には今回の版が入っているので、そのまま「前」を撮り直すと次の「後」が `same_version` になる）。`not_finished` は「『前』の撮影が終わるのを待ってから、同じ『前』を選んで押し直す」（撮影中の「前」を撮り直すと、終われば使える「前」を捨てることになる）。`not_found`・`site_env_mismatch`・`kind_mismatch` は「組にする『前』を選び直す」 |
  | key_conflict | 同じ操作が別の内容で既に受け付けられています | 画面を開き直してから押す |
  | unknown_target | このサイト・環境ではこのチェックを使えません | サイト・環境を選び直す（WP は更新前後チェックを使う） |

- **リリース前チェックの「前」と「後」の案内**（§5.1）。画面と本人あての投稿の両方に出る文は `shared/src/release.ts` の定数で同じ文にし、片方だけに出る文は「出す所」に書きます。語尾だけが違う文は、行の中に併記します。

  | 場面 | 文言 | 出す所 |
  |---|---|---|
  | 「前」が組にできる | STG にデプロイしてよい（有効期限・STG の版を添える） | 画面・投稿 |
  | 「前」の撮影に失敗したシャードがある | この撮影は使えません。デプロイせずに撮り直してください。既に STG にデプロイしていたら、前の版に戻してから撮ってください | 画面・投稿 |
  | 「前」が止まった（`failed`） | この撮影は使えません。デプロイせずに「デプロイ前を撮る」から撮り直してください。既に STG にデプロイしていたら、前の版に戻してから撮ってください | 画面・投稿 |
  | 撮った後に本番に別の版が出た「前」（画面と投稿は、撮影の失敗や期限切れなどほかの条件が先に当たっても、撮影の開始の後に別の版が本番に出ていればこの文を優先する。撮り直せない「後」と拒否された「後」の画面では、同じ場合に拒否の表の `release-after` の `deployed_since_before` の次の操作を出す。リリース前チェックの画面で組にできる「前」が無いときの案内は、期限の内（集計済みになってから 24 時間の内）の「前」だけで決める（期限を過ぎた「前」まで見ると、本番に出した後の次のリリースで毎回戻しを促すため）） | この撮影は使えません（撮った後に本番に別の版が出ました）。本番に出た版を含む版に戻してから「デプロイ前を撮る」から行ってください。戻せなければ迂回で出してください | 画面・投稿 |
  | 「前」の組にできるかを確かめられない（投稿は run か最新のデプロイ記録を、画面はサイト設定か最新のデプロイ記録を読めない） | 組にできるかを確かめられませんでした。結果の画面で確かめてください（画面は「…開き直してください」） | 投稿・画面 |
  | 集計の後に期限・設定・イメージで組にできなくなった「前」 | デプロイの前なら「デプロイ前を撮る」から撮り直してください。デプロイした後なら、STG を前の版に戻してから「デプロイ前を撮る」から行ってください | 画面（`web/src/release-check.ts`） |
  | 他の人の「前」を指定して開いた | 他の人の「前」です。その人のデプロイの前の状態なので、自分のリリースの比較元とは限りません | 画面 |
  | 版が途中で変わった「後」 | 入力した SHA と STG が今返している版を並べ（版はいつも出す）、撮り直せるときだけ「自分の版を STG に入れ直してから（デプロイした人と調整して）、同じ「前」で同じ SHA を入れて押してください」 | 画面 |
  | 同上 | 同じ 2 つの版と、「まず結果の画面で「同じ『前』で撮り直す」が出ていることを確かめてください（出ていなければ、画面の理由に従ってください）。出ていれば、自分の版を STG に入れ直してから（デプロイした人と調整して）、そこから同じ SHA を入れて押してください」と結果の画面の URL | 投稿 |
  | 失敗した「後」 | 同じ「前」で押し直してください。続くときは運用チームに連絡してください | 画面 |
  | 撮り直す理由のある「後」で、最新のデプロイ記録を読めない | 撮り直せるかを確かめられませんでした。開き直してください | 画面 |
  | 同上で、サイト設定を読めない | サイト設定を読めないため、撮り直せるかを確かめられませんでした。開き直してください | 画面 |
  | 同上で、「前」を読めない | 「前」の状態を確かめられませんでした。開き直してください | 画面 |

- **判定の未完了の理由と画面の文言**（§5.6、§5.8）: 未完了の一覧の項目ごとに、文言と次の操作を決めます。

  | 未完了の理由 | 画面の文言 | 次の操作 |
  |---|---|---|
  | 本番デプロイの記録が無い | 本番デプロイの記録がありません | 導入時の記録を作る（6 章の手順 8） |
  | 今回の SHA の「後」が無い | この版のリリース前チェックがありません | 「デプロイ前を撮る」から行う |
  | 今回の SHA の「後」が、もう条件 3 を満たしえないもの（失敗・撮影に失敗したシャード、画像の保存期間切れ、比べるページが無い（全ページ確認できなかった））か、差し戻しを承認に覆さない限り満たさないもの（見た目の差し戻しが残る。差し戻しを覆すことは案内しない）しか無い。実行ごとの確認不要を付けた「後」も、差し戻しを覆さずに残りの判断を終えれば満たしうるなら、この行ではなく承認待ちなどの行を出す（確認不要の無い今回の版の「後」で満たしうるものがあるときは出さない） | この版の見た目を確かめたチェックがありません | 撮り直すか、迂回で出す（同じ「後」の未完了の理由の行と一緒に出る。ただし実行ごとの確認不要で片付けた「後」の行は出ない。その「後」を片付けても条件 3 は満たさないので、撮り直しを先に案内する） |
  | 承認待ち | 承認されていない違いがあります | 比較の画面で承認か差し戻しを選ぶ |
  | 差し戻しが残っている | 差し戻した違いが残っています | 直した版のチェックで確かめてから、古い「後」に実行ごとの確認不要（例「C で修正済み」）を付ける |
  | 確認できなかったページ | 確認できなかったページがあります | 1 件ずつ確認不要の理由を書くか、撮り直す |
  | 注意あり | 読み込みに問題のあったページがあります | 承認するか、確認不要の理由を書く |
  | 撮影中 | 撮影中のチェックがあります | 終わるのを待つ |
  | 失敗・撮影に失敗したシャード | 撮影できなかったチェックがあります | 撮り直す（§7）か、実行ごとの確認不要を付ける |
  | 画像の保存期間切れ | 画像の保存期間が過ぎています。撮り直してください | 撮り直すか、実行ごとの確認不要を付ける |

- **runId**: `vg-run` が、キーと入力から次の表で組み立てます。キーの接頭辞は入力の検証（2.1-1）で確かめます。`all` はサイト id に使えない予約語なので、全サイトの runId と特定サイトの runId が重なることはありません。

  | 起動元 | キー（`idempotencyKey`） | runId |
  |---|---|---|
  | 毎日の見守り（Scheduler） | 無し。`vg-run` が `daily-<YYYYMMDD>-1` を作る（番号 2 以上は作らない） | `daily-<YYYYMMDD>-1` |
  | 運用チームの手動実行（毎日の見守りの撮り直しを含む） | `ops-<任意>`。やり直すときは別の値 | `ops-<siteId か all>-<キーの ops- 以降>` |
  | 画面（リリース前チェック・更新前後チェックを含む） | `ui-<画面を描いたときに作る uuid>`（hidden で持たせる。二度押しは同じキーになる） | `ui-<siteId>-<kind>-<uuid>` |
  | 本番デプロイの判定と記録 | `ui-<画面を描いたときに作る uuid>`（記録できたか分からないときの戻り先だけは送ったキーを引き継ぐ。2.5） | 撮影をしないので run を作らない（2.5） |

  - 「後」は、「前」の runId を `beforeRunId` に持ちます。画面の「後を撮って比べる」は、組の条件を満たす最新の「前」を既定で `beforeRunId` に入れて起動します（1 つの「前」を何度でも使える）。リリース前チェックだけは、起動した本人が撮ったものに限ります（2.3）。
  - runId の最長は `ops-` の行で 4 + 20 + 1 + 66 = 91 文字、`ui-` の行で 3 + 20 + 1 + 14（`release-before`）+ 1 + 36 = 75 文字で、どちらも 100 文字に収まります。
- **resultId**: `{siteId}_{env}_{role}_{viewport}_{pageKey}`
  - `pageKey` は、§5.2-1 の規則で正規化した URL（`canonicalUrl`）の「パス + クエリ」の sha1 の先頭 16 桁です。
  - `role` は、ログインしないサイトでは `anon` です。
- **baselineKey**: resultId から `pageKey` までの部分です。環境（env）を含みます。
- **新しいページと見つからなくなったページ**
  - 基準画像が無い（または `retired`）ページは、`new` です。
  - `retired` ではない基準画像のうち、今回集めた URL（`maxPages` で切る前）に無いもの、または画面幅・ロールが今の設定に無いものは、`missing` です。`missing` は ingest で作ります。50% の確認（2.1-5）の分母と分子にも、設定にある画面幅・ロールの基準画像だけを数えます。
  - `maxPages` で切るときは、`include`、基準画像がある URL、残りの順に並べてから取ります（§5.2-1）。
  - サイトマップを取得できなかったシャードには、`missing` を作りません。`missing` になるものが基準画像の 50% を超えるシャードも、`sitemap_failed` にして `missing` を作りません（2.1-5）。
  - `release-after` と `update-after` では、基準画像の代わりに「前」の結果と比べます。「後」だけにあるページは `new`、「前」だけにあるページは `missing`、「前」が `captured` でないページは `unconfirmed`（`no_before`）です。
- **実行ごとの確認不要**: `scope: run` の確認不要は、承認のトランザクションの中で、次の全てを確かめてから書きます。run は書き換えないので、付けた後に結果が変わることはありません。
  - run の `kind` が `release-after` か `update-after`
  - `state` が終わりの状態（`finalized`・`notified`・`failed`）である。付けられる場面を細かく限らないのは、確認不要で完了にした「後」は判定の条件 3 を満たさないので（§5.6-3）、付けても判定が緩まないためです。撮り直した古い「後」や、STG を戻せないときの「後」（§7）もこれで片付けられます（`rejected` の run は撮影していないので判定の対象外で、確認不要も要らない。`active` の run には付けられない。§5.6）
  - `comment` が空でない
- **結果の状態**: 承認・差し戻しの状態は `results` に書かず、`approvals` で表します。1 つの結果について、`scope: visual`（見た目）、`scope: health`（「注意あり」）、`scope: unconfirmed`（「確認できなかった」の確認不要。`waive` だけで理由必須）の最新の判断を、別々に評価します。同じ結果が `needsDecision.health` と `needsDecision.unconfirmed` の両方に入ることがあり、片方の判断で他方を満たさないためです。`scope: run` は実行全体への確認不要（終わりの状態の「後」。§5.6）です。結果画面と判定（`release.ts`）は、どちらも `approvals` を runId で読んで、同じ関数で状態を出します。最新の判断は、`at` の降順、同じなら `auditId` の降順で決めます（`approvals.ts` の `latestDecisions`）。画面は表示した最新の判断の `auditId` を判断の要求に添えて送り、承認のトランザクションの中で読んだ最新の判断と違えば「この結果は古くなりました」で拒否します。2 つのタブから同じ結果に判断を送ったとき、基準画像を更新しない種類（`release-after` など）でも片方だけを記録するためです。
- **画像の期限**: `scope: visual` の承認・差し戻しは、承認のトランザクションの中で、現在（サーバーの時刻）が対象の run の、対象の結果のサイトの `runSummaries.imagesExpireAt.<siteId>` より前であることを確かめ（期限の時刻ちょうどを含め、期限以後は期限切れ。`imagesExpireAt` の無い run（finalize の前に `failed`）への見た目の判断は拒否する）、期限切れなら記録せず「画像の保存期間が過ぎています。撮り直してください」を返します（§5.5）。基準画像を更新しない承認（`release-after`、STG の `update-after`）も同じです。lifecycle の削除は画像を作ってから保存期間がたつ前には起きませんが、手で消された場合や、finalize が画像の作成（取り込み）から 1 日以上遅れた run では、期限の前でも画像が無いことがあるので、画像が消えていれば同じく拒否します（中継で 404 になったものを承認させない）。「注意あり」（`scope: health`）と「確認できなかった」（`scope: unconfirmed`）の確認不要は、画像を見なくても判断できるので、期限の後も記録できます。`scope: visual` に `waive` は付けられません（拒否する。`resultState` に影響しない）。差し戻した変化が後のリリースで直ったら、古い「後」に `scope: run` の確認不要を理由（例「C で修正済み」）付きで付けて片付けます。結果ごとに「直った」を記録する仕組みは持ちません（§5.5）。
- **承認と監査ログ**: 承認は、`approvals/{auditId}` の作成（`auditPending: true`）と基準画像の CAS を、1 つのトランザクションで行います。トランザクションが成功したら、`{"severity":"NOTICE","event":"approval","auditId":...}` を 1 行の JSON で stdout に出し、`auditPending` を外します。その間で落ちたものは、毎朝の check-daily が `reemitted: true` 付きで出し直します（2.4）。1 行の欄は、承認とデプロイ記録のそれぞれで列挙した関数（`approvals.ts` の `approvalAuditLine`・`deploymentAuditLine`）が組み立て、デプロイ記録（P6）の最初の出力も同じ関数を使います。文書に欄が足されたときに、レビューを経ずに消せないログへ流れないためです。Firestore に書ける主体は `auditPending: true` の偽の文書を書けるので、出し直した行には `reemitted: true` を付けて区別します。承認の 1 行の `auditId` は文書 ID を使い、欄の `auditId` と違う文書は中身を出さずに `unreadable: true` の行だけを出します。監査ログの側では、承認は `auditId`、デプロイ記録は `deploymentId`（文書 ID）で重複を見分け、`reemitted` の無い行を優先します。承認の件数を数えるときは `unreadable` の行を除きます（偽の文書の ID を `auditId` に持ちうるため）。
- **基準画像を更新する承認**: `daily` の `changed` / `new` / `missing` と、`env: prod` の `update-after` の `changed` / `new` の承認だけが、`baselines` を更新します。`env: stg` の `update-after` と `release-after` の承認は `baselines` を更新しません（§5.5。STG の基準画像は使わない）。`beforeMatchesBaseline: false` のときの文は本番の結果画面だけに出します。
  - `update-after` の `missing` は、承認しても基準画像を外しません（§5.5。「後」に無いページは「前」と基準の一致を確かめられないため）。本番の毎日の見守りの `missing` として扱います。
  - `update-after` の `changed` は、`beforeMatchesBaseline: true` のときだけ更新します。CAS の期待値は、「前」の結果に記録した `baselineVersion` です。`false` のとき、または CAS で基準の版が「前」の記録より進んでいた（同じ「前」を使う 2 回目の「後」の承認など）ときは、承認は記録しますが基準は更新せず、画面に §5.5 の文を出します（基準の版が進んだことでは「古くなりました」で拒否はしない）。
  - `update-after` の `new` は、そのページに `retired` ではない基準画像が無いときだけ、「後」の画像で基準画像を作ります。ただし、基準画像の文書の `updatedAt` が「前」の run の `startedAt` 以後なら（「前」を撮った後に、同じ「前」を使う別の「後」の承認で作られた、毎日の見守りの `missing` の承認で外れた、など）、承認だけを記録し、基準は更新しません（§5.5 の「ただし」）。「後」の `new` は版を持たないので、版ではなくこの 2 つのサーバーの時刻で確かめます。
  - 基準画像を更新した（または `retired` にした）結果には、その後の見た目の判断を受け付けません（§5.5）。`scope: visual` の判断を記録するトランザクションの中で、その結果の `scope: visual` の判断のいずれかが `baselineVersionTo` を持てば拒否します（`missing` の承認で `retired` にしたときも `baselineVersionTo` を書くので、この 1 つで判定できる。この規則で `To` を持つ判断の後には新しい見た目の判断を書けないので、最新の判断だけを見ても結果は同じ）。
- **確認待ちの持ち越し**（§5.5）
  - ingest（2.1-5）で、results を `create()` するときに判定します（results は書き換えないため、作った後には判定しません）。
  - 前回の同じ種類の実行で同じ resultId が `changed` で、承認されていなかったとします。この場合、今回の撮影画像を前回の `images.shot` と、`diff.ts` で比べます。
  - 変化が無ければ、前回の `firstSeenAt` を引き継ぎ、`carriedFrom` に前回の runId を入れます。変化があれば、新しい変化として扱います。
  - 通知に画像を付けるのは、`carriedFrom` が空の結果だけです。
- **本番デプロイの後の見守り**: 毎日の見守りの prepare は、対象のサイトごとに `deploymentGuards/{siteId}` が指す最新の記録を読み、導入時の記録でなく、その `recordedAt` 以後に始まった、そのサイトを含む集計済み（`finalized`・`notified`）の毎日の見守りがまだ無ければ、そのサイトの SHA を `afterDeployment` に入れます（クエリは `kind`・`siteIds` array-contains・`startedAt` の降順で 10 件。記録の後の見守りが 10 回以上あり、新しい 10 回のどれも集計済みでなければ入れない）。表示のための欄なので、読めないサイトは `after_deployment_unreadable` の警告を出して飛ばします。前回の見守りの prepare が記録を読んでから run を作るまでの数秒に記録されたデプロイは、どちらの見守りにも表示されません（既知の制約。判定には使わない）。
- **複合インデックス**（`infra/data.tf`）
  - `runs`: `kind` + `siteIds` array-contains + `startedAt` desc（判定で、集計が終わっていない `release-after` を探す。持ち越しで前回の実行を探す。本番デプロイの後の見守りで、記録の後の毎日の見守りを探す）
  - `runs`: `kind` + `siteIds` array-contains + `completedAt` desc（判定で、区切りの時刻より後に集計が終わった `release-after` を探す）
  - `runs`: `kind` + `siteIds` array-contains + `env` + `startedAt` desc（画面で、組の条件を満たす最新の「前」を探す）
  - `runs`: `state` + `completedAt`（check-daily で、`finalized` のまま残った run を探す）
  - `runs`: `kind` + `startedAt`（check-daily で、`kind == daily` かつ `startedAt` が JST の今日の run を探す）
  - `runs`: `kind` + `completedAt`（`deploy.sh` で、`kind == release-before` かつ `completedAt` が 24 時間以内の run を探す（「前」の 24 時間の起点は `completedAt`。2.3）。`update-before` も同じ）
  - 等価のフィルタと別のフィールドの範囲・並べ替えを組み合わせるクエリには、手動の複合インデックスが要ります（https://firebase.google.com/docs/firestore/query-data/index-overview ）。emulator はこれを検査しないので、漏れは本番で初めて落ちます
  - `approvals`: `runId` + `at` desc
  - `deployments`: `siteId` + `recordedAt` desc

### 3.2 GCS（どのバケットも非公開、UBLA、public access prevention、soft delete 0 日。config だけは 7 日）

| バケット | パス | lifecycle |
|---|---|---|
| `{p}-capture` | `{枠}/in/runs/{runId}/config.json`（prepare が書く）、`{枠}/out/runs/{runId}/{撮影ジョブの実行名}/{shardId}/manifest.json`・`requests.ndjson`・`{pageKey}_{role}_{viewport}.png`（撮影ジョブが書く。1 ページ 1 枚）。枠ごとに managed folder を 2 つ作る。`{枠}/in/` には `vg-cap-<枠>` に `storage.objectViewer` だけを、`{枠}/out/` には `storage.objectViewer` と `storage.objectCreator` を付ける（https://docs.cloud.google.com/storage/docs/managed-folders ）。UBLA が要る | 7 日で削除 |
| `{p}-artifacts` | `{public\|confidential}/runs/{runId}/{execId}/{siteId}/{env}/{role}/{viewport}/{pageKey}/{shot\|base\|diff\|notify}.png`、`.../requests/{shardId}.ndjson`（ingest が capture から写す） | `public/` は 90 日、`confidential/` は 30 日で削除 |
| `{p}-baselines` | `{siteId}/{env}/{role}/{viewport}/{pageKey}/v{version}.png` | なし（削除はアプリが行う） |
| `{p}-config` | `sites/{generation}.json`（利用者が書いた形 `sources`、既定値を埋めた形 `sites`、対応表 `mattermostUsers`、サイトが離れた枠の記録 `retired`。`scripts/deploy.sh` が、今の世代の `sources` と `config/mattermost-users.yaml` から作り直し、新しい名前で置く）と、今使う世代を指す `sites/active`（中身は世代の名前）。`vg-ops` と `vg-web` は `sites/active` を読んでから、その世代を読む。撮影ジョブは読まない（2.1-2 の `config.json` を使う） | なし。lifecycle の条件は各オブジェクト自身の作成からの日数などだけで、「`sites/active` が指していない」を条件にできず、30 日デプロイしないと使用中の世代まで消えるため（https://docs.cloud.google.com/storage/docs/lifecycle ）。古い世代は `scripts/deploy.sh` の最後に消す（10.2） |
| `{p}-tfstate` | Terraform の state | なし（versioning だけ有効） |

- 通信の一覧 `requests/{shardId}.ndjson` の 1 行に入れるのは、`method`、`url`（クエリは全て落とす）、`decision`（allowed / blocked と理由）、`matchedBy`（GraphQL の `operationName` か、フォームの判定フィールドの値）だけです（§6）。本文、Cookie、Authorization、その他のヘッダーは入れません。このファイルは画像の中継の対象で、利用者と運用チームが読めるためです。1 シャードの ndjson は 5MB までにし、超えたら書くのをやめて `truncated` を記録します。
- 画像を保存するのは、`captured`、`changed`、`new`、撮影できた `unconfirmed` の結果です（§6）。`keepAllImages: true` のサイトは、`unchanged` の shot も保存します。
  - `changed` のときは、比較元の画像を `base.png` としてコピーします。
  - `new` の `shot.png` は、承認したときに基準画像になります。
- `update-after` の承認では、ファイルを作る前に `baselines` の現行の版を読み、「前」の結果に記録した `baselineVersion` から進んでいれば、ファイルを作らずに承認だけを記録し、基準は更新しません（同じ「前」を使う 2 回目の「後」の承認。§5.5）。下の 412 の後に版が進んでいた場合も同じで、この段落が下の段落より優先します（`update-after` では、基準の版が進んだことでは「古くなりました」を返さない）。`new` で `retired` でない基準画像が既にあるとき、または「前」を撮った後に基準画像の文書が動いていたとき（`updatedAt` が「前」の `startedAt` 以後）も、承認だけを記録します。
- 新しい版の基準画像は、`baselineObjectPath(ref, version)` に `ifGenerationMatch: 0` を付けて先にファイルを作ってから（取り込みはこのパスだけを読む）、Firestore のトランザクションで切り替えます。作ったファイルは、トランザクションがどう終わっても消しません。コミットの成否が分からない例外では、SDK のやり直しのどれがコミットしたかが分からず、消すと現行の版の画像を消しうるためです。消す道が無いので、vg-web の baselines への権限は作成と読み取りに絞れます（4 章の付与を絞るのは #181。削除の権限が無くても既存のオブジェクトへの写しが 412 を返すことを、本物の GCS で確かめてから絞る）。ファイルの作成で 412 が返ったら（別のタブの承認が先に同じ版を作った、または前に落ちた承認の孤児ファイルが残っている）、基準画像の文書を読み直します。結果の `baselineVersion` から版が進んでいれば「この結果は古くなりました」として返します（`retired` の基準画像の上の `new` もその版を持つ）。進んでいなければ孤児ファイルなので、版の番号を 1 つ進めて作り直します（孤児は消さず、下の古い基準画像の削除で消えます。5 つ続いたら `baseline_orphans_exhausted` を出して例外）。トランザクションの中では、試行ごとに、ファイルの作成から 10 分を超えていれば書きません。止まっていたインスタンスが後で再開しても、手で消されたファイルを指す版をコミットしないためです。
- 古い基準画像は、毎日の見守りの finalize で削除します。現行の版ではなく、次の版が作られてから 30 日たったものを、`ifGenerationMatch` を付けて削除します。`retired` の文書は現行の版のファイルを持たず、`object` は指していることに数えません。`object` が指す外す前の版のファイルは外してから（文書の `updatedAt` から）30 日たったら、`version` の番号以上のファイル（孤児）は作ってから 1 日たったら削除します。外した後に同じページの `new` を承認すると、`version + 1` の番号で作り直すので、外す前の版のファイルは使いません。「次の版」は、その番号より大きい番号で存在するファイルを指します（外した版と作り直した版の間には、ファイルの無い番号があるため）。現行の版より新しい番号のファイル（CAS に失敗して残ったもの）と、基準画像の文書が無い鍵のファイル（文書を作る前に止まった承認が残したもの）は、作ってから 1 日たったら削除します。

## 4. Terraform のリソース（`infra/`、プロジェクトは 1 つ、asia-northeast1）

| 区分 | リソース |
|---|---|
| プロジェクト | `google_project`。作成の権限が無ければ組織管理者に作ってもらい、data で参照する。API は run, workflows, workflowexecutions, cloudscheduler, firestore, secretmanager, artifactregistry, iap, iam, iamcredentials, logging, monitoring, billingbudgets, cloudresourcemanager, storage |
| Artifact Registry | Docker リポジトリ `vg`。cleanup policy で、直近の 10 イメージを残す。ベースイメージ `vg-capture-base` は、撮影ジョブのイメージが参照しているので、keep ポリシーで消さない |
| GCS | 3.2 の 5 つのバケットと、capture バケットの枠ごとの managed folder `in/` と `out/`（`google_storage_managed_folder`、`for_each`、`force_destroy = true`。撮影の出力が残っている folder は、指定しないと削除できず、枠を減らしたときの apply が失敗するため。https://docs.cloud.google.com/storage/docs/managed-folders ） |
| Firestore | `google_firestore_database`（(default)、FIRESTORE_NATIVE）と、3.1 のインデックス |
| Secret Manager | 枠の `vg-<枠>-prod-basic` は、Terraform が入れ物だけを作る（値を state に残さないため、版は作らない。annotation の差は無視する）。先に手で作ると apply が失敗する。ほかのシークレットは運用チームが手で作り（§6、runbook）、Terraform は IAM だけを付ける |
| Cloud Run Job | `vg-ops`（prepare・finalize・check-daily・unlock・cleanup。サービスアカウント `vg-ops`）と、`vg-ingest`（ingest。`vg-ops` と同じイメージ・同じサービスアカウント。`parallelism` 5、task timeout 5400 秒。`taskCount` は起動時に `ingestShards` の件数に上書きする。2.1-5）と、枠ごとの `vg-cap-<枠>`（capture。サービスアカウント `vg-cap-<枠>`。枠 `s01`〜 は、変数 `capture_slots` の数だけ前もって作る。サイトの追加・削除では Terraform を適用しない）。どれも同じイメージをダイジェストで指定、1 vCPU（メモリは `vg-ops`・`vg-ingest` が 2GiB、撮影ジョブが 4GiB）、task timeout 10800 秒（`vg-ingest` は 5400 秒）、`max_retries` 0、`parallelism` 1（`vg-ingest` は 5）、実行環境は第 2 世代。コンテナは `pwuser` で動かし、Chromium は `chromiumSandbox: true` で起動する（§4。P1 で実測）。環境変数は `VG_IMAGE_DIGEST`、`TZ=Asia/Tokyo`、通知先の種類 `VG_NOTIFY_KIND`（変数 `notify_webhook_url_version` を書けば `webhook`、書かなければ `mattermost`）、Mattermost の URL とチャンネル ID。`vg-ops` と `vg-web` には、使う通知先の認証情報（`VG_MATTERMOST_TOKEN` か `VG_NOTIFY_WEBHOOK_URL`）をシークレットから 1 つだけ渡す。`vg-ops` には、集計の投稿に付ける結果画面のリンクの origin として `VG_WEB_URL`（`vg-web` の URL。変数 `web_domain` で独自ドメインを付けていれば `https://<web_domain>`）も渡す。枠の名前の一覧 `VG_CAPTURE_SLOTS` は `vg-ops` と `vg-web` に、固定の IP の枠 `VG_STATIC_EGRESS_SLOTS` は、あるときだけ `vg-web` に渡す。Mattermost の bot トークンは、`vg-ops` の Job と `vg-web` に Secret Manager の参照（`secret_key_ref`。バージョンは変数 `mattermost_token_version` で固定し、トークンの更新はこの変数を変えて `--infra-only` で反映する）で渡し、値を環境変数に直接書かない（Job の定義と監査ログに値を残さないため）。`image` と `VG_IMAGE_DIGEST` は、変数 `capture_digest` から Terraform が設定する（`scripts/deploy.sh` が渡す。10 章）。service の `image` も変数 `web_digest` から設定する。`ignore_changes` は使わない |
| Cloud Run service | `vg-web`。最小インスタンス 0。ログインの方法は変数 `mattermost_login` の 1 つで決める。書かなければ `iap_enabled = true`（IAP を直接つなぐ。https://docs.cloud.google.com/run/docs/securing/identity-aware-proxy-cloud-run ）、ingress all。環境変数 `TZ=Asia/Tokyo`、撮影ジョブのイメージダイジェスト `VG_CAPTURE_IMAGE_DIGEST`（変数 `capture_digest` から Terraform が設定する。画面がリリース前チェックの「前」の組の条件（イメージの一致）を確かめるため。`VG_IMAGE_DIGEST` の名前で渡さないのは、vg-web 自身のイメージと読み違えないため）、IAP の JWT の audience `VG_IAP_AUDIENCE`（`/projects/<プロジェクト番号>/locations/asia-northeast1/services/vg-web`。https://docs.cloud.google.com/iap/docs/signed-headers-howto ）。`mattermost_login` を書くと、`iap_enabled = false`・`invoker_iam_disabled = true`・インスタンスの上限 3 にし、`VG_IAP_AUDIENCE` の代わりに `VG_LOGIN_*` の 6 つ（2 つはシークレット `mattermost-login-client-secret`・`web-session-key` の参照）を渡す。IAP だけを外す変数を作らないのは、ログインの確かめが無い状態を書けなくするため。invoker の付与は、どちらの方法でも IAP のサービスエージェント（`service-{num}@gcp-sa-iap.iam.gserviceaccount.com`）だけ（`mattermost_login` を書いた環境では invoker の検査を切るので効かず、外の誰でも届く）。環境変数に、Job と同じ通知先の種類 `VG_NOTIFY_KIND` と、Mattermost の URL とチャンネル ID（変数 `mattermost_url`、`mattermost_channel_id`）を入れる。投稿に失敗したら `event="notify_post_failed"` を出す |
| IAP | Mattermost でログインする環境でも、Google に戻せるように付与を残す（IAP を外しているあいだは効かない）。利用者グループ（変数 `users_group`）と運用チームに `roles/iap.httpsResourceAccessor` を付ける。`google_iap_web_cloud_run_service_iam_policy` で `vg-web` の IAP のポリシー全体を決める（IAP のポリシーは Policy Analyzer の分析の対象外で、Terraform の外で足された付与を Policy Analyzer では見つけられず、apply のたびに外すため）。OAuth のクライアントは作らず、Google 管理のものを使うので、通れるのは組織のアカウントだけ（https://docs.cloud.google.com/run/docs/securing/identity-aware-proxy-cloud-run ） |
| Workflows | `vg-run`（`infra/workflows/vg-run.yaml`、2 章の手順。サービスアカウントは `vg-launcher`） |
| Scheduler | `vg-daily`（`0 3 * * *`、引数 `{"kind":"daily","env":"prod"}`）と `vg-check-daily`（`0 5,17 * * *`、引数 `{"kind":"check-daily","env":"prod"}`。2.4）。どちらも `time_zone = "Asia/Tokyo"` を必ず指定する（指定しないと UTC で動く）。どちらも Workflow Executions API を `vg-scheduler` で呼ぶ。本文は `{"argument": "<引数の JSON を文字列にしたもの>"}` の形にする（https://docs.cloud.google.com/scheduler/docs/tut-workflows ） |
| 監査ログ | `google_logging_project_bucket_config` `vg-audit`（保持 400 日、`locked = true`）と、sink（`(jsonPayload.event="approval" OR jsonPayload.event="deployment" OR jsonPayload.event="site_config_changed") AND ((resource.type="cloud_run_revision" AND resource.labels.service_name="vg-web") OR (resource.type="cloud_run_job" AND resource.labels.job_name="vg-ops"))`。デプロイ記録と迂回の理由も送る。`mattermost_login` を書いた環境では、event に `web_login`・`web_login_rejected`・`web_logout` を足す（セッションの無いログアウトは、外の誰でも消せない行を足せるので出さない）。同じ環境では、ログインの戻り先（`/auth/callback`）の要求のログを `_Default` の sink の除外（`google_logging_project_exclusion`）で残さない（URL に code と state が入るため）。送り元を vg-web の service と vg-ops の Job に限る（撮影ジョブと `vg-ingest` は信頼しない入力を扱うため）。2.4）。同じ sink で、サービスアカウントの借用の記録とシークレットの値の読み取り（`logName="projects/<p>/logs/cloudaudit.googleapis.com%2Fdata_access" AND (protoPayload.serviceName="iamcredentials.googleapis.com" OR protoPayload.serviceName="secretmanager.googleapis.com")`）と、`config` バケットへの書き込みと削除（`protoPayload.serviceName="storage.googleapis.com"` で、`resource.labels.bucket_name` が `config` バケットのもの）も送る。3 つの条件はそれぞれ括弧でくくって OR でつなぐ（Logging のクエリは OR が AND より強く結びつくため）。借用の記録のために `google_project_iam_audit_config` で `iam.googleapis.com` の `DATA_READ` を有効にする（iamcredentials は単独では有効にできない。https://docs.cloud.google.com/iam/docs/audit-logging/audit-logging-iamcreds ）。侵害の調査で、どのシークレットをいつ誰が読んだかを承認の記録と同じ期間たどるため、`secretmanager.googleapis.com` の `DATA_READ`（値の読み取りの `AccessSecretVersion`）も有効にする。値に届かないメタデータの読み取り（ADMIN_READ）は有効にしない（https://docs.cloud.google.com/secret-manager/docs/audit-logging ）。設定の世代をどの主体がいつ書いたかをたどるため、`storage.googleapis.com` の `DATA_WRITE` も有効にする（https://docs.cloud.google.com/storage/docs/audit-logging ）。プロジェクトの単位でしか有効にできないので、ほかのバケットへの書き込みは `_Default`（30 日）にだけ残る。`vg-tf-admin` に限らずプロジェクトの全ての SA を送るのは、owner は別の SA を借りられるため。`_AllLogs` のビューの IAM は `google_logging_log_view_iam_policy` でポリシー全体を決める。sink の送り元の絞り込みで防げないもの: `logging.logEntries.create` を持つ主体（`vg-launcher`・`vg-tf-admin` など。runbook 段 D）はリソースを名乗った行を書ける。Firestore に書ける主体は `auditPending` の文書を書いて check-daily に偽の行を出し直させられる。`vg-ops`・`vg-web` が stdout に出す素の文字列に、外から来た改行と JSON が入ると、偽の行が入りうる（stdout は全て 1 行の JSON で出す。#179）。廃止予定の IAM API の `signJwt`・`signBlob` で SA に署名させた操作は監査ログに残らない（https://docs.cloud.google.com/iam/docs/audit-logging ） |
| 監視 | 通知先は変数 `alert_emails`（1〜5 件。予算の通知のチャンネルが 5 つまでのため）のメールのチャンネル。`check_daily_alive` のログベースの指標（`vg-ops` の Job だけを数える）に付ける 13 時間の metric-absence アラート（2.4。`check_daily_paused` に連動させない。開いたときだけ通知する）と、event ごとに 1 つのログ一致アラート（ログ一致のポリシーは通知が 1 日 20 件・新しいアラートが毎分 2 件までとポリシーごとに数えられ、まとめると騒がしい event が他を落とすため）: `daily_overdue`、`sitemap_failed_repeated`（同じサイトのサイトマップの取得の失敗が 3 日続いた。2.4）、`login_failed_repeated`（同じサイト・ロールの全ページのログインの失敗か設定の確認待ちが 3 日続いた。2.4）、`run_failed`、`shard_failed`（finalize が、撮影ジョブが落ちたシャード、出力の検証で取り込まなかったシャード、取り込みの task が落ちたシャードがあった実行で出す。`busy`・`sitemap_failed`・`version_changed` では出さない）、`notify_post_failed`（投稿の失敗。前の版のイメージが出す旧名 `mattermost_post_failed` も同じポリシーで受ける。Job と `vg-web` はこのポリシーに依存させ、新しい名前を出す版が先に動かないようにする）、`dm_unresolved`（本人あての DM の宛先を引けなかった、または DM の作成・投稿に失敗した。2.3）、`lock_check_failed`（ロックの状態を確かめられなかったシャード・拒否。§7）、`baseline_unreadable`・`run_unreadable`（文書を読めず飛ばした）、`orphan_capture`（ロックの外で撮影ジョブが動いていた）、`finished_post_failed`、`vg-web` の `baseline_orphans_exhausted`・`web_error`・`decision_failed`・`site_needs_deployer`・`iap_keys_fetch_failed`・`iap_rejected`、`web_login_failed`（Mattermost のログインのときだけ作る。Mattermost に確かめられないか、設定の誤り。チームの外の人が繰り返し起こせる拒否や戻りの誤りは、通知を使い切らせられるのでアラートにしない）、Workflows の失敗（`resource.type="workflows.googleapis.com/Workflow" AND resource.labels.workflow_id="vg-run" AND (severity>=ERROR OR jsonPayload.state="FAILED")`。失敗した実行の終わりのログの severity が公式に書かれていないため `state` でも受ける。`orphan_capture_cancel_failed`・`orphan_capture_check_failed` は check-daily・unlock で vg-ops を 1 で終えるのでここで届く）。event の条件は送り元を `vg-ops` の Job と `vg-web` に限り（`notify_post_failed`・`dm_unresolved` は通知の口を `vg-web` と共有するので両方。撮影ジョブと `vg-ingest` は信頼しない入力を扱うので、同じ event を出して通知を使い切らせない）、送り元ごとに括弧でくくる。`label_extractors` は使わない（ラベルの組ごとに別のアラートになり、毎分 2 件の上限で同時の失敗を落とし、外から来た値がメールに入るため） |
| 予算 | `google_billing_budget`（このプロジェクトに限る。$50 相当を請求先アカウントの通貨で変数 `budget` に指定。既定 USD 50。50%・90%・100% で `alert_emails` と請求先アカウントの既定の受け取り手に通知。Cloud NAT を通すサイトを増やすときは、§8 の見込みで `budget` を見直す） |
| 固定の出口（省略できる） | 変数 `static_egress_slots`（枠の名前 → 撮ってよい origin の一覧。既定は空で、何も作らない）に書いた枠の撮影ジョブだけを、Direct VPC egress（`ALL_TRAFFIC`）で Cloud NAT の固定の IP から出す（spec 7 章）。専用のカスタムモードの VPC、`/26` のサブネット（Direct VPC egress の最小。限定公開の Google アクセスを有効にする）、Cloud Router、Cloud NAT（手で割り当てた IP 1 つ、1 インスタンス 1,024〜65,536 ポートの動的な割り当て、エラーのログ）と `compute.googleapis.com` を足す。`vg-tf-admin` は `owner`、Cloud Run のサービスエージェントは既定の `roles/run.serviceAgent`（`compute.networks.access` と `compute.subnetworks.use` を含む。https://docs.cloud.google.com/iam/docs/roles-permissions/run ）で足り、足すロールは無い。起動の直後の接続の待ちは、撮影ジョブが環境変数 `VG_STATIC_EGRESS` のあるときだけ行う。撮ってよい origin は `VG_STATIC_EGRESS_ORIGINS` で渡し、`baseUrl` の origin が無ければ撮らない |
| カスタムロール | `vgExecCanceller`: `run.executions.get`、`run.executions.list`、`run.executions.cancel`。全ての `vg-cap-<枠>` の Job と `vg-ingest` の Job に、`vg-ops` のサービスアカウントへ付ける（ロックの解放で撮影ジョブを取り消すため。2.2）。Job 単位で付けて executions に効くかは P1 で実測し、効かなければプロジェクト単位に付ける<br>`vgJobWatcher`: `run.executions.get`、`run.operations.get`。`vg-launcher` にプロジェクト単位で付ける（撮影ジョブの Execution の状態を自前でポーリングするため。2.1-4）<br>`vgSecretEditor`: `secretmanager.secrets.create`、`.get`、`.list`、`secretmanager.versions.add`、`.list`、`.get`。値を読む `secretmanager.versions.access` と、annotation（`vg-origin`・`vg-pin`）を変えられる `secretmanager.secrets.update` は含めない（spec 6 章） |

### 4.1 サービスアカウントと IAM

| 主体 | 用途 | ロール |
|---|---|---|
| `vg-ops` | 準備・比較・集計・後始末・完了確認のジョブ（ブラウザを動かさない） | シークレット `mattermost-bot-token`（変数 `notify_webhook_url_version` を書いた環境では `notify-webhook-url` にも）だけに `secretmanager.secretAccessor`、`datastore.user`、capture に `storage.objectAdmin`（`config.json` を書き、撮影の出力を読む）、artifacts に `storage.objectAdmin`（撮影の出力を写す）、config に `storage.objectViewer`、baselines に `storage.objectAdmin`（基準画像を読む・古い基準画像の削除）、`workflows.viewer`（ロックを持つ実行が動作中かを調べるため）、全ての `vg-cap-<枠>` の Job と `vg-ingest` の Job に `vgExecCanceller`（2.2、2.1-5 の dedupe） |
| `vg-cap-<枠>` | 枠ごとの撮影ジョブ | 名前が `vg-<枠>-` で始まるシークレットに限った `secretmanager.secretAccessor` と `secretmanager.viewer`（annotation を読むため）。プロジェクト単位の付与に IAM Conditions の `resource.name.startsWith("projects/<番号>/secrets/vg-<枠>-")` を付ける。`vg-<枠>-prod-basic` のほかのシークレットは手で作るので、Terraform は個々のシークレットではなく名前の条件で付ける（https://docs.cloud.google.com/iam/docs/conditions-resource-attributes ）。capture バケットの自分の枠の managed folder `{枠}/in/` に `storage.objectViewer` だけ、`{枠}/out/` に `storage.objectViewer` と `storage.objectCreator`（上書きはできない）。managed folder の付与は、フォルダごとに `google_storage_managed_folder_iam_policy` でポリシー全体を決める（managed folder は Policy Analyzer の分析の対象外のため）。Firestore、artifacts、baselines、config には権限を付けない |
| `vg-launcher` | Workflows `vg-run` の実行 | `vg-ops`、`vg-ingest`、全ての `vg-cap-<枠>` の Job に `run.jobsExecutorWithOverrides`（上書き付きで起動できるのはこの SA だけ。`run.executions.cancel` を含むので、待ちを諦めた `vg-ingest` と `vg-ops` の実行の取り消しもこれで行う。2.1-5）、`vgJobWatcher`（プロジェクト）、`datastore.user`（`runs` を読み、ロックと run に撮影ジョブの実行名を、run に取り込みの実行名と `ingestShards` を書くため）、`logging.logWriter` |
| `vg-scheduler` | Scheduler からの起動 | `workflows.invoker`（プロジェクト。`vg-run` を起動するため） |
| `vg-web` | 画面 | `datastore.user`、artifacts に `storage.objectViewer`、config の `sites/` の下に条件付きの `storage.objectViewer`・`storage.objectCreator` と `sites/active` だけの `storage.objectUser`（サイトの設定の世代を置いて切り替えるため。置いた世代は書き換えも消しもできない）、各枠の `vg-<枠>-prod-basic` にカスタムロール `vgWebSiteSecretWriter`（`secretmanager.secrets.get`・`secretmanager.secrets.update`・`secretmanager.versions.add`・`secretmanager.versions.list`・`secretmanager.versions.disable`。画面から本番の Basic 認証を入れるため。値は読めない。シークレットごとに付け、ほかのシークレットには付けない）、baselines に `storage.objectAdmin`、`workflows.invoker`（プロジェクト。`vg-run` を起動するため）、シークレット `mattermost-bot-token`（変数 `notify_webhook_url_version` を書いた環境では `notify-webhook-url` にも。迂回の記録を投稿するため。2.5。`mattermost_login` を書いた環境では `mattermost-login-client-secret` と `web-session-key` にも。画面のログインのため）だけに `secretmanager.secretAccessor`。撮影するサイトのログイン情報の値は読めず、Job には触れない（直接の権限では）。侵害されたときに届く範囲は下の「`vg-web` が侵害されたとき」 |
| `vg-tf-admin` | `terraform apply` と `scripts/deploy.sh` | `owner`（`scripts/deploy.sh` が `systemLocks/deploy` を書き、`--unlock` で消す権限を含む）。請求先アカウントの `roles/billing.costsManager`（予算の作成と更新のため。組織管理者が付ける。https://docs.cloud.google.com/billing/docs/how-to/budget-api-access-control ）。`iam.serviceAccountTokenCreator` を、運用チームのうち指名した 2 名（デプロイ担当）だけに付ける。誰がいつ借りたかは、IAM の Data Access の監査ログで `vg-audit` に 400 日残る（4 章「監査ログ」） |
| `vg-ci-build` | 複製の PR のサイト設定の確認（Cloud Build の CI を作ったときだけ。runbook 6 章） | CI のログのバケットに `storage.objectAdmin`（ログのオブジェクトを書き直すため）と `storage.legacyBucketReader`（ビルドの受け付けに要る）だけ。プロジェクトのロールは付けない（`logging.logWriter` があると監査ログの送り元を名乗れるため、ログは Cloud Logging ではなくバケットに書く）。Cloud Build API を有効にすると作られる旧来の SA の `cloudbuild.builds.builder` は外す |
| 運用チームのグループ | 日々の運用 | `run.viewer`、`workflows.invoker`（プロジェクト）、`workflows.viewer`、`datastore.viewer`、`storage.objectViewer`、`logging.viewer`、`vg-audit` バケットの `_AllLogs` ビューに限った `logging.viewAccessor`（ユーザー定義のバケットは `logging.viewer` では読めないため。https://docs.cloud.google.com/logging/docs/access-control 。ビューのポリシー全体を Terraform が決める）、`monitoring.editor`、`cloudscheduler.viewer`、`serviceusage.serviceUsageConsumer`（手元の ADC で `vg rediff` を動かすとき、このプロジェクトをクォータプロジェクトにするため）、`vgSecretEditor`、`iap.httpsResourceAccessor` |
| 利用者のグループ | 画面を使う（Mattermost でログインする環境では、Google に戻したときだけ） | `iap.httpsResourceAccessor` だけ |

- **Firestore に書けるのは、`vg-ops`、`vg-web`、`vg-launcher`（ロックと run の `jobExecutions`・`ingestExecution`・`ingestShards` だけを書く）です。** どれもブラウザを動かしません。撮影ジョブ（`vg-cap-<枠>`）と人のアカウントは書けません。人のアカウントには `datastore.viewer` だけを付けます。そのため、画面を通らずに承認やデプロイ記録を書き込む経路は、これらの SA の中のコードだけになります。手元の実行役（`capture/src/local-run.ts`）は、`vg-launcher` にあたる欄を書き、`vg-ops` のモードと取り込みも動かしますが、書く先はエミュレーターだけで、GCP では動きません。
- **Workflows を起動できるのは、`vg-scheduler`、`vg-web`、運用チームです。** `workflows.invoker` はプロジェクト単位で付けます。運用チームが Workflows を起動するのは、ロックの解放、新しいキーでの撮り直し、導入時の確認の撮影（6 章）のためです。
- **運用チームに基本ロール（編集者・オーナー）と `run.developer` を付けない理由**: どれも `run.jobs.runWithOverrides` を含むからです。これがあると、環境変数を差し込んで Secret の値を読めます。
- **GitHub Actions には GCP の権限を付けません。** GitHub の Free プランの private リポジトリでは environment とブランチ保護を使えません。CI に権限を渡すと、リポジトリに書ける人全員が Secret に届きます。そのため、WIF は作らず、CI はテストと静的検査だけを行います（§7）。
- **デプロイ担当**: `vg-tf-admin` を借りられる 2 名は、IAM を変えられ、撮影ジョブのイメージも差し替えられるので、Secret の値とデプロイ記録に届きます。デプロイ担当は、PR のレビューを経てマージされた main だけを、手元から `scripts/deploy.sh` でデプロイします（10 章）。
- **撮影ジョブの隔離**: 撮影ジョブは枠ごとのサービスアカウントで動き、触れられるのは自分の枠のシークレットと、capture バケットの自分の枠のフォルダだけです。1 つの枠を使うサイトは 1 つなので、ブラウザの脆弱性を突かれても、届くのはそのサイトの認証情報と、そのサイトの撮影出力までです。撮影出力は `vg-ops` が検証してから取り込むので、偽の出力で変えられるのはそのサイトの撮影結果までです（§7）。Firestore の権限はデータベース単位でしか付けられないので、撮影ジョブには付けません（https://docs.cloud.google.com/iam/docs/roles-permissions/firestore ）。
- **`vg-web` が侵害されたとき**: Firestore の IAM はデータベース単位でしか絞れず（https://docs.cloud.google.com/firestore/native/docs/security/iam ）、`vg-web` は承認・デプロイ記録・基準画像の CAS を書くので、`datastore.user` を外せません。baselines の `storage.objectAdmin` も、承認のトランザクションが失敗したときに作ったファイルを消すので要ります（3.2。狭める余地は #181）。そのため、今の設計では次の範囲まで届きます。
  - 直接の権限: Firestore の全ての文書の読み書き（3.1 の全コレクション。承認・確認不要・デプロイ記録の偽造、`runSummaries.needsDecision` を書き換えた本番デプロイの判定の偽造、実行の記録の書き換え、ロックの外し・掛けっぱなし）、baselines の書き換えと削除（soft delete 0 日・versioning なしなので戻せない）、artifacts の読み取り、config の `sites/` の読み取りと、世代の追加・`sites/active` の切り替え（サイトの停止と削除、撮る先や除外の変更。画面の監査の行は出ないので、跡は config バケットの監査ログ（DATA_WRITE）と残った世代で追う。ロールと本番以外の Basic 認証のパスワードは、設定を変えると `vg-pin` が一致せず使われない）、枠の本番の Basic 認証の値の入れ替え・無効化と送り先の書き換え（値は読めず、前の値は値の中の origin と違う送り先には使われない）、期限を付けた入れ物の削除（apply と入れ直しで戻る）、`mattermost-bot-token` の値（bot としての投稿・DM・履歴の読み取り）、webhook に送る環境では `notify-webhook-url` の値（通知チャンネルへの投稿）、`mattermost_login` を書いた環境では下の「Mattermost のログインで増える分」、`workflows.invoker` が含む `vg-run` の起動・全ての実行の取り消し・引数と結果の読み取り、監査ログへの偽の承認・デプロイ記録の行の追加（消すことはできない）
  - Mattermost のログインで増える分（`mattermost_login` を書いた環境だけ）: `web-session-key` の値（ログインの記録を残さずに、任意の利用者のセッションを作れる。`vg-web` を直した後も、鍵を替えるまで続く）、`mattermost-login-client-secret` の値、侵害されているあいだにログインした人の access token（本人の権限をほぼそのまま持つ。Mattermost のシステム管理者がログインすれば、その権限に届く）、DM の宛先（`mattermostLogins`）の書き換え、監査ログへの偽のログインの行の追加。復旧は、鍵と client secret の交換だけでは足りない（発行済みの token と、書き換えられた宛先が残る）。手順は runbook 4 章「`vg-web` が侵害された後に、ログインを立て直す」
  - Firestore を読む主体を経て届きうるもの: `vg-ops`・`vg-launcher` が読む値（実行名、ロック、基準画像の URL）を通して、撮影ジョブと取り込みの実行の取り消しと、撮影するページの差し替え。ログイン情報が送り先の外へ出ないことは §6 の送り先の縛りに頼る。`vg-run` が撮影ジョブに上書きするのは args と taskCount だけなので、環境変数は差し込めない。ほかに何に届くかは確かめていない（#180）
  - （`vg-web` の範囲の外）`vg-ingest` は `vg-ops` の SA を共有するので、`vg-ingest` が侵害されたときの到達範囲は `vg-ops` と同じになる（#177）
- **信頼境界の内側にいる主体**（§7「信頼境界」）: デプロイ担当の 2 名と、`vg-run` を起動できる主体（`vg-web`、`vg-scheduler`、運用チーム）と、upstream（公開のリポジトリ）にマージできる人です。`mattermost_login` を書いた環境では、Mattermost のサーバーとその管理者と、入れる人のチームに人を招ける人（招待リンクを持つ人を含む）も入ります。upstream にマージできる人のコードは、取り込みを経て複製の CI とデプロイで動くので、複製の側では取り込みの差分を push の前に読んで防ぎます（runbook「運用する組織の複製」）。`vg-web` はさらに上の「`vg-web` が侵害されたとき」の範囲まで届きます。撮影ジョブは、上の「撮影ジョブの隔離」の範囲まで届きます。

### 4.2 最初の構築

1. 組織管理者に、次のものを用意してもらいます。
   - プロジェクト作成の権限
   - 請求先アカウントの `roles/billing.costsManager` を `vg-tf-admin` に付けること（予算アラートを Terraform で作るため）。`vg-tf-admin` ができる段 A（runbook 2 章。最初の apply）の後、全体の apply（予算を作る）の前に付けてもらう
   - 組織ポリシーの確認（`gcp.resourceLocations`、`iam.allowedPolicyMemberDomains`、`run.allowedIngress`）
2. 運用チームが、手元の認証情報で `terraform apply` を実行します。
   - 最初は local backend で、プロジェクト、API、tfstate バケット、`vg-tf-admin` の SA を作ります。この最初の 1 回だけは、組織管理者から借りた権限で行います。以降は `vg-tf-admin` を impersonate します。
   - Job と service は、P1 で作るスタブイメージ（起動したらすぐ正常に終わる）で作ります。
   - Scheduler は `paused = true` で作ります。`vg-daily` は P3 で変数 `daily_paused`、`vg-check-daily` は P4 で変数 `check_daily_paused` を `false` にして停止を外します。
3. `terraform init -migrate-state` で、state を GCS に移します。
4. ログバケットはロックするので、`terraform destroy` では消えません。プロジェクトを消すまで残ります（runbook に書きます）。

## 5. マイルストーン

工数は、1 人で作業したときの人日です。依存は、そのフェーズを始める前に終わっている必要があるものです。

### P0 準備（1 人日、依存なし）

- **目的**: 作業を止める外部の待ちをなくす。
- **作業**
  - 運用する組織の private な複製の作成（§4.1。runbook の「運用する組織の複製」）。書き込み権限は運用チームに限る（Free プランの private リポジトリではブランチ保護を使えないため、PR のレビューは運用で守る）
  - デプロイ担当（2 名）の指名
  - 組織管理者への 4.2-1 の依頼（請求先アカウントの `roles/billing.costsManager` を `vg-tf-admin` に付けることを含む。付けるのは runbook 2 章の段 A で `vg-tf-admin` を作った後）
  - Mattermost の bot アカウントとチャンネルの用意（本運用用と、試験運用用の運用チーム専用チャンネル）。bot のロールは Member のままにし、System Admin と `post:all`・`post:channels` は付けない（Mattermost では bot の権限をこれ以上絞れず、届く範囲は一般の利用者と同じ。§5.7）
  - 8 章の質問を、開発者と顧客に送る
- **完了条件**
  - `gcloud projects describe <p>` が成功する
  - GCP 上から Mattermost に届く。そのプロジェクトの asia-northeast1 に使い捨ての Cloud Run Job（イメージ `curlimages/curl`）を作って実行し、bot トークンで `POST $MM/api/v4/posts` が成功して、試験運用用のチャンネルに投稿が出る。Mattermost はインターネットから HTTPS で届く前提で、その前提を GCP 側から確かめる。あわせて、同じ Job から bot トークンで `GET /api/v4/users/me` が bot の利用者 ID を返すこと、代表の利用者のメールで `GET /api/v4/users/email/{email}` が 200 か 403 のどちらを返すか（403 なら `config/mattermost-users.yaml` の対応表で引く方式にする）、代表の利用者の利用者 ID を直接指定して `POST /api/v4/channels/direct` の後の `POST /api/v4/posts` で DM が届くことを確かめる。代表の利用者には、bot と同じチームにいない人を 1 人含める（サーバーの `RestrictDirectMessage` の設定で、同じチームの人にしか DM を作れないことがあるため）。bot が `create_direct_channel` を持つ（Member の既定）ことも、DM のチャンネルを作れることで確かめる（2.3）。対応表を使う経路の確認は P6 の完了条件で行う。終わったら Job とトークンを渡した環境変数を消す

### P1 骨格と基盤（6 人日、依存 P0）

- **目的**: テストとデプロイの経路、データの置き場所を先に用意する。
- **作業**
  - `package.json`、`tsconfig.json`（import の規約は 1 章）
  - `packages/shared/src/config.ts`: zod スキーマ。弾くものは次のとおりです。
    - `.strict()` で、未知のキー
    - サイト id が `^[a-z0-9]+$` に合わないか、20 文字を超えるか、予約語の `all` である
    - ロール id が `^[a-z0-9]+$` に合わないか、20 文字を超えるか、予約語の `anon` である
    - `block.hosts` と `block.paths` が文字列の配列でない
    - ignore の `mode` が `mask` と `remove` のどちらでもない
    - `kind: app` で `sitemap` がある
    - シークレット名が `vg-<枠>-<環境>-` で始まらない（`{env}` を展開したうえで確かめる）
    - 1 シャードの枚数（`maxPages` × 画面幅 × ロール数）が 600 を超える
    - `kind: app` のサイトの `stg` 環境（リリース前チェックを使う環境。§4.1）に `versionUrl` が無い
    - `keepAllImages: true` なのに `dataClass` が `public` ではない
    - `fixedClock` が真偽値でない
    - `login.postUrl` が相対 URL でなく、origin が `baseUrl` と違う
    - `versionHeader` が `kind: app` の `stg` 以外にある
    - `allowPost` の条件が `graphql` と `form` のどちらでもない
    - `expectedErrors` の要素が `{ origin?, method?, path, status }`（`origin` は `baseUrl` の origin か `apiOrigins` のどれか。省略時は `baseUrl` の origin、`method` は HTTP メソッド、`status` は 400〜599）でない
    - `apiOrigins` の要素が、https の origin の文字列か `{ origin, versionHeader? }` でない（`versionHeader` は `kind: app` の `stg` だけ）

    `threshold` の既定値は `minRegionPx: 400`、`pixelThreshold: 0.1`、`shiftTolerancePx: 1`、`dilatePx: 8` です。撮影の上限のうち `threshold` に持つのは `maxHeightPx`（数値か `{ desktop, mobile, tablet }`。既定 desktop 27,000、mobile 60,000、tablet 48,000。正の整数。オブジェクトで一部の画面幅だけを書いたときは、残りに既定値を補う）だけで、画面幅 × `maxHeightPx` が `MAX_PIXELS` を超える値は弾きます。幅の倍率 `MAX_WIDTH_FACTOR`（4）と画素数の `MAX_PIXELS`（40,000,000）は `shared` の定数です（§4.1）。ingest は `maxHeightPx` を `config.json` から読みます。
  - `fixedClock`（既定 `true`）を受け付ける。`false` のサイトは、`shoot.ts` が時計を入れない（§4.1・§5.2-4）
  - `notify`（既定 `true`）を受け付ける。`false` のサイトは、`notify.ts` が毎日の見守り・各チェックの投稿から除く（撮影ジョブ自体の失敗と取り込みの失敗、迂回の記録、本人あての DM（2.3）は除かない。本人あての手段が無い通知先（webhook）では、本人あては送らない。§4.1、§5.7）
  - `config/sites/corphp.yaml`（公開の WP 1 サイト。運用する組織の複製で `git add -f` して追跡する）
  - `config/mattermost-users.yaml`（メール → Mattermost の利用者 ID の対応表。zod の strict スキーマで検証する。空でもよい。2.3。運用する組織の複製で `git add -f` して追跡する）
  - `mattermost-bot-token` のシークレットを、runbook の手順で手で作る。Terraform がこのシークレットに IAM を付けるので、`terraform apply` より前に作る
  - `infra/*.tf`（4 章のうち、監査ログ、監視、予算、IAP 以外）
  - `.github/workflows/ci.yml`（10 章。GCP の認証を持たない）、`scripts/deploy.sh`（10 章。`systemLocks/deploy` の取得・解放と `--unlock` を含む）、`packages/capture/Dockerfile`。外部の action は commit SHA で参照する
  - `infra/workflows/vg-run.yaml` のスタブ（スタブの Job を `skip_polling` で起動して実行名を書き、`executions.get` で待つだけ。P2 で本物に置き換える）
  - `packages/capture/Dockerfile.base` と `scripts/build-base.sh`（10.3）。最初のベースイメージを作り、そのダイジェストを `Dockerfile` の `FROM` に書く
  - スタブイメージ（起動して `ok` を出し、終了するだけ）。Job と service は、まずこれで作る
  - `packages/capture/Dockerfile` は `USER pwuser` にし、`browser.ts` は `chromium.launch({ chromiumSandbox: true })` で起動する（§4。https://playwright.dev/docs/docker ）
  - サイト別の撮影ジョブとサービスアカウント（`for_each`）と、シークレットの名前の条件付きの付与（4.1）
  - capture バケットと、枠ごとの managed folder と、その folder だけへの `vg-cap-<枠>` の付与（3.2、4.1）
- **完了条件**
  - `pnpm test && pnpm typecheck && pnpm check:config` が通る
  - PR で、`ci.yml` が `terraform fmt -check` と `validate` を通す
  - デプロイ担当が `scripts/deploy.sh` を実行すると、イメージが push され、設定の新しい世代が置かれ、`terraform apply` で Job と service のイメージと `VG_IMAGE_DIGEST` が新しいダイジェストに替わる。同じダイジェストを渡して `terraform plan` を実行しても差分が出ない。apply の後で `sites/active` が新しい世代に替わり、apply を途中で止めると前の世代のまま残る。デプロイ中に別の端末から `deploy.sh` を実行するとロックで止まる。失敗で終わったデプロイもロックを外す。ロックを残したまま端末を止めた場合は、`deploy.sh --unlock` で外せる
  - `vg-web` の `iap_enabled = true` を含む `terraform plan` が通る
  - Cloud Run Jobs（第 2 世代）上で、`pwuser` と `chromiumSandbox: true` で Chromium が起動して 1 ページを撮れる。起動しなければ、実行環境の設定や seccomp の指定などの代替を試し、それでも無理なら sandbox なしで動かすことを受容リスクとして §7 の信頼境界に書き足してから進める
  - `vg-cap-corphp` のサービスアカウントで、別のサイトの名前のシークレット（テスト用に作る `vg-other-stg-basic`）の値と annotation が読めない（PERMISSION_DENIED）
  - `vg-cap-corphp` のサービスアカウントで、次が全て PERMISSION_DENIED になる: capture バケットの別サイトのフォルダ（テスト用の `other/`）の読み書き、自サイトの `in/` への作成、自サイトの `out/` の既存オブジェクトの上書き、artifacts・baselines・config の読み書き、Firestore の読み書き
  - 終わっていない撮影ジョブの実行を `executions.list` で一覧したとき、各実行の引数（`runId`）が読める（読めなければ 2.2 の手順 2 の代替に切り替える）
  - `active` の run があると `scripts/deploy.sh` が止まり、`--force` を付けると一覧を表示して続ける（P1 では本物の `vg-run` がまだ無いので、テスト用に手で作った `state: active` の run 文書で確かめる）
  - デプロイ担当ではない運用チームのアカウントで `vg-tf-admin` の impersonate が拒否される
  - スタブの Job を `vg-run` から起動すると、`skip_polling` のコネクタの戻り値から実行名が取れ、ロックに書いた後、`vg-launcher`（`vgJobWatcher` 付き）の `executions.get` のポーリングで完了まで待てる（取れなければ 2.1-4 の `http.post` 方式に切り替える）。`vgExecCanceller` を `vg-cap-corphp` の Job 単位で `vg-ops` に付けて、その Job の実行を取り消せる（取り消せなければプロジェクト単位に切り替える）。取り消した Execution に `completionTime` が入るか、`conditions` がどの値になるかを記録し、2.1-4 の終わりの判定に使う。動作中のスタブの Workflows の実行を、ロックの生存判定と同じ組み立ての実行名で `executions.get` すると `ACTIVE` が返る（`NOT_FOUND` にならない）
  - capture と web のコンテナをそれぞれ起動すると、`@vg/shared` を import するエントリが動く（`docker run <image> node packages/capture/src/main.ts --self-check`）
  - `gcloud storage buckets describe gs://<p>-artifacts --format='value(soft_delete_policy.retentionDurationSeconds)'` が 0 を返す
  - 運用チームのアカウントで、次の 2 つが PERMISSION_DENIED になる
    - `gcloud secrets versions access latest --secret=mattermost-bot-token`
    - Firestore への書き込み（`gcloud firestore` ではなく、REST の `documents.patch`）

### P2 一通り動かす（1 サイト・本番・PC・毎日・テキスト通知）（17 人日、依存 P1）

- **目的**: 毎朝、Mattermost に結果が 1 行届く状態にする。
- **作業**
  - `capture/src/browser.ts`: §5.2-3 と §5.3 を全て入れる
    - BrowserContext 全体の route で、GET と HEAD 以外を中断する。通すのは、ログインの送信先（`login.postUrl`。省略時は `login.url`）と `allowPost` の条件に合う POST だけ。ログインの送信先への POST は、ログインの手順の間だけフラグで通し、ページの撮影中は止める。中断したものは記録する
    - `serviceWorkers: "block"`。`routeWebSocket` で WebSocket を全て拒否する
    - Web Worker（Dedicated・Shared）の中からの POST が `route` で止まるかを guard.test で確かめる。止まらなければ、`addInitScript` で `Worker` と `SharedWorker` の生成を止める（§5.3）
    - 解析タグ・広告のドメインとパスの一覧
    - User-Agent に `visual-guardian` を含める
    - 同時に開くのは 1 ページ（ログインの無いサイトはそのページを全ての画面幅で同時に）、ページ間に 1 秒の待ち（§5.3）
  - `capture/src/shoot.ts`（撮影ジョブ。入力は `config.json`、出力は capture バケットの自分の実行名のフォルダだけ。Firestore には触れない。2.1-4）
    - URL を集める（サイトマップを再帰的にたどる、include、exclude）。origin が `baseUrl` と違う URL を除外して `offOriginUrlCount` に数える。並べ方と `maxPages` の取り方は §5.2-1 のとおり（include、基準画像がある URL、残りの順）。省いた件数を `skippedUrlCount` に入れる
    - ページを開いた後の最終 URL の origin が `baseUrl` と違えば、撮らずに `unconfirmed`（`off_origin`）にする
    - BrowserContext を作ったら 1 回 `page.clock.install({ time: "2026-01-01T12:00:00+09:00" })` で時計を入れ、各ページを開く前に `page.clock.setSystemTime("2026-01-01T12:00:00+09:00")` で同じ日時に戻す（止めずに流す。§5.2-4）。`fixedClock: false` のサイトでは時計を入れない
    - 通信の一覧には §6 の項目だけを書く（3.2）。`route` のハンドラで判定した結果から組み立て、`request.postData()` や `request.headers()` は書き出さない
    - 最下部までスクロールして戻り、`document.fonts.ready` と画像の読み込み完了を待つ
    - `animations: "disabled"` で撮る。ignore の `mode: mask` は `mask`、`mode: remove` は screenshot の `style` に `<selector> { display: none !important }` を渡す
    - 安定化（§5.2-5）。撮る枚数は 1 ページ最大 `MAX_SHOTS`（= 4。`shared` の定数で、ingest と共通）。途中の画像はメモリで比べ、結果に使う 1 枚だけを出力する。安定しなければ、差分の領域の中心で `elementFromPoint` を呼び、ignore の候補にするセレクタを記録する
    - ページの失敗は 2 回まで再試行する
    - HTTP ステータス、コンソールエラー、読み込めなかったリソース、止めたリクエストの件数を記録する。結果に残す配列は一覧ごとに 50 件・64KB まで、`manifest.json` の全ページの合計を 7.5MB までにし（`capList` と予算。§5.2-6）、総件数（`total`）を付ける（3.1）。§5.4 の「注意あり」の原因を `healthIssues` にまとめる（止めたリクエストのうち解析タグ・広告の一覧と `block` に当たるものは除く）。`failedResources` には、自分で止めたリクエスト（`route.abort()` したもの）を入れない。`net::ERR_ABORTED` は、resourceType が image・media のもの（ページの JavaScript が読み込みを打ち切ったもの。いつ始まったものでも）、最後のページ遷移より前に始まったもの（開き直しで前の読み込みが中断されたもの。種類を問わない）、応答を受けた後のもの（本文も Content-Type も無い応答は 2xx でも応答の後にこうなる）を入れない。`healthIssues` にも同じ規則を当てる（§5.4）
    - task の残り時間の管理（2.1-4）。`captured` の保存（`release-before` と `update-before`）は、ingest で行う（2.1-5）
    - 撮る前に、ignore の `mode: remove` のスタイルを当てた状態で、`body` と `documentElement` の `scrollWidth`・`offsetWidth`・`clientWidth`（高さも同じ）の最大値を測り（Playwright の全画面の撮影と同じ式。§5.2-4）、画面幅ごとの高さの上限、幅の上限（画面幅の `MAX_WIDTH_FACTOR` 倍）、画素数の上限（`MAX_PIXELS`）から `clip` の大きさを決める。どれかを超えるなら、幅を先に幅の上限で切り、残った幅で画素数の上限に収まる高さまで切る。`clip` の大きさは `clipW = min(測った幅, MAX_WIDTH_FACTOR × 画面幅)`、`clipH = min(maxHeightPx, floor(MAX_PIXELS / clipW))` とし、超えなくてもこの `clip` を渡し、screenshot には常に `fullPage: true` と `clip` を合わせて渡して撮る（Playwright が `clip` を実際の大きさに詰めるので、測った後にページが伸びても上限を超えない。撮ってから判定すると撮影ジョブのメモリが尽きうるため）。撮った後に、同じ remove のスタイルを当て直してから同じ式で測り直し、撮った画像の幅か高さが `clipW`・`clipH` に達していて測り直した寸法がそれを超えていれば、切れたものとして扱う。超えたページは `too_tall`・`too_large` として記録し、両方に当たれば `too_large`、どの上限も超えていないのに切れていれば `too_large` にする
    - 長いページも全画面で撮る。設定の高さの上限を超えるページは上限で打ち切って `too_tall`、幅が画面幅の `MAX_WIDTH_FACTOR` 倍を超えるページと、画素数が `MAX_PIXELS` を超えるページは `too_large` にする（§5.2-4）。1 枚で撮れる高さの実測と、撮れなかったときの扱いは完了条件の 16,384px の確認に従う
    - `baseUrl` の origin と `apiOrigins` に書いた origin（`apiOrigins` は追加するもの）の fetch・XHR の 4xx/5xx と `requestfailed` を `healthIssues` に入れる（`page.on('response')` でステータスを見る。自分で止めたもの、`expectedErrors` に origin・method・path・status の組で当たるもの、`net::ERR_ABORTED` のうち、最後のページ遷移より前に始まったもの（開き直しで前の読み込みが中断されたもの）と、応答を受けた後のものは除く。記録するのは各ページを開いてから撮り終えるまでの区間。§5.4）
    - 集めた URL が 5,000 件を超えたら、撮らずに `sitemap_failed`（`too_many_urls`）で閉じる
  - `shared/src/diff.ts`（§5.4）
    - 大きさが違う 2 枚は、重なる範囲（小さいほうの幅 × 小さいほうの高さ）を両方から切り出して比べ、はみ出した右と下の帯をそのまま矩形の領域として足す（pixelmatch は大きさの違う 2 枚で例外を投げる。https://github.com/mapbox/pixelmatch/blob/main/index.js ）。切り出したら元の画像を手放す。帯の領域は `minRegionPx` に関わらず残し、`regions` の 50 件の上限の対象にしない。右下の角は右の帯に含める。高さか幅が 1px でも違えば「変化あり」（§5.4-6）。差分画像は「後」の画像に描き、領域は「後」の範囲に詰め、「前」にしかない帯は「後」の下端（右端）に接する 1px 以上の帯にする（§5.4-7）。撮影ジョブの安定化の比較と持ち越しの比較も同じ関数を使う
    - pixelmatch の版は `package.json` で固定する。位置ずれの許容で使う「色の差が閾値以下」は、pixelmatch が `colorDelta` を公開していないので、固定した版の `colorDelta` と同じ式（v8 は OKLab の HyAB 距離）を写して使い、閾値の意味を pixelmatch と揃える
    - 位置ずれの許容（両方向）: pixelmatch の差分マスクの画素ごとに、A のその画素と色の差が閾値以下の画素を B の ±`shiftTolerancePx` の範囲で探し、さらに B のその画素と色の差が閾値以下の画素を A の ±`shiftTolerancePx` の範囲で探す。両方で見つかった画素だけを差から外す。調べるのは差のある画素だけなので、計算量は差の量に比例する
    - 輪郭の鮮明さの違いの許容: 領域ごとに、画素を中心とする 7×7 の平均の色の差が閾値の 1/7 を超える画素を数え、半分以下ならその領域を捨てる（§5.4-4）。画素ごとに外さないのは、文字の差し替えの領域が割れて `minRegionPx` を下回るため
    - 領域の面積は、その連結成分に含まれる、元の差の画素の外接矩形で測る
  - `shared/src/manifest.ts`: 撮影の出力（`manifest.json`）の zod スキーマと上限（ページ数、画像の大きさ、可変の一覧の件数と大きさ）。撮影ジョブが書くときと、`vg-ops` が取り込むときの両方で使う
  - `capture/src/ingest.ts`: ingest モード（2.1-5。Job `vg-ingest`）。`CLOUD_RUN_TASK_INDEX` で `ingestShards` からシャードを 1 つ選び、記録した実行名のフォルダだけを読み、PNG の IHDR で寸法を確かめてから、`manifest.ts` で検証し、比較、`new`・`missing` と 50% の確認、持ち越しの判定、artifacts への写し（`contentType` を明示）、通知用の切り出し画像の作成、results の `create()` を行う
  - `shared/src/store.ts`: シャードごとのロックとフェンシング（実行 ID の一致と run が `active` であること）、共通の後始末（2.2）、冪等な run の作成（2.1-2）、`config.json` の作成、finalize（`attention` の集計を含む）
  - `capture/src/main.ts`: prepare、capture、ingest、finalize、check-daily、unlock、cleanup のモード
  - `systemLocks/deploy` の確認（prepare。ロックの取得・解放は P1 で作る。10.2）
  - `infra/workflows/vg-run.yaml`: 2.1 の手順（サイトごとの撮影ジョブを `parallel` で起動して待つ分岐、枝ごとの `except` での `cleanup --sites`、ingest の起動と待ち、`prereject` のシャードの扱い、撮るシャードが 0 件のときに capture を飛ばす分岐、`skip_polling` での起動と実行名の記録、`executions.get` のポーリング、ロックを取った後の拒否での後始末を含む）
  - `capture/src/notify.ts`: テキストの投稿だけ（§5.7 の各行と、撮影ジョブ自体の失敗）
  - `capture/test/`: 7 章のフィクスチャのテストと、書き込みを止めるテスト
  - `vg-daily` の Scheduler の停止を外す準備（デプロイ担当が Terraform の変数で行う。外すのは P3 の画面で最初の撮影の結果を基準画像にした後。`vg-check-daily` は P4 まで止めたまま）
- **完了条件**
  - 手動で起動（`gcloud workflows run vg-run --location=asia-northeast1 --data='{"kind":"daily","env":"prod"}'`）すると、次のようになる
    - 初回は全ページが `new` になる
    - `runs/daily-*-1` と `runSummaries/daily-*-1` ができる
    - GCS に 3.2 の形式で画像が置かれる
  - 同じキーでもう一度起動すると、何も起きない。運用チームのキー（`ops-...`）で起動すると、新しい run として撮り直す
  - capture の途中で 1 つの task の Job を落とすと、finalize が走り、そのシャードが「撮影ジョブの失敗」として集計・通知され、run は `notified` になり、ロックが解放される
  - Workflows の実行が動いているあいだに同じキーで起動すると、「実行中です」で終わり、動いている実行には何も起きない
  - サイトマップの URL を存在しないものに替えると、そのサイトは「確認できなかった」になり、`missing` は作られない。子サイトマップの 1 つだけが 5xx を返す場合も同じになる
  - 撮影ジョブが落ちたシャードのある実行で `event="shard_failed"` のログが出る（アラートのメールは P4 で確かめる）
  - 撮影ジョブが動いているあいだに Workflows の実行を取り消してから `unlock` を（`runId` 指定で）起動すると、撮影ジョブが取り消され、終わってから run が `failed` になり、ロックが解放される
  - ポーリングの上限を短くして例外に入れると、撮影ジョブが取り消され、終わってから集計され、run は `finalized`（失敗したシャードあり）になる
  - 撮影ジョブの起動を受け付けた直後に Workflows の実行を取り消しても、run とロックに実行名が残っていて、check-daily を手動で起動する（`gcloud workflows run vg-run --location=asia-northeast1 --data='{"kind":"check-daily","env":"prod"}'`）と、その撮影ジョブを取り消す
  - `config.json` の `imageDigest` と違う `VG_IMAGE_DIGEST` の task は、撮影せずに終わる
  - ロックに記録した実行名と違う撮影ジョブの実行の出力（テストで別の実行名のフォルダに置いたもの）を、ingest が取り込まない。記録した実行名のフォルダの出力は取り込む（Operation のメタデータの完全なリソース名と `CLOUD_RUN_EXECUTION` の短い名前を、正規化して比べられることの確認を兼ねる）
  - 上限を超える `manifest.json`（ページ数 601、配列 51 件など）を置くと、そのシャードは「撮影ジョブの失敗」になり、`shard_failed` が出る
  - 1 つのサイトの撮影ジョブを削除した状態で毎日の見守りを起動すると、そのサイトだけが「撮影ジョブの失敗」になり、他のサイトは撮られて run は `notified` になる（`parallel` の枝ごとの `try/except`）。その枝の `except` の取り消しで、他サイトの撮影ジョブは取り消されない
  - 2 サイトのうち 1 サイトの撮影を数分で終わらせ、もう 1 サイトの撮影を 40 分以上続けても、早く終えたサイトのロックは残り、そのサイトの結果も取り込まれる（ロックは期限を持たない。2.2）
  - ロックを持つ run の Workflows の実行を取り消してから同じシャードの別の run を起動すると、prepare が古い run を後始末（撮影ジョブの取り消しを含む）してからロックを取る。Workflows API への呼び出しを失敗させるか `UNAVAILABLE` を返させると、prepare はロックを取らずに `lock_check_failed` で拒否し（毎日の見守りではそのシャードを `lock_check_failed` にして `event="lock_check_failed"` を出す）、持ち主の run が `failed` なら Workflows API を呼ばずに取り、実行が `NOT_FOUND` で 90 日を過ぎていれば終わったとみなして取り、90 日以内なら `lock_check_failed` になる
  - 1 つのシャードの ingest の task をメモリの上限で落とす（テスト用に、IHDR の確認を外したビルドで巨大な画像を置く）と、そのシャードだけが `ingest_failed` になり、他のシャードの結果は作られる。最悪の場合のメモリ（画素数の上限 40MP の 2 枚・差分・膨張マスク。幅も高さも違う 40MP 近い組の切り出しも含む）が 2GiB に収まることを測って記録する。撮影ジョブも、Chromium を動かしたまま 40MP のページで安定化の 2 枚の比較を行い、撮影ジョブのメモリ（4GiB）に収まることを測って記録する。取り込みが 2GiB に収まらなければ画素数の上限を下げる。撮影ジョブが収まらないのは、動画やスライドショーの多いページでブラウザ自体が大きくなる場合もあるので、画素数の上限ではなく撮影ジョブのメモリで扱う。写真の多い 40MP 近いページの PNG の大きさも測り、1 枚 50MB の上限（2.1-5）で `too_large` になるページが出るなら上限を見直す
  - 高さ 27,000px の試験ページを撮り、画像の高さと、16,384px より下の中身が正しく写っていることを確かめる（headless Chromium の全画面の撮影で、高さ約 16,384px より下が繰り返しや空白になるという報告がある。公式の記載は無く二次情報のみ。崩れていれば、まず `maxHeightPx` の既定を崩れない高さまで下げる。分割して撮ってつなぎ合わせるのは、下げると対象のページの多くが `too_tall` になる場合だけで、そのときは P2 の工数を見直す）
  - 画面より短いページを撮ると、画像の高さがページの実寸になる（Playwright が `fullPage` の `clip` を実寸に詰める挙動は公式の記載が無くソースの挙動なので、基盤の更新での回帰もこれで検知する。https://github.com/microsoft/playwright/blob/main/packages/playwright-core/src/server/screenshotter.ts ）
  - `scripts/deploy.sh` がロックを持っているあいだに起動した実行は `deploying` で拒否される
  - Workflows の実行を取り消して `unlock` を起動しないまま置き、check-daily を手動で起動すると、run を `failed` にしてロックを解放する（Scheduler の `vg-check-daily` は P4 で動かす）
  - 別のサイトのロックを手で作っておくと、毎日の見守りはそのサイトだけを「確認できなかった（別のチェックが実行中）」にして、他のサイトを撮る
  - 運用チームのアカウントで `gcloud run jobs execute vg-cap-corphp --update-env-vars X=1` を実行すると、PERMISSION_DENIED になる
  - 対象サイトのアクセスログ（または WP の plugin のログ）に、UA が `visual-guardian` で GET と HEAD 以外のリクエストが無い

### P3 結果画面・IAP・承認・監査ログ（9 人日、依存 P2）

- **目的**: 画面で見て、承認できるようにする。
- **進め方**: P3a で画面と IAP の結合を確かめてから、P3b に進みます。P3a が終わった時点で、P3b の工数を見積もり直します。
  - P3a（4 人日）: IAP、JWT の検証、トップ・チェック結果・比較の画面、画像の中継
  - P3b（5 人日）: 承認、差し戻し、一括承認、新しいページと見つからなくなったページの承認、監査ログ（`auditPending` と出し直し）、CSRF の対策、画像付きの通知
- **作業**
  - `web/src/iap.ts`: `x-goog-iap-jwt-assertion` を `google-auth-library` で検証する（署名、issuer `https://cloud.google.com/iap`、audience `/projects/{num}/locations/{region}/services/vg-web`）
  - `web/src/app.ts`、`views.ts`: §5.8 の画面。用語は §5.8 に合わせる。1 回の実行のチェック結果の画面のパスは `/runs/<runId>` にする（集計の投稿のリンクが指す）。「注意あり」の結果には、原因（止めた通信、読み込めなかった画像など）を出す。比較の画面は、前後の結果への移動（チェック結果の画面の一覧と同じ順）・見た目の判断のボタン・画像の表示の切り替えを上の帯に、判断のコメントと注意ありなどの判断のフォームを画像の下に置く（§5.8）。`afterDeployment` がある実行には、そのサイトごとに「<サイト名>：リリース（SHA）の後の最初のチェック」と出す。`web/src` は `raw()` を使わない（リポジトリに lint が無いので、`web/test/views.test.ts` で `src` のソースを検査して禁止する）
  - 画像を中継するエンドポイント。パスの接頭辞を、artifacts と baselines に限る。`Content-Type` は GCS のメタデータを使わず拡張子で決めた固定の値（png は `image/png`、ndjson は `application/x-ndjson`。それ以外の拡張子は 404）を返し、`X-Content-Type-Options: nosniff` と `Content-Security-Policy: sandbox` を付ける。ndjson は `Content-Disposition: attachment` で返す。侵害された撮影ジョブが `text/html` の型で置いたファイルが、画面と同じ origin で HTML として動き、他サイトの承認を書けるのを防ぐため
  - サイト設定: `gs://<p>-config/sites/active` が指す世代を、使うたびに読む（写しを持つと、画面で変えた直後に、別のインスタンスが古い設定で答えるため）。画面の選択肢（サイト名、ロールのラベル、環境、`kind`）と、`vg-run` を起動する前の入力の検証（サイトと環境が設定にあるか、リリース前チェックの環境に `versionUrl` があるか）に使う
  - 承認・差し戻し・一括承認。1 件ずつ CAS を行い、古くなったものは件数を返す。一括承認は、画面が 100 件ごとにリクエストを分けて順に送り、進み具合を表示する（導入時の数百〜1,000 件の承認で、Cloud Run のリクエストのタイムアウトに当たらないため）
    - `new` を承認すると、`baselines` を作る。作る・版を上げる条件と、承認だけを記録する場合は 3.1「基準画像を更新する承認」による（`daily` で `retired` の基準画像の上なら、結果の `baselineVersion` を期待値にした CAS で版を上げる。「後」の `new` は版を持たず、基準画像の文書の `updatedAt` と「前」の `startedAt` で確かめる）
    - `missing` を承認すると、`daily` だけ `retired: true` にし、CAS で `version` を 1 つ上げて `approvals.baselineVersionTo` を書く（3.1「基準画像を更新する承認」。`update-after` の `missing` は外さず、`release-after` と STG の `update-after` は基準画像に触れない）
    - 見た目の承認・差し戻しは、対象の結果のサイトの `imagesExpireAt.<siteId>` 以後なら拒否し、「画像の保存期間が過ぎています。撮り直してください」を出す（3.1「画像の期限」）
    - 1 件ずつのトランザクションで行い、Firestore の batch は使わない（1 件ごとに基準画像の CAS とファイルの作成があり、1 件の古さで残りを巻き込まないため）。1 回の呼び出しは 100 件まで
  - 承認・差し戻しは 3.1「承認と監査ログ」の手順で書く。トランザクションの後に `{"severity":"NOTICE","event":"approval","auditId":...}` を stdout に出し、`auditPending` を外す。check-daily の出し直し（2.4）もここで作る
  - 状態を変える POST は、`Origin` ヘッダーが画面自身の origin と一致しなければ 403 を返す。本番の入口は、自分の origin を `https://` と `Host` ヘッダーから組み立てる（`run.app` の URL が 2 系統あるため。§5.8）
  - Terraform: IAP、監査ログのバケットと sink、IAM の Data Access の監査ログ（`iam.googleapis.com` の `DATA_READ`。借用の記録も監査ログの sink で同じバケットに送る）
  - `notify.ts`: 新しい変化の画像を最大 3 枚添付する（`POST /api/v4/files` → `POST /api/v4/posts`）。添付する画像は、ingest が作った画像（いちばん大きい違いの領域から始め、余白を含めて 1 辺 2,560px に収まるあいだほかの領域も囲んだ矩形（帯でない領域があれば帯を除く。右の帯は画像の高さ全体を覆いうるため）に 100px の余白を付け、「前」と「後」の大きいほうの端で止めた範囲を、「前」「後」「違い（赤枠）」から切り出し、それぞれ長辺 1,280px 以下に縮小して 1 枚に並べたもの。縮小は最近傍の間引き。`capture/src/notify-image.ts`。2.1-5）を使う。全画面は結果画面で見せる（§5.7）。`/files` が失敗したら、画像なしのテキストだけで投稿する。それも失敗したら `notify_post_failed` を出す。結果画面へのリンクを付ける。持ち越した確認待ちは 1 行にまとめる
  - `web/test/e2e.test.ts`: Firestore emulator に固定のデータを入れ、web をローカルで起動して、Playwright で操作する。IAP の JWT は、テスト用の鍵で署名したものを使う（検証に使う公開鍵を環境変数で差し替える）。確かめることは次のとおり
    - 承認すると、基準の版が上がる
    - 2 つのタブから同じ結果を承認すると、片方が「古くなりました」になる
    - 一括承認ができる
    - `new` と `missing` を承認できる
    - JWT が無いと 401 になる
    - `Origin` が違う POST は 403 になる
    - 監査ログを出す前に止めた承認が、check-daily で出し直される
    - artifacts に `contentType: text/html` で置いた `.png` と `.ndjson` を中継しても、`image/png`・`application/x-ndjson`（attachment）で、`X-Content-Type-Options: nosniff` と `Content-Security-Policy: sandbox` 付きで返る。それ以外の拡張子は 404 になる
    - コンソールメッセージに `<img src=x onerror=alert(1)>` と `javascript:alert(1)` を含む結果を表示しても、スクリプトが動かず、文字列として出る。`javascript:` の URL はリンクにならない。画面の応答に `Content-Security-Policy`（`script-src 'self'`）が付く
- **完了条件**
  - `web/test/e2e.test.ts` が GitHub Actions で通る
  - 組織外のアカウントや、ログインしていないブラウザで run.app の URL を開くと、拒否されるか Google のログインに飛ぶ。`users_group` にも運用チームのグループにもいない組織のアカウントは拒否される
  - 既に動いている環境では、P3 のデプロイの前に、利用者のグループと運用チームのグループが招待でしか入れず、メンバーを変えられるのが運用チームか組織管理者だけで、メンバーのグループも同じ設定であることを、組織管理者に確かめてもらう。招待だけになっていなかったなら、今のメンバーを運用チームが把握している顔ぶれと突き合わせる
  - IAP を有効にした後、実際のヘッダの JWT をデコードすると、audience が設定と一致する
  - `gcloud logging read 'jsonPayload.event="approval"' --project=<p> --bucket=vg-audit --location=asia-northeast1 --view=_AllLogs --freshness=30d` に、承認の記録が出る
  - `gcloud logging buckets describe vg-audit --location=asia-northeast1 --project=<p> --format='value(locked,retentionDays)'` が、次の apply の後に `True 400` を返す（最初の apply の後に `True` でなければ、作成の要求でロックが効かなかったので、次の apply の更新でロックされることを見る）
  - `vg-tf-admin` を借りた `gcloud` の操作の後、`vg-audit` に借りた人のメールが付いた `GenerateAccessToken` の記録が出る
  - runbook 段 D の Policy Analyzer の結果が期待の一覧と一致し、デプロイ担当・バケット・Job への付与が結果に出る（シークレット単体への付与は結果に出ないことがあるので、「Policy Analyzer で見えないもの」の `get-iam-policy` で見る）。段 D の「Policy Analyzer で見えないもの」の確認を、P3 のデプロイの後に 1 回流す（既に動いている環境では段 D が済んでいるため。runbook 4 章「P3（IAP と監査ログ）を動いている環境に入れる」）。managed folder の一覧に入れ子の `<サイト>/in/` と `<サイト>/out/` が出る（段 D のこの確認が上のフォルダだけを見ていないこと）
  - スマホの実機で、比較画面を操作できる
  - runbook「最初の撮影の結果を基準画像にする」の run の `new` を画面で一括承認し、`vg-daily` を動かすと、翌朝の Scheduler からの実行で「異常なし」が届く

### P4 WP の全サイトへの展開と、試験運用の開始（3 人日、依存 P3）

- **目的**: 誤報を集め始める。
- **作業**
  - `config/sites/*.yaml`: WP の全サイトを、運用する組織の複製で追加する（runbook の「サイトを追加する・削除する」）。本番は PC とスマホで撮り、サイトによってはタブレットも撮る。シークレットを使うサイトは、先にシークレットを手で作る
  - スマホの条件: 390px、`isMobile`、`hasTouch`、deviceScaleFactor 1
  - Terraform: 監視、予算、Secret Manager の Data Access 監査ログ（4 章）、運用チームの `serviceusage.serviceUsageConsumer`（4.1。`vg rediff` のため）。Scheduler `vg-check-daily` は P1 で停止したまま作ってあり、`infra/main.tf` で `paused` を `true` に固定しているので、この固定を変数 `check_daily_paused`（既定 `true`）にし、`false` にして停止を外す（`gcloud scheduler jobs resume` で外すと、次のデプロイで止まり直すため。`vg-daily` は P3 で最初の撮影の結果を基準画像にした後に `daily_paused` で外してある）。動いている環境への入れ方は runbook の「P4（監視と予算）を動いている環境に入れる」
  - `vg rediff`（9 章）
  - `docs/runbook.md`: アラートの表（4 章「監視」の全てのアラートと予算。意味と最初に見るもの）、P4（監視と予算）を動いている環境に入れる手順、毎日の見守りと完了確認を動かす・止める手順、Scheduler を止めて試し再開する手順、通知の先を替える手順、運用する組織の複製、シークレットの作り方（`vg-origin` を付ける）、サイトの追加（spec 7 章）、STG の通信確認（6 章）、パスワードの更新、基盤の更新、ロックの解放、試験運用の記録の付け方、ページが正当に半分以上減ったときの縮小の受け入れ（9 章の `acceptShrink` の撮り直し → 「見つからなくなったページ」を一括承認）、URL が 5,000 件を超えて `too_many_urls` になったサイトは `exclude` で絞ること、ignore や閾値を変える設定を同期したときの撮り直し（基準画像は旧設定で撮ったものなので、`deploy.sh --config-only` の後に `ops-` キーで毎日の見守りを撮り直し、出た変化を一括承認する）
  - 通知先を、変数 `mattermost_channel_id` で、運用チーム専用のチャンネルにする
  - public のサイトを `keepAllImages: true` にする（試験運用のあいだだけ）
- **完了条件**
  - 存在しないホスト名を設定したテスト用サイトで手動実行すると、そのシャードの失敗が Mattermost に届く
  - `vg-daily` を一時停止した日は、5:00 過ぎに `daily_overdue` のメールと Mattermost の投稿が届く。一時停止と再開は、デプロイ担当が `vg-tf-admin` を借りて行う（運用チームは Scheduler を参照しかできない）
  - `vg-check-daily` を一時停止すると（同じくデプロイ担当が行う）、13 時間を過ぎたところで `check_daily_alive` の途絶のメールが届く。止めていない間は、このメールが届かない（5:00 と 17:00 の 2 回で生存のログが途切れない）
  - 試験の後、一時停止した Scheduler を同じ担当が手で再開し、`gcloud scheduler jobs describe` で `ENABLED` に戻ったことを確かめる。Terraform の状態とずれたまま次の `deploy.sh` を実行しないため、この手順を runbook の「Scheduler を止めて試し、再開する」に書く
  - `gcloud billing budgets list --billing-account=<id>` に、$50 相当の予算が出る
  - シークレットの値の読み取りの後、`vg-audit` に `AccessSecretVersion` の行が出て、行に値（`payload`）が入っていない。Cloud Run の起動時の解決で行が出なければ、デプロイ担当が使い捨てのシークレットを作って読み、確かめた後に消す（本番のシークレットは読まない）
  - 撮影ジョブが落ちたシャードのある実行で `shard_failed` のメールが届く。`busy` と `sitemap_failed` のシャードだけの実行では届かない
  - スマホ幅で高さ 60,000px、タブレット幅で高さ 48,000px の試験ページを撮り、最下部まで正しく写っている（16,384px より下が繰り返しや空白になっていない）。崩れていれば、その画面幅の `maxHeightPx` の既定を崩れない高さまで下げる

### 試験運用（暦日で 2 週間。運用チームは営業日 10 日 × 1 日 0.25 人日 ≒ 3 人日（初日の立ち上げを含めて丸める）。P4 の完了後に始め、P5・P6 と並行する）

§7 の試験運用です。利用者のチャンネルには通知しません。

- **設定変更の波**: ignore や閾値を変えた設定を同期すると、基準画像が旧設定で撮ったものなので、翌朝に該当ページが一斉に「変化あり」になる。runbook の手順（`ops-` で撮り直して一括承認）で片付け、試験運用の誤報の件数にはこの波を数えない。
- **毎朝やること**: 「変化あり」「新しいページ」「見つからなくなったページ」「確認できなかった」を全部見て、運用する組織の複製の `config/trial-log.md` に 1 行ずつ記録します（日付、サイト、ページ、本物か誤報か、原因、対処。runbook の「試験運用の記録」）。

  | 原因 | 対処 |
  |---|---|
  | 毎回変わる部分（サーバーが埋め込む日付を含む） | `ignore` にセレクタを足す（候補は画面に出る） |
  | 高さが変わる要素（新着一覧など）の下が全部ずれる | その要素を `ignore` に `mode: remove` で足す（`mask` では高さが残るので消えない） |
  | 描画の細かいずれ | `pixelThreshold`、`shiftTolerancePx`、`dilatePx` を調整する |
  | 小さすぎる変化 | `minRegionPx` を調整する |
  | 遅延読み込みが間に合わない | 待ち方を直す（コードを修正する） |
  | 読み取りに POST を使う画面が壊れる | 6 章の確認をしたうえで、`allowPost` に足す |
  | WAF に止められた | 8 章の顧客への質問に回す |
  | ページが長すぎる（`too_tall`・`too_large`） | スマホは `threshold.maxHeightPx` を上げる（画面幅 × 高さが `MAX_PIXELS` までで、スキーマが止める）。PC とタブレットは既定でほぼ画素数の上限に達しているので、`exclude` や `ignore` の `mode: remove` で外す |

- **閾値の調整**: `pnpm vg rediff --project <p> --run <id> --site <siteId> --min-region-px 600 --shift-tolerance 2` のように、保存済みの画像を撮り直さずに比べ直します。`keepAllImages` で「異常なし」の画像も残っているので、閾値を厳しくした場合も試せます。誤報と見逃しの件数を比べて値を決め、運用する組織の複製への YAML の PR で反映します。
- **終了条件**
  - 直近 7 日間の誤報が、全サイト合わせて 2 件以下
  - 表示が安定しないページが、全体の 2% 未満
  - 本物の変化の見逃しが 0 件。Web 担当者の更新履歴と突き合わせ、`keepAllImages` で残した「異常なし」の画像を見て確かめる
- **計測**: `shards.pageSeconds` から 1 枚あたりの秒数を集計し、§8 の費用表を更新します。あわせて、所要時間が次の 2 つの基準に収まることを確かめます（§7）。収まらないサイトは、設定のスキーマの 1 シャードあたりの枚数の上限を下げます。
  - 毎日の見守り全体（3:00 開始）が 4:45 までに終わる。5:00 の check-daily の 15 分前で、誤った `daily_overdue` を出さないため
  - リリース前チェック用に、1 シャードの上限の 600 枚に換算して、run の `startedAt` から `completedAt` までが 120 分以内。開発者が画面で待てる時間の目安
- **終わったら**: 運用する組織の複製で、`keepAllImages` を `false` に戻す PR を出します。

### P5 ログイン撮影と、業務システムの追加（7 人日、依存 P3a。業務システムの試験運用の確認 2 人日を含む）

- **作業**
  - `capture/src/secrets.ts`: シークレットの値を読む前に、annotation `vg-pin` と `vg-origin` を読む。`vg-pin` が、受け取った設定から作った使い道のハッシュと一致しなければ、値を読まずに、そのロールを `pin_mismatch` にする（本番の Basic 認証を除く。spec 6 章）。`vg-origin` が、その環境の `baseUrl`、ログイン URL、ログインの送信先（`login.postUrl`）の origin の全てに一致しなければ、値を読まずに、そのロールを `login_failed` にする
  - `shoot.ts`: ロールごとのログイン
    - ログインの送信先は `login.postUrl`（省略時は `login.url`）。5.3 の例外として通す POST もこの URL だけにし、`route` のハンドラで実際のリクエストの origin が `baseUrl` と同じことを確かめてから通す
    - 成功の判定は、`login.success` の要素が DOM にあること（`state: "attached"`）。`login.success` が画面幅ごとの指定なら、その画面幅のセレクタを使う
    - 最初のログインが失敗したら、そのロールは全ての画面幅で再試行せず `login_failed` にする（アカウントのロック対策）
    - セッションはメモリ上だけで持ち、ログイン画面は撮らない
    - 各ページを開いた後、最終 URL の origin とパスが `login.url` と一致する（クエリは無視）か、`login.success` の要素が DOM に無ければ、ログインが切れたとみなす。1 回だけログインし直して撮り直す。再ログインが成功したのにそのページに要素が無ければ、そのページだけを `logged_out` にして残りを続ける。`logged_out` が 3 件続いたら、そのロールの残りのページを `login_failed` にして打ち切る。再ログインが失敗したら、そのロールの残りのページを `login_failed` にする（§5.2-2）
  - Basic 認証は、`httpCredentials: { username, password, origin }` で渡す
  - `browser.ts`: `allowPost` の本文の条件（§5.3）。GraphQL は `graphql` パッケージの `parse` で `query` を解析し、`mutation` と `subscription` の操作が 1 つでもあれば止める。`operationName` が無い、または許可リストに無ければ止める。フォームは指定したフィールドがちょうど 1 回だけ現れることを確かめてから、値を許可リストと比べる（2 回以上なら止める）。本文を解析できなければ止める
  - ログに入力値、Cookie、Authorization を出さないため、構造化ログの出力関数で該当するキーを伏せる
  - 業務システムの YAML を、運用する組織の複製で `environments` に `stg` だけ書いて追加し、6 章の STG の通信確認を行う。確認が終わったら、本番を足す PR を出す
  - 本番を足した日から 2 週間、業務システムの試験運用を行う（§7）。通知先は運用チーム専用のチャンネルのままにする。`dataClass: confidential` なので `keepAllImages` は使えない。見逃しは、開発者のリリース履歴と、「変化あり」の画像と結果の記録を突き合わせて確かめ、runbook の「試験運用の記録」のとおり記録する
- **完了条件**
  - フィクスチャのログインのテストと、`vg-pin` か `vg-origin` が一致しないときに値を読まないテストが通る
  - `login.postUrl` に別の origin を書いた設定はスキーマで弾かれる。スキーマを通った後で別の origin へ送信しようとしても、撮影ジョブが止める
  - `logged_out` が 3 件続くと、そのロールの残りが `login_failed` になる
  - セッション切れのテストが通る: 撮影の途中で `/login?return_to=…` へリダイレクトする、URL を変えずにログインフォームを出す（SPA）、のどちらでも再ログインして撮り直し、再ログインも失敗すれば `login_failed` になる。ログイン画面の画像が結果に残らない
  - 同じ `/graphql` に対する、許可した query は通り、mutation と許可していない operation は止まるテストが通る
  - GCP の上で、撮影ジョブのブラウザが開いた公開のページから、`169.254.169.254` に解決するホスト名を iframe とポップアップで開こうとし、iframe の文書と、元のページと、開いた側の文書からのポップアップの `fetch` の呼び出し（`popup.fetch`）のどれで `Metadata-Flavor: Google` 付きで送っても、メタデータサーバーのトークンを読めない（§5.3）。固定の IP から出す環境（4 章）では、そのサイトの撮影ジョブでも確かめる
  - STG の通信確認のチェックリストに、開発者と運用チームの承認が PR 上で付いている
  - 本番で最初に撮影したとき、止めたリクエストが想定どおり（ログインと `allowPost` 以外の書き込みが 0 件）である
  - 業務システムの試験運用（2 週間）の終了条件を満たす。条件は WP の試験運用と同じで、見逃しの確認だけを上の方法で行う

### P6 リリース前チェック・更新前後チェック・本番デプロイの判定（10 人日、依存 P3、P5）

- **作業**
  - `shared/src/release.ts`
    - 2.3 の組み合わせの条件
    - `releaseStatus(siteId, sha, docs, now)`: §5.6 の判定（2.5）。純粋関数にし、現在時刻は `now` で受け取り、`runs`、`runSummaries`（`needsDecision` を含む）、`approvals`、`deployments`、`deploymentGuards` を引数で受け取る（`results` は受け取らない）。手順は次のとおり
      1. 最新のデプロイ記録（`deploymentGuards/{siteId}.latestDeploymentId` が指す記録）を取る。記録が無ければ「本番デプロイの記録がありません」。その `recordedAt` を区切りの時刻にする
      2. そのサイトの `release-after` のうち、`runs.completedAt` が区切りより後で集計が終わったもの（`finalized`・`notified`）と、`failed` で `startedAt` が区切りより後のものと、全ての `active` のものを集める。`failed` は `completedAt` を持つが、集計が終わっていないので `startedAt` で比べる。`active` は `startedAt` を問わない（判定の読み取りから記録までのあいだに始まった「後」が、どの判定からも漏れないため）。`rejected` は撮影をしていないので集めない（§5.6-2）
      3. 対象の SHA の `release-after` で、集計が終わり、`failedShards` が空で、比べたページ（`perSite.unchanged` か、`scope: visual` の最新の判断が `approve` の結果）が 1 件以上あり、`scope: run` の確認不要を使わずに手順 4 の完了を満たすものが 1 つ以上あるかを確かめる。区切りより前に完了したものでもよい。無ければ未完了（`scope: run` の確認不要が無ければ完了の条件を満たさなかったものは、確認不要の理由を問わず数えない。§5.6-3）
      4. 集めた全てについて、§5.6-4 の「完了」を確かめる。対象は `runSummaries.needsDecision` に載った結果だけで、visual の ID は `scope: visual`、health の ID は `scope: health`、unconfirmed の ID は `scope: unconfirmed` の、それぞれ最新の判断を見る（`scope: run` の確認不要があれば完了）。見た目の判断（visual。`resultState` が「残っている」結果）があって現在が `runSummaries.imagesExpireAt.<siteId>` 以後の「後」は、未完了の理由を「画像の保存期間が過ぎています。撮り直してください」にする（撮り直すか `scope: run` の確認不要で解消。§5.6-4）。`results` は読まない
      5. 未完了の一覧と、手順 1 の記録の ID を返す
  - 撮影ジョブの最初の `versionUrl` の確認と、「後」の版の待ち合わせ、`prereject` のシャードによる拒否（2.1-4、2.3）。`versionHeader` による各ページの確認。`beforeRunId` の検証
  - `update-after` の承認で基準画像を更新する処理（3.1「基準画像を更新する承認」。`beforeMatchesBaseline` の条件を含む）
  - 組の条件の確認（2.3）、`update-after`・`release-after` の「同じ『前』で撮り直す」（同じ `beforeRunId` で「後」を起動し直すボタンの出し分け。2.3）、拒否の投稿と DM の宛先の解決（`users/me`・`users/email`・対応表・通知チャンネルへの代替。2.3）
  - 画面
    - 更新前後チェック（「前を撮る」「後を撮って比べる」「同じ『前』で撮り直す」。「前」が組にできるかの表示）
    - リリース前チェック（「デプロイ前を撮る」、撮影の完了時の「組にできるか・有効期限・STG の版」の表示、「デプロイ後を撮って比べる」で「前」を選びリリース ID を入力、「同じ『前』で撮り直す」、リリースごとの承認の進み具合、§5.6 の判定と未完了の一覧）
    - 「本番に出した」（2.5 の記録。判定が未完了なら迂回の理由を必須にし、Mattermost に投稿する。記録が 0 件のサイトでは導入時の記録）
    - 「確認不要」（`waive`）の理由の入力欄（`scope: health`・`unconfirmed`・`run`。差し戻した変化が後のリリースで直ったときは、古い「後」に `scope: run` で「C で修正済み」のように理由を書いて付ける）
  - 業務システムの、現在の本番の commit SHA を「導入時の記録」として 1 回記録する（6 章の手順 8）
- **完了条件**
  - `release.test.ts` の判定の表（7 章）が通る
  - 画面から「デプロイ前を撮る」→ STG にデプロイ →「デプロイ後を撮って比べる」を行うと、結果画面に比較が出る
  - 「後」が失敗したとき、同じ「前」を選んで「デプロイ後を撮って比べる」を押し直すと、新しい「後」が最初の「前」と組になる
  - 「前」が `failed` で終わると、その「前」は選べない（選んでも `no_valid_before` で拒否される）
  - 「前」を撮ったときの STG の版と同じ SHA を「後」で入力すると、`no_valid_before`（`same_version`）で拒否される
  - 「後」で SHA を誤って入力して `version_mismatch` で拒否されても、同じ「前」を選んで正しい SHA で押し直すと組になる。拒否の投稿と画面に STG が返した版が出る
  - 「前」の撮影が終わると、組にできるか（`deployed_since_before` に当たるときの案内を含む）・確認できなかったページの件数・有効期限・STG の版が、画面と本人あての DM に出る
  - 撮影に失敗したシャードか確認できなかったページのある `release-after` を、「同じ『前』で撮り直す」で同じ「前」と組にした新しい「後」として撮れる。古い「後」は判定の対象に残り、`scope: run` の確認不要を付けると完了になる
  - 同じ「前」を 2 つの「後」で使える（2 回目の「後」も組になる）。本番の `update-after` を同じ「前」で 2 回撮って両方を承認すると、2 回目の承認では基準画像が更新されず、§5.5 の文が出る
  - 「本番に出した」を記録すると、それで使えなくなった期限内の `release-before` を撮った人に DM が届く
  - users/email を 403 にした模擬（notify.test の偽の Mattermost）で、`config/mattermost-users.yaml` の対応表の経路で DM が届く。対応表にも無いときと DM の作成が失敗したときは、通知チャンネルに宛先のメール付きで投稿され、`dm_unresolved` のログが出る（アラートが届くことは、P4 で作った監視を使って実環境で確かめる）
  - 「前」の撮影中に STG へ別の版をデプロイすると、そのシャードが `version_changed` になり、その「前」は「後」の候補に出ない
  - `kind: app` の `stg` に `versionUrl` が無い設定は、スキーマで弾かれる（`rejectReason: no_version_url` は多重の防御として残す）
  - 「後」が `version_mismatch` で拒否されても、判定の未完了の一覧には出ない
  - 未完了のチェックがあると、判定に未完了の一覧が出る。全て完了すると「リリースして大丈夫です」が出る
  - 「本番に出した」を押すと `deployments` に記録され、次の判定の区切りが進む。二度押ししても記録は 1 件
  - 記録の後、画面と本人あての投稿に「次のリリース前チェックは『デプロイ前を撮る』から」と出る。撮影の開始が記録より前で、記録の版が「前」の版と違う「前」は既定の候補から外れる
  - 2 つのタブで同じ判定を見てから両方で「本番に出した」を押すと、後のほうは「別の人が先に記録しました」で拒否される
  - フォームを書き換えて、判定していない SHA や理由の無い迂回を送ると、記録されない
  - 記録の時刻はサーバーの時刻になり、フォームから時刻を送っても使われない
  - 判定が未完了のまま「本番に出した」を押すと、理由の入力を求められ、記録後に Mattermost に投稿される
  - デプロイ記録がある状態では、導入時の記録が拒否される
  - 記録より後に集計が終わった `release-after` が、次の判定の対象に入る（`release.test.ts` でも確かめる）
  - 同じ SHA を 2 回本番デプロイして記録すると、`deployments` に 2 件の記録ができる
  - STG で C と D をチェックし、本番に C を出して記録した後、D の判定が「リリースして大丈夫です」になる
  - 記録が確定した後に同じ画面から二度押しすると、判定をせずに成功が返る（理由の入力は求められない）
  - 本番で「更新前を撮る」→「更新後を撮って比べる」→ 一括承認をすると、翌朝の見守りでそのページが「異常なし」になる
  - `versionHeader` を設定した STG で、別の版のヘッダーを返す応答のページが `version_changed` になる
  - 迂回の投稿に失敗すると、check-daily が送り直す
  - confidential のサイトで、判断を残したまま 29 日（保存期間 30 日から 1 日引いた期限）を過ぎた「後」は、承認できず、判定に「画像の保存期間が過ぎています」が出る。29 日を過ぎる直前には承認できる。差し戻しのまま期限を過ぎた「後」にも、実行ごとの確認不要を付けると完了になる。public と confidential が混ざる毎日の見守りでは、それぞれのサイトの期限で拒否される
  - 別のチェックが STG で実行中のときに「デプロイ後を撮って比べる」を押すと `running` で拒否され、その「前」はそのままもう一度「後」と組にできる
  - 更新前後チェックの「後」がシャードの失敗か確認できなかったページを含んで集計されたとき、「同じ『前』で撮り直す」で同じ「前」と組にした新しい「後」を撮れる
  - 撮影の前に拒否で終わったリリース前チェックは、押した本人あてに Mattermost に投稿される
  - P の「前」で A の「後」を撮った後、A を本番に出して「本番に出した」を記録すると、同じ P を選んだ「後」は `no_valid_before`（`deployed_since_before`）で拒否される。記録の前なら、同じ P を A2（直した版）の「後」に使える。「前」の版と同じ版を本番に出した記録の後なら、組になる。撮影中に別の版が本番に出たら、組にならない
  - 「前」の撮影中ではなく「後」の撮影中に別の版が STG に入って `version_changed` になった「後」には、STG が今返している版と「自分の版を STG に入れ直してから同じ『前』で同じ SHA を入れて押す」の案内が出る。案内どおりに入れ直して押すと組になる
  - 更新前後チェックで、既に別の「後」に使った「前」を選ぶと、「後を撮って比べる」の画面に警告が出る

### P7 本番運用の開始（2 人日。依存: 試験運用の終了条件を満たし、P5・P6 が終わっている）

- サイトの追加・変更・削除は画面で行います（runbook「サイトを追加する・削除する」）。下の `delete-site.sh` の記述は、サイトごとの撮影ジョブと YAML を前提にしているので、作るときに、枠の単位（ロールと STG のシークレットはデプロイ担当が消し、残っていないことをデプロイが確かめる。capture のフォルダの中身は保存期間で消える）に合わせて改めます
- **作業**
  - `mattermost_channel_id` を、本運用のチャンネルに切り替える
  - `docs/runbook.md` を仕上げる（月 1 回の基盤更新、パスワードの 90 日ごとの更新、ロックの解放、「前」を撮れなかったときの戻し方、「本番に出した」は本番に出したらすぐ押すこと（押し忘れのあいだは、本番に出す前に撮った「前」が次のリリースにも使えてしまい、見逃しの方向にも倒れる。気づいたらその時点で押す）、サイトを取り違えて「本番に出した」を記録したとき（記録は消せない。正しいサイトで記録し直し、取り違えた側にも今の本番の SHA を記録し直し、その側の開発者に DM が誤りだったことを伝える。取り違えた側の区切りより前の「後」の未完了は、「リリースごとの承認の進み具合」の画面で目で確かめる）、サイト id は使い回さないこと、アラートの表（P4 で runbook の「アラートの表」に作ったもの）の全ての行の見直し（試験運用で実際に届いたアラートに合わせて、意味と最初に見るものを直す）、本運用の後に追加するサイトは試験運用のあいだ `notify: false` にすること、visual-guardian のデプロイを戻すとき（戻す変更の revert の PR を作り、レビューを経てマージしてから、通常のデプロイを行う。実行中の実行や組にできる「前」の一覧で止まったら、`--force` で続けるかをデプロイ担当が判断する。疎通確認（`--self-check`）で止まったときは、新しいイメージのジョブが古い世代の設定で動いている。3:00 までに revert をデプロイし、間に合わなければデプロイ担当が Scheduler の `vg-daily` を一時停止する。一時停止したときは、revert のデプロイの前に `vg-daily` を手で再開して `ENABLED` を確かめ、デプロイの後に `ops-` キーで全サイトを撮り直す）、利用者の追加・削除（IAP の利用者グループへのメンバーの追加・削除。開発者なら、Mattermost の対応表（`config/mattermost-users.yaml`。運用する組織の複製への PR）も更新する。`dm_unresolved` のアラートが来たら確かめる。更新は `--config-only` で同期する）、unlock の `assumeNotFoundEnded: true`（`gcloud workflows run vg-run` の入力に付ける。Workflows を削除して作り直したときなど、90 日以内の `NOT_FOUND` を終わったとみなす。運用チームが明示したときだけ使う）、サイトの削除（デプロイ担当が行う。運用する組織の複製で設定を消す PR をマージし、`scripts/deploy.sh --config-only` でそのサイトを設定から外してから（通常のデプロイは apply を先に行うので使わない。runbook の「サイトを追加する・削除する」）、`scripts/deploy.sh --infra-only` でジョブとサービスアカウントを消す。その後 `scripts/delete-site.sh <siteId> --dry-run` で消す対象を一覧して確かめてから（引数は `^[a-z0-9]+$` で検証し、`{siteId}_`・`{siteId}/`・`vg-{siteId}-` の形でだけ絞る。設定にまだ残るサイト id は拒否する）、`scripts/delete-site.sh <siteId>`（`vg-tf-admin` を impersonate し、Firestore のそのサイトの `baselines`・`locks`・`deploymentGuards`、GCS の baselines・capture のそのサイトのプレフィックス（artifacts はパスにサイトのプレフィックスが無いので対象にせず、lifecycle に任せる）、Secret Manager の `vg-<siteId>-` で始まるシークレットを消す）を実行する。運用チームの `vgSecretEditor` には削除の権限を足さない）、Mattermost の bot トークンの更新（デプロイ担当が行う。運用チームがシークレットに新しいバージョンを登録したら、そのバージョン番号を Terraform の変数 `mattermost_token_version` に入れる PR をマージし、`scripts/deploy.sh --infra-only` で Job と service の `secret_key_ref` を新しいバージョンに替える。イメージが変わらなくても Terraform に差分ができ、Job の定義と service のリビジョンが新しいバージョンに替わる。投稿が届くことを確かめた後に、Mattermost で古いトークンを取り消し、デプロイ担当が `vg-tf-admin` を impersonate して Secret Manager の古いバージョンを無効にする））
  - §8 の費用表を、実測値で更新する
- **完了条件**
  - 本運用のチャンネルに、3 日続けて毎朝の投稿が届く
  - 運用チームの別のメンバーが、runbook だけを見てサイトを 1 つ追加できる
  - 試験用のサイトを `delete-site.sh` で削除して、他のサイトの基準画像・Firestore の文書・シークレットに影響が無い

**合計: 58 人日 + 試験運用の暦日 2 週間**（P0 1、P1 6、P2 17、P3 9、P4 3、試験運用 3、P5 7、P6 10、P7 2）。並行させれば、暦日は短くなります。

## 6. 業務システムを追加するときの確認（STG の通信確認）

§7「業務システムの追加時の確認」を、具体的な手順にしたものです。`docs/runbook.md` の「サイトを追加する・削除する」からはこの章を指します（STG の通信確認と導入時の記録の手順はここにだけ置きます）。先に、本番の URL を空にし、詳細に STG を書いて、画面でサイトを足しておきます。設定は、サイトの画面で直します。

1. **開発者**が、`include` の URL ごとに「開いただけでデータが変わらない」ことを確かめ、運用する組織の複製の issue に一覧を書きます（開発者には導入のあいだ複製の Read を付けます。runbook「運用する組織の複製」）。ログアウト、ダウンロード、エクスポート、確認メールの送信、既読化の URL は入れません。
2. **開発者**が、撮影用アカウントに関わる STG のデータを記録しておきます。たとえば、主要テーブルの `max(updated_at)`、既読フラグの件数、操作ログの件数です。
3. **運用チーム**が、STG で手動で撮影します。

   ```
   gcloud workflows run vg-run --location=asia-northeast1 --project=vg-example-123456 \
     --data='{"kind":"update-before","siteId":"biz","env":"stg","idempotencyKey":"ops-onboard-1","triggeredBy":"ops:<実行者のメール>"}'
   ```

   `gcloud workflows run` は実行が終わるまで待つ（撮影に数十分かかる）。待たずに起動するときは、同じ `--data` で `gcloud workflows execute` を使う。キーは `ops-onboard-` で始める。この「前」は通信の確認のためだけに撮り、「後」とは組にしない。24 時間以内にサイトの設定を直すと、この「前」が使えなくなることを画面が確かめるので、「使えなくなってよい」を選んで続ける。

4. 実行記録の通信の一覧（`requests/{shardId}.ndjson`。画面からも見られます）を、開発者と一緒に確かめます。
   - **止めたリクエスト**: ログイン以外の POST、PUT、DELETE があれば、次のどちらかです。
     - 読み取りのための POST（GraphQL の query、`admin-ajax.php` の読み取り用 action など）なら、開発者がそう確認したうえで `allowPost` に足します。URL だけではなく、GraphQL なら operation 名、フォームなら action の値まで指定します（§5.3）。同じ URL に書き込みの operation や action があっても、それは許可しません。
     - 書き込みなら、そのページは表示しただけで書き込もうとしています。`include` から外すか、開発者が直します。
   - 通信の一覧の判定（許可・中断）は、撮影ジョブの `route` での判定です。許可した要求も、ブラウザが自分で止めたもの（内部のアドレスへの要求。§5.3）はサーバーに届いていません。
   - **許可した GET**: `/read`、`/mark`、`/logout`、`/export`、`?action=` のように、状態を変えそうなものが無いか。
   - **第一者ドメインの計測**: あれば、サイト設定の `block`（`hosts` か `paths`）に足します。
   - **許した POST とログインの送信の出し方**: 許した POST とログインの送信は、撮影ジョブが Node の HTTP・TLS で送り直します（§5.3）。STG で、ログインできることと、許した POST が理由 `allow_post` で届くことを確かめます（Node は中間証明書の欠けたサーバーの証明書の鎖を補わないので、ブラウザでは開けても送信だけが失敗しうるため）。`about:blank`・`srcdoc` のフレームや、別の origin のフレームから送る POST は止まるので、そうした画面は `include` に入れないか、開発者が直します。通信の一覧で、送信に失敗したものも判定は「許可」のまま残ります。
   - **ログインの送信先への POST の回数**: ログインで送信先への POST が 1 回で済むことを確かめます。撮影ジョブは 2 回目から止めるので（§5.3）、通信の一覧に、ログインの送信先への 2 件目の POST が理由 `write` で残っていれば、そのシステムのログインは失敗します。
   - **ログインの送信先と `allowPost` のパスの 307・308**: 通信の一覧で、理由が `redirect` の行は、許した POST にサーバーが 307・308 を返したため止めたものです（§5.3）。開発者が、転送しない URL を設定に書くか、アプリを直します。理由が `navigation` の行は、ページの JS が別の origin へ移ろうとして止めたもので、撮るページなら「確認できなかった」（別のドメインへ移動した）になります（§5.3）。ログインのページで出た行は、ログインの成否はそのままで、移り先へは送っていません。開発者が、移り先が要るページかを確かめ、要らなければ `include` から外します。
5. **開発者**が、手順 2 と同じ項目をもう一度記録し、差を確かめます。許してよいのは、最終ログイン日時のような変化だけです。
6. 1 の issue に両者が結果を書いてから、サイトの画面で本番の URL を足します。サイトは準備中に戻ります。
7. サイトの画面の「最初の撮影をする」で本番を撮り、手順 4 をもう一度行ってから、「新しいページ」を一括承認し、「見守りを始める」を押します。ロールのログインは、デプロイ担当が本番の使い道を確かめて `vg-pin` を書くまで撮れません（runbook「使い道を確かめて vg-pin を書く」）。
8. 本番デプロイの判定を使う前に、次の順に行います（§7）。
   1. トップの「本番デプロイの判定」からサイトを開き（リリース前チェックの画面からも開ける）、その時点の本番の commit SHA を入れて「本番に出した（導入時の記録）」を押します。記録が 0 件のサイト（`deploymentGuards` に `latestDeploymentId` が無いサイト）では、導入時の記録として受け付けられます（2.5）。
   2. その後で、最初のリリース前チェック（「デプロイ前を撮る」）を始めます。導入時の記録より前に完了したチェックは、区切りより前になるので判定の条件 4 の対象に入りません。

## 7. テスト

| 対象 | 置き場所 | 内容 |
|---|---|---|
| 差分と領域 | `shared/test/diff.test.ts` | pngjs でテスト用の画像を作る。10×10 の差 → 変化なし。30×30 の差 → 変化あり。5px 離れた 15×15 の差が 2 つ → 1 つの領域にまとまって変化あり。高さが 2px 違う → 変化あり。高さが 1px 違う → 変化あり。幅だけが違う 2 枚 → 例外にならず変化あり。幅も高さも違う 2 枚 → 変化あり。大きさの違う 2 枚で、重なる範囲の中の差に領域が付き、はみ出した右と下の帯がそれぞれ領域になる。幅 375 で高さが 1px 違う → 帯の領域が 1 つ残る。「後」が小さい組（ページが縮んだ）→ 例外にならず、「後」の下端に接する帯に領域が付き、全ての領域が「後」の範囲に収まる。「後」の幅が狭い組 → 「後」の右端に接する 1px 以上の帯に領域が付く。差の領域が 50 件を超えても帯の領域は残る。内容全体が 1px ずれる → 変化なし。2px ずれる → 変化あり。白地に 1px の線の文字（30×30 以上の範囲）を足す → 変化あり。1px の罫線（長さ 400px 以上）が消える → 変化あり |
| URL の正規化と ID | `shared/test/models.test.ts` | `%xx` の大文字化、非予約文字の復号、予約文字の `%xx` を戻さない、空のクエリとフラグメントを落とす、単独の `%`・http(s) 以外・利用者名を持つ URL は失敗、冪等で ASCII だけ。書き方だけが違う同じ URL が同じ `pageKey` になる |
| 撮影の出力の形 | `shared/test/manifest.test.ts` | `manifest.json` の 4 つの状態が通る。スキーマ（知らない項目、件数・長さ・範囲の上限、正規化されていない URL、URL の重複、集めた URL に無いページ、一覧の 50 件・64KB と全ページの合計 7.5MB）と取り込みの検査（実行の記録との一致、origin、ロールと画面幅、組ごとの数と撮った URL の数、種類と状態の組、`stgVersionBefore`、一覧の URL の形）の外れを拒否する。`listUrl` の出力は必ず一覧の URL の形を通る。`capList` で上限ちょうどまで切った一覧と使い切った予算は通る。`encodeManifest` は 20MB を超えると失敗する |
| 設定のスキーマ | `shared/test/config.test.ts` | `config/sites/*.yaml` が全て通る。弾くもの: サイト id が 20 文字を超える・`all` である、`kind: app` で sitemap がある、未知のキー、ロールの `login` が無い、規約に合わないシークレット名、1 シャードが 600 枚を超える、`kind: app` の `stg` に `versionUrl` が無い、`login.postUrl` の origin が `baseUrl` と違う、画面幅 × `maxHeightPx` が `MAX_PIXELS` を超える、`maxHeightPx` が 0 以下か整数でない、`threshold` に `maxWidthFactor`・`maxPixels` がある。`maxHeightPx` を一部の画面幅だけ書くと、残りの画面幅は既定値になる |
| URL の収集 | `capture/test/urls.test.ts` | 入れ子のサイトマップ（XML のフィクスチャ）、子サイトマップの 1 つだけが 5xx を返すとシャード全体が `sitemap_failed` になり `missing` が作られない、基準画像の 50% を超える URL がサイトマップから消えると `sitemap_failed` になる、同じ状況でも `acceptShrink: true` の run では `missing` が作られる、`acceptShrink` は `ops-` キーの `daily` 以外では入力検証で拒否される、サイトマップの取得で Basic 認証のヘッダーが別の origin に送られない、サイトマップ（`auto` の同じ origin への転送を除く）と `versionUrl` の取得はリダイレクトを追わず、別の origin への 3xx に Authorization が送られずに取得の失敗になる、origin が `baseUrl` と違う URL が除外されて `offOriginUrlCount` に数えられる、exclude の glob、§5.2-1 の並べ方と `maxPages` の取り方（URL が増えても、基準画像のある URL は外れない）、`skippedUrlCount`、上限で切った URL が `missing` にならない、`<loc>` の前後の改行とインデント・非 ASCII の文字・フラグメントだけが違う URL・複数の子サイトマップに載った同じ URL・`%xx` の大文字小文字や非予約文字の書き方だけが違う URL が、正規化と重複の除去で 1 件ずつになる。後ろに 16 進 2 桁が続かない `%` を含む URL と 2,048 バイトを超える URL は除かれ、シャードは撮られる。`versionUrl` の取得は 2xx の本文をそのまま返し、3xx・4xx・5xx・4KiB を超える本文は失敗になる |
| 本番デプロイの判定の読み取りと記録（Firestore emulator） | `web/test/deploy.test.ts` | 読み取り: 記録が 0 件なら判定しない。区切りより前に始まって撮影中の別の SHA の「後」、区切りの後に始まって失敗した別の SHA の「後」（`completedAt` の欠けたものを含む）、区切りと同じミリ秒の中で前のマイクロ秒に集計が終わった「後」が対象に入る。C と D をチェックして C を記録した後、D は「大丈夫」。拒否で終わった「後」は出ない。古い「後」に実行ごとの確認不要を付けると完了。他のサイトの run（崩れたものを含む）は対象外。対象のサイトの崩れた run・集計・判断の行は例外。読めない decision の行を残す。既定の SHA と進み具合。記録: 区切りが進む、二度押しは 1 件で確定後は判定せずに成功、導入時の記録の二度押し、記録がある状態の導入時のフォームは `initial_exists`、同じキーで別の SHA は `key_conflict`、同じ SHA の 2 回の記録は 2 件、未完了で理由が空（空白だけを含む）なら記録しない、迂回は投稿して `notifyPending`・`auditPending` を外す、完了のときの理由は記録しない、本人あての案内、2 つのタブの後のほうは理由が無くても `stale`、判定とトランザクションのあいだの競合は `stale`・`initial_exists`、二度押しの 1 本目が 2 本目の読み取りのあいだにコミットしても成功、記録の時刻はコミットのサーバーの時刻、投稿の失敗で記録は変わらない、後処理の打ち切り、記録を読み直せないときは「前」の DM を送らない。使えなくなった「前」の DM（本人・もともと使えない・期限切れ・版が同じ・集計済みでない「前」には送らない、導入時の文）。入力の検証（SHA の正規化、キーと最新の記録の ID の書式、サロゲート、理由の 1,000 コードポイント） |
| Mattermost のログイン | `web/test/login*.test.ts`・`mattermost-login.test.ts`（偽の Mattermost。v11.7.15 の応答に合わせる）、`shared/test/login-records.test.ts`（Firestore emulator）、`infra/tests/login.tftest.hcl`、`scripts/test/infra.test.ts`・`deploy-sh.test.ts` | 設定の組が不正なら起動しない。チームの外・抜けた人・ゲスト・ボット・無効の人を拒み、どの場合も token を失効させる。`state` が別のブラウザ・期限切れ・改ざんで通らず、戻り先が外へ出ない。ログインの前に答える経路が 4 つだけ。やり直しは 1 回で止まる。ログに code・token・state が出ない。4 時間の境目。実際のブラウザで、送信の直後に期限が切れても結果の画面に着き、切れた後の送信を再読み込みで 1 回だけ記録する。DM の宛先の 7 日の境目。IAP・invoker・渡す設定が 1 つの変数から決まる。`--login-only` は待たず、ログインに関わるリソースのほかに差があれば止まる |
| 判定の画面 | `web/test/release-page.test.ts`、`web/test/app.test.ts`、`web/test/views.test.ts` | 見出し、最新の記録（迂回の理由・導入時の記録）、「リリースして大丈夫です」と理由の欄の無いフォーム、未完了の理由ごとの文言・次の操作・run へのリンクと件数と、必須の迂回の理由、進み具合、記録が 0 件なら導入時の記録のフォームだけ、読めない SHA と SHA の無いときは「本番に出した」を出さない、通知の文言。ルート: `kind: app` 以外と書式の違うサイト id は 404、設定を読めなければ記録は 503、303 の戻り先の SHA（導入時のフォームと `invalid_sha`・`malformed` では付けない）、記録の例外は `unknown` と `deployment_failed`、`unknown` の戻り先だけが送った冪等キーを付けて、その画面だけがキーを引き継ぎ（通常と導入時のフォームの両方に「記録できたか分からなかった操作の続き」の注記）、app.js が `done` と一緒に `key` も URL から外す、別の origin の記録は 403。トップの `kind: app` のサイトの節と、実行全体の確認不要の例 |
| 迂回の投稿の送り直し | `shared/test/deployments.test.ts`（Firestore emulator）、`capture/test/ops-modes.test.ts`（check-daily の配線） | `recordedAt` から 1 時間たった `notifyPending` の記録だけを送り、成功で `notifyPending` だけを外す（`auditPending` は残る）。失敗で `notifyAttempts` が増え、3 回目で `notifyFailed` になり以後は送らない。送っている間に `notifyPending` が外れていれば回数を増やさない。読めない記録は `notify_resend_error` で手順 2 の失敗にし、残りは送る。集計の通知の送り直しの問い合わせが例外になっても迂回の投稿は送り直す。SHA の正規化（大文字・前後の空白）と、迂回の投稿の本文でメンションと改行が効かないこと |
| リリースの判定 | `shared/test/release.test.ts` | 組み合わせの条件（期限切れ、`release-*` でのダイジェストの不一致、設定の不一致、`state` が `finalized`・`notified` でない、「前」に失敗したシャードがある）。`releaseStatus` の表（区切りは最新の記録の `recordedAt`。集計が終わった「後」は `completedAt`、終わっていない「後」は `startedAt` で比べる。区切りの前に始まり後に終わった「後」も対象に入り、未承認なら 1。失敗の「後」は `scope: run` の確認不要で完了になる。拒否の「後」は判定の対象に入らない。A→B→C で A に承認待ちが残る → 1、B に差し戻しが残る → 1、その B に `scope: run` の確認不要（「C で修正済み」）がある → 0、確認できなかったページに理由が無い → 1、今回の SHA の「後」が無い → 1、今回の SHA の「後」が区切りより前に完了していても条件 3 を満たす（C と D をチェックして本番に C を出した後に D を出す → 0）、同じ SHA の「後」が 2 つあり、片方に差し戻しが残り、もう片方が完了（どちらも区切りより後）→ 条件 3 は満たすが、差し戻しの残る方が条件 4 で未完了 → 1（差し戻しの残る方が区切りより前なら → 0）、撮り直した古い「後」に `scope: run` の確認不要を付けると、その「後」は手順 4 で完了になる、確認できなかったページの `scope: unconfirmed` の確認不要は、同じ結果の `scope: health` の判断が無ければ「注意あり」を満たさない（逆も同じ。同じ結果が両方に入る場合）、今回の SHA の「後」が `scope: run` の確認不要で完了したものしか無い（シャード失敗、期限切れのどちらの理由でも）→ 1、実行中の「後」は `startedAt` が区切りより前でも未完了に数える → 1、前回の本番デプロイより前のチェックは条件 4 で見ない、本番デプロイの記録が無い → 1、撮影中・失敗・シャード失敗の「後」がある → 1、拒否の「後」だけがある → 影響しない、「注意あり」に承認も確認不要も無い → 1。`scope: visual` の承認の後に `scope: health` の差し戻しがあっても、見た目の承認は消えない。判断が残ったまま `imagesExpireAt` を過ぎた「後」は未完了（画像の保存期間）になる。差し戻しのまま期限を過ぎた「後」も「判断が残っている」に入り、`scope: run` の確認不要を付けると完了になる。期限の前に全て承認を終えた「後」は、期限の後も完了のまま。`release-*` の組は、「前」の `stgVersionBefore` と「後」の `releaseId` が同じなら作られない（`same_version`）。判定は `needsDecision` に載った結果だけを見る（`results` を引数に渡さなくても判定できる）。更新前後の組み合わせ（サイトや環境の違い、イメージダイジェストが違っても組になる、同じ「前」を 2 つの「後」で使える）。`release-*` で、P の「前」を A の「後」に使った後、「本番に出した」を記録すると、B の「後」は同じ P と組にならない（`deployed_since_before`）。記録の前なら A2 の「後」も同じ P と組になる。記録の版が P と同じなら組になる。P の撮影中（`startedAt` の後）に別の版の記録が入ったら組にならない。`update-*` で同じ「前」を 2 つ目の別の「後」に使うと、組になる（警告は P6 の画面の確認で見る）。今回の SHA の「後」が全ページ確認できなかった（比べたページが 0 件）で、ページごとの確認不要だけで完了している → 1。時計は引数で渡す |
| リリース前チェックの版の確認 | `capture/test/capture-job.test.ts`・`shoot.test.ts`・`ingest.test.ts` | 「前」は撮り始めの版を `stgVersionBefore` に入れ、読めなければ `bad_version`。「後」は入力した版が 30 秒続くまで待ち、違う値・取得の失敗を挟むと数え直し、待ち切れなければ `version_mismatch` と最後の一致しない値。シャードを閉じる直前に `versionUrl` の版が変わっていると、そのシャードが `version_changed` になり `failedShards` に入る（`ingest.test.ts`） |
| 「後」の組と更新前後チェック | `shared/test/store-prepare.test.ts`（Firestore emulator）、`web/test/release-check.test.ts`（リリース前チェックの画面の候補・既定・戻り方）、`shared/test/release.test.ts`、`shared/test/approvals.test.ts`、`capture/test/notify.test.ts`・`ops-modes.test.ts`、`web/test/app.test.ts`・`views.test.ts`・`data.test.ts`・`launch.test.ts` | 「後」の prepare は組の条件を満たす「前」と組になり、満たさなければ `no_valid_before` と満たさなかった条件で `rejected` の run を作ってロックも `config.json` も作らない（期限はちょうど 24 時間まで有効。形の崩れた「前」は `before_failed`、集計が無ければ `failed_shards`。`update-after` はイメージダイジェストを比べず guard を読まない。`release-after` は `same_version`・`digest_mismatch`・`deployed_since_before`。形の崩れた guard と guard が指す記録が無いときは例外）。1 つの「前」は、先の「後」が失敗・拒否で終わっていても次の「後」と何度でも組になる。本番の `update-after` を同じ「前」で 2 回撮って両方を承認すると、2 回目は基準を変えず `kept: advanced`。拒否は条件を添えて本人に投稿され、`update-before` の完了の投稿は組にできるかと有効期限を出す。毎日の見守りの `afterDeployment`（記録の後の最初の集計済みの見守りまで、導入時の記録は除く）。画面: 起動の入力の検証と vg-run の runId の式との一致、run ができるまでの表示（拒否・準備中・始められなかった）、更新前後チェックの画面の既定の「前」・組にできない「前」・警告、「同じ『前』で撮り直す」の出し分け |
| 安定化（フィクスチャのサイト） | `capture/test/fixture/`、`stabilize.test.ts` | 静的な HTML に、CSS アニメーション、JS のスライダー（`.slider` を ignore）、画面外の `loading=lazy` の画像、`new Date()` を表示する要素、ignore していない乱数色の要素を置く。確かめること: 2 回撮ると一致して安定と判定される。乱数色のページは不安定と判定され、候補のセレクタが出る。日付は 2026-01-01 と表示され、同じコンテキストで数ページ撮った後のページでも時:分が 12:00 のまま（`setSystemTime` で戻る）。jQuery の `fadeIn` で表示する要素が、透明のままではなく表示された状態で写る |
| 通知 | `capture/test/notify.test.ts` | `node:http` の偽の Mattermost で確かめる。`images.notify` の画像が添付される（切り出す範囲、縮小、3 枚の並べ方は `capture/test/notify-image.test.ts` で確かめる）。`/files` が 413 を返すと、画像なしのテキストだけで投稿される。`/posts` も失敗すると `notify_post_failed` が出る。`users/email` が 200 ならその `id`、403 なら `config/mattermost-users.yaml` の ID で `channels/direct` に `[botUserId, userId]` が送られ、DM に投稿される。どちらでも引けなければ通知チャンネルにメンションなしで投稿し、`dm_unresolved` が出る。投稿の本文に manifest の生の値（`observedVersion` の 40 桁でない値、ページの URL）が入らない |
| 通知（webhook） | `shared/test/webhook.test.ts` | 偽の受け手に、`text`・`event`・`runId`・`url` だけを送る。2xx 以外・転送・時間切れは失敗になり、エラーの文に URL が入らない。本人あては、通知を切っていないサイトなら宛先付きで送り、全て切っていれば送らずに `person_post_skipped` を出す |
| 書き込みを止める | `capture/test/guard.test.ts` | 画素数の上限（40MP）を超えるページは、幅を先に切り、残った幅で画素数に収まる高さまで `clip` で切って撮られ、`too_large` になる。スマホ幅は 27,000px を超えても 60,000px までは `too_tall` にならない。`node:http` のフィクスチャサーバーに、読み込み時の `fetch` POST、`sendBeacon`、`new WebSocket`、`serviceWorker.register`、ログインフォーム（送信先が画面の URL と違う `login.postUrl`）、`allowPost` の URL への POST を置く。サーバー側で数えて確かめること: 書き込みは `login.postUrl` と `allowPost` への POST だけ。WebSocket の upgrade は 0 件。`sw.js` は登録されない。止めたリクエストが記録に残り、結果に `blockedRequests` が付く。通信の一覧（ndjson）に、ログイン POST の本文（パスワード）、Cookie、Authorization が含まれず、どの URL にもクエリが付いていない。`login.postUrl` が別の origin を指すと、ログインの送信先として開く前に例外になり、送信しない。結果の配列が 50 件を超えると、50 件に切られて総件数（`total`）が付く。撮影中のページから `login.postUrl` へ POST すると止まる（ログインの手順の間だけ通る）。別の origin へリダイレクトするページは撮られず `off_origin` になる。`mode: remove` の要素は撮影画像に写らず、その下の要素が詰まる。同じ `/graphql` に、許可した query、許可していない operation、mutation を送り、query だけが通る。フォームの `action` も同様で、`action=search&action=delete` のように同じフィールドが 2 回ある本文は止まる。Dedicated Worker と SharedWorker の中から送る POST も止まる（止まらなければ初期化スクリプトで Worker の生成を止め、その上で止まることを確かめる）。解析タグ・広告と `block` で止めたリクエストは `healthIssues` にも `failedResources` にも入らない。同じ origin の fetch が 500 を返すページは、画像が安定していても `healthIssues` が付き、`expectedErrors` に書いたパスとステータスなら付かない。リリース前チェックの版の確認は `capture/test/capture-job.test.ts`（実ブラウザ。`versionHeader` を設定したとき、HTML は正しい版でも fetch や eventsource の応答のヘッダーが違う（または無い）ページは `version_changed` になり、font・image・media とヘッダーの無い 401 は確かめない。更新前後チェックは確かめない）と `capture/test/shoot.test.ts`（`apiOrigins` に `versionHeader` 付きで入れた別の origin の違う版の判定と、`versionHeader` の無い origin を確かめないこと、ヘッダーの読み取りの失敗と上限超え）で確かめる。`apiOrigins` に入れた別の origin の API が 500 を返すページにも `healthIssues` が付く。ページを開き直したときに前の読み込みの fetch が `net::ERR_ABORTED` になっても `healthIssues` は付かない。ページの JavaScript がスライダーの画像の読み込みを打ち切って `ERR_ABORTED` になっても、`healthIssues` にも `failedResources` にも入らない。幅が画面幅の `MAX_WIDTH_FACTOR` 倍を超えるページは、`clip` で切って撮られ `too_large` になる。remove した要素を除いた高さで測られ、切る位置が撮った画像とずれない。1 ページの安定化で途中の画像は出力されず、結果の 1 枚だけが出力される。ページの再試行があっても、出力で 412 にならない。高さの上限を超えるページは打ち切られて `too_tall` になる。測った後に JavaScript で高さを上限より伸ばすページは `too_tall` になる。remove した要素が横にはみ出すページは、切れたと誤判定されない。許した POST とログインの送信に 307・308 が返ると、転送先に本文を送らずに止まる。302 は返った Set-Cookie が保存され、転送先を GET で開く。許した POST の送信が接続の失敗で終わると、ページには失敗として返し、処理を落とさない。判定の後にページの JS が置いた Cookie は送られず、HttpOnly のセッションの Cookie は届く。別の origin のフレームが出した POST は、許したパスでも止まる。FedCM の API が無く、`navigator.credentials.get` は拒否される（安全でない文脈でも初期化スクリプトの他の固定は効く）。`window.open`・`target="_blank"` のリンクとフォーム・`javascript:` の URL から新しいウィンドウができない。読み込みの後にページの JS が別の origin へ移ろうとすると、移り先に要求が届かず `off_origin` になる。Local Network Access で、公開のページ（安全な文脈と安全でない文脈）とログインの送信先が返した文書から、ループバックの別のサーバーへの fetch と iframe が届かない。起動引数の `--disable-features` は、Playwright が既定で渡す一覧と RenderDocument を合わせたものと一致する（Playwright の版を上げて既定の一覧が変わると落ちる）。ログインの手順とログイン切れは `capture/test/login.test.ts` で確かめる（ログインして撮る、成功の要素は DOM にあるかで見る（スマホ幅で隠れていてもログイン中）、最初のログインの失敗で他の画面幅を試さない、`vg-origin` が合わないロールだけを `login_failed` にする、`/login?return_to=…`・URL を変えないフォーム・401 で返すフォームでログインし直して撮り直す、ログインしたままの 403 のエラーの画面はログインし直さずに `denied`、ログインし直した後も成功の要素が無いページだけを `logged_out` にして残りを撮る、ログインし直しの失敗、`logged_out` が 3 件続くと打ち切り、撮れたページで数え直す、撮っているあいだにページの JS がログインのページへ移すか URL を変えずにフォームへ差し替えたらログインし直す（パスワード変更の画面はログイン切れにしない）、成功の要素がログインのページにもある設定は `login_success_on_login_page`、ログインの送信先の 307、ログインの後は撮るページから送信先への POST が止まる、ログインの例外の文とパスワードがログ・manifest・通信の一覧に残らない、入力欄が無ければ `login_form_missing`、ログインのページが別の origin へ移ると入力しない、ログインの途中でブラウザが落ちると manifest を書かずに例外、途中の締め切りで残りのロールが `timeout` になり manifest が取り込みの検査を通る、失敗の分かっているロールは締め切りより `login_failed` を優先） |
| ページを閉じる | `capture/test/shoot.test.ts` | ページの JS が about:blank と同じ origin のリダイレクトへ移る遷移の確定と同時に閉じても、`page.close()` が返ってページが閉じ、閉じた後にそのページの通信がサーバーに届かず、通信の記録にも残らない。load の直後に about:blank へ移るページを撮っても、閉じる処理の上限（10 秒）に当たらずに `error` を返す |
| シークレットの送り先 | `capture/test/secrets.test.ts`、`capture/test/capture-job.test.ts`、`capture/test/urls.test.ts` | `vg-pin` が使い道のハッシュと違う・無いなら、`vg-origin` より先に、値を読む API を呼ばずに失敗する。`vg-origin` が送り先のどれかと違う・無い・origin として読めない・送り先が空なら、値を読む API を呼ばずに失敗する（Secret Manager のクライアントは差し替える）。値が `{username, password}` でなければ失敗し、失敗に値と例外の文が載らない。名前に `/` や `..` があれば何も読まない。Basic 認証のシークレットが読めない・`vg-origin` が合わない・値の形が違うシャードと、撮る前に取った `baseUrl` が Basic の challenge の付いた 401 を返すシャード（サイトの種類によらず、サイトマップの取得より前）は、何も書かずに撮影ジョブの失敗になる。アプリ自身が Basic 以外の 401 を返す `baseUrl` では止めずに撮る。Basic の challenge の判定は大文字小文字を区別せず、カンマで並んだ 2 つ目以降の challenge も見て、別のスキーム・リダイレクト・通信の失敗では失敗にしない。Basic 認証の値は、ブラウザ・サイトマップ・許した POST のどれでも同じ origin にだけ付き、許した POST には 401 を待たずに付く。`versionUrl` を取る関数（`fetchVersion`）も同じ origin にだけ付け、撮影ジョブのリリース前チェックの版の確認もこの関数で取る（`capture-job.test.ts` で、別の origin への 3xx を追わずに `bad_version` になることを確かめる） |
| CAS・排他・冪等（Firestore emulator） | `shared/test/store-*.test.ts`・`shared/test/approvals*.test.ts`・`capture/test/ops-modes.test.ts`（check-daily の配線） | 同じ版の承認を同時に 2 つ行うと、片方が成功し、片方が「古い」になる。承認で基準画像を更新した（または `retired` にした）結果に差し戻しを記録しようとすると、拒否される（§5.5）。同じ結果に承認と差し戻しを同時に送ると、どちらか一方だけが記録される。基準を更新した承認の後の承認のやり直しも拒否される。基準を更新しなかった `update-after` の承認（`beforeMatchesBaseline: false`、または版が進んでいて承認だけを記録したもの）の後の差し戻しは記録される。`missing` の承認で `baselineVersionTo` が書かれる。ロックの同時取得で、1 つだけ取れる。ロックを持つ run が `active` でないか、その Workflows の実行が終わっていれば、別の run が後始末をしてから取れる。Workflows API が失敗すると取らずに拒否する。`running` で拒否した「後」の「前」は、そのまま別の「後」で使える。同じキーの 2 回目の prepare は、既にある run の状態（`active` を含む）を返すだけで何もしない。同じ `execId` の prepare が二重に動いても、2 つ目は `prepareOutcomes` を見て同じ結果を返す。キーは同じで種類か環境が違う要求は、既にある run を書き換えずに `prepareOutcomes` で `key_conflict` を返す。デプロイ記録の `auditPending` が check-daily で出し直される。通知の送り直しは 3 回で止まり、`notifyFailed` になる。毎日の見守りで、ロックの取れないシャードだけが `busy` になる。承認のトランザクションで `auditPending` が付き、出し直しで外れる。`update-after` の承認が、「前」の時点の版を期待値にした CAS になり、`beforeMatchesBaseline: false` では基準を更新しない。`new` と `missing` の判定（前後比較を含む）。持ち越し（同じ変化 → `carriedFrom` あり、別の変化 → 新しい変化）。フェンシング（ロックの実行 ID が違う finalize の書き込みは捨てられる）。同じ「前」を指す 2 つの「後」は、同じ SHA でも違う SHA でも組の条件では弾かれない（撮影はシャードのロックで 1 つに絞られ、もう片方は `running`）。「前」の `startedAt` 以後に、`stgVersionBefore` と違う `sha` の記録がある「前」は、`release-*` の組に使われない（`deployed_since_before`）。同じ `sha` の記録なら使われる。撮影中に入った記録も対象になる。記録の 1 件読みは「後」を作るトランザクションの中で行う。`update-after` の承認で、基準画像のファイル作成に 412 を直接起こしても、版が進んでいれば承認だけが記録される。`VG_IMAGE_DIGEST` が `config.json` の `imageDigest` と違う task は撮影も出力もしない。`scope: run` の確認不要は、終わりの状態（`finalized`・`notified`・`failed`）の `release-after`・`update-after` には付けられ、それ以外の種類、`active`・`rejected` の run、理由が空のときに拒否される。確認できなかったページだけがある集計済みの古い「後」にも付けられる。`scope: unconfirmed` に `waive` 以外、理由が空の `waive` は拒否される。`scope: visual` の `waive` は拒否される。`failed` の「前」は組に使われない。`active` のまま Workflows が終わった run を check-daily が `failed` にし、ロックを解放する。共通の後始末で、撮影ジョブが非終端なら取り消してから解放し、`lock.runId` が別の run のロックは消さない。撮影ジョブの版の確認による拒否（`bad_version`・`version_mismatch`）でロックが消える。`no_valid_before` は run を `rejected` で作るだけで、ロックを作らない。ロックに記録した実行名と違う撮影ジョブの出力は取り込まれない（`ingest.test.ts`）。`finalized` から `notified` にしても `completedAt` が変わらない（通知が遅れた run を含む）。check-daily が先に `failed` にした run には、finalize が何も書かない。`except` の経路（`execId` が run の `workflowExecution` と一致）では、後始末が手順 1 を飛ばして実際に解放する。同じキーで環境だけが違う要求は `key_conflict` で拒否され、`daily` に `env: stg` を渡すと入力検証で拒否される。`release-*` に `env: prod` を渡すと拒否される。`daily` に `ui-` のキーを渡すと拒否され、`ops-` のキーなら `ops-all-…` の run になる。実行名は完全なリソース名と短い名前のどちらから来ても、正規化して一致と判定される。finalize は `finalized` への更新とロックの削除を 1 つのトランザクションで行い、間で落ちてもロックだけが残らない。`finalized`・`notified` の run に対する `except` と手動の unlock は、ロックだけを消す。`failed` にされた run の prepare はロックを取れない。同じロールの `loginFailedRoles` が 3 日続くと `login_failed_repeated` が出て、2 日では出ない（`sitemap_failed_repeated` も同じ）。ページが 0 件のロール（`sitemap_failed` のシャード）では `login_failed_repeated` が出ない。check-daily は、`ops-` キーで撮り直した `kind: daily` の run が今日 `finalized` なら、そのサイトについては揃ったとみなす。`ops-` で 1 サイトだけ撮り直し、他の本番サイトが揃っていなければ `daily_overdue` を出す。設定に無い `siteId`、`environments` に無い `env`、本番の無いサイトの `daily` は `unknown_target` で拒否される。`release-*` に `kind: wordpress` のサイトを渡すと prepare が `unknown_target` で拒否する。`acceptShrink` を `siteId` なしの `daily` に付けると入力検証で拒否される。接頭辞の無いキーと、`daily-` で始まるキーは入力検証で拒否される。`env: stg` の `update-after` の承認は `baselines` を更新しない。`update-after` の `missing` を承認しても基準画像は外れない。runs の `startedAt` がサーバーの時刻で入る。finalize が `finalized` を書いた後に、外側の except の unlock が呼ばれても、ロックだけを消して「止まりました」を出さない。`prereject` のシャードの run を finalize が `rejected` にし、ロックを消す。後始末の手順 3 で、`prereject` のシャードがある run は `rejected` になる。`cleanup --sites=A` は、同じ run の B の撮影ジョブを取り消さない。`systemLocks/deploy` があれば prepare が `deploying` で拒否する。デプロイのロックの解放は `token` が一致するときだけ成功する。Workflows の実行の状態が `UNAVAILABLE`・未知の値・呼び出しの失敗ならロックを取らず `lock_check_failed`、`NOT_FOUND` は `startedAt` から 90 日を過ぎていれば終わったとみなして取り、90 日以内なら `lock_check_failed`。持ち主の run が `active` でなければ Workflows API を呼ばない。同じ `execId` の後から動いた prepare も、ロックと `config.json` を作り終えてから返る。`baselineUrlChunks` から作った `config.json` が、あいだに承認が入った再試行の前後で一致する。`imagesExpireAt` はサイトごとで、期限の時刻ちょうどは期限切れになる。`imagesExpireAt` の無い run の結果への見た目の判断は拒否される。同じ `execId` の prepare を 2 つ同時に動かすと、run・`prepareOutcomes`・`config.json` はそれぞれ 1 つで、両方が同じ結果（`created`）と同じ `config.json` の generation を返す。`config.json` が既にあって、基準画像の一覧のハッシュが run の記録と一致し、他の項目も同じなら、その generation を使う。違えば prepare は例外で終わる。`imagesExpireAt` を過ぎた run への `scope: visual` の承認・差し戻しは拒否される（`release-after` と STG の `update-after` を含む）。判断が残ったまま `imagesExpireAt` を過ぎた `release-after` には `scope: run` の確認不要を付けられ、判断を終えた run にも付けられる（判定は緩まない） |
| 撮影の出力の取り込み | `capture/test/ingest.test.ts` | この行の「`ingest_failed` になる」は、`ingest` が `ok` でないまま `failedShards` に入ることを指す（`ingest` を書かずに終わった場合を含む。取り込みが失敗を書いたときの `error` は、manifest の不備なら `invalid_manifest`、壊れた PNG と画像の合計の超過なら `ingest_failed`）。記録した実行名のフォルダだけを取り込み、別の実行名のフォルダの出力は無視する。`manifest.json` が無いシャードは「撮影ジョブの失敗」になる。`runs.jobExecutions.<siteId>` が無いシャード（起動を拒まれた、ロックを失った、記録に失敗した）も、`manifest.json` が無いシャードと同じく「撮影ジョブの失敗」になる。スキーマに合わない、ページ数が 600 を超える、可変の一覧が上限を超える、`imageDigest`・`runId`・`shardId` が違う、URL の origin が `baseUrl` と違う `manifest.json` は取り込まず、`shard_failed` を出す。読むオブジェクトの名前は vg-ops が組み立てるので、`manifest.json` に別のサイト・実行・撮影ジョブの実行のパス、`..`、絶対 URI を書いても、それらは読まれない。同じページ・ロール・画面幅の組の重複、設定に無いロール・画面幅、20MB を超える `manifest.json`、5,000 件を超える URL の一覧（`status: ok` の `manifest.json`）、合計 6GB を超える画像は、そのシャードだけが `ingest_failed` になり、同じ実行の他のシャードは取り込まれる。取り込みの途中で例外を起こすシャード（壊れた PNG）があっても、他のシャードの結果は作られる。ingest の task が `ingest` を書かずに終わったシャードは、finalize で `ingest_failed` になる。IHDR の幅が画面幅の `MAX_WIDTH_FACTOR` 倍を超える画像と、高さがその画面幅の `maxHeightPx` を超える画像は、デコードされず、そのページだけが `too_large` になる（シャードは取り込まれる）。`stgVersionBefore` が 40 桁の 16 進でなければ `ingest_failed` になる。50MB を超える画像は、そのページだけが `too_large` になる。`status: sitemap_failed`（`too_many_urls`）の `manifest.json` は、URL の一覧が無くても通常の上限の検査にかからず `sitemap_failed` として扱われる。task 番号は `ingestShards` で決まり、`busy` のシャードが途中にあってもずれない。取り込みが途中で落ちたシャードは `status` も `ingest` も書かれず、`failedShards` に入る。artifacts に写したファイルの `contentType` が、撮影ジョブが付けた型ではなく拡張子どおりになる。可変の一覧（`regions` を含む）が上限で切られ、`truncated` と総件数が付き、result が 1 MiB を超えない。集めた URL の一覧は Firestore に入らず、`shards.urlCount` だけが入る。50% の確認と `acceptShrink` は取り込みで行われる。`CLOUD_RUN_EXECUTION` が `runs.ingestExecution` と違う ingest の task は何も書かない。`prereject` の `manifest.json` は、`release-*` でシャードが 1 つの run なら run を `rejected` にし、毎日の見守りなどほかの run では、そのシャードだけを撮影ジョブの失敗にして run を拒否しない。`ingestExecution` がまだ無いときは読み直して待ち、途中で自分の名前が書かれれば続けて取り込み、別の名前が書かれれば何も書かずに終わり、2 分たっても無ければ何も書かずに失敗する（そのシャードは finalize で `ingest_failed`）。`status: prereject`（`error` と、「後」なら `observedVersion`）と `status: version_changed`（ページの一覧を持つ）の `manifest.json` が、それぞれの形で検証され、形が合わなければ `ingest_failed` になる。results の `create()` が同じ内容の既存文書に当たっても成功になる。`busy`・`lock_check_failed` のシャードは `ingest_failed` にも `shard_failed` にもならない。`version_changed` のシャードでは `shard_failed` が出ず、本人あてに投稿される。URL 1 件が正規化した後に 2,048 バイトを超える（パーセントエンコードで伸びた非 ASCII の URL を含む）`manifest.json` は取り込まない。2,048 バイトの URL を並べても、`baselineUrlChunks` の各文書は 900KiB を超えない。results の `healthIssues` が上限で空になっても、総件数が 1 以上なら「注意あり」になり、`needsDecision.health` に入る。画素数が 40MP を超える画像は、そのページだけが `too_large` になる。`observedVersion`・`versionAtClose` が 40 桁の 16 進でなければ、shards に `unreadable` が書かれる。正規化すると変わる（`isCanonicalUrl` を満たさない）URL（前後の改行、ドットセグメント、小文字の `%xx`、非予約文字の `%7E` など）を含む `manifest.json` は取り込まない |
| 入力の検証と、手元の実行役 | `shared/test/run-input.test.ts`、`shared/test/store-launch.test.ts`（Firestore emulator）、`capture/test/local-run.test.ts`（一部が Firestore emulator）、`scripts/test/vg-run.test.ts` | YAML のパターン・キーの表・拒む文が `run-input.ts` と同じで、YAML の検証だけを変えると落ちる。撮影の実行名は、ロックと run が自分のもので動作中のときだけ書く。準備から集計までの順と、途中の失敗・拒否・既にある run の扱い。落ちた実行の run を片付けられる |
| 比べ直し（`vg rediff`） | `capture/test/rediff.test.ts`、`capture/test/ingest.test.ts` の rediff の節（Firestore emulator）、`capture/test/poc/cli.test.ts` | 取り込みの後に上書きなしで比べ直すと、判定の変わるページが 0 件（取り込んだときの閾値を使わない誤りで落ちる）。`minRegionPx` を上げると changed が unchanged に、`shiftTolerancePx` を 0 にすると位置ずれのページが changed になる。承認で基準画像の版が進んでも、取り込みが比べた版と比べる。changed は取り込みが写した比較元と比べる。比べ直せないページ（残していない撮影画像、消えた画像、消えた古い版、上限を超えるか壊れた画像、形の崩れた文書）を理由ごとに数え、何も書き込まない。数えないシャードのサイトは比べ直さない。引数の誤りは依存を作らずに 2、範囲外の閾値は画像を読まずに 2、run が無いなどは 1。`pnpm vg rediff` の引数は run・adopt・config の表と混ざらない |
| 画面（E2E） | `web/test/e2e.test.ts` | P3 の作業に書いた内容 |

GitHub Actions での実行方法は次のとおりです。

- Playwright を使うテスト（capture と web の E2E）は、`container: mcr.microsoft.com/playwright:<capture と同じ版>` の中で動かします。
- emulator は、ジョブの `services:` に `firestore`（イメージ `gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators`、`command: gcloud emulators firestore start --host-port=0.0.0.0:8080`）として起動し、`FIRESTORE_EMULATOR_HOST=firestore:8080` を設定します。`container:` で動かすジョブの中では `docker` コマンドが使えず、`-p` で公開したポートにも届かないためです（https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax の `services.<id>.command`）。
- emulator は複合インデックスを検査しません。インデックスの漏れは、P3 と P6 の完了時に、本番の画面を一通り開いて確かめます。
- GitHub Actions は GCP の認証を持たないので、Workflows や実環境を使う確かめ（各フェーズの完了条件のうち `gcloud` を使うもの）は、運用チームが手元で行います。

## 8. 導入時に確かめること・リスクと、聞くこと

| 確かめること / リスク | 対応 | 聞く相手 |
|---|---|---|
| 業務システムに閲覧のみのロールがあるか、追加できるか（§9） | 無く、追加もできなければ、v1 は、ブラウザ側の制約と 6 章の確認を条件に、リスクを受け入れる。あるか追加できれば、撮影用アカウントをそのロールにする | 開発者 |
| `include` の一覧と、開いただけでデータが変わらないことの確認（§9） | 6 章の手順 1〜5 | 開発者 |
| 読み取りに POST を使う画面があるか（§9） | 6 章の手順 4 で `allowPost` に足す。足すまでは、止めた通信の注意が結果画面に出る | 開発者 |
| STG に `versionUrl` を用意できるか（§9） | 用意できないと、2.3 の版の確認が成り立たない。P6 の前提として、P0 で依頼する | 開発者 |
| 画面で操作する手間を受け入れられるか（§9） | 「デプロイ前を撮る」→ デプロイ →「デプロイ後を撮って比べる」→ 承認 → 判定 →「本番に出した」。リリース ID は、STG に入れた commit SHA（`versionUrl` が返す値）で、「デプロイ後を撮って比べる」のときに入れる。「本番に出した」では、本番に出した SHA を 1 つ入れる（§5.6） | 開発者 |
| 更新前後チェックの待ち時間（§9） | 「前」と「後」でそれぞれ数十分かかる。Web 担当者が待てるかを、導入を決める人と合意する | 導入を決める人 |
| 顧客 WP の WAF・セキュリティ plugin（§9） | 403 は「アクセスを拒否された」として出す。許可設定の要るサイトは、`static_egress_slots` に書いた枠に割り当てて、固定の IP から出す（4 章） | 顧客 |
| 総費用の結論の合意（§2、§9） | 導入を決める人に、§2 の損益分岐を説明して合意を得る | 導入を決める人 |
| 縦に非常に長いページ | 1 枚で撮れる高さを P2 で実測し、崩れれば高さの上限を下げる（P2 の完了条件） | — |
| ログバケットのロック | 一度ロックすると、保持期間を短くすることも、削除することもできない。適用する前に、名前とリージョンを確定する | — |
| デプロイ担当が Secret に届く | デプロイ担当は撮影ジョブのイメージを差し替えられる。デプロイ担当を 2 名に限り、GitHub Actions には GCP の権限を持たせない（4.1）。Free プランの private リポジトリではブランチ保護でレビューを強制できないので、デプロイ担当はレビュー済みの main だけをデプロイする | — |
| 通知の二重投稿 | finalize が投稿の後、`notifiedAt` を書く前に落ちると、check-daily が同じ投稿をもう一度送る（§5.7 で許容） | — |
| デプロイ記録の付け忘れ | 本番に出した後に「本番に出した」を押し忘れると、区切りが進まず、次の判定で既に出した版のチェックも対象に残る。一方で、押し忘れのあいだは本番に出す前に撮った「前」が次のリリースにも使えてしまい、見逃しの方向にも倒れる。本番に出したらすぐ押す（記録の時刻は押した時点になる。§5.6）。runbook に書く | — |
| 判定に強制力が無い | 判定は画面に出すだけで、本番デプロイを止めない（§5.6）。GitHub の private リポジトリで environment を使えるプラン（組織は Team 以上、個人アカウントは Pro）なら、CI からの自動判定を v2 で入れる | — |

**開発者に聞くこと**

- 閲覧のみのロールがあるか、追加できるか
- ロールごとの `include` の一覧と、撮影用アカウントの作成
- STG に、デプロイ済みの commit SHA を返す `versionUrl` を用意できるか
- STG のインスタンス数とキャッシュ（デプロイ中に新旧の版が混ざって返る時間があるか。「後」は `versionUrl` が 30 秒続けて同じ版を返してから撮る）と、全ての応答に版のヘッダー（`versionHeader`）を付けられるか。付けられず複数のインスタンスで動くなら、版の混在は検知できない（§5.1）
- 読み取りに POST を使う画面（GraphQL、独自の検索 API など）はあるか
- WebSocket が無いと表示が崩れる画面はあるか
- STG と本番に同じ commit SHA をデプロイしているか
- リリース前チェックを画面で操作する手間（前と後の撮影の待ちが約 35 分ずつ、本番に出した後の記録）を受け入れられるか
- STG のデータの変化を確かめる方法（6 章の手順 2）
- 第一者ドメインに置いている計測の URL
- パスワードの 90 日ごとの変更を、誰が行うか

**顧客に聞くこと（WP）**

- 毎日 3:00 ごろ、UA に `visual-guardian` を含むアクセスで撮影してよいか
- WAF やセキュリティ plugin（SiteGuard、Wordfence など）の有無と、許可設定ができるか
- STG の Basic 認証の情報
- サイトマップの場所（`pages.sitemap` に URL を書く場合は最終の URL。リダイレクトを追うのは `auto` だけのため）
- 読み取りに `admin-ajax.php` を使うテーマや plugin があるか
- 定期メンテナンスの時間帯

**組織管理者に聞くこと**

- プロジェクト作成の権限
- 予算アラートのための、請求先アカウントの権限
- 組織ポリシーの制約（4.2-1）
- Mattermost の bot の作成

## 9. 運用チームが手元で使うコマンド

`pnpm vg`（`packages/capture/src/poc/cli.ts`）が入口です。比べ直しの本体は `packages/capture/src/rediff.ts` にあります。撮影の起動と本番デプロイの判定・記録は、画面から行います（CLI は作りません）。

```
pnpm vg rediff --project <projectId> --run <runId> [--site <siteId>] [--min-region-px N] [--shift-tolerance N] [--dilate N] [--pixel-threshold X]
    保存済みの画像で比べ直す。何も書き込まない。運用チームの権限（手元の ADC）で動く。
    付けなかった閾値は、その run を取り込んだときの設定（configSnapshot）の値を使い、比較と画像の検証は取り込みと同じ関数を使う。
    上書きしなければ、取り込みと同じ判定になる（比較は手元の checkout のコードで行うので、その run を取り込んだイメージと同じ commit で実行したとき）。使い方は runbook 5 章
pnpm check:config（pnpm vg config check と同じ）| pnpm vg config rebuild … | pnpm vg config migrate …    # 1 つ目を ci.yml、後の 2 つを scripts/deploy.sh が使う
```

撮り直しとロックの解放は、`gcloud workflows run vg-run --location=asia-northeast1 --data='{...}'` で行います（2.1-1 の入力。撮り直しのキーは `ops-` で始める。unlock にはキーを付けない）。`gcloud workflows run` は実行が終わるまで待つので、毎日の見守りの撮り直しでは端末が 1 時間前後ふさがります。待たずに起動するときは、同じ `--data` で `gcloud workflows execute` を使います。ページが正当に半分以上減ったサイトは、次のように縮小を受け入れて撮り直し、「見つからなくなったページ」を一括承認します（§5.2-1）。

```
gcloud workflows run vg-run --location=asia-northeast1 \
  --data='{"kind":"daily","env":"prod","siteId":"corphp","idempotencyKey":"ops-shrink-20261102","acceptShrink":true,"triggeredBy":"ops:<実行者のメール>"}'
```

## 10. テストとデプロイ

### 10.1 `.github/workflows/ci.yml`（PR と main への push で実行）

GCP の認証を持ちません（`id-token: write` を付けない）。外部の action は commit SHA で参照します。

- `pnpm install --frozen-lockfile`、typecheck、`node --test`、`pnpm check:config`（`pnpm vg config check` と同じ）
- Playwright のコンテナでのテスト、Firestore emulator でのテスト
- `terraform fmt -check`、`terraform validate`（`-backend=false`）、`terraform test`（`infra/tests/`。偽の provider だけを使い、GCP に触れない。画面のログインの方法の切り替えに限る）

### 10.2 `scripts/deploy.sh`（デプロイ担当が手元で実行）

デプロイ担当は、PR のレビューを経てマージされた main を手元に取り、`ci.yml` が通っていることを確かめてから実行します。スクリプトは `gcloud auth login` のアカウントで `vg-tf-admin` を impersonate して（gcloud は `CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT`、Terraform は借りる前の本人の token を `GOOGLE_OAUTH_ACCESS_TOKEN` で受けて `GOOGLE_IMPERSONATE_SERVICE_ACCOUNT` を借りる。ADC は使わない）、次を順に行います。

1. 作業ツリーが main の最新と一致し、未コミットの変更が無いことを確かめる（違えば止める）。`config/` に追跡していない YAML（`git add -f` の付け忘れや、古い clone に残った設定）と、skip-worktree・assume-unchanged の印の付いたファイル（設定に限らない）があっても止める。`config/mattermost-users.yaml` が無いときも、複製でない clone とみなして止める。レビューを経ない設定・Terraform・スクリプトがデプロイされないため
2. デプロイごとに UUID を作り、Firestore の `systemLocks/deploy` をトランザクションで取る（`token` に UUID。別のロックがあれば、持ち主と取得時刻を表示して止める）。ロックに期限は無い（§5.5）。以後、prepare は新しい run を `deploying` で拒否する。スクリプトは終わりに（失敗しても `trap` で）、`token` が一致するときだけロックを消す。端末が落ちるなどで外れ損ねたら、デプロイ担当が `scripts/deploy.sh --unlock` で、持ち主と取得時刻を確かめてから消す。ロックを取ってから次の確認をするので、確認の後に新しい run が始まることはない（§5.5）。その上で Firestore を読み、`state: active` の run と、組の条件を満たす `release-before` と `update-before`（`finalized`・`notified`、`completedAt` から 24 時間以内、`failedShards` が空、`release-before` は `deployed_since_before` に当たらないもの）が無いことを確かめる。1 つの「前」は何度でも使えるので、組になったかどうかは問わない。デプロイでダイジェストや設定が変わると、その「前」はもう「後」の比較元に使えなくなりうるためである。どの「前」が影響を受けるかは割り出さず、一覧を出して止めるだけにする（`--force` で続けられる確認なので、判断はデプロイ担当に任せる）。あれば一覧を表示して止める。一覧には、撮った人（`triggeredBy`）と、その「前」を `beforeRunId` に持つ最新の「後」の有無と状態を出す。デプロイ担当が `--force` の前に、誰に確かめればよいかを判断できるようにするためである。一覧は `runs` を種類と `completedAt` の範囲で引き（既存のインデックス）、「最新の『後』」は `beforeRunId ==` の等価だけで引いて並べ替えはコードで行う（複合インデックスは要らない）。`--force` を付けると、一覧を表示したうえで続ける（§7）
3. capture と web のイメージをビルドし、Artifact Registry に push してダイジェストを得る
4. 手順 2 でロックを取った直後に `sites/active` とその世代を読み、`vg config rebuild` で、その世代の `sources` と手元の `config/mattermost-users.yaml` から新しい世代を作っておく（検査に落ちれば、ビルドの前に止まる）。ここで差を出して確認の入力を求め、`gs://<p>-config/sites/<世代>.json` として新しい名前で置く（世代はデプロイの UUID）。今の世代と同じなら、置かず、手順 6 の切り替えも行わない。この時点では、`sites/active` はまだ前の世代を指している。`sources` の無い世代（枠への移行の前）と、世代がまだ無い環境では、手順 4・7 と、手順 6 の切り替えを飛ばし（疎通確認は行う）、`--config-only --migrate`（YAML から最初の世代を作る。1 回だけ）を案内する
5. `terraform plan -var capture_digest=sha256:<d> -var web_digest=sha256:<d>` を表示し、サイトが使う枠が無くなる plan なら止め、確認の入力を求めてから同じ変数で `terraform apply`。Job と service のイメージと `VG_IMAGE_DIGEST` は Terraform だけが設定する（`gcloud run jobs update` と `ignore_changes` は使わない）。ダイジェストは `infra/terraform.tfvars` に残さず、手順 3 で得た値を渡す。イメージを変えずに Terraform だけを適用するとき（IAM や監視の変更）は `--infra-only`（画面のログインの差だけを、実行中の run を待たずに適用するときは `--login-only` も付ける。plan に、ログインに関わるリソースのほかの差があれば止める）で、手順 1 のあと、Cloud Run の Job と service に今入っているダイジェストを読んで同じように渡す。Terraform の apply はいつも `scripts/deploy.sh` から行い、手で `terraform apply` しない（ダイジェストの変数を取り違えないため）
6. apply と疎通確認（`vg-web` の最新のリビジョンが Ready でトラフィックの 100% を受け、`vg-ops` の `--self-check` が通る。`vg-web` はログインしていない要求に、IAP の方法では 401 を、Mattermost の方法ではページの要求に Mattermost へ移る画面を返すので、応答のステータスでは確かめない）の後で、`sites/active` を手順 4 の世代に切り替える。切り替えは、作り直しの元を読んだとき（手順 4）の `sites/active` の generation を `ifGenerationMatch` に付けて書く（CAS）。apply か確認が失敗したら、`sites/active` は前の世代のまま残してロックを外す。新しい設定と古い Job・IAM が混ざった状態で撮影が動かないためである（https://docs.cloud.google.com/storage/docs/request-preconditions ）
7. `gs://<p>-config/sites/` の世代を、`sites/active` が指すものを含めて新しい順に 20 個残し、残りを削除する（config バケットには lifecycle を付けないため。3.2）。間違えた変更を戻すときの元にするため

サイトの追加・変更・削除では、Terraform を適用しません（枠を前もって作ってあるため）。枠を増やすときだけ、変数 `capture_slots` を変えて `--infra-only` で適用します。

`--config-only` を付けると、手順 1、2、4、6（疎通確認は `vg-ops` の `--self-check` だけ）を行います（Terraform もイメージも触らない。手順 2 ではロックを取り、手順 2 と同じ確認をする）。`config/mattermost-users.yaml` だけを変えたときに使います。`--infra-only` は、手順 1、手順 2 のロックの取得、手順 5 を行います。ロックを取った後、`state: active` の run が 0 件になるまで待ちます（最大 60 分。超えたら止まる。リリース前チェックの「後」1 回が、版の待ち合わせを含めて 45 分前後かかるため）。撮影ジョブ・取り込みの Job・サービスアカウント・IAM を作り替えるので、実行中の run が途中で権限を失うためです（https://cloud.google.com/iam/docs/access-change-propagation ）。イメージが変わらないので、「前」の確認は行いません。runbook にも書きます。

### 10.3 ベースイメージ（月 1 回の基盤の更新のときだけ）

`scripts/build-base.sh` は、`packages/capture/Dockerfile.base`（Playwright 公式イメージ@digest に `fonts-noto-cjk` を入れる）をビルドし、Artifact Registry に `vg-capture-base` として push して、ダイジェストを表示します。デプロイ担当は、そのダイジェストを `packages/capture/Dockerfile` の `FROM` に書く PR を出し、レビューとマージの後に `scripts/deploy.sh` でデプロイします。普段のデプロイはベースイメージを作り直さないので、コードだけの変更でフォントやブラウザが変わることはありません。

基盤の更新の手順（§7）は次のとおりです。本番の「更新前を撮る」→ ベースイメージを作り直して `FROM` を更新 → `scripts/deploy.sh`（自分の `update-before` の一覧で止まるので、一覧が自分の更新前だけであることを確かめて `--force`）→ 本番の「更新後を撮って比べる」→ 全体のずれを確かめて一括承認。

実行中の撮影があるときにデプロイすると、デプロイの後に起動した別の撮影ジョブの実行（prepare の後の capture など）が、ダイジェストの不一致で撮影せずに終わります（2.1-4）。`scripts/deploy.sh` の手順 2 がこれを止めます。あわせて、毎日の見守りの時間帯（3:00〜5:00）を避けてデプロイします。

## 11. v1 で作らないもの（§3）

| 項目 | 扱い | 理由 |
|---|---|---|
| 意図した変更と意図しない変更の自動仕分け | v2 | 閾値を実データで決める必要がある。v1 は一括承認で手間を減らす |
| WP 更新時の自動実行 | v2 | 顧客 WP に plugin を入れることへの合意が要る |
| 自動ロールバック | 対象外 | 本番を書き換えない原則と衝突する |
| 月次レポート | v2 | データは v1 から Firestore に残る |
| 表示の遅さ、差分の自然言語説明、傾向分析 | v2 | |
| URL を入れるだけでサイトを追加 | 対象外 | 画面幅・`dataClass`・Basic 認証なども要るため。サイトごとに決める項目は仕様 §4.1 のとおり |
| チャットでの問い合わせ | 対象外 | |
| 無視する領域を画面上で描いて指定 | 対象外 | CSS セレクタで指定する（画面幅が変わると座標がずれる） |
| 権限の区分（閲覧のみ・承認者） | 対象外 | v1 は、ログインした全員が承認できる |
| GitHub Actions からのチェックの起動と、本番デプロイの自動判定 | v2 | GitHub の Free プランの private リポジトリでは environment を使えない。CI に GCP の権限を渡すと、リポジトリに書ける人全員が Secret に届く。private リポジトリで environment を使えるプラン（組織は Team 以上、個人アカウントは Pro）なら入れる |
