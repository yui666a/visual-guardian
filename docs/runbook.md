# visual-guardian 運用手順（runbook）

この手順書は、本システムの GCP の構築とデプロイを、運用チームとデプロイ担当が手元で行う手順を定めます。設計の理由は `docs/implementation-plan.md`（以下「計画」）の 4 章と 10 章にあります。

例の値は次のとおりです。手元の値に読み替えてください。

| 例 | 意味 |
|---|---|
| `vg-example-123456` | プロジェクト ID（`infra/terraform.tfvars` の `project_id`） |
| `asia-northeast1-docker.pkg.dev/vg-example-123456/vg` | Artifact Registry のリポジトリ（以下 `<AR>`） |

## 1. 端末の準備

デプロイ担当の端末に、次のものを用意します。

- コマンド: `terraform`（1.16 以上 2.0 未満）、`gcloud`、`docker`（buildx を含む）、`node`（`package.json` の `engines` の版。`.ts` をそのまま実行します）、`pnpm`、`jq`
- 依存: リポジトリのルートで `pnpm install --frozen-lockfile`
- 認証: `gcloud auth login` と `gcloud auth application-default login`。Terraform は後者の認証情報で `vg-tf-admin` を借ります
- git 管理外のファイル（公開リポジトリに置けないため、デプロイ担当が手元に持ちます）
  - `infra/terraform.tfvars`: `infra/terraform.tfvars.example` を写して値を入れます
  - `config/sites/*.yaml`: サイト設定（`example.yaml` は書式の見本で、撮影しません）
  - `config/mattermost-users.yaml`: メールから Mattermost の利用者 ID への対応表。空でも `users: {}` と書いたファイルを置きます（`vg config build` はファイルが無いと失敗します）。メールは小文字で書きます

2 名のデプロイ担当の手元の設定をどう揃えるかは、issue #1 で決めます。それまでは、`scripts/deploy.sh` が出す設定の差と `terraform plan` を見て、知らない追加・変更・削除があれば止めてください。

`infra/*_override.tf` は ignore していません。残っていると `scripts/deploy.sh` が止まります。

## 2. 最初の構築（計画 4.2）

### 前提

組織管理者に、次のものを依頼済みであること（計画 4.2-1）。

- 段 A を行う人に、組織かフォルダの `roles/resourcemanager.projectCreator` と、請求先アカウントの `roles/billing.user` を一時的に付けること（プロジェクトを作り、請求先アカウントにつなぐため）
- P4 の前までに、請求先アカウントの `roles/billing.costsManager` を `vg-tf-admin` に付けること（請求先アカウント単位の予算を Terraform で作るため。P1 の構築には要らない。P4 で予算をこのプロジェクトだけに限るなら、プロジェクトの owner で作れるので要らない）
- 組織ポリシーの確認（`gcp.resourceLocations`、`iam.allowedPolicyMemberDomains`、`run.allowedIngress`）。あわせて `iam.disableServiceAccountKeyCreation` を有効にしてもらいます（`vg-tf-admin` は owner なので、鍵を作れると、借りる権限を外した人も鍵で使い続けられるため）

### 段 A: プロジェクトと土台（組織管理者から借りた権限、手元の state）

1 章の `infra/terraform.tfvars` を用意してから行います。

```sh
cat > infra/backend_override.tf <<'EOF'
terraform {
  backend "local" {}
}
EOF
terraform -chdir=infra init
Z=sha256:0000000000000000000000000000000000000000000000000000000000000000
terraform -chdir=infra apply -var capture_digest=$Z -var web_digest=$Z \
  -target=google_project.vg \
  -target=google_project_service.apis \
  -target=google_storage_bucket.tfstate \
  -target=google_artifact_registry_repository.vg \
  -target=google_service_account.tf_admin \
  -target='google_project_iam_member.project["tf_admin/owner"]' \
  -target=google_service_account_iam_member.deployers
```

`capture_digest`・`web_digest` は対象のリソースが使わないので、0 を並べた値を渡します。`-target` は依存先もたどるので、`vg-ops`・`vg-launcher`・`vg-scheduler`・`vg-web` のサービスアカウントと、カスタムロール `vgJobWatcher`・`vgSecretEditor` もここで作られます（`project_roles` の map がそれらを参照するため。段 C で作るものと同じです）。

組織管理者がプロジェクトを作った場合（`create_project = false`）は、`-target=google_project.vg` を外します。このときは projectCreator と billing.user の代わりに、組織管理者が段 A・B を行う人にそのプロジェクトの `roles/owner` を一時的に付けます。段 D では、組織管理者と段 A・B を行った人の `roles/owner` を、それぞれ 1 行目のコマンドで外し（`--member` を替えて 2 回）、確認のコマンドはデプロイ担当が行います（`vg-tf-admin` を借りられるのはデプロイ担当だけのため）。

### 段 B: 手作業

1. IAP のサービスエージェントを作ります。段 C で `vg-web` の invoker に付けるので、その前に要ります。

   ```sh
   gcloud beta services identity create --service=iap.googleapis.com --project=vg-example-123456
   ```

2. `mattermost-bot-token` を作ります（3 章）。版の番号を `infra/terraform.tfvars` の `mattermost_token_version` に書きます。

3. スタブのイメージを push します。1 回のビルドに 2 つのタグを付けます（2 回ビルドすると、ダイジェストが食い違うことがあるため）。

   ```sh
   gcloud auth print-access-token | docker login -u oauth2accesstoken --password-stdin https://asia-northeast1-docker.pkg.dev
   docker buildx build --platform linux/amd64 -f packages/stub/Dockerfile \
     -t <AR>/vg-capture:stub -t <AR>/vg-web:stub --push .
   docker logout https://asia-northeast1-docker.pkg.dev
   gcloud artifacts docker images describe <AR>/vg-capture:stub --format='value(image_summary.digest)'
   gcloud artifacts docker images describe <AR>/vg-web:stub --format='value(image_summary.digest)'
   ```

   2 つのダイジェストが同じであることを確かめ、控えます。

4. state を GCS に移します。

   ```sh
   rm infra/backend_override.tf
   terraform -chdir=infra init -migrate-state -backend-config=bucket=vg-example-123456-tfstate
   ```

### 段 C: 全体の apply（`vg-tf-admin` を借りる）

段 C からは、デプロイ担当が自分の端末で行います（`vg-tf-admin` を借りられるのはデプロイ担当だけのため）。段 B と別の端末なら、1 章の準備をしてから始めます。

```sh
export GOOGLE_IMPERSONATE_SERVICE_ACCOUNT=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
terraform -chdir=infra init -backend-config=bucket=vg-example-123456-tfstate
S=<段 B で控えたスタブのダイジェスト>
terraform -chdir=infra apply -var capture_digest=$S -var web_digest=$S
unset GOOGLE_IMPERSONATE_SERVICE_ACCOUNT
```

手で `terraform apply` するのは、この 1 回だけです。以後は `scripts/deploy.sh` から行います（ダイジェストの変数を取り違えないため）。シークレットや IAM の反映を待たずに Job を作ろうとして失敗したときは、もう一度実行します。

### 段 D: 作った人の owner を外す

プロジェクトを作った人には、`roles/owner` が自動で付きます。運用チームに基本ロールを付けないので（計画 4.1）、外します。

```sh
gcloud projects remove-iam-policy-binding vg-example-123456 --member=user:<作った人> --role=roles/owner \
  --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
gcloud projects get-iam-policy vg-example-123456 --flatten='bindings[].members' \
  --filter='bindings.role=roles/owner' --format='value(bindings.members)' \
  --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
```

2 つ目のコマンドの出力が `serviceAccount:vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` だけであることを確かめます（owner を外した後は自分の権限では読めないので、`vg-tf-admin` を借ります）。

続けて、プロジェクトに付いた全てのロールを出します。

```sh
gcloud projects get-iam-policy vg-example-123456 \
  --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com \
  --flatten='bindings[].members' --format='table(bindings.role,bindings.members,bindings.condition.title)'
```

Terraform が付けたもの（`infra/iam.tf`。`vg-cap-*` のシークレットの付与は条件付き）と Google のサービスエージェントだけであることを確かめます。

フォルダや組織から継承した権限は、`vg-tf-admin` の権限では読めません。組織の `roles/cloudasset.viewer` と `roles/iam.roleViewer`（カスタムロールの中身を読むため）を持ち、Cloud Asset API を有効にしたプロジェクトで `serviceusage.serviceUsageConsumer` を持つ組織管理者に、次の 2 つのコマンドを自分の権限で実行してもらい、結果を受け取ります（1 回に問える権限は 10 個までなので 2 回に分けます）。ロールの名前ではなく権限で問うのは、同じ結果に届くロール（カスタムロールを含む）を一覧で取りこぼさないためです。

```sh
for P in \
  'resourcemanager.projects.setIamPolicy,iam.serviceAccounts.getAccessToken,iam.serviceAccounts.setIamPolicy,iam.serviceAccounts.actAs,iam.serviceAccountKeys.create,iam.roles.update' \
  'run.jobs.runWithOverrides,run.jobs.update,workflows.workflows.update,secretmanager.versions.access,datastore.entities.update,storage.objects.create'; do
  gcloud asset analyze-iam-policy --organization=<組織 ID> --billing-project=<Cloud Asset API を有効にしたプロジェクト> \
    --full-resource-name=//cloudresourcemanager.googleapis.com/projects/vg-example-123456 \
    --permissions="$P" --expand-groups --expand-resources
done
```

両方の結果で、どれかの権限に届く主体が、次のものだけであることを確かめます。

- 組織管理者
- `vg-tf-admin`（owner）
- デプロイ担当（`deployers`。`vg-tf-admin` の `serviceAccountTokenCreator` で `iam.serviceAccounts.getAccessToken` に届く）
- `infra/iam.tf` が付けたサービスアカウント（`vg-ops`・`vg-web`・`vg-launcher` の `datastore.user`、`vg-launcher` の `run.jobsExecutorWithOverrides`、`vg-cap-*` の条件付きの `secretmanager.secretAccessor`、`mattermost-bot-token` の `vg-ops`・`vg-web` の `secretmanager.secretAccessor`、`vg-ops` などのバケットの付与）
- Google のサービスエージェント

これ以外の主体がいると、上書き付きの起動で環境変数を差し込んで Secret を読めるか、`vg-run` や撮影ジョブの定義を書き換えられるか、Firestore や設定・tfstate のバケットに書けるか、自分に権限を付け直せます（計画 4.1）。見つけたら、組織管理者に外してもらいます。

あわせて、段 A のために借りた `projectCreator` と `billing.user` を、組織管理者に外してもらいます。

### スタブの間の確認

段 C の後、段 E の前に、計画 P1 の完了条件の 8 番目（終わっていない撮影ジョブの実行の引数）と 11 番目（`vg-run` から起動した実行名、取り消し、`ACTIVE`）を確かめます。段 E で撮影ジョブが本物のイメージに替わると、待つ引数（`--sleep=`）を受け付けないためです。

リポジトリの `vg-run.yaml` は本物で、`sleepSeconds` を受け付けません。P1 のスタブの `vg-run.yaml` をデプロイ担当が一時的にデプロイして確かめ、段 E の `scripts/deploy.sh`（Terraform）で本物に戻します。

```sh
stub=$(mktemp)
git show 7a96299:infra/workflows/vg-run.yaml > "$stub"
gcloud workflows deploy vg-run --location=asia-northeast1 --project=vg-example-123456 \
  --source="$stub" \
  --service-account=vg-launcher@vg-example-123456.iam.gserviceaccount.com \
  --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
rm "$stub"
gcloud workflows execute vg-run --location=asia-northeast1 --project=vg-example-123456 \
  --data='{"siteId":"<サイト id>","env":"prod","sleepSeconds":600}'
```

`execute` は実行を作ってすぐ戻るので、待っている 600 秒のあいだに、撮影ジョブの実行の引数、取り消し、Workflows の実行の `ACTIVE` を確かめます。

`vg-run` の実行が `ACTIVE` でなくなったら（`gcloud workflows executions list vg-run --location=asia-northeast1 --project=vg-example-123456` で確かめる）、Firestore の `locks` コレクションに文書が残っていないことを確かめます。スタブは、Workflows の実行を取り消したとき、撮影ジョブの状態を読めずに失敗したとき、4 時間の上限に達したときに、自分の書いたロックを消さずに終わります。残ったままだと、P2 の撮影がそのサイトで動きません。

人のアカウントは Firestore に書けないので、デプロイ担当が `vg-tf-admin` を借りて確かめ、消します。

```sh
T=$(gcloud auth print-access-token --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com)
D='https://firestore.googleapis.com/v1/projects/vg-example-123456/databases/(default)/documents'
curl -s -H "Authorization: Bearer $T" "$D/locks"
curl -s -X DELETE -H "Authorization: Bearer $T" "$D/locks/<サイト id>_<環境>"
unset T
```

1 つ目の curl で残っている文書を出し、残っていれば 2 つ目で消します。

確かめ終わってから段 E に進みます。段 E の `scripts/deploy.sh` が Terraform で `vg-run` をリポジトリの本物に戻すので、スタブのまま毎日の見守り（`vg-daily`）を動かすことはありません（`vg-daily` は `daily_paused` を外すまで止まっています）。

### 段 E: ベースイメージと最初のデプロイ

1. `scripts/build-base.sh` でベースイメージを作ります。出力された `ARG BASE_DIGEST=...` の行で `packages/capture/Dockerfile` の同じ行を置き換える PR を出し、レビューを経てマージします。
2. main を取り、4 章の手順で `scripts/deploy.sh` を実行します。
3. `vg-run` がリポジトリの本物に戻ったことを確かめます。出力が 1 以上なら本物です（スタブの間の確認で入れたスタブには `validate_input` がありません）。

   ```sh
   gcloud workflows describe vg-run --location=asia-northeast1 --project=vg-example-123456 \
     --format='value(sourceContents)' | grep -c validate_input
   ```

   0 なら、`scripts/deploy.sh` が `vg-run` を更新し終える前に、途中で止まったか apply が失敗しています。出力の最後に表示された理由を見ます。apply が `vg-run` の定義を拒んだ（Workflows がデプロイの時点で構文を拒んだなど）ときは、流し直しても直らないので、`infra/workflows/vg-run.yaml` を直す PR をマージしてから流し直します。それ以外は「止まったとき」に従って片付けてから流し直します。流し直して deploy.sh が最後まで成功しても 0 のままなら、`terraform plan` に `google_workflows_workflow.vg_run` の変更が出るかを確かめます（出なければ、gcloud で入れたスタブとの差を Terraform が見ていない。「スタブの間の確認」の `gcloud workflows deploy` と同じフラグ（`--location`・`--project`・`--service-account`・`--impersonate-service-account`）で、`--source=infra/workflows/vg-run.yaml` を入れ直します）。

### 消すとき

`terraform destroy` は、次のもので止まります。

- `vg-ops`・`vg-ingest`・`vg-web` と Workflows の `vg-run` の `deletion_protection`、バケットの `force_destroy = false`（中身のあるバケット）
- 監査ログのバケット（P3）はロックするので、プロジェクトを消すまで残ります

## 3. `mattermost-bot-token`

Terraform はこのシークレットを作らず、IAM だけを付けます（計画 4 章）。値は標準入力から渡し、シェルの履歴に残さないでください。

### 作る

```sh
gcloud secrets create mattermost-bot-token --replication-policy=user-managed --locations=asia-northeast1 --project=vg-example-123456
read -rs T && printf '%s' "$T" | gcloud secrets versions add mattermost-bot-token --data-file=- --project=vg-example-123456; unset T
```

2 つ目のコマンドは、入力を表示せずにトークンを読みます（貼り付けて Enter）。出力された版の番号を `mattermost_token_version` に書きます。

### トークンを替える

1. 同じ手順で版を足します。運用チームは `vgSecretEditor` で版を足せますが、値は読めません。
2. デプロイ担当の 2 名とも、手元の `infra/terraform.tfvars` の `mattermost_token_version` を新しい番号に替えます。片方だけ替えると、もう 1 人のデプロイで古い版に戻ります。
3. デプロイ担当が `scripts/deploy.sh --infra-only` で反映します。
4. 反映を確かめてから、デプロイ担当が古い版を無効にします。

   ```sh
   gcloud secrets versions disable <古い版の番号> --secret=mattermost-bot-token --project=vg-example-123456 \
     --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   ```

## 4. デプロイ担当の手順（計画 10.2）

### どれを使うか

| 変えたもの | コマンド |
|---|---|
| コード | `scripts/deploy.sh` |
| サイト設定・`config/mattermost-users.yaml` だけ | `scripts/deploy.sh --config-only` |
| IAM・Terraform・`mattermost_token_version` だけ | `scripts/deploy.sh --infra-only` |
| サイトの追加 | `scripts/deploy.sh --infra-only` で撮影ジョブとサービスアカウントを作ってから、`scripts/deploy.sh --config-only`（`--config-only` だけでは新しいサイトの撮影ジョブが無く、撮影が失敗します） |
| サイトの削除 | 手元の `config/sites/` からそのサイトの YAML を消し、追加と逆の順に、先に `scripts/deploy.sh --config-only` で今の設定から外してから、`scripts/deploy.sh --infra-only` で撮影ジョブとサービスアカウントを消します（逆にすると、そのあいだの撮影が、撮影ジョブの無いサイトで失敗します）。コードの変更と同じデプロイに含めません（通常のデプロイは撮影ジョブを消してから設定を切り替えるので、疎通確認で止まると、設定にあるのに撮影ジョブの無いサイトが残ります） |

毎日の見守りの時間帯（3:00〜5:00）を避けます。`--unlock` 以外は、ロックを取る前に `vg config build` で手元の設定を確かめるので、`config/mattermost-users.yaml` を含めて設定が正しいことが前提です。

### 実行する

1. main の最新を取り、CI が通っていることを GitHub で確かめます。
2. スクリプトを実行します。スクリプトは `vg-tf-admin` を借りて動きます。
3. 設定の差（`--infra-only` ではサイトの差）と `terraform plan` が出たら、知らない追加・変更・削除が無いことを確かめて `yes` を入力します。

### 止まったとき

| 表示 | すること |
|---|---|
| HEAD が origin/main と一致しない、未コミットか未追跡のファイルがある | main の最新を取り、手元の変更を片付けてから実行し直します |
| `*.auto.tfvars` などがある | Terraform だけが別の値を読むので、消してから実行し直します |
| 別のデプロイがロックを持っている | 表示された持ち主に連絡します |
| 実行中の run か組にできる「前」がある | 一覧の撮った人（`triggeredBy`）と最新の「後」を見て、本人に確かめます。デプロイで「前」が使えなくなってよければ `--force` を付けて実行し直します |
| 実行中の run と「前」を確かめられない | `--force` でも続けません。時間をおいて実行し直します。最初の構築の直後は、Firestore の複合インデックスの作成が終わるまで（数分）この表示で止まることがあります |
| 実行中の run が終わらない（`--infra-only`） | 60 分待っても終わらない run を確かめます（運用チームの `vg-run` の `unlock`） |
| `--config-only` で、今のイメージの `vg-ops` が `--self-check` に失敗した | イメージは変えていません。今動いている版そのものが壊れているので、直した版をマージして `scripts/deploy.sh` を実行します |
| vg-web が Ready でない、`vg-ops --self-check` が失敗した（通常のデプロイ） | apply は済んでいて、Job と service はもう新しいイメージで動いています（`sites/active` だけが前の世代のままです）。次の毎日の見守り（3:00）までに、main でその変更を revert するか直した版をマージして、`scripts/deploy.sh` を実行し直します（`--infra-only` は今のイメージ、つまり失敗した版のまま apply するので、戻すのには使えません） |
| ロックが残りました | 下の「ロックを外す」 |
| デプロイのロックが外されています・別の人が取り直しています | 誰かが `--unlock` しました。`sites/active` は前の世代のままです（通常のデプロイで apply の後なら、Job と service はもう新しいイメージです）。ロックの持ち主に確かめてから、`scripts/deploy.sh` を流し直します |
| 切り替えは済んでいます。ロックが自分のものと確かめられないので、古い世代の削除だけを飛ばしました | デプロイは終わっています（終了コードは 0）。残った世代は次のデプロイが消します |
| `sites/active` の書き込みで `412`（Precondition Failed）などのエラー | 切り替えの直前に別の書き込みがありました。`sites/active` は前の世代のままです（通常のデプロイなら apply は済んでいて、Job と service はもう新しいイメージです。`--config-only` はイメージも Terraform も変えていません）。ほかのデプロイが動いていないことを確かめてから、同じモードで流し直します |
| 環境変数 `TF_...` があります | シェルに Terraform の環境変数が残っています。`unset` してから実行し直します。`TF_CLI_CONFIG_FILE` の中身（provider の mirror など）が要るなら、`~/.terraformrc` に移します |
| `Error acquiring the state lock`（Terraform） | apply の途中で端末が落ちると、Terraform の state のロックが残ります。表示された Lock ID を、ほかのデプロイ担当が動かしていないことを確かめてから、`GOOGLE_IMPERSONATE_SERVICE_ACCOUNT=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com terraform -chdir=infra force-unlock <Lock ID>` で外します（デプロイのロックとは別のものです） |
| 古い設定の世代を消せませんでした | デプロイは終わっています。残った世代は次のデプロイが消します |

### 毎日の見守り（`vg-daily`）を動かす

`vg-daily` は Terraform の変数 `daily_paused`（既定 `true`）で止めてあります。最初の撮影で基準画像を作ってから（計画 P2）、次の手順で動かします。

1. デプロイ担当の 2 名とも、手元の `infra/terraform.tfvars` に `daily_paused = false` を書きます。片方だけ書くと、もう 1 人のデプロイで既定の `true` に戻り、`vg-daily` が止まります。`vg-check-daily` を動かす P4 までは `daily_overdue` も出ないので、止まったことに気づく手がかりは朝の投稿が来ないことだけです。
2. `scripts/deploy.sh --infra-only` で反映します。表示される `terraform plan` に `vg-daily` の `paused` の変更が出るのは、`daily_paused` を変えたときと、`gcloud` で Scheduler を一時停止・再開したままのときだけです。`daily_paused` を変えていないのに `paused` の変更が出たら、向きにかかわらず `yes` を押さずに止め、2 名の `terraform.tfvars` の `daily_paused` が意図どおり揃っているか（片方に書き忘れていないか）と、誰がなぜ `gcloud` で止めた・動かしたかを確かめます。
3. `gcloud scheduler jobs describe vg-daily --location=asia-northeast1 --project=vg-example-123456` で `state: ENABLED` を確かめます。

止めるときは、2 名とも `daily_paused = true` に戻してから同じ手順で反映します。

デプロイ担当を替えるときと、端末を作り直して `terraform.tfvars` を例から写したときも、`daily_paused` に今の 2 名と同じ値を書きます。例のままでは既定の `true` になり、動かしている `vg-daily` が次のデプロイで止まります。

### `vg-run` の失敗を見る

撮影の種類（`daily` など）の `vg-run` は、途中で例外になっても、`unlock` で後始末をしてから値（`outcome: error`）を返して終わります。そのため Workflows の実行の一覧では「成功」と表示されます。エラーは、Cloud Logging で `resource.type="workflows.googleapis.com/Workflow" severity>=ERROR` のログを見ます。ログの `event`（`workflow_error`・`cleanup_failed`・`ingest_cancel_failed`・`stop_failed`）と `error` に理由が出ます。Workflows の ERROR のアラートは P4 で監視を作ってから届き、それまでは check-daily も動いていません。毎日の見守りの朝の投稿が来なかった日と、「撮影が途中で止まりました」が届いた日は、このログを見ます。

ERROR のログを見たら、そのログを出した Workflows の実行が一覧で動作中でなくなるのを待ってから、`vg-run` を `kind: unlock` で起動します（計画 2.2・9 章）。`runId` は、同じ実行の `workflow_error` のログに出ます（`stop_failed` などには出ません）。見つからなければ、`siteIds` と `env` で起動します。unlock は、持ち主の実行が動いていれば何もせず、終わっていればロックを外し、残ったロックと run の状態を返します。

```sh
gcloud workflows run vg-run --location=asia-northeast1 --project=vg-example-123456 \
  --data='{"kind":"unlock","runId":"<ログの runId>"}'
```

実行の一覧で「失敗」と表示されたときは、まず実行のエラー（`gcloud workflows executions describe`）を見ます。撮影の種類で、エラーが入力の検証の拒否（`invalid_input`。何も起動していません）でなければ、後始末が済んでいない（撮影のロックが残りうる）ので、上と同じく `kind: unlock` で外します。`check-daily` と `unlock` の種類は、入力の検証で拒んだときと、vg-ops の起動・実行や結果の読み取りが失敗したときに失敗と表示されます。エラーが `ops_failed` なら vg-ops の実行（Cloud Run Jobs の `vg-ops`）のログで理由を見ます。

### P2 の手動の操作

以下の例のプロジェクト ID（`vg-example-123456`）は、自分の環境の値に置き換えます。`--project` を省くと、gcloud の既定のプロジェクト（別の組織を向いていることがある）を見て、一覧が空に見えます。

#### unlock の結果を読む

`runId` を指定したときは、戻り値の `locks` に、指定した `runId` が残っていなければ解放済みです（解放の後に別の run がロックを取ると、そこには別の `runId` が入ります）。`siteIds` と `env` で指定したときは、`locks` を見ても、どの run を後始末したかは分かりません。vg-ops のログの `event="unlock_site"` の `runId` と `outcome`（`done`・`no_lock`・`live`・`unknown`・`error` など）をサイトごとに見ます。

解放されていなければ、vg-ops のログの `event="unlock_skipped"` の `liveness` と `reason` を見ます。vg-ops が 1 で終わったときは戻り値が無いので、vg-ops のログで下の 2 つ目の表の event（`mode_failed`・`cleanup_failed`・`orphan_capture_*`・`finished_post_failed`）を探します。

- `liveness: live`（持ち主の Workflows の実行が動作中）: 取り消して押し直してよいのは、次の 3 つを全て満たすときだけです。満たさなければ、撮影中の毎日の見守りや開発者のチェックを止めてしまうので、取り消さずに待ちます。
  1. run の開始（`runs/<runId>.startedAt`。Firestore のコンソールで見る）から 7 時間（撮影の待ち 4 時間と取り込みの待ち 2 時間に余裕を足したもの）を超えても、その実行が `ACTIVE` のまま
  2. `vg-ops`・`vg-ingest` に、その run の実行が動いていない（下のコマンドの一覧で終わっていない実行の引数に、その `runId` が無い）
  3. その run の `triggeredBy`（Scheduler の毎日の見守りなら運用チームの中）に確かめた

  ```sh
  # 持ち主の実行 ID は runs/<runId>.workflowExecution（Firestore のコンソールで見る）
  gcloud workflows executions describe <実行 ID> --workflow=vg-run --location=asia-northeast1 --project=vg-example-123456 --format='value(state,startTime)'
  # 終わっていない実行の名前と引数（CONDITION_SUCCEEDED・CONDITION_FAILED でないもの）
  gcloud run jobs executions list --job=vg-ops --region=asia-northeast1 --project=vg-example-123456
  gcloud run jobs executions list --job=vg-ingest --region=asia-northeast1 --project=vg-example-123456
  gcloud run jobs executions describe <実行名> --region=asia-northeast1 --project=vg-example-123456 --format=yaml   # コンテナの args に runId があるかを見る
  # 3 つを満たしたら取り消して、unlock を押し直す
  gcloud workflows executions cancel <実行 ID> --workflow=vg-run --location=asia-northeast1 --project=vg-example-123456
  ```

- `liveness: unknown` で `reason` が `NOT_FOUND within 90 days`: Workflows の実行が見つかりません。Workflows を削除して作り直したときに起きます。上の `describe` が NOT_FOUND を返し、`gcloud workflows executions list vg-run --location=asia-northeast1 --project=vg-example-123456 --filter='state=ACTIVE'` にその run の実行が無いことを確かめてから、入力に `"assumeNotFoundEnded": true` を足して押し直します。
- `liveness: unknown` でほかの `reason`（`UNAVAILABLE` などの状態か、Workflows API の呼び出しのエラーの文）: Workflows の状態を確かめられなかっただけです。時間をおいて押し直します。続くときは、Workflows API の障害か、vg-ops の `workflows.viewer` の権限を疑います。

#### 毎朝の完了確認を手で起動する

`vg-check-daily` が動く P4 までは、手で起動します。止まった run の失敗の記録とロックの解放、送れなかった集計の通知の送り直し、今日の結果が揃っているかの確認、監査ログを出せずに残った承認とデプロイ記録（`auditPending: true`）の出し直しを行います。

```sh
gcloud workflows run vg-run --location=asia-northeast1 --project=vg-example-123456 \
  --data='{"kind":"check-daily","env":"prod"}'
```

その日の毎日の見守りが集計済みになる前（`vg-daily` を動かす前を含む）に起動すると、通知チャンネルに「今朝のチェックが完了していません」が投稿されます。P2 の完了条件の確認で起動するときは、チャンネルに先に断っておきます。

#### 最初の撮影の結果を基準画像にする（`dev-adopt`。P3 の画面ができるまで）

初回の毎日の見守りでは全ページが「新しいページ」になります。採用する run は、通知チャンネルの集計の投稿の最後の行 `run: <runId>` で分かります。その投稿に「撮影ジョブが失敗しました」などの失敗の行があるサイトのページは採用されない（件数だけが出る）ので、そのサイトは下の撮り直しの後に採用します。それ以外のサイトは、デプロイ担当が手元で次を実行し、その run の新しいページの画像を基準画像の 1 版目にします。人のアカウントは Firestore に書けないので、`vg-tf-admin` を借ります。2 回実行しても、既にある基準画像は飛ばすので同じ結果になります。途中で止まったら、同じ `--run` で実行し直します（写しだけが残った画像を、別の run の結果として記録しないため）。同じ理由で、2 人で別の run を同時に採用しません。初回に確認できなかったページ（`unconfirmed`）は、翌朝に新しいページとして出るので、その run でもう一度実行します。`baselineKey` か `images.shot` で止まったときは、取り込みの不具合として報告し、実行し直しません（何度実行しても同じ所で止まります）。「既にあり、中身が違います」で止まったときは、画像だけが残っています。原因は 2 つあり、別の run の dev-adopt が写した後に止まった場合は、その run を同じ `--run` で実行し直します。承認（P3）が作って記録せずに残した孤児の場合（どちらか分からない場合も含む）は、`baselines/<baselineKey>` の文書が無く、作ってから 1 時間を過ぎていることを確かめて、`gcloud storage rm gs://vg-example-123456-baselines/<パス> --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` で消してから実行し直します。取り込みに失敗したシャードの新しいページは採用しない（件数だけを出す）ので、計画 9 章のとおり、そのサイトを `ops-` のキーで撮り直し（`siteId` を指定した `daily`）、撮り直した run で実行します。

実行する前に、main の最新を取り、CI が通っていることを確かめ、`pnpm install --frozen-lockfile` で依存を揃えます（`vg-tf-admin` の権限で動くので、レビューを経たコードだけを動かすため。`scripts/deploy.sh` と同じ前提）。`approvedBy` に残るのは `--by` に書いた値（本人の申告）で、ほかに誰が実行したかの記録は残りません（`vg-tf-admin` を借りる呼び出しと Firestore・GCS への書き込みは Data Access の監査ログで、このプロジェクトでは有効にしていないため）。`--by` には必ず自分のメールを書きます。

```sh
node packages/capture/src/ops.ts dev-adopt --project vg-example-123456 \
  --impersonate vg-tf-admin@vg-example-123456.iam.gserviceaccount.com \
  --by <実行者のメール> --run <runId（例: daily-20261207-1）>
```

#### vg-ops のログの event

計画 4 章のアラートのうち、vg-ops とその周りで受けるものと、最初に見るものです。

| アラート（event） | 意味 | 最初に見るもの |
|---|---|---|
| `run_failed` | 後始末が run を失敗にした（撮影が途中で止まった） | 同じ時刻の Workflows の ERROR のログ（上の「`vg-run` の失敗を見る」） |
| `shard_failed` | 撮影ジョブが落ちたか、出力を取り込めなかったシャードがある（取り込みも出す） | 結果画面とそのシャードの取り込みのログ |
| `lock_check_failed` | ロックの持ち主の Workflows の実行の状態を確かめられなかった。check-daily では後始末をしなかった run（`runId` 付き）、prepare では拒否した要求、finalize では撮らなかったシャード（`shard` 付き）。手動の unlock はこの event を出さず、`unlock_skipped` を出す | `reason` を、上の「unlock の結果を読む」の `unknown` と同じく読む。prepare・finalize のものは、時間をおいて撮り直す（`ops-` のキー）か、続くなら Workflows API の障害を疑う |
| `daily_overdue` | 今日の毎日の見守りが揃っていない | その日の `vg-run` の実行と、上の「`vg-run` の失敗を見る」 |
| `mattermost_post_failed` | Mattermost への投稿に失敗した。`post` が `summary`（集計）のものは、1 時間後から完了確認が 3 回まで送り直す（`vg-check-daily` が動く P4 までは、手で起動した完了確認だけが送り直す）。`stopped`・`rejected` などは送り直さない（止まった run は `run_failed` でも届き、拒否は画面に出る） | Mattermost の状態と `VG_MATTERMOST_*`（3 章）。`error` に理由。`error` が「集計の文書を読めません」で始まるときは Mattermost ではなく、`runSummaries/<runId>` と `runs/<runId>/shards` の形か、`runs/<runId>/results` の問い合わせを疑う（この失敗も送り直しの回数に数えられ、3 回で諦める） |
| `dm_unresolved` | 本人あての DM を送れず、通知チャンネルに宛先を書いて送った | `reason` が `not_found` なら `config/mattermost-users.yaml` にその人が無い。`lookup_error` なら Mattermost の状態と、設定の世代（`sites/active`）を読めるか。`dm_failed` なら Mattermost の状態と、対応表の ID が古くないか。メールに本文に書けない文字があると、宛先は「表示できない宛先」と出る（値はログにも出さない） |
| `sitemap_failed_repeated`・`login_failed_repeated` | 同じサイト（・ロール）の失敗が 3 日続いた | サイトマップの URL と、撮影用アカウントのパスワード |
| `check_daily_alive` の途絶（13 時間） | 毎朝の完了確認が動いていない | `gcloud scheduler jobs describe vg-check-daily --location=asia-northeast1 --project=vg-example-123456` の `state`、check-daily の `vg-run` の実行の一覧、`gcloud run jobs executions list --job=vg-ops --region=asia-northeast1 --project=vg-example-123456` の実行の状態と、vg-ops のログ（クライアントの組み立ての失敗は `mode_failed`、落ちたときは stderr） |

次の event は独自のアラートを持たず、vg-ops を 1 で終えて Workflows の実行の失敗として届きます。Workflows の実行の失敗を受けたら、同じ時刻の vg-ops のログでこれらを探します。

| event | 意味 |
|---|---|
| `mode_failed` | モードが例外で落ちた（`mode` と `error` に理由）。prepare・finalize なら Workflows は後始末に回る |
| `cleanup_failed` | run の後始末（撮影ジョブの取り消しとロックの解放）が失敗した。unlock を押し直す |
| `notify_resend_error` | 通知の送り直しで、run か集計の記録を読めなかった。直すまで完了確認のたびに出る |
| `orphan_capture_cancel_failed`・`orphan_capture_check_failed` | ロックを外した後も、撮影ジョブが本番を撮り続けているかもしれない。`gcloud run jobs executions list --job=vg-cap-<サイト> --region=asia-northeast1 --project=vg-example-123456` で終わっていない実行を確かめ、あればデプロイ担当が `gcloud run jobs executions cancel <実行名> --region=asia-northeast1 --project=vg-example-123456 --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` で取り消す（運用チームの権限では取り消せない）。prepare で出たときは vg-ops を 1 で終えない（新しい run を失敗にしないため）ので Workflows の失敗にならず、ログの検索でだけ見つかる（アラートは issue #100） |
| `check_daily_step_failed` | 毎朝の完了確認の手順の 1 つが失敗した（`step` の番号と `error`）。番号は計画 2.4 の手順と同じで、1 は止まった run の後始末、2 は通知の送り直し、3 は今日の結果の揃い、4 は 3 日続きの失敗、5 は監査ログの出し直し（5 は同じ時刻の `audit_resend_failed` を見る） |
| `audit_resend_failed` | 監査ログの出し直しで、1 件を出せなかった（`collection`、`docId`、`error` は理由のコード。`query_failed` では `docId` が `*` で、`detail` に例外の文）。印（`auditPending`）は残り、次の完了確認でもう一度試す。対処は下の「監査ログの出し直しの失敗」 |
| `finished_post_failed` | 後始末で終わらせた run を読めず、「撮影が途中で止まりました」（または拒否）を投稿できなかった（`runId` 付き）。run が `failed` のときは `run_failed` は出ている（読めないので `failReason` は付かない）。`rejected` のときは拒否の投稿が落ちている。`runs/<runId>` の `state` と `failReason` を見る。prepare で出たときは Workflows の失敗にならないので、ログの検索でだけ見つかる |

次の event は WARNING で、アラートを持ちません。どちらも投稿は続け、欠けるのは画像かリンクだけです（投稿そのものが失敗したときは、別に `mattermost_post_failed` が出ます）。通知の画像やリンクが無いと言われたときに、ログの検索で探します。`image_upload_failed` が出ていないのに画像が無ければ、添付する新しい変化が無かった（変化が持ち越しだけ、または `notify: false` のサイトだけ）か、結果に通知用の画像が作られていない（その run の取り込みのログを見ます）。毎日の見守り以外の種類と、本人あての投稿には、もともと画像を付けません。

| event | 意味 | 最初に見るもの |
|---|---|---|
| `image_upload_failed` | 集計の投稿に画像を付けられず、テキストだけで投稿しようとした。`count` は添付しようとした画像の枚数（多くて 3。`artifacts_read_failed`・`no_image_found` では、画像の候補の数（多くて 3）） | `reason` で分ける。`files_403` は、Mattermost のファイルの添付が無効（`FileSettings.EnableFileAttachments`）か、bot が通知チャンネルのメンバーでない。`files_413` は要求がサーバーの `FileSettings.MaxFileSize`（または Mattermost の前段のプロキシの上限）を超えた。`files_<そのほかの番号>`・`files_invalid_response`・`request_failed` は Mattermost の状態。`posts_<4xx の番号>` は画像を付けた投稿が拒まれた（画像を外して投稿し直している）。`artifacts_read_failed` は artifacts バケットを読めなかった（待ちの上限を超えたときも含む）。`no_image_found` は、画像の候補を先頭から 10 件まで試して 1 枚も読めなかった（画像の保存期間が過ぎたか消された、または大きすぎるか gzip の印が付いている） |
| `web_url_unset` | 集計の投稿に結果画面のリンクを付けなかった（`runId` 付き） | vg-ops のジョブの環境変数 `VG_WEB_URL` が無いか、`https://` の URL でない。値は Terraform（`infra/run.tf`）で渡すので、`gcloud` で足さずに Terraform を直す（手で足すと次の apply で消える） |

#### 監査ログの出し直しの失敗

`audit_resend_failed` の `error` で分けます。

- `write_failed`: ログの出力か印の更新の一時的な失敗。次の完了確認に任せます。同じ文書で 2 回続けて出たら、vg-ops の `datastore.user`（プロジェクトの IAM）と Firestore の状態を確かめます。
- `query_failed`（`docId` は `*`）: コレクションの問い合わせそのものが失敗した。`detail` の例外の文で、権限（PERMISSION_DENIED）か一時的な障害（UNAVAILABLE など）かを見分けます。

形の崩れた文書が残っているあいだは、完了確認が毎回 1 で終わり、Workflows の失敗が届き続けます。直すまでは、Workflows の失敗を受けるたびに `check_daily_step_failed` の `step` が 5 だけか（ほかの手順の新しい失敗が混ざっていないか）を確かめます。

- `schema_mismatch`・`audit_id_mismatch`: 文書の形が崩れている（読み取りのスキーマに合わない、承認の欄の `auditId` が文書 ID と違う）。この文書は中身を出さずに `unreadable: true` の行だけを監査ログに出していて、印は残したままです。
  - 同じ理由で複数の文書に出ているときは、コードの側（読み取りのスキーマの変更、vg-web と vg-ops の版のずれ）を疑い、直して次の回の出し直しに任せます。印は外しません。
  - 1 件だけのときは、まず監査ログのバケットにその文書 ID の `unreadable: true` の行が出ていることを確かめます（承認は `auditId`、デプロイ記録は `deploymentId` の欄に文書 ID が入ります。`gcloud logging read 'jsonPayload.unreadable=true AND jsonPayload.auditId="<docId>"' --freshness=30d --bucket=vg-audit --location=asia-northeast1 --view=_AllLogs --project=vg-example-123456`。デプロイ記録は `jsonPayload.auditId` を `jsonPayload.deploymentId` に替える。`--freshness` を付けないと 1 日より前の行は返らない）。そのうえでデプロイ担当が `vg-tf-admin` を借りて、印だけを外します（内容は書き換えません。人のアカウントは Firestore を読むことしかできません）。

```sh
TOKEN=$(gcloud auth print-access-token --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com)
curl -sS --fail -o /dev/null -w '%{http_code}\n' -X PATCH -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  "https://firestore.googleapis.com/v1/projects/vg-example-123456/databases/(default)/documents/<approvals か deployments>/<docId>?updateMask.fieldPaths=auditPending&currentDocument.exists=true" \
  -d '{"fields":{"auditPending":{"booleanValue":false}}}'
```

issue に残すのは、コレクションと理由のコードと `audit_resend_failed` のログの時刻だけです。文書 ID と承認の中身（メール、コメント、サイト）は書きません。リポジトリは公開で、デプロイ記録の文書 ID にはサイト id が入るためです。文書 ID はログの行からたどります。PATCH の応答の本文は文書の中身（メール、コメント）を含むので、上のコマンドは状態コードだけを出します。文書そのものは削除も更新もされない（`auditPending` を除く）ので、中身は Firestore に残ります。

#### vg-web のログの event

次の event は独自のアラートを持ちません。利用者からの問い合わせを受けたら、vg-web のログを `jsonPayload.event="<event>"` で探します。

| event | 意味 | 最初に見るもの |
|---|---|---|
| `baseline_orphans_exhausted` | 承認で基準画像の次の版のファイルを作ろうとして、既にあるファイル（前に落ちた承認の孤児）に 5 つ続けて当たった（`baselineKey`、`skipped` に飛ばしたファイルのパスと作成時刻）。同じ結果の承認が何度押しても失敗する、という問い合わせで見つかる | 同じ鍵の承認が 6 件以上同時に進んでいたのでなければ、承認し直しても直らない。`skipped` のファイルのうち、作ってから 1 時間を過ぎたものを、デプロイ担当が `gcloud storage rm gs://vg-example-123456-baselines/<パス> --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` で消してから承認し直す。1 時間を過ぎていないものがあれば、過ぎるまで待つ（待つ間に承認し直しても直らない）。承認は、ファイルを作ってから 10 分を超えた試行では書かないので、1 時間を過ぎたファイルを指す版が後からコミットされることはない。消すのは `skipped` に出たパスだけ（パスにはサイト id が入るので、issue には書かない）。消す前に Console で `baselines/<baselineKey>` の `version`・`object` を確かめ、`object` と同じパスと、`version` 以下の番号のパスは除く（`skipped` を記録した後に、同時に進んでいた承認がそのファイルを現行の版にしていることがあるため）。作成時刻が `unknown` のパスは既に消えているので触らない。`skipped` には、写しの応答が失われてクライアントがやり直したときの、承認自身が作ったファイルが入ることもある（それも孤児なので同じ条件で消してよい）。`dev-adopt` を動かしているあいだは消さない（412 の既存のファイルを採ることがあるため） |
| `audit_emit_failed`（WARNING） | 承認は記録できたが、直後の監査ログの 1 行を出せなかったか、出した後に印（`auditPending`）を外せなかった（`auditId` 付き）。印が残る（出した後なら、出し直しで同じ承認がもう 1 行出る） | 対処は要らない。次の完了確認が `reemitted: true` 付きで出し直す（P4 までは手で起動した完了確認だけ）。同じ日に何件も出ていれば、`error` で切り分ける。`schema_mismatch`・`audit_id_mismatch` なら、書いた文書が読み取りのスキーマに合わないコードの不具合。それ以外なら Firestore の一時的な障害か stdout への書き出し（その間の承認は `reemitted` の行だけで監査ログに入る） |

#### 承認したのに基準が変わらない

「本番の更新前後チェックで承認したのに、翌朝また変化ありになった」という問い合わせは、その結果の `approvals` の `baselineKept`（監査ログの `approval` の行にもある）を見ます。`before_mismatch` は「前」が基準の画像と違っていたか、「前」の時点で基準画像が無かった、`advanced` は「前」を撮った後に基準が動いていた、`exists` は既に基準があった、`missing_after` は「後」に無いページで、どれも基準を更新していません。

### デプロイ担当を替える

1. 2 名とも、手元の `infra/terraform.tfvars` の `deployers` を新しい顔ぶれに替えます。片方だけ替えると、もう 1 人のデプロイで外した人の権限が付け直されます。
2. `scripts/deploy.sh --infra-only` で反映します。
3. 外した人が `vg-tf-admin` を借りられないことと、どの SA にも利用者が作った鍵と知らない主体への付与（`serviceAccountTokenCreator`・`serviceAccountUser`）が無いことを確かめます（owner を借りていたあいだは、全ての SA の鍵を作り、借りる権限を付けられたため）。

   ```sh
   I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   gcloud iam service-accounts get-iam-policy vg-tf-admin@vg-example-123456.iam.gserviceaccount.com --project=vg-example-123456 $I
   for sa in $(gcloud iam service-accounts list --project=vg-example-123456 $I --format='value(email)'); do
     echo "== $sa"
     gcloud iam service-accounts keys list --iam-account="$sa" --managed-by=user --project=vg-example-123456 $I
     gcloud iam service-accounts get-iam-policy "$sa" --project=vg-example-123456 $I
   done
   ```

4. 段 D の全てのロールの表と、Policy Analyzer の結果（組織管理者に依頼）をもう一度出し、外した人や知らない主体が無いことを確かめます。

### ロックを外す

端末が落ちるなどで、デプロイのロックが外れ損ねたときに使います。外れるまで、新しい撮影は全て「デプロイ中です」で拒否されます。

```sh
scripts/deploy.sh --unlock
```

持ち主と取得時刻が出ます。持ち主のデプロイが動いていないことを確かめてから `yes` を入力します。

### ベースイメージを作り直す（計画 10.3）

月 1 回の基盤の更新のときだけ行います。

1. 本番の「更新前を撮る」
2. `scripts/build-base.sh` を実行し、出力された `ARG BASE_DIGEST=...` の行で `packages/capture/Dockerfile` の同じ行を置き換える PR を出して、マージします
3. `scripts/deploy.sh`（自分の `update-before` の一覧で止まるので、一覧が自分の更新前だけであることを確かめて `--force`）
4. 本番の「更新後を撮って比べる」
5. 全体のずれを確かめて一括承認します
