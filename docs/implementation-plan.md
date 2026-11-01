# visual-guardian 実装計画（v1）

この計画は `docs/spec.md`（v1 仕様）の実装手順を定めます。仕様と食い違う場合は仕様に従います。本書では仕様の章を「§」で表します。読み手は、このリポジトリを保守する運用チームです。

## 0. 方針

- 最初に、1 サイトを本番で毎日撮影し、Mattermost に通知するところまでを一本通します（P2）。ログイン、リリース前チェック、承認画面はその後に足します。
- 本番を壊さないための制約（§5.3）は最初の段階から入れます。最初に撮るのも本番サイトだからです。
- コードは TypeScript です。Node の型ストリップを使い、ビルドはしません（Node 22.18 以上か 24 で、`node src/x.ts` がそのまま動きます）。`tsc --noEmit` は型チェックだけに使います。tsconfig には `erasableSyntaxOnly: true` を指定し、enum と JSX は使いません。画面の HTML は `hono/html` のタグ付きテンプレートで組みます。
- テストは Node 標準の `node:test` を使い、テスト用のフレームワークは入れません。
- 依存は次に限ります。`playwright` `pixelmatch` `pngjs` `zod` `yaml` `@google-cloud/firestore` `@google-cloud/storage` `@google-cloud/run` `google-auth-library` `hono` `@hono/node-server`。連結成分（近い差分をまとめる処理）と glob は数十行なので自前で書きます。
- パッケージ管理は **npm workspaces** にします。理由は、Node に最初から入っていて、Playwright 公式イメージでも GitHub Actions でも追加のツールが要らないからです。

## 1. リポジトリ構成

```
visual-guardian/
├─ package.json                 # workspaces, scripts (test / typecheck / check:config)
├─ package-lock.json
├─ tsconfig.json                # noEmit, erasableSyntaxOnly, allowImportingTsExtensions
├─ config/sites/*.yaml          # サイト設定（§4.1）
├─ packages/
│  ├─ shared/src/
│  │  ├─ config.ts              # zod スキーマ、YAML 読み込み、サイト単位の configHash
│  │  ├─ models.ts              # Firestore の型、文書 ID・GCS パスの組み立て
│  │  ├─ diff.ts                # pixelmatch → 膨張 → 連結成分 → 判定 → 赤枠画像
│  │  ├─ store.ts               # ロック、冪等な run 作成、finalize、承認の CAS
│  │  └─ release.ts             # 前後の組み合わせ判定、release-status の判定（純粋関数）
│  │  test/*.test.ts
│  ├─ capture/
│  │  ├─ Dockerfile             # Playwright 公式イメージ@digest + fonts-noto-cjk
│  │  ├─ src/main.ts            # Job のエントリ。args[0] = prepare|capture|finalize
│  │  ├─ src/browser.ts         # コンテキスト生成（§5.2-3 と §5.3 のガード一式）
│  │  ├─ src/shoot.ts           # URL 収集、ログイン、安定化撮影、記録
│  │  ├─ src/notify.ts          # Mattermost（fetch + FormData）
│  │  ├─ src/cli.ts             # `vg` コマンド
│  │  └─ test/fixture/*.html, test/*.test.ts
│  └─ web/
│     ├─ Dockerfile             # node:24-slim
│     └─ src/app.ts, iap.ts, views.ts
├─ infra/                       # main.tf iam.tf data.tf run.tf ops.tf variables.tf terraform.tfvars
├─ .github/workflows/ci.yml, deploy.yml
├─ .github/actions/vg/action.yml   # 業務システムのリポジトリから使う composite action
└─ docs/spec.md concept.md implementation-plan.md runbook.md
```

## 2. 実行の仕組み

撮影の起動口は、Cloud Workflows の `vg-run` の 1 か所だけにします。Scheduler、Web 画面、CLI のどれから起動しても同じ経路を通ります。撮影ジョブ `vg-capture` を引数の上書き付きで起動できるのは、Workflows のサービスアカウントだけです。

撮影ジョブは Secret を読めるサービスアカウントで動きます。そのため、上書き付きで起動できる人は、環境変数（たとえば `NODE_OPTIONS`）を差し込んで任意のコードを実行し、Secret の値を読み出せます。これを防ぐのが、この構成の第一の目的です。

`vg-run` は次の順に処理します。

1. **入力の検証**
   - `kind` は列挙値、`siteId` は `^[a-z0-9-]+$`、`env` は `prod|stg` に限ります。
   - 撮影ジョブに渡すのは、検証済みの値から組み立てた `args` だけです。環境変数は上書きしません。
2. **prepare**（撮影ジョブを `args: [prepare, ...]`、task 1 個で起動）
   - 冪等キーから runId を決め、`runs/{runId}` を `create()` で作ります。
   - サイト × 環境のロックを取ります。
   - 撮影対象の URL を集め、シャードの一覧を返します。
   - ロックが取れなければ「実行中です」で終了します。
3. **capture**（`args: [capture, runId]`、`taskCount` はシャード数、`parallelism` は 5）
   - 1 task が 1 シャード（サイト × 環境）を受け持ちます。
   - task の中では、画面幅とロールを順に撮ります。同じサイトへの同時アクセスは 1 のままです。
   - 結果は決まった文書 ID に `set()` で書くので、task が再試行されても上書きになるだけです。
   - 最後に `shards/{shardId}` を書いて、シャードの完了とします。
4. **finalize**（`args: [finalize, runId]`）
   - Workflows は、capture の実行が成功でも失敗でも、終わるのを待ってから finalize を起動します。Cloud Run Admin API のコネクタが、長時間かかる処理の完了を待つためです。
   - 完了していないシャードは「撮影ジョブの失敗」として集計します。
   - `runSummaries/{runId}` を作り、通知し、ロックを解放し、古い基準画像を削除します。
   - 通知は、送ったら `runSummaries` に `notifiedAt` を記録します。再実行しても二重には送りません。
5. **失敗時**
   - どこかで失敗したら、Workflows の `try/except` でロックを解放します。
   - 「撮影が途中で止まりました」を投稿し、`event="run_failed"` のログを出します。

所要時間の見込みは次のとおりです。1 シャードは 100 ページ × 2 画面幅 × 8 秒で約 27 分です。5 シャードを同時に撮るので、毎日の見守りは 30 分前後で終わります。ロックの期限は 2 時間です。Workflows は実行の上限時間を 90 分にし、`finally` でロックを解放します。

完了の監視には、別の起動モードを作りません。Cloud Monitoring のログ不在アラートを使い、`event="daily_completed"` のログが 5:00 までに出ていなければメールします。

## 3. データモデル

### 3.1 Firestore（Native、asia-northeast1）

`baselines` と `locks` 以外は**作成後に書き換えません**（§5.5）。

| コレクション / 文書 ID | 書き換え | 主なフィールド |
|---|---|---|
| `runs/{runId}` | しない | `kind`（daily / release-before / release-after / update-before / update-after）, `env`, `siteIds[]`, `shards[]`, `taskCount`, `idempotencyKey`, `releaseId`, `imageDigest`, `configHashes{site:hash}`, `configSnapshot`, `fixedTime`, `startedAt`, `triggeredBy`, `pairedBeforeRunId`, `state`（started / rejected）, `rejectReason` |
| `runs/{runId}/shards/{siteId}_{env}` | シャード完了後はしない | `status`（ok / failed / skipped）, `urls[]`, `blockedCount`, `requestLogPath`（GCS）, `error`, `pageSeconds` |
| `runs/{runId}/results/{resultId}` | finalize 後はしない（task の再試行による上書きだけ許す） | `url`, `siteId`, `env`, `role`, `viewport`, `status`（changed / unchanged / unconfirmed / first）, `unconfirmedReason`（timeout / http_4xx / http_5xx / denied / login_failed / unstable）, `regions[{x,y,w,h}]`, `heightDelta`, `baselineKey`, `baselineVersion`（比較に使った版）, `images{shot,base,diff}`, `errors{httpStatus,console[],failedResources[]}`, `ignoreCandidates[]`, `firstSeenAt` |
| `runSummaries/{runId}` | `notifiedAt` の追記だけ | `completedAt`, `perSite{changed,unconfirmed,unchanged,first,pending}`, `failedShards[]`, `notifiedAt` |
| `discards/{beforeRunId}` | しない | `at`, `by`, `reason` |
| `baselines/{baselineKey}` | CAS で更新 | `version`（0 は基準なし）, `object`, `generation`, `sourceResultPath`, `approvedBy`, `updatedAt` |
| `approvals/{autoId}` | しない（追記のみ） | `runId`, `resultId`, `siteId`, `env`, `kind`, `decision`（approve / reject / waive）, `comment`, `userSub`, `userEmail`, `at`, `baselineVersionFrom`, `baselineVersionTo` |
| `locks/{siteId}_{env}` | 更新する | `runId`, `workflowExecution`, `expiresAt`（2 時間） |

- **runId**
  - 毎日の見守り: `daily-20261102`（JST の日付が冪等キー）
  - CI から起動: `ci-{workflowRunId}-{runAttempt}-{before|after}`
  - 画面から起動: `ui-{フォーム送信ごとの uuid}`（二度押し対策）
  - CI のキーに attempt を含めるのは、失敗したデプロイの再実行で古い「前」と組にならないようにするためです。
- **resultId**: `{siteId}_{env}_{role}_{viewport}_{pageKey}`。`pageKey` は「パス + クエリ」の sha1 の先頭 16 桁、`role` はログインしないサイトでは `anon` です。
- **baselineKey**: resultId から `pageKey` までを取ったもので、環境（env）を含みます。
- **確認待ちの持ち越し**: 前日の結果（文書 ID が決まっているので 1 回の読み取りで済みます）が同じ `baselineVersion` に対して changed で、まだ承認されていなければ、前日の `firstSeenAt` を引き継ぎます。通知に画像を付けるのは、`firstSeenAt` が今回の実行のものだけです。差し戻した結果も、直るまで確認待ちに数えます。
- **複合インデックス**（`infra/data.tf`）
  - `runs`: `siteIds` array-contains + `kind` + `startedAt` desc
  - `runs`: `releaseId` + `kind` + `startedAt` desc
  - `approvals`: `runId` + `at` desc

### 3.2 GCS（どのバケットも非公開、UBLA、public access prevention、soft delete 0 日）

| バケット | パス | lifecycle |
|---|---|---|
| `{p}-artifacts` | `{public\|confidential}/runs/{runId}/{siteId}/{env}/{role}/{viewport}/{pageKey}/{shot\|base\|diff}.png`、`.../requests/{shardId}.ndjson` | `public/` は 90 日、`confidential/` は 30 日で削除 |
| `{p}-baselines` | `{siteId}/{env}/{role}/{viewport}/{pageKey}/v{version}.png` | なし（削除はアプリが行う） |
| `{p}-config` | `sites.json`（CI が YAML を検証して変換したもの） | なし |
| `{p}-tfstate` | Terraform の state | なし（versioning のみ有効） |

- 比較するときは、比較元の画像を、その実行の artifacts に `base.png` としてコピーします（§6）。
- 古い基準画像の削除は finalize で行います（2 章）。現行の版と違い、かつ次の版のオブジェクトが作られてから 30 日を過ぎたものだけを、`ifGenerationMatch` を付けて削除します。現行の版より大きい版（承認の CAS に失敗して残ったもの）は、作成から 1 日たったら削除します。
- 基準画像を新しい版にするときは、`ifGenerationMatch: 0` を付けて新しい版のファイルを先に作り、その後で Firestore のトランザクションを行います。

## 4. Terraform のリソース（`infra/`、プロジェクトは 1 つ、asia-northeast1）

| 区分 | リソース |
|---|---|
| プロジェクト | `google_project`（作成権限が無ければ組織管理者に作ってもらい、data で参照する）。API は run, workflows, cloudscheduler, firestore, secretmanager, artifactregistry, iap, iam, iamcredentials, sts, logging, monitoring, billingbudgets, cloudresourcemanager, storage |
| Artifact Registry | Docker リポジトリ `vg`。cleanup policy で直近 10 個のイメージを残す |
| GCS | 3.2 の 4 つのバケット |
| Firestore | `google_firestore_database`（(default)、FIRESTORE_NATIVE）と 3.1 のインデックス |
| Secret Manager | `mattermost-bot-token` と、`config/sites/*.yaml` を `yamldecode(file())` で読んで得た `basicAuthSecret` と `roles[].secret` の名前ぶんのシークレット（入れ物だけ）。値は運用チームが `gcloud secrets versions add` で登録する |
| Cloud Run Job | `vg-capture`: イメージはダイジェスト指定、1 vCPU / 2GiB、task timeout 3600 秒、max_retries 1、parallelism 5（2 章）、環境変数 `VG_IMAGE_DIGEST`、`TZ=Asia/Tokyo`、Mattermost の URL とチャンネル ID |
| Cloud Run service | `vg-web`: 最小インスタンス 0、`iap_enabled = true`（IAP を直接つなぐ）、ingress all。invoker は IAP のサービスエージェント（`service-{num}@gcp-sa-iap.iam.gserviceaccount.com`）だけに付ける |
| IAP | 利用者グループに `roles/iap.httpsResourceAccessor` を付ける（`google_iap_web_cloud_run_service_iam_member`） |
| Workflows | `vg-run`（`infra/workflows/vg-run.yaml`。2 章の手順。実行の上限 90 分）。サービスアカウントは `vg-launcher` |
| Scheduler | `vg-daily`（`0 3 * * *` Asia/Tokyo）。Workflow Executions API で `vg-run` を `{"kind":"daily","env":"prod"}` で起動する |
| 監査ログ | `google_logging_project_bucket_config` `vg-audit`（保持 400 日、`locked = true`）と、sink（`jsonPayload.event="approval"`、送信元は vg-web） |
| 監視 | メールの通知チャンネルと、次の 4 つのアラート。(1) Job の実行失敗（`run.googleapis.com/job/completed_execution_count`、result=failed）(2) `event="daily_completed"` のログが毎朝 5:00 までに無い（ログベースの指標の不在アラート） (3) ログ一致 `jsonPayload.event="mattermost_post_failed"` (4) ログ一致 `jsonPayload.event="run_failed"` |
| 予算 | `google_billing_budget`（$50、50%・90%・100% で通知） |
| WIF | プール `github`、プロバイダ `github-actions`。条件は `assertion.repository_owner == "<org>"`。属性 `attribute.repo_ref = assertion.repository + "@" + assertion.ref` |

### 4.1 サービスアカウントと IAM

| SA | 用途 | ロール |
|---|---|---|
| `vg-capture` | 撮影ジョブの実行 | `secretmanager.secretAccessor`（プロジェクト。Secret の値を読めるのはこの SA だけ）、`datastore.user`、artifacts と baselines に `storage.objectAdmin`、config に `storage.objectViewer` |
| `vg-launcher` | Workflows `vg-run` の実行 | `vg-capture` の Job に `run.jobsExecutorWithOverrides`（上書き付きで起動できるのはこの SA だけ）、`datastore.user`（ロックの解放用）、`logging.logWriter` |
| `vg-scheduler` | Scheduler からの起動 | `workflows.invoker` |
| `vg-web` | 画面 | `datastore.user`、artifacts に `storage.objectViewer`、baselines に `storage.objectAdmin`、`workflows.invoker`。Secret と Job へのアクセスは無し |
| `vg-ci` | 業務システムのリポジトリからの起動と状態の問い合わせ | `workflows.invoker`、`datastore.viewer`。WIF で、`attribute.repository` が許可リスト（変数 `ci_repos`）に入っているリポジトリだけが使える |
| `vg-tf-plan` | PR での plan | `viewer`、`iam.securityReviewer`。WIF の条件は `<org>/visual-guardian` の全 ref |
| `vg-deploy` | main でのイメージのビルドと、ジョブ・サービスのイメージ更新 | Artifact Registry に `artifactregistry.writer`、Job と service に `run.developer`、`vg-capture` と `vg-web` に `iam.serviceAccountUser`、config バケットに `storage.objectAdmin`。WIF の条件は `repo_ref == "<org>/visual-guardian@refs/heads/main"` で、GitHub の environment `production` の保護と組み合わせる |
| 運用チームのグループ | 日々の運用 | `run.viewer`、`workflows.invoker`、`workflows.viewer`、`datastore.user`、`storage.objectViewer`、`logging.viewer`、`monitoring.editor`、`cloudscheduler.admin`、`secretmanager.secretVersionAdder`、`secretmanager.viewer`、`iap.httpsResourceAccessor` |
| 利用者のグループ | 画面を見る | `iap.httpsResourceAccessor` だけ |

- 運用チームに `run.developer` と `roles/editor` を付けない理由は、どちらも Job を上書き付きで起動する権限（`run.jobs.runWithOverrides`）を含むからです。これがあると、環境変数を差し込んで Secret の値を読めます（2 章）。
- `vg-deploy` は `vg-capture` として Job を更新できます。そのため、main への push 権限とイメージの中身は、Secret を読める権限と同じ重さで扱います。main はブランチ保護で、レビューを必須にします。
- IAM・API・バケット・Workflows の定義を変える `terraform apply` は、CI では行いません。CI は PR で plan を出すだけにします。apply は、PR をマージした後に、運用チームが手元の認証情報で実行します。CI に owner 相当の権限を持たせないためです。

### 4.2 最初の構築

1. 組織管理者が用意するもの: プロジェクト作成の権限、請求先アカウントの `billing.costsManager`（予算に必要）、組織ポリシーの確認（`gcp.resourceLocations`、`iam.allowedPolicyMemberDomains`、`run.allowedIngress`）。
2. 運用チームが手元の認証情報で `terraform apply` を実行します。最初は local backend で、プロジェクト、API、tfstate バケット、WIF、`vg-tf-plan` と `vg-deploy` の SA を作ります。Job と service は、P1 で作るスタブイメージ（起動したらすぐ正常終了する）で作ります。Scheduler は `paused = true` で作ります。
3. `terraform init -migrate-state` で state を GCS に移します。
4. ログバケットはロックするので、`terraform destroy` では消えません。プロジェクトを消すまで残ります（runbook に書いておく）。

## 5. マイルストーン

工数は 1 人で作業したときの人日です。依存は、そのフェーズを始める前に終わっている必要があるものです。

### P0 準備（1 人日、依存なし）

- **目的**: 作業を止める外部の待ちをなくす。
- **作業**
  - GitHub リポジトリを作る。Settings → Actions → Access を「組織内のリポジトリから利用可」にする
  - 組織管理者に 4.2-1 を依頼する
  - Mattermost の bot アカウントとチャンネルを用意する。本運用用のチャンネルと、試験運用用の運用チーム専用チャンネル
  - 8 章の質問を開発者と顧客に送る
- **完了条件**: `gcloud projects describe <p>` が成功する。bot トークンで `curl -H "Authorization: Bearer $T" $MM/api/v4/users/me` が 200 を返す。

### P1 骨格と基盤（4 人日、依存 P0）

- **目的**: CI とデプロイの経路、データの置き場所を先に用意する。
- **作業**
  - `package.json`、`tsconfig.json`
  - `packages/shared/src/config.ts`: zod スキーマ。`.strict()` で未知のキーを弾きます。`kind: app` で `sitemap` があれば NG。`threshold` の既定値は `minRegionPx: 400`、`pixelThreshold: 0.1`、`dilatePx: 8`（試験運用で調整する値）
  - `config/sites/corp-hp.yaml`（公開の WP 1 サイト）
  - `infra/*.tf`（4 章のうち、監査ログ、監視、予算、IAP 以外）
  - `.github/workflows/ci.yml`、`deploy.yml`（10 章）、`packages/capture/Dockerfile`
  - スタブイメージ（起動して `ok` を出して終了するだけ）。Job と service は、まずこれで作る
  - import の規約: パッケージ間は `@vg/shared` の package `exports` から `.ts` を直接指す。相対 import は拡張子 `.ts` まで書く。tsconfig は `module: nodenext`、`allowImportingTsExtensions`、`noEmit`。tsconfig の `paths` は使わない（Node が解釈しないため）
- **完了条件**
  - `npm test && npm run typecheck && npm run check:config` が通る
  - PR で `terraform plan` が CI から動く。運用チームが手元で apply した後、もう一度 plan を実行すると差分が出ない
  - main にマージすると `deploy.yml` がイメージを push し、Job と service のイメージが新しいダイジェストに替わる
  - capture と web のコンテナをそれぞれ起動し、`@vg/shared` を import するエントリが動く（`docker run <image> node packages/capture/src/main.ts --self-check`）
  - `gcloud run jobs describe vg-capture --format='value(template.template.containers[0].image)'` が `@sha256:` を含む
  - `gcloud storage buckets describe gs://<p>-artifacts --format='value(soft_delete_policy.retentionDurationSeconds)'` が 0 を返す
  - 運用チームのアカウントで `gcloud secrets versions access latest --secret=mattermost-bot-token` を実行すると PERMISSION_DENIED になる

### P2 薄い E2E（1 サイト・本番・PC・毎日・テキスト通知）（6 人日、依存 P1）

- **目的**: 毎朝、Mattermost に結果が 1 行届く状態にする。
- **作業**
  - `capture/src/browser.ts`: §5.2-3 と §5.3 を全て入れる
    - BrowserContext 全体の route で GET/HEAD 以外を中断する（ログイン URL への POST だけ通す）。中断したものは記録する
    - `serviceWorkers: "block"`、`routeWebSocket` で WebSocket を全て拒否する
    - 解析タグ・広告のドメインとパスの一覧
    - User-Agent に `visual-guardian` を含める
    - 同時アクセス 1、ページ間に 1 秒の待ち
  - `capture/src/shoot.ts`
    - サイトマップを再帰的にたどる。include、exclude、maxPages で絞る
    - `clock.setFixedTime(run.fixedTime)` で日時を固定する
    - 最下部までスクロールして戻り、`document.fonts.ready` と画像の読み込み完了を待つ
    - `animations: "disabled"` と mask で撮る
    - 安定化: 2 回撮り、違えば追加で撮る（最大 3 回）。不安定と判定したら、領域の中心で `elementFromPoint` を呼び、ignore の候補にするセレクタを記録する
    - ページの失敗は 2 回まで再試行する
    - HTTP ステータス、コンソールエラー、読み込みに失敗したリソースを記録する
    - 長いページは全画面で撮る。どの高さまで 1 枚で撮れるかは、採用する Chromium の版で、長いフィクスチャを使って実測する。撮れない高さがあれば、その高さからは分割して撮り、つなぎ合わせる
  - `shared/src/diff.ts`（§5.4）
    - 高さが違う 2 枚は、短いほうを固定色で埋めて同じ高さにしてから比べる
    - 領域の面積は、その連結成分に含まれる元の差分画素の外接矩形で測る
  - `shared/src/store.ts`: ロック、冪等な run 作成、finalize
  - `capture/src/main.ts`: prepare、capture、finalize の 3 モード（2 章）
  - `infra/workflows/vg-run.yaml`: 2 章の手順。入力の検証、3 回の Job 起動、`try/except` でのロック解放と失敗の投稿
  - `capture/src/notify.ts`: テキスト投稿のみ（異常なし、変化あり、確認できなかった、初回の撮影、撮影ジョブ自体の失敗）
  - `vg baseline adopt --run <id> --site <id>`: 画面ができるまでの代わり。P3 で画面のボタンから同じ関数を呼ぶ
  - `capture/test/`: 7 章のフィクスチャのテストと、書き込み遮断のテスト
- **完了条件**
  - 手動で起動（`gcloud workflows run vg-run --location=asia-northeast1 --data='{"kind":"daily","env":"prod"}'`）すると、`runs/daily-*` と `runSummaries/daily-*` ができ、GCS に 3.2 の形式で画像が置かれる
  - `vg baseline adopt` の翌朝、Scheduler からの実行で「異常なし」が届く
  - 同じキーでもう一度起動すると、2 つ目の run ができない
  - capture の task を 1 つ、わざと失敗させる（テスト用の存在しないホスト名のサイトを混ぜる）と、finalize が走り、そのシャードが「撮影ジョブの失敗」として通知され、ロックが解放される
  - 運用チームのアカウントで `gcloud run jobs execute vg-capture --update-env-vars X=1` を実行すると PERMISSION_DENIED になる
  - 対象サイトのアクセスログ（または WP の plugin のログ）で、UA が `visual-guardian` のリクエストに GET/HEAD 以外が無い

### P3 結果画面・IAP・承認・監査ログ（8 人日、依存 P2）

- **目的**: 画面で見て、承認できるようにする。
- **進め方**: 次の 2 段に分けます。P3a で画面と IAP の結合を確かめてから P3b に進みます。P3a が終わった時点で、P3b の工数を見積もり直します。
  - P3a（4 人日）: IAP、JWT 検証、トップ・チェック結果・比較の画面、画像の中継
  - P3b（4 人日）: 承認、差し戻し、一括承認、基準の登録、監査ログ、画像付きの通知
- **作業**
  - `web/src/iap.ts`: `x-goog-iap-jwt-assertion` を `google-auth-library` で検証する（署名、issuer `https://cloud.google.com/iap`、audience `/projects/{num}/locations/{region}/services/vg-web`）
  - `web/src/app.ts`、`views.ts`: §5.7 の画面（トップ、チェック結果、比較）。用語は §5.7 に合わせる
  - 画像を中継するエンドポイント: パスの接頭辞を artifacts と baselines に限る
  - 承認、差し戻し、一括承認（1 件ずつ CAS を行い、古くなったものは件数を返す）
  - サイト単位の「この内容を基準にする」: 基準の無い文書を `create()` で作る。1 回の batch は 500 件以下に分ける
  - 承認・差し戻しを Firestore に追記した後、`{"severity":"NOTICE","event":"approval",...}` を stdout に出す
  - Terraform: IAP、監査ログのバケットと sink
  - `notify.ts`: 赤枠画像を最大 3 枚添付する（`POST /api/v4/files` → `POST /api/v4/posts`）。結果画面へのリンクを付ける。持ち越した確認待ちは 1 行にまとめる
  - `web/test/e2e.test.ts`: Firestore emulator に固定のデータを入れ、web をローカルで起動し、Playwright で操作する。IAP の JWT は、テスト用の鍵で署名したものを使う（検証する公開鍵を環境変数で差し替える）。確かめること: 承認すると基準の版が上がる、2 つのタブから同じ結果を承認すると片方が「古くなりました」になる、一括承認、JWT が無いと 401
- **完了条件**
  - `web/test/e2e.test.ts` が CI で通る
  - 組織外のアカウントやログインしていないブラウザで run.app の URL を開くと、拒否されるか Google のログインに飛ぶ
  - ローカルで `curl -H 'x-goog-iap-jwt-assertion: x' localhost:8080/` を実行すると 401 が返る
  - IAP を有効にした後、実際のヘッダの JWT をデコードして audience が設定と一致する
  - 承認すると `baselines/*.version` が 1 増える
  - `gcloud logging read 'jsonPayload.event="approval"' --bucket=vg-audit --location=asia-northeast1 --view=_AllLogs` に承認の記録が出る
  - `gcloud logging buckets describe vg-audit --location=asia-northeast1 --format='value(locked,retentionDays)'` が `True 400` を返す
  - スマホの実機で比較画面を操作できる

### P4 WP 全サイトへの展開と試験運用の開始（3 人日、依存 P3）

- **目的**: 誤報を集め始める。
- **作業**
  - `config/sites/*.yaml`: WP の全サイトを、本番は PC とスマホで追加する。サイトによってはタブレットも
  - スマホの条件: 390px、`isMobile`、`hasTouch`、deviceScaleFactor 1
  - Terraform: 監視、予算
  - Scheduler の `paused` を外す
  - `vg rediff`（10 章）
  - `docs/runbook.md`: サイト追加、STG の通信確認（6 章）、パスワードの更新、基盤の更新、試験運用の記録の付け方
  - 通知先を、変数 `mattermost_channel_id` で運用チーム専用チャンネルにする
- **完了条件**
  - 設定を壊したテスト用サイト（存在しないホスト名）で手動実行すると、Mattermost とメールの両方に失敗が届く
  - Scheduler を止めた日は、5:00 過ぎに「毎日の見守りが完了していない」メールが届く
  - `gcloud billing budgets list --billing-account=<id>` に $50 の予算が出る

### 試験運用（暦の上で 2 週間、運用チームは 1 日 0.25 人日、計 3 人日。P4 の完了後に始め、P5・P6 と並行する）

§7 の試験運用です。利用者のチャンネルには通知しません。

- **毎朝やること**: 「変化あり」と「確認できなかった」を全部見て、`docs/runbook.md` 末尾の表に 1 行ずつ記録します（日付、サイト、ページ、本物か誤報か、原因、対処）。

  | 原因 | 対処 |
  |---|---|
  | 毎回変わる部分 | `ignore` にセレクタを足す（候補は画面に出る） |
  | 描画の細かいずれ | `pixelThreshold` か `dilatePx` を調整する |
  | 小さすぎる変化 | `minRegionPx` を調整する |
  | 遅延読み込みが間に合わない | 待ち方を直す（コードを修正） |
  | WAF に止められた | 8 章の顧客への質問に回す |

- **閾値の調整**: `vg rediff --run <id> --min-region-px 600 --dilate 12` で、保存済みの画像を撮り直さずに比べ直し、誤報と見逃しの件数を比べます。決めた値は YAML の PR で反映します。
- **終了条件**
  - 直近 7 日間の誤報が全サイト合計 2 件以下
  - 表示が安定しないページが全体の 2% 未満
  - 本物の変化を見逃した例が 0 件（Web 担当者の更新履歴と突き合わせる）
- **計測**: `shards.pageSeconds` から 1 ページあたりの秒数を集計し、§8 の費用表を更新します。同時に、毎日の見守りの所要時間とシャードごとの最長時間を確かめ、ロックの期限（2 時間）と Workflows の上限（90 分）に余裕があることを確かめます。

### P5 ログイン撮影と業務システムの追加（4 人日、依存 P3a）

- **作業**
  - `shoot.ts`: ロールごとのログイン。成功の判定は `login.success` の要素が出ること。セッションはメモリ上だけで持ち、ログイン画面は撮りません。失敗したら `login_failed` とします
  - Basic 認証は `httpCredentials` で渡します
  - ログに入力値、Cookie、Authorization を出さないため、構造化ログの出力関数で該当するキーを伏せます
  - 業務システムの YAML を `environments` に `stg` だけ書いて追加し、6 章の STG の通信確認を行います。確認が終わったら本番を足す PR を出します
- **完了条件**
  - フィクスチャのログインのテストが通る
  - STG の通信確認のチェックリストに、開発者と運用チームの承認が PR 上で付いている
  - 本番で最初に撮影したとき、中断したリクエストが想定どおり（ログイン以外の書き込みが 0 件）である

### P6 リリース前チェック・更新前後チェック・CLI・GitHub Actions 連携（6 人日、依存 P3）

- **作業**
  - `shared/src/release.ts`: 「前」と「後」を組にする条件（リリース ID、イメージのダイジェスト、サイト単位の configHash が一致し、24 時間以内で、破棄されていない）と、`releaseStatus()`
  - 「後」の task は、撮る前に `baseUrl` が 200 を返すまで待ちます（最大 10 分）
  - `capture/src/cli.ts`: 9 章の CLI
  - `.github/actions/vg/action.yml`。業務システムのリポジトリから `@v1` で参照するので、このフェーズの終わりに `v1` タグを打つ
  - 画面: 更新前後チェックとリリース前チェック（「前を撮る」「後を撮って比べる」、承認の進み具合、「リリースして大丈夫です」）。「確認不要」の理由を入力する欄（`decision: waive`）
  - 業務システムのリポジトリに 10.2 の手順を入れる PR を出す
- **完了条件**
  - 業務システムの STG デプロイで、結果画面の URL が Actions のログに出る
  - 未承認のまま `vg release-status <sha> --site biz` を実行すると終了コード 1 になり、全件を承認すると 0 になる
  - 「前」から 24 時間を過ぎた「後」が拒否される（単体テストで時計を差し替えて確認）
  - デプロイを失敗させると `discards/{runId}` ができる

### P7 本番運用の開始（2 人日、依存: 試験運用の終了条件を満たし、P5・P6 が終わっている）

- **作業**
  - `mattermost_channel_id` を本運用のチャンネルに切り替える
  - `docs/runbook.md` を仕上げる（月 1 回の基盤更新の手順、パスワードの 90 日ごとの更新、ロックが残ったときの対処）
  - §8 の費用表を実測値で更新する
- **完了条件**
  - 本運用のチャンネルに、3 日続けて毎朝の投稿が届く
  - 運用チームの別のメンバーが、runbook だけを見てサイトを 1 つ追加できる

**合計: 約 34 人日 + 試験運用の暦日 2 週間**（P0 1、P1 4、P2 6、P3 8、P4 3、試験運用 3、P5 4、P6 6、P7 2。並行させれば暦日は短くなります）

## 6. 業務システムを追加するときの確認手順（STG の通信確認）

§7「業務システムの追加時の確認」を具体的な手順にしたものです。`docs/runbook.md` にも同じものを置きます。

1. **開発者**が、`include` の URL ごとに「開いただけでデータが変わらない」ことを確認し、PR に一覧を書きます。ログアウト、ダウンロード、エクスポート、確認メールの送信、既読化の URL は入れません。
2. **開発者**が、撮影用アカウントに関わる STG のデータを記録しておきます。例: 主要テーブルの `max(updated_at)`、既読フラグの件数、操作ログの件数。
3. **運用チーム**が、STG で手動撮影します（`gcloud workflows run vg-run --location=asia-northeast1 --data='{"kind":"update-before","siteId":"biz","env":"stg"}'`。P6 以降は画面の「前を撮る」でもよい）。
4. 実行記録の通信の一覧（`requests/{shardId}.ndjson`。画面からも見られる）を、開発者と一緒に確認します。
   - 中断したリクエスト: ログイン以外の POST、PUT、DELETE があれば、そのページは表示しただけで書き込もうとしています。`include` から外すか、開発者が直します。
   - 許可した GET: `/read` `/mark` `/logout` `/export` `?action=` のように、状態を変えそうなものが無いか。
   - 第一者ドメインの計測: あればサイト設定の遮断対象に足します。
5. **開発者**が手順 2 と同じ項目をもう一度記録し、差を確認します。許してよいのは最終ログイン日時のような変化だけです。
6. PR のチェックリストに、両者が結果を書き込みます。その後、本番を `environments` に足す別の PR を出します。
7. 本番で最初に撮影した後、手順 4 をもう一度行ってから「この内容を基準にする」を押します。

## 7. テスト

| 対象 | 置き場所 | 内容 |
|---|---|---|
| 差分と領域 | `shared/test/diff.test.ts` | pngjs でテスト用の画像を作って確かめる。10×10 の差 → 変化なし、30×30 の差 → 変化あり、5px 離れた 15×15 が 2 つ → 1 つの領域にまとまって変化あり、高さだけ違う → 変化あり、1px のずれ → 変化なし |
| 設定のスキーマ | `shared/test/config.test.ts` | `config/sites/*.yaml` が全て通る。弾くべきもの: `kind: app` で sitemap がある、未知のキー、ロールの `login` 欠落 |
| URL の収集 | `capture/test/urls.test.ts` | 入れ子になったサイトマップ（XML のフィクスチャ）、exclude の glob、maxPages |
| リリースの判定 | `shared/test/release.test.ts` | 組にする条件（期限切れ、ダイジェストや設定の不一致、破棄済み）と、`releaseStatus` の真理値表。時計は引数で渡す |
| 安定化（フィクスチャのサイト） | `capture/test/fixture/` と `stabilize.test.ts` | 静的な HTML。CSS アニメーション、JS のスライダー（`.slider` を ignore）、画面外の `loading=lazy` 画像、`new Date()` を表示する要素、ignore していない乱数色の要素を置く。確かめること: 2 回撮ると一致し安定と判定される、乱数色のページは不安定と判定され候補セレクタが出る、日付の表示が固定した時刻になる |
| 書き込みの遮断 | `capture/test/guard.test.ts` | `node:http` のフィクスチャサーバーに読み込み時の `fetch` POST、`sendBeacon`、`new WebSocket`、`serviceWorker.register`、ログインフォームを置く。サーバー側で数えて、ログイン URL への POST 1 件以外の書き込みが 0 件、WebSocket の upgrade が 0 件、`sw.js` が登録されないことを確かめる。中断したリクエストが記録に残ることも確かめる |
| CAS と排他（Firestore emulator） | `shared/test/store.test.ts` | 同じ版の承認を 2 つ同時に行うと片方が成功し片方が「古い」になる。ロックの同時取得で 1 つだけ取れる。同じキーで run を 2 回作っても 1 つ。shard の完了が同時でも finalize は 1 回 |

CI での実行方法は次のとおりです。

- Playwright のテストは `container: mcr.microsoft.com/playwright:<capture と同じ版>` の中で動かします。
- emulator は `docker run -d -p 8080:8080 gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators gcloud emulators firestore start --host-port=0.0.0.0:8080` で起動し、`FIRESTORE_EMULATOR_HOST` を設定します。

画面の E2E テストは書かず、P3 の完了条件を手で確かめます。emulator は複合インデックスを検査しないので、インデックスの漏れは本番の画面を一通り開いて確かめます。

## 8. 未決事項・リスクと、聞くこと

| §9 の未決事項 / リスク | 対応 | 聞く相手 |
|---|---|---|
| 業務システムに閲覧のみのロールを追加できるか | v1 はブラウザ側の制約と 6 章の確認を条件にリスクを受け入れる。追加できたら、撮影用アカウントをそのロールに替える | 開発者 |
| `include` の一覧と、開いただけでデータが変わらないことの確認 | 6 章の手順 1〜5 | 開発者 |
| 顧客 WP の WAF・セキュリティ plugin | 403 は「アクセスを拒否された」として出す。許可設定が要るサイトが出たら、Cloud NAT と Direct VPC egress を追加する（v1 の Terraform には入れない） | 顧客 |
| STG デプロイに撮影を組み込めるか | 組み込めない場合は、画面の 2 ボタンでリリース ID を入力して使う。本番のゲートは、本番デプロイの手順に `vg release-status` を入れられるかどうかによる | 開発者 |
| 追加: STG と本番で同じ commit SHA を出すか | ゲートはリリース ID が一致する前提。本番が別の SHA（main へのマージコミットなど）でデプロイされると通らない。その場合は、両方のワークフローで同じ値（タグなど）を `--release-id` に渡す | 開発者 |
| 追加: 縦に非常に長いページ | 1 枚で撮れる高さを P2 で実測し、超える場合は分割して撮る | — |
| 追加: 確認待ちの持ち越しの判定 | 同じ版の基準に対して変化が続けば同じものとみなす。確認待ちのページに別の崩れが重なっても、新しい画像は投稿されない。v2 で自動仕分けを入れるときに見直す | — |
| 追加: ログバケットのロック | 一度ロックすると、保持期間を短くすることも削除することもできない。適用前に名前とリージョンを確定する | — |
| 追加: `datastore.user` はコレクション単位で絞れない | 画面を通さずに承認を書き込める SA は vg-web と vg-capture だけ。監査はログバケットで行い、Firestore の記録とずれていないかは月 1 回、目で確かめる | — |

**開発者に聞くこと**

- 閲覧のみのロールを追加できるか
- ロールごとの `include` の一覧と、撮影用アカウントの作成
- STG と本番のデプロイ方式と、使っている CI
- STG と本番で同じ SHA をデプロイしているか
- STG のデータの差を確かめる方法（6 章の手順 2）
- WebSocket が無いと表示が崩れる画面はあるか
- 第一者ドメインに置いている計測の URL
- パスワードの 90 日ごとの変更を誰が行うか

**顧客に聞くこと（WP）**

- 毎日 3:00 ごろ、UA に `visual-guardian` を含むアクセスで撮影してよいか
- WAF やセキュリティ plugin（SiteGuard、Wordfence など）の有無と、許可設定ができるか
- STG の Basic 認証の情報
- サイトマップの場所
- 定期メンテナンスの時間帯

**組織管理者に聞くこと**

- プロジェクト作成の権限
- 予算アラートのための請求先アカウントの権限
- 組織ポリシーの制約（4.2-1）
- Mattermost の bot の作成

## 9. `vg` CLI

起動は `node packages/capture/src/cli.ts <cmd>` です。業務システムのリポジトリからは composite action で呼びます。必要な環境変数は `VG_PROJECT`、`VG_REGION`、`VG_WEB_URL` で、認証は ADC（WIF）を使います。

```
vg capture --kind <release-before|release-after|update-before|update-after>
           --site <id> --env <stg|prod> [--release-id <sha>] --key <idempotencyKey>
           [--wait] [--timeout 60m]
    Workflows の vg-run を起動する（Firestore には書かない）。--wait を付けた場合は、Workflows の実行が終わるまで待つ。
    待ち終わったら runSummaries/{runId} を読み、結果画面の URL を出力する。
    終了コード 0: 撮影と比較が完了した（違いの有無は問わない）。$GITHUB_OUTPUT に url=... を書く
    終了コード 1: 起動を拒否された（実行中です／組にする「前」が無いか期限切れ）、または撮影が完了しなかった
    終了コード 2: 引数・権限・通信のエラー、またはタイムアウト

vg release-status <sha> --site <id> [--env stg] [--json]
    その SHA の最新の release-after の run について判定する。
    終了コード 0: 「リリースして大丈夫です」（§5.5 の条件を満たす）
    終了コード 1: 満たさない（承認待ち・差し戻しがある、確認できなかったページに理由が無い、run が無い、撮影中）
    終了コード 2: 引数・権限・通信のエラー
    --json: {"ok":false,"site":"biz","releaseId":"<sha>","runId":"ci-...-after","url":"https://...",
             "changed":{"total":5,"approved":3,"rejected":1,"pending":1},
             "unconfirmed":{"total":2,"waived":1},"reasons":["承認待ち 1 件","差し戻し 1 件","理由のない確認できなかったページ 1 件"]}

vg release-discard --key <idempotencyKey> --site <id> --env stg   # discards/{beforeRunId} を作る（何度実行しても同じ結果）
vg baseline adopt --run <runId> --site <id>                       # 初回の基準登録（P3 以降は画面と共用）
vg rediff --run <runId> [--min-region-px N] [--dilate N] [--pixel-threshold X]   # 再判定のみ。何も書き込まない
vg config check | vg config build --out sites.json                # CI 用
```

`release-discard` は Firestore に書きます。そのため `vg-ci` はこのコマンドを Workflows（`kind: discard`）経由で実行し、`vg-ci` に書き込み権限を持たせません。

## 10. GitHub Actions

### 10.1 このリポジトリ

- `ci.yml`（PR で実行）
  - `npm ci`、typecheck、`node --test`、`vg config check`
  - Playwright コンテナでのテスト、Firestore emulator でのテスト
  - `terraform fmt -check`、`validate`、`vg-tf-plan` での plan
- `deploy.yml`（main で実行、environment `production`）
  - capture と web のイメージをビルドし、Artifact Registry に push する（ダイジェストを取得）
  - `vg config build` で作った `sites.json` を `gs://<p>-config/` にアップロードする
  - `gcloud run jobs update vg-capture --image ...@sha256:...` と `gcloud run services update vg-web --image ...@sha256:...`。Terraform 側では、Job と service の `image` を `lifecycle { ignore_changes }` にして、イメージの更新を CI に任せる（4.1 の apply を手元で行う方針と両立させるため）

### 10.2 業務システムのリポジトリ: STG デプロイ（前を撮る → デプロイ → 後を撮る）

```yaml
jobs:
  deploy-stg:
    runs-on: ubuntu-latest
    permissions: { contents: read, id-token: write }
    concurrency: { group: deploy-stg, cancel-in-progress: false }
    env:
      VG_ARGS: --site biz --env stg --release-id ${{ github.sha }} --key ${{ github.run_id }}-${{ github.run_attempt }}
    steps:
      - uses: actions/checkout@v4
      - uses: google-github-actions/auth@v2
        with:
          workload_identity_provider: ${{ vars.VG_WIF_PROVIDER }}
          service_account: ${{ vars.VG_CI_SA }}
      - name: デプロイ前を撮る
        uses: <org>/visual-guardian/.github/actions/vg@v1
        with: { args: "capture --kind release-before ${{ env.VG_ARGS }} --wait" }
      - name: Deploy to STG
        id: deploy
        run: ./scripts/deploy-stg.sh
      - name: デプロイ後を撮って比べる
        id: after
        uses: <org>/visual-guardian/.github/actions/vg@v1
        with: { args: "capture --kind release-after ${{ env.VG_ARGS }} --wait" }
      - run: echo "結果画面 ${{ steps.after.outputs.url }}" >> "$GITHUB_STEP_SUMMARY"
      - name: デプロイ失敗時は「前」を破棄
        if: (failure() || cancelled()) && steps.deploy.outcome != 'success'
        uses: <org>/visual-guardian/.github/actions/vg@v1
        with: { args: "release-discard ${{ env.VG_ARGS }}" }
```

### 10.3 業務システムのリポジトリ: 本番デプロイのゲート

```yaml
jobs:
  vg-gate:
    runs-on: ubuntu-latest
    permissions: { contents: read, id-token: write }
    steps:
      - uses: google-github-actions/auth@v2
        with:
          workload_identity_provider: ${{ vars.VG_WIF_PROVIDER }}
          service_account: ${{ vars.VG_CI_SA }}
      - uses: <org>/visual-guardian/.github/actions/vg@v1
        with: { args: "release-status ${{ github.sha }} --site biz" }   # 0 以外ならここで止まる
  deploy-prod:
    needs: vg-gate
    # ...
```

### 10.4 `.github/actions/vg/action.yml`（要点）

action を取得したときにリポジトリ全体が展開されるので、別途 checkout しなくてもソースを参照できます。

```yaml
inputs: { args: { required: true } }
outputs: { url: { value: ${{ steps.vg.outputs.url }} } }
runs:
  using: composite
  steps:
    - uses: actions/setup-node@v4
      with: { node-version: 24 }
    - id: vg
      shell: bash
      working-directory: ${{ github.action_path }}/../../..
      env: { ARGS: "${{ inputs.args }}", VG_PROJECT: "<p>", VG_REGION: asia-northeast1, VG_WEB_URL: "https://vg-web-xxxx.a.run.app" }
      run: |
        npm ci --omit=dev --workspace packages/capture --include-workspace-root --silent
        node packages/capture/src/cli.ts $ARGS
```

## 11. v1 で作らないもの（§3）

| 項目 | 扱い | 理由 |
|---|---|---|
| 意図した変更と意図しない変更の自動仕分け | v2 | 閾値を実データで決める必要がある。v1 は一括承認で手間を減らす |
| WP 更新時の自動実行 | v2 | 顧客 WP に plugin を入れることへの合意が要る |
| 自動ロールバック | 対象外 | 本番を書き換えない原則と衝突する |
| 月次レポート | v2 | データは v1 から Firestore に残る |
| 表示の遅さ、差分の自然言語説明、傾向分析 | v2 | |
| URL を入れるだけでサイト追加 | 対象外 | 設定ファイルへの PR で追加する |
| チャットで問い合わせ | 対象外 | |
| 画面上で無視する領域を描いて指定 | 対象外 | CSS セレクタで指定する（レスポンシブで座標がずれる） |
| 権限の区分（閲覧のみ・承認者） | 対象外 | v1 は IAP を通った全員が承認できる |
| Cloud NAT による送信元 IP の固定 | 必要になったら | 許可設定が要るサイトが出てから入れる（月 $30 前後） |
