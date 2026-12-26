# visual-guardian 運用手順（runbook）

この手順書は、本システムの GCP の構築とデプロイを、運用チームとデプロイ担当が手元で行う手順を定めます。設計の理由は `docs/implementation-plan.md`（以下「計画」）の 4 章と 10 章にあります。

例の値は次のとおりです。手元の値に読み替えてください。

| 例 | 意味 |
|---|---|
| `vg-example-123456` | プロジェクト ID（`infra/terraform.tfvars` の `project_id`） |
| `asia-northeast1-docker.pkg.dev/vg-example-123456/vg` | Artifact Registry のリポジトリ（以下 `<AR>`） |

## 1. 端末の準備

デプロイ担当の端末に、次のものを用意します。作業するのは、運用する組織の private な複製の clone です（6 章「運用する組織の複製」。最初の構築では、段 A の前に複製を作ります）。clone は、その節の「自分の clone を作る」の手順で作ります（upstream へ push しない設定は clone ごとに要るため）。このリポジトリ（public）の clone からはデプロイしません（対応表 `config/mattermost-users.yaml` を追跡していないので、`scripts/deploy.sh` が止まります）。

- コマンド: `terraform`（1.16 以上 2.0 未満）、`gcloud`、`docker`（buildx を含む）、`node`（`package.json` の `engines` の版。`.ts` をそのまま実行します）、`pnpm`、`jq`。OrbStack の Docker を使う端末では `crane`（`brew install crane`）も入れます。OrbStack の Docker からの `docker push` は大きなレイヤーが digest invalid で拒まれるので、`scripts/push-image.sh` が `docker save` した tar を crane で送ります（入っていなければ、通常の `scripts/deploy.sh`（`--config-only`・`--infra-only` は push しないので止まりません）と `scripts/build-base.sh` が、ロックやビルドの前に止まります）
- 依存: リポジトリのルートで `pnpm install --frozen-lockfile`
- 認証: `gcloud auth login`。`scripts/deploy.sh` は、このアカウントの token を元に `vg-tf-admin` を借ります（Terraform を含みます。下の「手で terraform を流すとき」）。ADC（`gcloud auth application-default login`）を使うのは、借りずに流す段 A・B と、`vg rediff`（5 章）だけです。gcloud の設定に `auth/impersonate_service_account`・`auth/access_token_file`・`auth/credential_file_override` を入れません（gcloud が `gcloud auth login` のアカウントと別の主体の token を返し、`scripts/deploy.sh` が止まります）
- git で追跡しないファイル（デプロイ担当が手元に持ちます）
  - `infra/terraform.tfvars`: `infra/terraform.tfvars.example` を写して値を入れます。`users_group`（画面を使う利用者のグループ）は必須で、2 名とも同じ値を書きます（Mattermost でログインする環境でも要ります。Google に戻したときに使います）。書いていないと `scripts/deploy.sh` の plan が通りません（手で流す段 A・C では入力を求められます。下の `billing_account` は入力を求められず、validation のエラーで止まります）。グループの作り方は 2 章の前提のとおりです。`mattermost_login` は必須ではなく、画面のログインを Mattermost にする環境だけで書きます（4 章「画面のログインを Mattermost にする」。最初の構築は IAP で行い、画面を開けると確かめてから替えます）。`alert_emails`（アラートと予算の通知の宛先。1〜5 件）と `billing_account`（予算を作る請求先アカウント。`create_project = false` でも要ります）も必須で、2 名とも同じ値を書きます。例では `alert_emails` をコメントにしてあり、`billing_account` も例の値をコメントにしてあるので、写したら外して実際の値を書きます（例の値のままだと、宛先に届かないか、予算の作成が失敗します）。宛先は個人のアドレスか、通知の受け取り専用のグループにし、`ops_group` のアドレスは使いません（グループで受けるには外部の送信元からの投稿を受け付ける設定が要り、IAM の権限を持つ運用チームのグループに外部からメールが届くようになるため）。請求先アカウントの通貨（Cloud Console の請求先アカウントの概要で見られます。段 A の後に `vg-tf-admin` に costsManager が付いてからは `gcloud billing accounts describe <id> --format='value(currencyCode)' --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` でも読めます。最初の構築で `budget` を使うのは段 C からなので、段 C の前に確かめれば間に合います）が USD でなければ、`budget` にその通貨で $50 相当を書きます（通貨が違うと予算の作成が拒まれます）。Cloud NAT を通すサイトを増やすときは、`budget` を見直します（spec 8 章）
- 複製で追跡するファイル（`git add -f`。このリポジトリには置きません。6 章「運用する組織の複製」）
  - `config/sites/*.yaml`: 最初の設定の世代を作るときだけ使うサイト設定（`example.yaml` は書式の見本で、撮影しません）。世代を作った後は、直しても反映されません（4 章「枠に移す」）
  - `config/mattermost-users.yaml`: メールから Mattermost の利用者 ID への対応表。空でも `users: {}` と書いたファイルを置きます（無いと `scripts/deploy.sh` が止まります）。メールは小文字で書きます。要るかと埋め方は 3 章「本人あての DM の宛先」のとおりです

サイト設定と対応表は複製で追跡するので、2 名の手元で揃います。2 名の `infra/terraform.tfvars` をどう揃えるかは、issue #1 で決めます。それまでは、`terraform plan` を見て、知らない追加・変更・削除があれば止めてください。

`infra/*_override.tf` は ignore していません。残っていると `scripts/deploy.sh` が止まります。

### 手で terraform を流すとき

`scripts/deploy.sh` の外で `terraform` を流すとき（段 C の apply、段 E の確認の plan、「止まったとき」の state のロック、独自ドメインの import）も、`scripts/deploy.sh` と同じく、`gcloud auth login` のアカウントの token を元に `vg-tf-admin` を借ります。ADC に任せないのは、ADC が別の作業で gcloud と別のアカウントに替わっていると 403 になるためです。

準備（リポジトリのルートで、同じシェルで流します）:

```sh
export GOOGLE_IMPERSONATE_SERVICE_ACCOUNT=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
vg_tf() { local a; a=$(env -u CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT gcloud auth print-access-token) && [ -n "$a" ] && GOOGLE_OAUTH_ACCESS_TOKEN=$a terraform -chdir=infra "$@"; }
vg_tf init -backend-config=bucket=vg-example-123456-tfstate
```

このあと、各手順の `vg_tf plan`・`vg_tf apply`・`vg_tf import` などを流します。終わったら片付けます。

```sh
unset GOOGLE_IMPERSONATE_SERVICE_ACCOUNT; unset -f vg_tf
```

- token は 1 時間で切れるので、`vg_tf` はコマンドごとに取り直します。`GOOGLE_OAUTH_ACCESS_TOKEN` を export して使い回しません
- 準備の前に、次のどの行も何も出さないことを確かめます（`scripts/deploy.sh` が止まる条件と同じです）。出たものは `unset` か `gcloud config unset` で外し、ファイルは消すか移すか、PR でレビューしてから追跡します。gcloud の設定は `env -u` で外れず、別の主体の token を渡すことになり、`TF_`・`GIT_` の環境変数と git の外のファイルは、レビューを経ない変数・state・サイト設定を Terraform に読ませるためです

  ```sh
  env | grep -E '^(CLOUDSDK_AUTH_ACCESS_TOKEN_FILE|CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE|GOOGLE_BACKEND_IMPERSONATE_SERVICE_ACCOUNT|TF_VAR_[^=]*|TF_CLI_ARGS[^=]*|TF_WORKSPACE|TF_DATA_DIR|TF_CLI_CONFIG_FILE|GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_COMMON_DIR|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT)='
  for p in auth/impersonate_service_account auth/access_token_file auth/credential_file_override; do env -u CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT gcloud config get "$p" 2>/dev/null || echo "!! $p を読めません"; done
  git fetch -q origin main && [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || echo '!! HEAD が origin/main と違います'
  git status --porcelain --untracked-files=all
  git ls-files -v | grep -E '^([a-z]|S) '
  git ls-files --others -- config/ | grep -E '\.ya?ml$'
  find infra -maxdepth 1 \( -name '*.auto.tfvars' -o -name '*.auto.tfvars.json' -o -name terraform.tfvars.json -o -name 'override.tf' -o -name '*_override.tf' -o -name 'override.tf.json' -o -name '*_override.tf.json' \)
  ```
- 借りた後の token（`--impersonate-service-account` を付けた gcloud や、`CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT` の効いた gcloud の token）を渡すと、Terraform が `vg-tf-admin` で `vg-tf-admin` を借りようとして 403 になります。`env -u` はそのためです
- `GOOGLE_BACKEND_IMPERSONATE_SERVICE_ACCOUNT` がシェルに残っていると、state のバケットだけを別の SA で読むので、`unset` してから流します

## 2. 最初の構築（計画 4.2）

### 前提

組織管理者に、次のものを依頼済みであること（計画 4.2-1）。

- 段 A を行う人に、組織かフォルダの `roles/resourcemanager.projectCreator` と、請求先アカウントの `roles/billing.user` を一時的に付けること（プロジェクトを作り、請求先アカウントにつなぐため）
- 段 A で `vg-tf-admin` を作った後、段 C の前に、請求先アカウントの `roles/billing.costsManager` を `vg-tf-admin` に付けること（予算は請求先アカウントのリソースのため。spec 7 章。このプロジェクトに限った予算はプロジェクトの owner でも作れますが、spec 7 章のとおり付けてもらいます。段 A の前に依頼しても、付ける相手がまだいません）。付いたことは、`vg-tf-admin` を借りた `gcloud billing budgets list --billing-account=<id> --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` が権限のエラーにならないことで確かめます
- 組織ポリシーの確認（`gcp.resourceLocations`（許されたリージョンを控えます。段 D のシークレットの確認で使います）、`iam.allowedPolicyMemberDomains`、`run.allowedIngress`、`iam.automaticIamGrantsForDefaultServiceAccounts`）。最後の 1 つは、強制されていれば、API の有効化で作られる Compute Engine の既定の SA にプロジェクトの `roles/editor` が付きません（強制されていなくても、`infra/iam.tf` が外します）。あわせて `iam.disableServiceAccountKeyCreation` を有効にしてもらいます（`vg-tf-admin` は owner なので、鍵を作れると、借りる権限を外した人も鍵で使い続けられるため）

あわせて、利用者のグループ（`users_group`）と運用チームのグループ（`ops_group`）を作ってあること。利用者のグループが無いと、段 C の apply が IAP の付与で失敗します。

- メンバーは組織のアカウントだけにします。IAP は Google 管理の OAuth クライアントを使い、組織外のアカウントは通さないためです
- 2 つとも、招待でしか入れない設定（組織の内外を問わず自分で参加できない）にし、メンバーを変えられるのは運用チームか組織管理者に限ります。メンバーにグループを入れません（入れるなら、そのグループも同じ設定にします）。画面に入れる人（両方）と、`vg-run` を起動して Secret に届く人（`ops_group`。計画 4.1）が、グループのメンバーで決まるためです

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

2. `mattermost-bot-token` を作ります（3 章）。版の番号を `infra/terraform.tfvars` の `mattermost_token_version` に書きます。最初から webhook に送る環境では、トークンの版は作らずにシークレットだけを作り（`mattermost_*` の 3 つには、例のままでよいので形の合う値を書きます）、3 章「webhook に送る」の「URL を用意する」を済ませて、`notify_webhook_url_version` も書いておきます。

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

始める前に、2 章の前提のコマンドで、`vg-tf-admin` に請求先アカウントの `roles/billing.costsManager` が付いたことを確かめます（段 A で `vg-tf-admin` ができた後に、組織管理者に付けてもらいます）。付いていないと、この段の apply は多くのリソースを作った後に予算の作成で止まります。あわせて、請求先アカウントの通貨が tfvars の `budget`（書いていなければ USD）と同じことを、1 章のコマンドで確かめます。

1 章「手で terraform を流すとき」の準備を流してから、次を流します。

```sh
S=<段 B で控えたスタブのダイジェスト>
vg_tf apply -var capture_digest=$S -var web_digest=$S
vg_tf plan -var capture_digest=$S -var web_digest=$S
```

apply の後の plan に `google_project_iam_member_remove.compute_default_editor` の作成が出たら、もう一度 `vg_tf apply -var capture_digest=$S -var web_digest=$S` を流します。Compute Engine の既定の SA は API の有効化の後に作られ、`roles/editor` が後から付くことがあり、最初の apply では外す相手がいないためです。終わったら、1 章の片付けを流します。

`google_logging_project_bucket_config.audit`（`vg-audit`）の作成が `locked` を理由に拒まれたときは、何度流しても同じ所で止まります。作成の要求でロックを受け付けないためなので（環境が 1 つで、ロック済みの環境が無い前提の手順です）、`infra/audit.tf` の `locked = true` を外す PR（`scripts/test/infra.test.ts` の `locked` の確認も一緒に外す）をマージし、この段の apply を流し直して作ります。`locked = true` を戻す PR は、段 E の手順 2 より前にマージし、段 E のデプロイで反映します。

手で `terraform apply` するのは、この段の apply だけです。以後は `scripts/deploy.sh` から行います（ダイジェストの変数を取り違えないため）。シークレットや IAM の反映を待たずに Job を作ろうとして失敗したときは、もう一度実行します。

この段の apply で、アラートと予算の通知（4 章「アラートの表」）が動き始めます。終わったら次の 2 つを行います。

- `alert_emails` の受け取り手に、P1〜P3 の完了条件の確認で意図して起こす失敗（撮影ジョブを消す、ロックを壊す、完了確認を手で起動するなど）もメールになると先に断ります。断らないと、最初の数週間で試験のメールに慣れ、本物を読み流すようになります。予算の通知は請求先アカウントの管理者と利用者（`roles/billing.admin`・`roles/billing.user` を持つ人）にも届き、月額が spec 8 章の上限に近ければ 50% の通知が毎月の後半に届くので、その人たちにも一度伝えておきます。毎月の基盤の更新で流す宛先の試験（4 章「ベースイメージを作り直す」の 6）も、あわせて伝えておきます
- 全ての宛先に届くことを確かめます。何も起動しない入力の検証の拒否で、Workflows の失敗を 1 回起こします（`kind` が未知なので `invalid_input` で実行が失敗します）。数分のうちに「vg: Workflows の失敗」のメールが全ての宛先に届くことを見ます。届かないときは、Logging でその実行の `workflows.googleapis.com/Workflow` の行の `severity`・`jsonPayload.state` を見て（条件の側）、Monitoring のインシデントの一覧に出たかを見て（チャンネルの側）、最後に迷惑メールのフォルダを見ます

  ```sh
  gcloud workflows run vg-run --location=asia-northeast1 --project=vg-example-123456 --data='{"kind":"alert-test"}'
  ```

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

Terraform が付けたもの（`infra/iam.tf`。`vg-cap-*` のシークレットの付与は条件付き）と Google のサービスエージェントだけであることを確かめます。ただし、Cloud Build のサービスエージェント（`service-<プロジェクト番号>@gcp-sa-cloudbuild`）に `roles/secretmanager.admin` が無いことも確かめます。6 章「Cloud Build の CI」の 1 で一時的に付けるもので、残るとプロジェクトの全てのシークレットを読めるためです。あわせて、Compute Engine の既定の SA（`<プロジェクト番号>-compute@developer.gserviceaccount.com`）に `roles/editor` が無いことも確かめます（`infra/iam.tf` が外します。残っていれば、段 E の前なら段 C の最後の plan と apply を、段 E の後なら `scripts/deploy.sh --infra-only` を流します。段 E の後に段 C のコマンドを流すと、Job と service がスタブのイメージに戻ります）。この SA を使うリソースは無いので、外しても本システムは動きます。SA を指定せずに手元から流す `gcloud builds submit`・`gcloud run deploy --source` などは、この SA の権限が無くなって失敗します。

フォルダや組織から継承した権限と、プロジェクトの中の個々のリソース（SA、バケット、Job）への付与は、Policy Analyzer で確かめます。シークレット単体への付与は、Policy Analyzer の結果に頼らず、下の「Policy Analyzer で見えないもの」で直接見ます。Secret Manager の文書はグローバル・リージョンのどちらのシークレットも Policy Analyzer と統合されていないとし（https://docs.cloud.google.com/secret-manager/docs/analyze-resources ）、Cloud Asset Inventory の文書はシークレットを分析の対象から外しておらず、結果に出るかを文書から決められないためです。`--expand-resources` を付けてプロジェクトを問うと、プロジェクトとその下のリソースで権限を持つ主体が全て結果に入ります（https://docs.cloud.google.com/asset-inventory/docs/reference/rest/v1/savedQueries の `expandResources`）。範囲は組織なので、祖先のポリシーも入ります。祖先のポリシーは、`vg-tf-admin` の権限では読めません。組織の `roles/cloudasset.viewer` と `roles/iam.roleViewer`（カスタムロールの中身を読むため）を持ち、Cloud Asset API を有効にしたプロジェクトで `serviceusage.serviceUsageConsumer` を持つ組織管理者に、次のコマンドを自分の権限で実行してもらい、結果を受け取ります（1 回に問える権限は 10 個までで、確かめる理由ごとに組を分けて 6 回にします）。ロールの名前ではなく権限で問うのは、同じ結果に届くロール（カスタムロールを含む）を一覧で取りこぼさないためです。

```sh
for P in \
  'resourcemanager.projects.setIamPolicy,iam.serviceAccounts.getAccessToken,iam.serviceAccounts.setIamPolicy,iam.serviceAccounts.actAs,iam.serviceAccountKeys.create,iam.roles.update' \
  'run.jobs.runWithOverrides,run.jobs.update,workflows.workflows.update,secretmanager.versions.access,datastore.entities.update,storage.objects.create,logging.logEntries.create,logging.sinks.update,logging.views.access,iap.webServiceVersions.accessViaIAP' \
  'iap.web.setIamPolicy,iap.webTypes.setIamPolicy,iap.webServices.setIamPolicy,iap.webServiceVersions.setIamPolicy,logging.views.setIamPolicy,storage.managedFolders.setIamPolicy,run.services.setIamPolicy,run.services.update,logging.sinks.delete' \
  'iap.web.updateSettings,iap.webTypes.updateSettings,iap.webServices.updateSettings,iap.webServiceVersions.updateSettings,iap.projects.updateSettings' \
  'cloudbuild.repositories.accessReadWriteToken,cloudbuild.repositories.accessReadToken,cloudbuild.connections.create,cloudbuild.connections.update,cloudbuild.connections.setIamPolicy' \
  'secretmanager.secrets.update'; do
  gcloud asset analyze-iam-policy --organization=<組織 ID> --billing-project=<Cloud Asset API を有効にしたプロジェクト> \
    --full-resource-name=//cloudresourcemanager.googleapis.com/projects/vg-example-123456 \
    --permissions="$P" --expand-groups --expand-resources
done
```

どの結果も `fullyExplored: true` であること（時間切れで途中までの結果になっていないこと）を確かめます。そのうえで、1 つ目と 2 つ目の組のどれかの権限に届く主体が、次のものだけであることを確かめます。

- 組織管理者
- `vg-tf-admin`（owner）
- デプロイ担当（`deployers`。`vg-tf-admin` の `serviceAccountTokenCreator` で `iam.serviceAccounts.getAccessToken` に届く）
- `infra/iam.tf` が付けたサービスアカウント（`vg-ops`・`vg-web`・`vg-launcher` の `datastore.user`、`vg-launcher` の `run.jobsExecutorWithOverrides`、`vg-cap-*` の条件付きの `secretmanager.secretAccessor`、`mattermost-bot-token`（webhook に送る環境では `notify-webhook-url` も）の `vg-ops`・`vg-web` の `secretmanager.secretAccessor`、Mattermost でログインする環境では `mattermost-login-client-secret`・`web-session-key` の `vg-web` の `secretmanager.secretAccessor`（どちらも結果に出ないことがあります。確かめるのは「Policy Analyzer で見えないもの」の側です）、`vg-ops` などのバケットの付与）と、`infra/ci.tf` が付けたもの（Cloud Build の CI を作ったときの、`vg-ci-build` の CI のログのバケットの付与）
- Google のサービスエージェント

ただし、2 つ目の組の最後の 4 つの権限に届く主体は、上の一覧ではなく、権限ごとに次のものだけであることを確かめます。上の一覧には、運用チームのように、ほかの権限に届いてはならない主体を入れていないためです。

| 権限 | 届いてよい主体 | 確かめる理由 |
|---|---|---|
| `logging.logEntries.create` | `vg-launcher`、`vg-tf-admin`（owner）、サービスエージェント、組織管理者の付与の分 | 監査ログの sink（計画 4 章）は送り元のリソースで絞るので、任意のリソースを名乗ってログを書ける主体を限る |
| `logging.sinks.update` | `vg-tf-admin`（owner）、サービスエージェント、組織管理者の付与の分 | 監査ログの sink を変えられる |
| `logging.views.access` | `vg-tf-admin`（owner）、サービスエージェント、組織管理者の付与の分 | 全てのログビューを読める（監査ログを含む） |
| `iap.webServiceVersions.accessViaIAP` | 組織管理者の付与の分だけ（owner は含まない。`vg-tf-admin` が出たら付与を確かめる） | プロジェクト・フォルダ・組織の段で画面に入れる |

3〜6 つ目の組に届く主体は、`vg-tf-admin`（owner）、サービスエージェント、組織管理者として認められた主体だけであることを確かめます。ロールの名前（`roles/iap.admin`・`roles/iam.securityAdmin` など）では判断せず、この組の権限に届くほかの主体が出たら、組織管理者に確かめます。
- 3 つ目の組: IAP・ログビュー・managed folder のポリシーを書き換える権限。この 3 つは分析の対象外で、Terraform が次の apply で戻すまでのあいだ、書き換えた付与が効くためです。`run.services.setIamPolicy`・`run.services.update` は `vg-web` を IAP の外に開けられる（invoker の付与、IAP と invoker の検査の切り替え）ため、`logging.sinks.delete` は監査ログの sink を消せる（次の apply まで行が `vg-audit` に入らない）ためです
- Mattermost でログインする環境では、IAP は外れていて、`vg-web` には誰でも届きます。invoker に誰が付いているかは、入れる人を決めません。入れる人を変えられるのは、`run.services.update`（環境変数の差し替え）を持つ主体と、`web-session-key` を読める主体（`secretmanager.versions.access`。セッションを偽れます）です
- 4 つ目の組: IAP の設定を変える権限。OAuth のクライアント、外部 ID、Workforce Identity Federation に替えると、組織外のアカウントを画面に通せるためです。IAP の設定は Terraform で決めていないので、変えられた設定は apply でも戻りません（今の値は「Policy Analyzer で見えないもの」で見ます）。組織・フォルダの段の設定を変える権限（`iap.organizations.updateSettings`・`iap.folders.updateSettings`）はこの問いに出ないので、フォルダの `setIamPolicy` と同じく組織管理者の信頼の範囲として扱います
- 5 つ目の組: Cloud Build の GitHub との接続（6 章「Cloud Build の CI」）の token を取る・差し替える権限と、接続を作る権限。複製（App の入れ方によっては組織の全てのリポジトリ）の中身を読み、Checks と commit status を書ける token に届き、PR の CI の結果を偽れるためです。接続を作れると、Cloud Build のサービスエージェントが読めるシークレットを token に指定して、外部のホストに向けた接続を作れます。CI を作っていない環境では、権限を持つ主体が出ても届く接続がありません
- 6 つ目の組: シークレットの annotation を変える権限。送り先（`vg-origin`）と、使い道を確かめた印（`vg-pin`。6 章「使い道を確かめて vg-pin を書く」）を書けるのを、デプロイ担当が借りる `vg-tf-admin` だけにするためです。`vg-web` だけは、枠の本番の Basic 認証のシークレット（`vg-<枠>-prod-basic`）への付与の分で出てかまいません（画面から値と送り先を入れるため）。`vg-web` がプロジェクトの段か、ほかのシークレットで出たら、付与を外します

運用チームは、2 つ目の組の最後の 4 つと 3〜6 つ目の組のどの権限にも出ません（`logging.viewer` は `logging.views.access` を含まず、`vg-audit` のビューと IAP への付与は分析の対象外で、運用チームのロールは `setIamPolicy`・`updateSettings`・`run.services.update`・`logging.sinks.delete`・`secretmanager.secrets.update` と Cloud Build の権限を含まないため）。出たら、付与を確かめます。運用チームが 2 つ目の組の `secretmanager.versions.access`（シークレットの値）に届かないことは、この結果に加えて、「Policy Analyzer で見えないもの」のシークレットの付与でも見ます（シークレット単体の付与は、結果に出ないことがあるため）。

これ以外の主体がいると、上書き付きの起動で環境変数を差し込んで Secret を読めるか、`vg-run` や撮影ジョブの定義を書き換えられるか、Firestore や設定・tfstate のバケットに書けるか、自分に権限を付け直せます（計画 4.1）。見つけたら、組織管理者に外してもらいます。

- 結果が合わないとき: シークレットと Workflows は、Policy Analyzer の元のデータへの同期が 7 時間ごとです（https://docs.cloud.google.com/asset-inventory/docs/supported-asset-types ）。apply の直後に問うと、付与がまだ出ないことがあります。7 時間ほど置いて問い直します。IAM のポリシーの変更は最大で 36 時間ほど遅れることがある（https://docs.cloud.google.com/asset-inventory/docs/asset-types ）ので、それでも合わなければ、apply から 36 時間を過ぎてから問い直します。Job への付与（`vg-launcher` の `run.jobsExecutorWithOverrides`）が結果に出なければ、デプロイ担当が `gcloud run jobs get-iam-policy <Job> --region=asia-northeast1 --project=vg-example-123456 --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` を Job ごとに流して確かめます。
- フォルダの下にプロジェクトを置くときは、フォルダの `setIamPolicy` を持つ主体を、組織管理者と同じ信頼の範囲として扱います。自分にプロジェクトの権限を付けられますが、付けるまではこの問いに出ないためです。

#### Policy Analyzer で見えないもの

デプロイ担当が `vg-tf-admin` を借りて確かめます。IAP、`vg-audit` のビュー、capture の managed folder のポリシーは分析の対象外です。この 3 つの末端のポリシーは Terraform がポリシー全体を決めるので、Terraform の外の付与は次の apply で外れます。ただし、その上の置き場と、IAM の付与ではない鍵と監査の設定は、次のコマンドで見ます。

```sh
I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
N=$(gcloud projects describe vg-example-123456 --format='value(projectNumber)' $I)
T=$(gcloud auth print-access-token $I)
for r in iap_web iap_web/cloud_run-asia-northeast1; do
  echo "== $r"
  printf 'Authorization: Bearer %s\n' "$T" | curl -sS --fail-with-body -X POST -H @- -H 'Content-Type: application/json' -d '{}' \
    "https://iap.googleapis.com/v1/projects/$N/${r}:getIamPolicy"
done
for r in projects/vg-example-123456 projects/$N/iap_web projects/$N/iap_web/cloud_run-asia-northeast1 projects/$N/iap_web/cloud_run-asia-northeast1/services/vg-web; do
  echo "== settings $r"
  printf 'Authorization: Bearer %s\n' "$T" | curl -sS --fail-with-body -H @- \
    "https://iap.googleapis.com/v1/$r:iapSettings"
done
unset T
for b in $(gcloud storage buckets list --project=vg-example-123456 --format='value(name)' $I); do
  echo "== $b"; gcloud storage managed-folders list "gs://$b/" $I
done
gcloud logging views list --bucket=vg-audit --location=asia-northeast1 --project=vg-example-123456 --page-size=100 $I
gcloud projects get-iam-policy vg-example-123456 --format='json(auditConfigs)' $I
gcloud builds connections list --quiet --region=asia-northeast1 --project=vg-example-123456 --format='value(name.basename())' $I |
  while read -r c; do echo "== connection $c"; gcloud builds connections get-iam-policy "$c" --region=asia-northeast1 --project=vg-example-123456 $I; done
if L=$(gcloud secrets list --project=vg-example-123456 --format='value(name.basename())' $I); then
  printf '%s\n' "$L" | while read -r s; do [ -z "$s" ] || { echo "== secret $s"; gcloud secrets get-iam-policy "$s" --project=vg-example-123456 $I || echo "!! $s を読めません"; }; done
else echo '!! シークレットの一覧を取れません'; fi
(export CLOUDSDK_API_ENDPOINT_OVERRIDES_SECRETMANAGER=https://secretmanager.asia-northeast1.rep.googleapis.com/
if L=$(gcloud secrets list --location=asia-northeast1 --project=vg-example-123456 --format='value(name.basename())' $I); then
  printf '%s\n' "$L" | while read -r s; do [ -z "$s" ] || { echo "== regional secret $s"; gcloud secrets get-iam-policy "$s" --location=asia-northeast1 --project=vg-example-123456 $I || echo "!! $s を読めません"; }; done
  echo "== regional secrets: 以上"
else echo '!! リージョンのシークレットの一覧を取れません'; fi)
```

- IAP: 2 つの応答とも `etag` があり、`bindings` と `error` が無いこと（curl がエラーで止まったら、確認できていません）。プロジェクトの全てのウェブサービスと、リージョンの全ての Cloud Run の段の付与は、下の `vg-web` に継承されるためです。この段は、プロジェクトの IAM のポリシーとは別物です（https://docs.cloud.google.com/iap/docs/managing-access ）
- IAP の設定（`== settings` の 4 つ。上の段の設定は下の段に継承されるため、プロジェクトの段から読みます。組織・フォルダの段は、4 つ目の組と同じく組織管理者の信頼の範囲として読みません）: `accessSettings` に、組織外の利用者を通す設定（OAuth のクライアントの `oauthSettings`、外部 ID の `gcipSettings`、Workforce Identity Federation の `workforceIdentitySettings`・`identitySources`）が無いこと（Google 管理の OAuth クライアントのまま、組織のアカウントだけを通すため。https://docs.cloud.google.com/iap/docs/reference/rest/v1/IapSettings ）。あわせて、`corsSettings.allowHttpOptions` が true でないこと（true だと、認証を通らない OPTIONS のリクエストが `vg-web` に届くため）。curl がエラーで止まったら、確認できていません（プロジェクトの段は公式の例に合わせてプロジェクト ID で読みます。https://docs.cloud.google.com/iap/docs/customizing ）
- managed folder: capture のバケットに、枠ごとの `<枠>/in/` と `<枠>/out/`（`s01` から `capture_slots` の数まで）だけがあり、ほかのバケットには無いこと。CI のログのバケットには、PR のコードが作ったフォルダがありえます（`vg-ci-build` の `objectAdmin` で作れ、ポリシーは付けられないため）。そこでは付与が空であることだけを確かめます（どのバケットも UBLA なので、managed folder の付与が効き、Terraform も Policy Analyzer も見ないため）。ほかのフォルダがあれば、`gcloud storage managed-folders get-iam-policy gs://<バケット>/<フォルダ> $I` で付与を見て、組織管理者に確かめます（上のフォルダのポリシーは、名前の接頭辞が一致するオブジェクトに効くため）
- ログビュー: `_AllLogs` だけであること
- Cloud Build の接続（6 章「Cloud Build の CI」を作ったときだけ出ます。作っていない環境では、Cloud Build API が無効というエラーになるのが正常です。`--quiet` は、API を有効にするかの問いに答えず止めるためで、有効にすると旧来の SA に `cloudbuild.builds.builder` が付き、`ci` が無いと Terraform が外しません）: どの接続のポリシーにも `bindings` が無いこと（リポジトリは IAM のポリシーを持たず、接続の付与が効きます）。接続とリポジトリは Policy Analyzer の分析の対象外で、接続のポリシーは Terraform が決めていないので、付けられた付与は apply でも外れず、5 つ目の組の token に届くためです（https://docs.cloud.google.com/asset-inventory/docs/supported-asset-types ）
- シークレット（グローバル）: `mattermost-bot-token` の付与が `vg-ops`・`vg-web` の `roles/secretmanager.secretAccessor` だけで（webhook に送る環境では、`notify-webhook-url` にも同じ 2 つがあるのが正しい状態です。送っていない環境では付与が無いこと。Mattermost でログインする環境では、`mattermost-login-client-secret` と `web-session-key` に `vg-web` の `roles/secretmanager.secretAccessor` だけがあるのが正しい状態です。外すと画面が起動できず、全員が入れなくなります）、枠の `vg-<枠>-prod-basic` の付与が `vg-web` の `vgWebSiteSecretWriter` だけで、ほかのシークレット（ロールのログインや STG の `vg-<枠>-…` など）には付与が無いこと。サイトのシークレットは、プロジェクトの条件付きの付与（段 D の全てのロールの表）で撮影ジョブが読むためです。シークレット単体の付与は、Policy Analyzer の結果に出るかを文書から決められないので（上の Policy Analyzer の段落）、ここで見ます。`== secret mattermost-bot-token` の行が出ないときと、`!!` の行が出たときは、確かめられていません
- リージョンのシークレット: Cloud Build の接続の token のシークレット（6 章「Cloud Build の CI」）だけで、付与が Cloud Build のサービスエージェントの `roles/secretmanager.secretAccessor` だけであること。グローバルのシークレットと同じく（https://docs.cloud.google.com/secret-manager/regional-secrets/analyze-resources-rs ）、結果に出ない付与が 5 つ目の組の token に届きうるためです。CI を作っていない環境では、`== regional secrets: 以上` の行だけが出るのが正常です（この行も出ないか、`!!` の行が出たら、確かめられていません）。調べるのは asia-northeast1 だけで、ほかのリージョンに作れないことは 2 章の前提の組織ポリシー `gcp.resourceLocations` に頼ります（前提の確認で、許されたリージョンを控えておきます。asia-northeast1 のほかにもあれば、そのリージョンも、`CLOUDSDK_API_ENDPOINT_OVERRIDES_SECRETMANAGER` の URL と `--location` の 2 か所をそのリージョンに替えた同じループで調べます）
- 監査の設定: `iam.googleapis.com` と `secretmanager.googleapis.com` の `DATA_READ` と、`storage.googleapis.com` の `DATA_WRITE` だけで、`exemptedMembers` が無いこと。監査の設定はプロジェクト・祖先・`allServices` の和集合で決まり、Terraform が決めるのはこの 3 つのサービスだけなので、`allServices` に除外を足されても apply で戻らないためです。このコマンドで見えるのはプロジェクトの設定だけです。組織とフォルダの設定の除外は、組織管理者の信頼の範囲として扱います
- SA の鍵と SA ごとの付与: 4 章「デプロイ担当を替える」の 3 のコマンドを流します（「デプロイ担当を替える」の 4 から流しているときは、3 で流したので飛ばします）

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
  --data='{"siteId":"s01","env":"prod","sleepSeconds":600}'
```

`siteId` に枠の名前（`s01`）を渡すのは、このスタブが撮影ジョブの名前を `vg-cap-<siteId>` で作り、今の環境には枠の撮影ジョブだけがあるためです。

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
2. 複製で `config/mattermost-users.yaml` を追跡していることを確かめます（1 章。無いと `scripts/deploy.sh` が止まります）。main を取り、4 章の手順で `scripts/deploy.sh` を実行します。段 C の作成でロックが効かなかったときと、PR を 2 回に分けたとき（段 C。`locked = true` を戻す PR はこの手順の前にマージします）は、plan に `vg-audit` の `locked` の変更が出ます（知らない変更ではありません）。
3. 監査ログのバケットがロックされたことを確かめます。

   ```sh
   gcloud logging buckets describe vg-audit --location=asia-northeast1 --project=vg-example-123456 --format='value(locked,retentionDays)'
   ```

   `True 400` であること（API は `false` を省くので、ロックされていなければ `locked` の列が空か `False` になります）。`True 400` でなければ、main の `infra/audit.tf` が `locked = true` であることを確かめてから `scripts/deploy.sh --infra-only` を流し、確かめ直します。
4. `vg-run` がリポジトリの本物に戻ったことを確かめます。出力が 1 以上なら本物です（スタブの間の確認で入れたスタブには `validate_input` がありません）。

   ```sh
   gcloud workflows describe vg-run --location=asia-northeast1 --project=vg-example-123456 \
     --format='value(sourceContents)' | grep -c validate_input
   ```

   0 なら、`scripts/deploy.sh` が `vg-run` を更新し終える前に、途中で止まったか apply が失敗しています。出力の最後に表示された理由を見ます。apply が `vg-run` の定義を拒んだ（Workflows がデプロイの時点で構文を拒んだなど）ときは、流し直しても直らないので、`infra/workflows/vg-run.yaml` を直す PR をマージしてから流し直します。それ以外は「止まったとき」に従って片付けてから流し直します。流し直して deploy.sh が最後まで成功しても 0 のままなら、1 章「手で terraform を流すとき」の `vg_tf plan -var capture_digest=$C -var web_digest=$W`（今のダイジェスト。`C=$(gcloud run jobs describe vg-ops --region=asia-northeast1 --project=vg-example-123456 --format=json --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com | jq -r '[.. | .image? // empty | strings] | first'); C=${C##*@}`、`W=$(gcloud run services describe vg-web --region=asia-northeast1 --project=vg-example-123456 --format=json --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com | jq -r '[.. | .image? // empty | strings] | first'); W=${W##*@}`）に `google_workflows_workflow.vg_run` の変更が出るかを確かめます（出なければ、gcloud で入れたスタブとの差を Terraform が見ていない。「スタブの間の確認」の `gcloud workflows deploy` と同じフラグ（`--location`・`--project`・`--service-account`・`--impersonate-service-account`）で、`--source=infra/workflows/vg-run.yaml` を入れ直します）。

最初のデプロイは、設定の世代を作らずに終わります。続けて、4 章「枠に移す」の「新しい環境で最初の世代を作る」を行います。

### 消すとき

`terraform destroy` は、次のもので止まります。

- `vg-ops`・`vg-ingest`・`vg-web` と Workflows の `vg-run` の `deletion_protection`、バケットの `force_destroy = false`（中身のあるバケット）
- 監査ログのバケット（P3）はロックするので、プロジェクトを消すまで残ります
- 独自ドメインのマッピング（`web_domain`）は `deletion_policy = "PREVENT"` なので、4 章「vg-web に独自ドメインを付ける」の「外す」で先に外します

## 3. 通知の認証情報（`mattermost-bot-token`・`notify-webhook-url`）

通知は Mattermost か webhook（Slack の Incoming Webhook など）のどちらか 1 つに送ります。何もしなければ Mattermost です。webhook に送る環境でも `mattermost-bot-token` のシークレットは要ります（`notify_webhook_url_version` を書いてあれば、版は無くてかまいません）。

Terraform はこれらのシークレットを作らず、IAM だけを付けます（計画 4 章）。値は標準入力から渡し、シェルの履歴に残さないでください。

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

### webhook に送る

webhook の URL は、それだけで投稿できる認証情報です。トークンと同じく、引数やシェルの履歴に残しません。Mattermost との違いは次のとおりです（spec 5.7）。

- 画像は付きません
- 本人あての投稿（「前」の完了、拒否、途中で止まったこと、版の変化、デプロイの記録、「前」が使えなくなったこと）は、宛先のメールを付けて通知チャンネルに出ます。`notify: false` のサイトの分はどこにも届かず、vg-ops か vg-web のログに `person_post_skipped` だけが残ります。そのサイトで撮る人には、結果の画面で確かめるように伝えます（始められなかったときは「撮った『前』」の一覧に何も出ないので、押した直後に開く画面で確かめるか、押し直します）
- `config/mattermost-users.yaml` は使いません（ファイルは要ります）

#### URL を用意する

使えるのは、`https://` で始まり、利用者名とパスワードを含まない URL だけです。

1. 通知チャンネルの参加者を見て、本人あての投稿が見えてよいことを確かめます。
2. シークレットが無ければ作ります。

   ```sh
   gcloud secrets create notify-webhook-url --replication-policy=user-managed --locations=asia-northeast1 --project=vg-example-123456
   ```

3. 同じ形の投稿を手で送り、`200` が返って、目的のチャンネルに「テスト」が出ることを確かめます。`text` のほかの欄（`event`・`runId`・`url`）を受け付けない受け手では使えません（Slack の文書には、知らない欄の扱いが書かれていません）。`3xx` が返る URL も使えません（転送を追わないため）。

   ```sh
   read -rs U && printf 'url = "%s"\n' "$U" | curl -sS --proto '=https' -K - -w '\n%{http_code}\n' -H 'content-type: application/json' \
     --data '{"text":"テスト","event":"summary","runId":"test","url":"https://example.com/"}'; unset U
   ```

4. 確かめた URL の版を足し、出力された版の番号を控えます。

   ```sh
   read -rs U && printf '%s' "$U" | gcloud secrets versions add notify-webhook-url --data-file=- --project=vg-example-123456; unset U
   ```

5. 版が有効（`ENABLED`）なことを確かめます（最初の構築の段 B では、作業する人の権限で読めるので `--impersonate-service-account` を外します）。

   ```sh
   gcloud secrets versions describe <版の番号> --secret=notify-webhook-url --project=vg-example-123456 --format='value(state)' \
     --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   ```

#### Mattermost から切り替える

`VG_NOTIFY_KIND` を含む版を取り込んだ後に、通常の `scripts/deploy.sh`（`--infra-only` ではないもの）が最後まで成功していることが前提です。古いイメージのまま切り替えると、投稿が全て失敗します。

1. デプロイ担当の 2 名とも、手元の `infra/terraform.tfvars` に `notify_webhook_url_version = "<版の番号>"` を書きます。片方だけだと、もう 1 人のデプロイで黙って Mattermost に戻ります。`mattermost_*` の 3 つは消しません。
2. デプロイ担当が `scripts/deploy.sh --infra-only` で反映します。plan には、`notify-webhook-url` への付与 2 つの作成と、全ての Job と vg-web の `VG_NOTIFY_KIND`、`vg-ops` と vg-web のシークレットの環境変数の変更が出ます。
   - 権限を理由に失敗したら、付与が行き渡るまで 10 分ほど待ってから流し直します
   - 取りやめるときは、2 名とも `notify_webhook_url_version` を消して、もう一度反映します
3. 次の投稿（翌朝の集計か、通知を切っていないサイトのチェック）が目的のチャンネルに届くことを確かめます。別のチャンネルの URL でも投稿は成功するので、アラートでは気づけません。
4. 数日動かして問題が無く、Mattermost に戻す予定が無ければ、Mattermost の側でトークンを失効させ、`mattermost-bot-token` の有効な版を全て無効にします。無効にするまで、vg-ops と vg-web のサービスアカウントは両方を読めます。

   ```sh
   gcloud secrets versions list mattermost-bot-token --filter='state=ENABLED' --project=vg-example-123456 --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   gcloud secrets versions disable <版の番号> --secret=mattermost-bot-token --project=vg-example-123456 --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   ```

#### URL か投稿先のチャンネルを替える

URL が漏れたときは、先に受け手の側で古い URL を失効させます（替えるまで投稿は失敗し、`vg: notify_post_failed` が届きます）。

1. 「URL を用意する」の 1 と 3〜5 で、新しい URL の版を足します。
2. 2 名とも `notify_webhook_url_version` を新しい番号に替え、`scripts/deploy.sh --infra-only` で反映します。取りやめるときは、前の番号に戻します（消すと Mattermost に戻ります）。
3. 次の投稿が目的のチャンネルに届くことを確かめます。
4. 受け手の側で古い URL を失効させ、古い版を無効にします。

   ```sh
   gcloud secrets versions disable <古い版の番号> --secret=notify-webhook-url --project=vg-example-123456 --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   ```

#### Mattermost に戻す

1. トークンを無効にした後なら、「作る」の 2 つ目のコマンドで新しい版を足し、2 名の `mattermost_token_version` を替えます。
2. 2 名とも `notify_webhook_url_version` を消し、`scripts/deploy.sh --infra-only` で反映します。
3. 次の投稿が Mattermost に届くことを確かめます。
4. 受け手の側で URL を失効させ、`notify-webhook-url` の版を上と同じコマンドで無効にします。

### 本人あての DM の宛先（`config/mattermost-users.yaml`）

この節は Mattermost に送る環境だけのものです。

リリース前チェックと更新前後チェックの結果は、押した本人に DM で届きます。Mattermost でログインする環境では、画面から起動した人には、ログインのときに残した利用者 ID で届くので、対応表は要りません（手で `ops:<メール>` を付けて起動する人だけ、下と同じように決めます）。IAP の環境では、ボットは IAP のメール（画面を開いた Google のアカウント）で Mattermost の利用者を引き（`GET /api/v4/users/email/<メール>`）、403（サーバーの設定でメールを見せない）か 404（そのメールの利用者がいない）が返ったときだけ、この対応表を読みます。引けなければ、通知チャンネルに宛先を書いて送り、`dm_unresolved` のアラートが出ます（4 章「アラートの表」）。

**Mattermost でログインする環境では、ここから先の「人」は、`ops:<メール>` を付けて手で起動する人だけです**（画面でボタンを押すだけの人は書きません）。

対応表が要るかは、デプロイ担当が、自分のメールをボットのトークンで引いて決めます。トークンを読むと、監査ログに残ります（運用チームはトークンを読めないので、デプロイ担当が読みます）。作業を途中でやめるときも、最後に `unset T` します。

```sh
I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
S=https://<Mattermost のサーバー>
T=$(gcloud secrets versions access latest --secret=mattermost-bot-token --project=vg-example-123456 $I)
printf 'Authorization: Bearer %s\n' "$T" | curl -sS -o /dev/null -w '%{http_code}\n' -H @- "$S/api/v4/users/email/<自分のメール>"
# 対応表が要らなければ、ここで unset T
```

- `403`: サーバーがボットにメールを見せない設定です。IAP の環境では、画面でボタンを押す人（`users_group` と `ops_group` のメンバー）を全員、対応表に書きます
- `200`: メールで引けるので、対応表は空（`users: {}`）でかまいません。ただし、IAP のメール（Google のアカウント）と Mattermost に登録したメールが違う人は、その人の分だけ 404 になります。そういう人は対応表に書きます
- `404`: そのメールの利用者が見つかりません。下のコマンドで自分のユーザー名を引いて ID が出れば、Mattermost のメールが IAP のメールと違うので、対応表に書きます。出なければ、Mattermost にアカウントがありません

対応表のキーは IAP のメール（`ops:` で起動する人は、`ops:` の後ろに書くメール）を小文字で、値は Mattermost の利用者 ID（26 文字の英小文字と数字）です。ユーザー名（Mattermost の `@` の後ろ）から ID を出すには、同じシェルで次を流します。ID が出ない行は、ユーザー名の誤りか、ボットからその人が見えないか、`T` が空か無効です。

```sh
for u in <ユーザー名> <ユーザー名>; do
  printf '%s ' "$u"
  printf 'Authorization: Bearer %s\n' "$T" | curl -sS -H @- "$S/api/v4/users/username/$u" | grep -o '"id":"[a-z0-9]*"' | cut -d'"' -f4 | grep . || echo '（出ない）'
done
unset T
```

ID は出力の 2 列目を貼り付け、手で打ちません。写し違いが別の人の ID になると、結果の DM（サイトの名前と URL を含む）がその人に届き、アラートも出ないためです。PR には上の出力（ユーザー名と ID の組）を貼り、レビューする人が対応表と突き合わせます。

```yaml
users:
  taro.yamada@example.com: abcdefghijklmnopqrstuvwxyz
```

複製で `config/mattermost-users.yaml` を直し、`git add -f` で PR を出してマージした後、デプロイ担当が `scripts/deploy.sh --config-only` で反映します。人が増えたとき・抜けたとき・Mattermost のアカウントを作り直したとき（ID が替わる）も同じ手順で直します。反映した後は、その人がボタンを押したときに DM が届き、`dm_unresolved` が出ないことを確かめます。対応表を空のままにしたときも、最初に各人が押したときに同じことを確かめます。

## 4. デプロイ担当の手順（計画 10.2）

### どれを使うか

| 変えたもの | コマンド |
|---|---|
| コード | `scripts/deploy.sh` |
| `config/mattermost-users.yaml` だけ | `scripts/deploy.sh --config-only` |
| 画面のログイン（`mattermost_login`）だけを、急いで | `scripts/deploy.sh --infra-only --login-only`（実行中のチェックを待たない。ログインに関わるリソースのほかに差があれば止まる。リソースの中の差は plan で確かめる。急がなければ `--infra-only`） |
| サイトの設定を前の世代に戻す | `scripts/deploy.sh --config-only --restore <世代の名前>`（下の「サイトの設定を前の世代に戻す」） |
| IAM・Terraform・枠の数（`capture_slots`）・`mattermost_token_version`・`notify_webhook_url_version` だけ | `scripts/deploy.sh --infra-only` |
| 最初の設定の世代を作る（枠への移行と、新しい環境で 1 回だけ） | `scripts/deploy.sh --config-only --migrate`（下の「枠に移す」） |

サイトの設定は、設定の世代（`config` バケット）が正本です。通常のデプロイと `--config-only` は、今の世代に入っている、利用者が書いた形（`sources`）から設定を作り直し、対応表だけを手元の `config/mattermost-users.yaml` に替えます。`config/sites/` の YAML は読みません。作り直した結果が今と同じなら、世代を増やさず、切り替えません。

毎日の見守りの時間帯（3:00〜5:00）を避けます。通常のデプロイと `--config-only` は、ロックを取った直後に設定を作り直すので、`config/mattermost-users.yaml` が正しいことが前提です。

### 実行する

1. main の最新を取り、CI が通っていることを GitHub で確かめます。
2. スクリプトを実行します。スクリプトは `vg-tf-admin` を借りて動きます。
3. 設定の差（変わるときだけ）と `terraform plan` が出たら、知らない追加・変更・削除が無いことを確かめて `yes` を入力します。
   - tfvars と `infra/iam.tf`・`infra/audit.tf` を変えていないのに、`google_iap_web_cloud_run_service_iam_policy`・`google_logging_log_view_iam_policy`・`google_storage_managed_folder_iam_policy` の更新が出たら、Terraform の外で足された付与を外す差分です。plan の出力を保存してから `yes` で外し、誰がいつ足したかを Admin Activity 監査ログで確かめます（外すまでのあいだ、足された付与が効き続けるため、止めずに外します。記録は `_Required` に 400 日残ります）。

     ```sh
     gcloud logging read 'logName:"cloudaudit.googleapis.com%2Factivity" AND protoPayload.methodName:("SetIamPolicy" OR "setIamPermissions")' \
       --project=vg-example-123456 --freshness=400d \
       --format='table(timestamp,protoPayload.authenticationInfo.principalEmail,protoPayload.resourceName)'
     ```

     足したのが Terraform でも知っている人でもなければ、組織管理者に知らせ、段 D の確認を流します。同じ差分がデプロイのたびに出るなら、Google が自動で足す付与なので、issue にして Terraform のポリシーに取り込むかを決めます。
   - 通知先を替えていないのに、`VG_NOTIFY_KIND` の値か、通知のシークレットの環境変数の名前（`VG_MATTERMOST_TOKEN`・`VG_NOTIFY_WEBHOOK_URL`）が変わる差分が出たら（`VG_NOTIFY_KIND` を初めて入れるデプロイでの追加は除きます）、`yes` を押さずに止めます。2 名の tfvars の `notify_webhook_url_version` が揃っていません（書き忘れか消し忘れ）。版の番号だけが変わる差分に心当たりが無いときも、2 名の `mattermost_token_version`・`notify_webhook_url_version` を照らし合わせます
   - 2 名の `infra/terraform.tfvars` の `alert_emails`・`billing_account`・`budget` が同じで、`infra/monitoring.tf`・`infra/budget.tf` を変えていない（取り込んだ upstream の変更にも無い）のに、アラートポリシー（`google_monitoring_alert_policy`）・通知チャンネル（`google_monitoring_notification_channel`）・予算（`google_billing_budget`）の更新が出たら、Terraform の外で変えられたものです（ポリシーとチャンネルは運用チームが `monitoring.editor` で変えられます。予算は請求先アカウントのリソースで、請求先アカウントの権限を持つ人と、このプロジェクトの Owner（段 D の後は `vg-tf-admin` を借りた人）が変えられます）。上と同じく `yes` で戻します。ポリシーとチャンネルを誰が変えたかは、次のコマンドで確かめます。2 名の tfvars の値が違うなら、先に替えた人の値に戻すことになるので、揃えてから進めます（予算の置き換え（destroy と create）が出たら、`billing_account` の食い違いを先に疑います。どちらの値が正しいかは、「P4（監視と予算）を動いている環境に入れる」の 2 の `gcloud billing projects describe` で決めます）

     ```sh
     gcloud logging read 'logName:"cloudaudit.googleapis.com%2Factivity" AND protoPayload.serviceName="monitoring.googleapis.com"' \
       --project=vg-example-123456 --freshness=400d \
       --format='table(timestamp,protoPayload.authenticationInfo.principalEmail,protoPayload.methodName,protoPayload.resourceName)'
     ```
   - `vg-daily`・`vg-check-daily` の `paused` の変更が出たら、tfvars の `daily_paused`・`check_daily_paused` を変えたときか、誰かが `gcloud` で止めた・動かしたままのときです。tfvars を変えていないのに出たら、向きにかかわらず `yes` を押さずに止め、2 名の tfvars が揃っているか（片方の書き忘れが無いか）と、誰がなぜ止めた・動かしたかを確かめます（下の「Scheduler を止めて試し、再開する」）
   - `google_cloud_run_v2_service.web` の `iap_enabled`・`invoker_iam_disabled`・`VG_IAP_AUDIENCE`・`VG_LOGIN_*`（シークレットの版を含む）に、今回自分が変えた値からは出ないはずの変更が出たら、`yes` を押さずに止め、2 名の tfvars の `mattermost_login`・`mattermost_url`・`web_domain` をそろえます（`mattermost_url` を変えたときは `VG_LOGIN_MATTERMOST_URL`、`web_domain` を変えたときは `VG_LOGIN_ORIGIN` の差が出るのが正しい状態です）。片方の値が古いと、ログインの方法が Google に戻る、前のチームの人が入れる、無効にした鍵の版を指して画面が起動できない、のどれかになります。普段のデプロイでも vg-web の差は必ず出る（イメージのダイジェスト）ので、紛れさせないよう、この名前を探して見ます
   - `google_project_iam_member_remove.compute_default_editor` の作成が出たら、Compute Engine の既定の SA に自動で付いた `roles/editor` を外す差分です。このリソースを含む最初のデプロイと、API を新たに有効にして付与が付け直されたときに出ます。知らない変更ではないので `yes` で外します（2 章の段 D）
   - tfvars の `static_egress_slots` を変えていないのに、撮影ジョブの `vpc_access` の追加・削除が出たら、`yes` を押さずに止め、2 名の値をそろえます（下の「撮影ジョブの出口の IP を固定する」）
   - `google_cloud_run_domain_mapping.web` の置き換え（`-/+`）・削除・作成が出たら、`yes` を押さずに止めます（下の「vg-web に独自ドメインを付ける」）。マッピングについて出てよいのは、取り込んだ直後の `deletion_policy` の変更だけです
4. 終わったら、ブラウザで `vg-web` の URL（`gcloud run services describe vg-web --region=asia-northeast1 --project=vg-example-123456 --format='value(uri)'`）を開き、一覧が出ること（401・503 でないこと）を確かめます。独自ドメインを付けていれば、その URL（`https://<web_domain>`）も開きます。Cloud Run の Ready の確認では、IAP の JWT の検証の誤り（`VG_IAP_AUDIENCE` の取り違えなど）で全員が 401 になることや、Mattermost のログインの誤りに気づけないためです。Mattermost でログインする環境では、シークレットウィンドウで開き、ログインから試します。デプロイ担当は `ops_group`（Mattermost でログインする環境では、入れる人のチーム）にいる前提です。
   - 401（「ログインを確かめられませんでした」）: vg-web のログの `iap_rejected` の `cause` を見ます（「アラートの表」の「vg: iap_rejected」）
   - 503（「IAP の公開鍵を取得できません」）: 「アラートの表」の「vg: iap_keys_fetch_failed」
   - Mattermost でログインする環境で入れないとき: 下の「ログインできないと言われたら」
   - IAP の 403: 開いた人が `users_group` にも `ops_group` にもいません。デプロイの失敗ではありません

### 止まったとき

| 表示 | すること |
|---|---|
| HEAD が origin/main と一致しない、未コミットか未追跡のファイルがある | main の最新を取り、手元の変更を片付けてから実行し直します |
| `*.auto.tfvars` などがある | Terraform だけが別の値を読むので、消してから実行し直します |
| git で追跡していない設定ファイルがあります | `config/` に、追跡していない YAML（`git add -f` の付け忘れ、古い clone に残った設定）があります。運用する組織の複製で `git add -f` して PR でレビューしてからマージし、流し直します。要らないファイルなら消します（「運用する組織の複製」） |
| skip-worktree か assume-unchanged の付いたファイルがあります | 手元だけの変更を `git status` に出さなくする印が、表示されたファイル（`config/` に限らず、`infra/`・`scripts/` なども見ます）に付いています。`git update-index --no-skip-worktree --no-assume-unchanged <ファイル>` で外し、手元の変更があれば PR でレビューしてから流し直します |
| 環境変数 `GIT_...` があります | シェルに git の場所や設定を変える環境変数（`GIT_DIR` など）が残っていて、確認が別のリポジトリを調べるおそれがあります。`unset` してから実行し直します |
| 別のデプロイがロックを持っている | 表示された持ち主に連絡します |
| デプロイの前に確かめる run があります（実行中の run か、組にできる「前」が残っている） | 一覧の撮った人（`triggeredBy`）と最新の「後」を見て、本人に確かめます。デプロイで「前」が使えなくなってよければ `--force` を付けて実行し直します |
| 実行中の run と「前」を確かめられない | `--force` でも続けません。時間をおいて実行し直します。最初の構築の直後は、Firestore の複合インデックスの作成が終わるまで（数分）この表示で止まることがあります |
| 実行中の run が終わらない（`--infra-only`） | 60 分待っても終わらない run を確かめます（運用チームの `vg-run` の `unlock`） |
| `--config-only` で、今のイメージの `vg-ops` が `--self-check` に失敗した | イメージは変えていません。今動いている版そのものが壊れているので、直した版をマージして `scripts/deploy.sh` を実行します |
| `terraform apply` が vg-web の更新で失敗し、vg-web のリビジョンのログに `Mattermost のログインの設定が無いか、形が違います: …` | 出た名前の変数の値の形が違います（シークレットの末尾の改行や空白など）。IAP から切り替えている途中なら、IAP は外れているので全員が入れません（急ぐなら「Google に戻す」）。鍵などの差し替えなら、前の版が応え続けます。「画面のログインを Mattermost にする」の「鍵・クライアントシークレット・チームを替える反映が失敗したら」のとおり、正しい値の版に替えます |
| `--login-only` が「ログイン以外の差があるので」で止まった | 出た差を確かめ、知っている変更なら `--login-only` を外して流します |
| `terraform apply` が vg-web（`google_cloud_run_v2_service.web`）の更新で失敗し、vg-web のリビジョンのログに `VG_IAP_AUDIENCE は … の形で指定してください` | vg-web の Cloud Run に IAP の audience（`/projects/<番号>/locations/asia-northeast1/services/vg-web`）が渡っていません。Terraform の vg-web の `VG_IAP_AUDIENCE`（`infra/run.tf`）を確かめます。ログは `gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="vg-web"' --limit=20 --freshness=1d --project=vg-example-123456 --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` で見ます。全ての Job（`google_cloud_run_v2_job.jobs`）は vg-ops に渡す vg-web の URL（`VG_WEB_URL`）を参照して vg-web の後に更新されるので、前のイメージのまま残ります。vg-web は前のリビジョンが応答を続け、`sites/active` も前の世代のままです。vg-web にも Job にも依存しないリソース（`vg-run` の Workflow、IAM など）は新しくなっていることがあるので、次の毎日の見守り（3:00）までに、直した版をマージするか main でその変更を revert して、`scripts/deploy.sh` を実行し直します。P3・P4 の変更か、`VG_NOTIFY_KIND` を入れた変更を戻すときは、表の下の「P3・P4 の Terraform は戻さない」に従います。疎通確認で Ready でないと出たとき（apply は済んでいる）は下の行に従います |
| vg-web が Ready でない、`vg-ops --self-check` が失敗した（通常のデプロイ） | apply は済んでいて、Job と service はもう新しいイメージで動いています（`sites/active` だけが前の世代のままです）。次の毎日の見守り（3:00）までに、main でその変更を revert するか直した版をマージして（upstream の取り込みの merge を戻すときは `git revert -m 1 <merge のコミット>` か GitHub の Revert。P3・P4 の Terraform か `VG_NOTIFY_KIND` を入れた変更を含むときは表の下の段落に従います）、`scripts/deploy.sh` を実行し直します（`--infra-only` は今のイメージ、つまり失敗した版のまま apply するので、戻すのには使えません）。P3・P4 の変更か、`VG_NOTIFY_KIND` を入れた変更を戻すときは、表の下の「P3・P4 の Terraform は戻さない」に従います |
| まだ枠の世代がありません・枠への移行の前なので、--infra-only は使えません | 枠への移行の途中なら、下の「枠に移す」の順に進めます。「今の設定は、枠への移行の前の世代です」も同じですが、版は戻さず、設定だけを移行の前の世代に戻したのなら、`sources` のある世代に切り替え直します（「消えた設定を戻す」）。移行を終えた環境で「まだ枠の世代がありません」と出たら、`sites/active` が消えています。`--migrate` で作り直さず（移行の後の変更が消えます）、「消えた設定を戻す」に進みます |
| 枠の撮影ジョブがまだありません・vg-ops がまだ枠の版ではありません・vg-ops を読めません | `--migrate` の前に、通常のデプロイ（`scripts/deploy.sh`）を最後まで終えます。途中で失敗していたら流し直します。デプロイが終わっているのに「読めません」と出たら、上に出た gcloud のエラー（通信や認証）を直して流し直します |
| 設定の世代が残っているかを確かめられません | 何も変えていません。上に出た gcloud のエラー（通信や認証）を直して流し直します |
| 枠への移行は済んでいます | `--migrate` は使えません。YAML から作り直すと、移行の後の変更が消えるためです |
| サイトが使う枠が、この plan の後に無くなります | 表示された枠をサイトが使っています（移行の前は、サイトの数だけ `s01` から使います）。2 名の tfvars の `capture_slots` を増やして流し直します。Job も `sites/active` も変えていません |
| 動いている run が使う枠が、この plan の後に無くなります | `capture_slots` を減らした分の枠で、撮影中の run があります。run が終わるのを待って流し直します。待っても終わらなければ、止まった run が残っているので、完了確認を手で起動してから流し直します（下の「毎朝の完了確認を手で起動する」）。`--force` でも続けません。撮影ジョブが先に消えると、その run の後始末が止まり、ロックが残るためです |
| plan を確かめている間に設定が変わりました | 画面で設定が変わりました。何も apply していません。流し直すと、新しい設定から作り直します |
| 枠 … はありません（移行の後）、枠の撮影ジョブが 1 つもありません | サイトが使う枠の撮影ジョブ（`vg-cap-<枠>`）が、消えているか、apply の途中の失敗でできていません。`scripts/deploy.sh --infra-only` で作ってから流し直します |
| … 番目のサイトの設定に誤りがあります | 今の世代（`--restore` では戻す先の世代）の `sources` が、新しい版の検査を通りません。表示された項目が、その版で変わった所です。版を戻すか、`sources` をそのまま受け付ける版に直します。設定も Job も変えていません |
| ロックが残りました | 下の「ロックを外す」 |
| デプロイのロックが外されています・別の人が取り直しています | 誰かが `--unlock` しました。`sites/active` は前の世代のままです（通常のデプロイで apply の後なら、Job と service はもう新しいイメージです）。ロックの持ち主に確かめてから、`scripts/deploy.sh` を流し直します |
| 切り替えは済んでいます。ロックが自分のものと確かめられないので、古い世代の削除だけを飛ばしました | デプロイは終わっています（終了コードは 0）。残った世代は次のデプロイが消します |
| sites/active が切り替わったかを確かめられません | 書き込みの後に通信が切れました。`gcloud storage cat gs://vg-example-123456-config/sites/active --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com \| grep -Fx '<表示された名前>'` が名前を出せば、切り替わっています。違えば、同じモードで流し直します |
| `sites/active` の書き込みで `412`（Precondition Failed）などのエラーが出て、「切り替えられませんでした」で止まった | 設定を作り直した後に、別の書き込みがありました。`sites/active` は前の世代のままです（通常のデプロイなら apply は済んでいて、Job と service はもう新しいイメージです。`--config-only` はイメージも Terraform も変えていません）。ほかのデプロイが動いていないことを確かめてから、同じモードで流し直します（新しい設定から作り直すので、あいだに入った変更は残ります） |
| 環境変数 `CLOUDSDK_AUTH_ACCESS_TOKEN_FILE`・`CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` があります、gcloud の設定に `auth/...` があります | gcloud が `gcloud auth login` のアカウントと別の主体の token を返すので、Terraform が借りる元とロックの持ち主が食い違います。表示された環境変数を `unset` するか、設定を `gcloud config unset <プロパティ>` で外してから実行し直します（1 章の「認証」） |
| gcloud の設定 … を読めません | `gcloud config get` が失敗しました。`gcloud` が動くか（`gcloud info`）と、設定のファイルを読めるかを確かめてから実行し直します。ロックを取る前に止まっています |
| gcloud の token を取れません | `gcloud auth login` のログインが切れています。ログインし直してから流し直します。terraform の init・plan・apply のどれかの前に止まっているので、Terraform は何も変えていません。デプロイのロックは外れています（通常のデプロイでは、イメージの push と設定の世代の配置は済んでいて、`sites/active` は前の世代のままです） |
| `terraform apply` が `google_cloud_run_domain_mapping.web` の作成で権限か既存（403・409）を理由に失敗した | tfvars に `web_domain` を書いたのに、マッピングを取り込んでいません。Job はマッピングに依存するので、`VG_WEB_URL` は切り替わっていません。4 章「vg-web に独自ドメインを付ける」の「取り込む」の 2 で取り込んでから流し直します。マッピングをまだ作っていないなら、2 名の tfvars から `web_domain` を消して流し直します |
| Docker が応答しません | Docker（OrbStack など）を起動してから実行し直します。ロックを取る前・ビルドの前に止まっています |
| OrbStack の Docker からの push には crane が要ります | `brew install crane` で入れてから実行し直します（1 章の「コマンド」）。ロックを取る前・ビルドの前に止まっています |
| 環境変数 `TF_...`・`GOOGLE_BACKEND_IMPERSONATE_SERVICE_ACCOUNT` があります | シェルに Terraform の環境変数が残っています。`unset` してから実行し直します。`TF_CLI_CONFIG_FILE` の中身（provider の mirror など）が要るなら、`~/.terraformrc` に移します |
| `terraform plan`・`apply` が予算（`google_billing_budget`）の読み取りか作成で 403（`billing.budgets`） | 先に、tfvars の `billing_account` がプロジェクトの請求先と同じかを、「P4（監視と予算）を動いている環境に入れる」の 2 の `gcloud billing projects describe` で照合します（例の値のままなど、ID の誤りでも権限のエラーになりえます）。同じなら、`vg-tf-admin` に請求先アカウントの `roles/billing.costsManager` が付いていないか、外されています。2 章の前提のコマンドで確かめ、組織管理者に付けてもらいます。付くまで、Terraform を動かすデプロイ（通常・`--infra-only`）は止まります。サイト設定の反映は `--config-only` で流せます。apply の途中で止まったときは、Job と service が新しいイメージになっていることがあります（下の「`terraform apply` が途中で失敗した」） |
| `terraform apply` が予算の作成で、通貨（`currency_code`）を理由に拒まれた | `budget` の通貨が請求先アカウントの通貨と違います。2 名の `infra/terraform.tfvars` の `budget` を請求先アカウントの通貨で書き（1 章）、流し直します |
| `Error acquiring the state lock`（Terraform） | apply の途中で端末が落ちると、Terraform の state のロックが残ります。表示された Lock ID を、ほかのデプロイ担当が動かしていないことを確かめてから、1 章「手で terraform を流すとき」の準備の後に `vg_tf force-unlock <Lock ID>` で外します（デプロイのロックとは別のものです） |
| 設定は今の世代と同じなので、切り替えません | 誤りではありません。設定に変わるところが無かったので、世代を増やしていません |
| 古い設定の世代を消せませんでした | デプロイは終わっています。残った世代は次のデプロイが消します |
| `terraform apply` が途中で失敗した（`Error:` の後にリソース名） | apply が済んだリソースはそのまま残り、Job と service が新しいイメージになっていることがあります（`sites/active` は前の世代のままです）。表示された理由を直してから流し直します。IAP の付与（`google_iap_web_cloud_run_service_iam_policy`）で利用者のグループが見つからないときは、グループを作り（2 章の前提）、2 名の `users_group` を確かめてから流し直します。`vg-audit` の作成が `locked` を理由に拒まれたときは、2 章の段 C のとおり PR を 2 回に分けます。P3・P4 の変更か、`VG_NOTIFY_KIND` を入れた変更を戻すときは、表の下の「P3・P4 の Terraform は戻さない」に従います |

複製で upstream の取り込み（merge）を revert で戻したときは、6 章「運用する組織の複製」の取り込みの注意（upstream で直った後の取り込みのブランチで、merge の前にその revert を revert する）に従います。

P3・P4 の Terraform は戻さない: どの行から戻すときも、P3 の Terraform（`infra/audit.tf`、IAP の付与、capture の managed folder の付与）と P4 の Terraform（`infra/monitoring.tf`、`infra/budget.tf`、`vg-check-daily` の `paused` を `check_daily_paused` に従わせる行）は revert で戻さず、直す側で進めます。P3 の分を戻すと、ロックした `vg-audit` の削除で apply が止まり続け、managed folder の付与が次の apply まで消え、IAP のポリシーが消えて画面に誰も入れなくなるためです。P4 の分を戻すと、`vg-check-daily` が止まり、途絶のポリシーも消えて、完了確認が止まったことをどのアラートも知らせなくなるためです。`infra/run.tf` の、投稿の失敗のアラート（`google_monitoring_alert_policy.log_match`）への依存も残します。アラートは新旧どちらの event 名（`notify_post_failed`・`mattermost_post_failed`）も受けるので、コードだけを戻せば投稿の失敗は届き続けます。まとめて戻すと、アラートの作り直しのあいだ、どちらも届きません。webhook に送る環境で、`VG_NOTIFY_KIND` を読まない版までコードを戻すときは、先に 3 章「Mattermost に戻す」を済ませます（古いコードは webhook に送れず、投稿が全て失敗するため）。Mattermost が無い環境では、戻さずに直した版を入れます。画面や vg-ops の不具合で戻すときは、そのコードだけを戻します。upstream の取り込みの merge に P3・P4 の Terraform が含まれるときは、merge を丸ごと revert せず、不具合のあるコードだけを戻すコミットを作ります。

### P3（IAP と監査ログ）を動いている環境に入れる

この節は P3 より前に構築した環境のための手順で、今の main は P1・P2 だけを apply した環境に入れられません（今の main には、P1・P2 が作った capture の managed folder の付与 `google_storage_managed_folder_iam_member` を管理から外す記述が無いので、plan がその付与の削除になり、次の apply まで撮影できなくなるため）。そうした環境が出てきたら、P3 の Terraform を入れた版（#542 より前）で先に apply します。

P1・P2 を apply 済みの環境に、P3 の Terraform（IAP の付与、監査ログのバケット `vg-audit` と sink、借用の記録）を入れるときは、次の順に行います。Terraform は、監査ログの sink を作ってから `vg-web` と Job を新しい版にするので、承認・デプロイ記録の行を出すコードと同じデプロイに入ってもかまいません（`vg-audit` の作成が拒まれたときは、新しい版にする前に apply が止まります）。ただし sink がログを送り始めるまで数分かかる（https://docs.cloud.google.com/logging/docs/export/configure_export_v2 ）ので、P3 のデプロイの後の最初の承認とデプロイ記録の行が `vg-audit` に出ることを「監査ログを見る」で確かめます。出なければ、その行は出し直されない（`auditPending` が外れている）ので、`_Default` から読み出して保存し、issue にします。IAP の JWT を検証する画面（`VG_IAP_AUDIENCE` を読む版）は、この Terraform と同じかそれより後にマージします（先に main に入ると、`VG_IAP_AUDIENCE` が無いので vg-web が起動しないため）。

1〜3 は、P3 の PR をマージする前に済ませます。`scripts/deploy.sh` は main の最新しかデプロイしないので、マージした後は、どちらのデプロイ担当が流すデプロイでも P3 の導入になり、準備が済むまで Terraform を動かすデプロイ（`--config-only` 以外）が plan（`users_group` が無い）か IAP の付与で止まるためです。マージした後の最初の Terraform を動かすデプロイを、モードを問わず P3 の導入として扱い、5 を流します。

1. 組織管理者に、2 章の前提の 2 つのグループを用意してもらいます。利用者のグループを作り、運用チームのグループの参加の設定を確かめてもらいます。既にあるグループを利用者のグループに使うなら、そのグループも同じく設定を確かめてもらいます。2 つのグループのどちらかが招待だけになっていなかったなら、今のメンバーを運用チームが把握している顔ぶれと突き合わせます（自分で入った人は、設定を直しても残るため）。
2. 2 名とも、手元の `infra/terraform.tfvars` に `users_group` を書きます。
3. デプロイ担当が、今の capture の managed folder のポリシーに Terraform の付与（その枠の撮影ジョブの SA の `in/` の `objectViewer`、`out/` の `objectViewer`・`objectCreator`）以外が無いことと、`vg-web` の IAP のポリシーに `bindings` が無いこと（P3 より前は IAP の付与を作っていないため）を確かめます。この Terraform はこれらのポリシーを「作成」として上書きするので、それまでに Terraform の外で足された付与は plan に出ずに消えるためです。

   ```sh
   I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   gcloud storage managed-folders list gs://vg-example-123456-capture/ $I
   gcloud storage managed-folders get-iam-policy gs://vg-example-123456-capture/<フォルダ> $I   # 一覧の全てのフォルダについて
   N=$(gcloud projects describe vg-example-123456 --format='value(projectNumber)' $I)
   T=$(gcloud auth print-access-token $I)
   printf 'Authorization: Bearer %s\n' "$T" | curl -sS --fail-with-body -X POST -H @- -H 'Content-Type: application/json' -d '{}' \
     "https://iap.googleapis.com/v1/projects/$N/iap_web/cloud_run-asia-northeast1/services/vg-web:getIamPolicy"
   unset T
   ```

   知らない付与があれば、外す前に組織管理者に知らせ、Admin Activity 監査ログ（上の「実行する」の 3）で誰が足したかを確かめます。
4. `scripts/deploy.sh` を実行します。`terraform plan` には、次のものが出ます。
   - capture の managed folder の付与を決める `google_storage_managed_folder_iam_policy` の作成
   - `vg-audit` の作成（ロックするので、作った後は消せません）、sink、`_AllLogs` のビューの付与、`iam.googleapis.com` の監査の設定
   - `vg-web` の IAP の付与（`google_iap_web_cloud_run_service_iam_policy`）の作成
   - `vg-web` の `VG_IAP_AUDIENCE` と、`vg-ops` の Job の `VG_WEB_URL` の追加
5. 終わったら、次を確かめます。
   - `gcloud logging buckets describe vg-audit --location=asia-northeast1 --project=vg-example-123456 --format='value(locked,retentionDays)'` が `True 400`。`True 400` でなければ（`locked` の列が空か `False`）作成の要求でロックが効かなかったので、同じデプロイ担当がすぐに `scripts/deploy.sh --infra-only` を流し、`True 400` になることを確かめます（plan に `vg-audit` の `locked` の変更が出ます）。作成が拒まれて PR を 2 回に分けた（2 章の段 C）ときは、続けて `locked = true` を戻す PR をマージし、`scripts/deploy.sh --infra-only` で反映してから `True 400` を確かめます
   - 次の箇条の段 D の確認より先に、デプロイから 1 時間以上置いてから（gcloud が借りたトークンを使い回すと、新しい借用の記録が出ないため）、`gcloud projects describe vg-example-123456 --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` を 1 回流し、「監査ログを見る」で、デプロイの完了より後の時刻の `vg-tf-admin` への `GenerateAccessToken` の行が 1 件以上あること（監査の設定と sink は同じ apply で作られるので、デプロイそのものの借用は記録されないことがあるため）
   - 2 章の段 D の Policy Analyzer の問い（組織管理者に依頼）と「Policy Analyzer で見えないもの」を 1 回流すこと（段 D は P3 より前に済んでいるため）。managed folder の一覧に入れ子の `<枠>/in/` と `<枠>/out/` が出ることも見ます（出なければ、段 D のこの確認は上のフォルダしか見ていないことになります）

### P4（監視と予算）を動いている環境に入れる

P1〜P3 を apply 済みの環境に、P4 の Terraform（アラートと予算の通知、ログベースの指標、予算、Secret Manager の Data Access 監査ログと sink の条件、運用チームの `serviceUsageConsumer`、`vg-check-daily` の変数 `check_daily_paused`）と、`scripts/deploy.sh` の設定の確認（追跡していない設定の YAML と、skip-worktree・assume-unchanged の印で止める）を入れるときは、次の順に行います。

P4 の変更が入った main をデプロイする前に、1〜3 を済ませます。`scripts/deploy.sh` は `origin/main` の最新しかデプロイしないので、準備の前に P4 が入ると、Terraform を動かす全てのデプロイが plan（必須の変数が無い）か予算の作成で止まり、apply が予算で止まると Job と service だけ新しいイメージになるためです。複製への移行の前に P4 が入ると、手元に追跡していないサイトの YAML がある clone で `deploy.sh` が止まります。

1. 組織管理者に `vg-tf-admin` への請求先アカウントの `roles/billing.costsManager` を付けてもらい、2 章の前提のコマンドで確かめます。
2. 2 名とも `infra/terraform.tfvars` に `alert_emails`・`billing_account`（`create_project = false` の環境では新たに）を書き、請求先アカウントが USD でなければ `budget` を書きます（1 章）。`gcloud billing projects describe vg-example-123456 --format='value(billingAccountName)' --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` の `billingAccounts/` の後ろが、tfvars の `billing_account` と一致することを確かめます（違っても予算は作れて、一度も鳴りません）。`vg-daily` を既に動かしている環境（`daily_paused = false`。一度集計まで終えている）では、`check_daily_paused = false` も書きます。まだ動かしていない環境では書かず、下の「毎日の見守りと完了確認を動かす・止める」で `vg-daily` と一緒に動かします。
   - `check_daily_paused = false` を書いたなら、この後のどちらのデプロイでも `vg-check-daily` が動き始めうるので、ここで通知チャンネルに断っておきます。最初の完了確認は、P3 のあいだに送れずに残った集計の投稿をまとめて送り直しうるためです（送り直しに日数の上限はありません）。
3. 運用する組織の複製へ移ります（「運用する組織の複製」の移行の手順。手元の `infra/terraform.tfvars` を新しい clone に写します）。
4. 複製を P4 より前の upstream から作ったときは、P4 を含む upstream を取り込む PR をマージします（「運用する組織の複製」の取り込み）。複製を作った時点で P4 を含んでいれば、この手順はありません。
5. その後の最初の Terraform を動かすデプロイを、モードを問わず P4 の導入として扱います。`terraform plan` には次のものが出ます。
   - 通知チャンネル（`google_monitoring_notification_channel`）、アラートポリシー（`google_monitoring_alert_policy`）、ログベースの指標（`google_logging_metric`）、予算（`google_billing_budget`）の作成
   - `secretmanager.googleapis.com` の監査の設定（`google_project_iam_audit_config`）の作成と、sink（`google_logging_project_sink.audit`）の条件の変更
   - 運用チームの `roles/serviceusage.serviceUsageConsumer` の付与
   - `check_daily_paused = false` を書いた環境では、`vg-check-daily` の `paused` の変更
6. 終わったら、次を確かめます。
   - `gcloud billing budgets list --billing-account=<id> --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` に `vg` の予算が出ること
   - Cloud Console の Monitoring の「アラート」→「通知チャンネルを編集」の Email に、`alert_emails` の宛先が全て出ること（`gcloud` の `monitoring channels` は GA に無いため Console で見ます）。2 章の段 C の後と同じく、未知の `kind` の Workflows の失敗で全ての宛先に届くことも確かめます
   - `gcloud scheduler jobs describe vg-daily --location=asia-northeast1 --project=vg-example-123456` と `vg-check-daily` の `state` が tfvars のとおりであること（手順 2 で `check_daily_paused = false` を書いたなら両方 `ENABLED`）。`vg-check-daily` を動かしたなら、最初の回（5:00 か 17:00）の後で、生存の指標に 1 点入ったことを Metrics Explorer（`logging.googleapis.com/user/vg_check_daily_alive`）で確かめます（1 点も入らないと、途絶のアラートは鳴りません）
   - 「監査ログを見る」で、シークレットの値の読み取り（`AccessSecretVersion`）の行が出て、行に値（`payload`）が入っていないこと。表の形式では値の欄が出ないので、その行を `--format=json` で読み、`payload` の欄が無いことを確かめます。値が入っていたら、そのシークレットの値を替えて issue にします。監査の設定と sink の条件はこの apply で入り、送り始めるまで数分かかるので、apply から 10 分ほど置いてから読み、出なければ数分後にもう一度読みます。Cloud Run の起動時のシークレットの解決が記録されるかは確かめられていないので、出なければデプロイ担当が使い捨てのシークレットを作って読み、確かめた後に消します（本番のシークレットは読みません）。名前は `vg-` で始めません（`vg-<枠>-` で始まる名前は、その枠の撮影ジョブが読めるため）

     ```sh
     I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
     printf x | gcloud secrets create audit-read-check --data-file=- --replication-policy=user-managed --locations=asia-northeast1 --project=vg-example-123456 $I
     gcloud secrets versions access latest --secret=audit-read-check --project=vg-example-123456 $I >/dev/null
     gcloud secrets delete audit-read-check --quiet --project=vg-example-123456 $I
     ```

### パスワードの使い道の確認（vg-pin）を動いている環境に入れる

この確認を持つ版は、`vg-pin` の無いロールと本番以外の Basic 認証のシークレットを読みません。それより前の版は `vg-pin` を無視するので、先に書いておけます。

1. この版を取り込むブランチの checkout で、サイトと環境ごとに 6 章「使い道を確かめて vg-pin を書く」を行います。どのサイトのどの環境でも「vg-pin を書くシークレットがありません」と出れば、書くものはありません。枠への移行と同じ版で入れるときは、書くのは移行の手順の中（「動いている環境を移す」の 2）で行い、ここでは何もしません。
2. この版を取り込む PR をマージし、`scripts/deploy.sh` を流します。plan には、`storage.googleapis.com` の監査の設定（`google_project_iam_audit_config`）の作成、sink（`google_logging_project_sink.audit`）の条件の変更、`vgSecretEditor` からの `secretmanager.secrets.update` の削除が出ます。画面に設定を書く権限を付ける版は、このデプロイが成功してから取り込みます。枠への移行と一緒に、1 回で取り込むときは分けなくてかまいません。Terraform が、使い道を確かめる撮影ジョブと `vg-run` に替えた後に、設定を切り替える権限を付けるためです（`infra/iam.tf` の `web_config_switch`）。
3. 終わったら、次を確かめます。
   - ロールか STG の Basic 認証のあるサイトを 1 つずつ撮り、撮れること。STG のシークレットに `vg-pin` を書いたサイトは、画面から STG の「前」を撮って確かめます
   - 2 章の段 D の Policy Analyzer の 6 つ目の組を流し（組織管理者に依頼）、運用チームが出ないこと。IAM の変更の反映を待ってから流します（段 D の「結果が合わないとき」）
   - 10 分ほど置いてから `scripts/deploy.sh --config-only` などで設定の世代を書いた後に、「監査ログを見る」の最後のコマンドに `config` バケットの行が出て、ほかのバケットの行が出ないこと。設定が変わらず世代を書かなかったときは、次に設定を変えたときに確かめます

この版より前に戻すときは、先に、画面に設定を書く権限を付けた版を戻してデプロイします（確認の無い版と、その権限を同時に動かさないためです）。枠への移行と 1 回で取り込んだものを戻すときは、「枠に移す」の「戻すとき」に従います（権限を先に外す手順が入っています）。戻した版の画面は、理由が「設定の確認待ち」の結果を読めず、その行を出しません。

### 枠に移す

撮影ジョブ・サービスアカウント・フォルダ・シークレットを、サイトごとではなく、前もって作る「枠」（`s01`〜）の単位で使う版への移し方です。環境ごとに 1 回だけ行います。

#### 動いている環境を移す

サイトごとの撮影ジョブ（`vg-cap-<サイト id>`）で動いている環境の手順です。毎日の見守り（3:00）までに 6 が終わる時刻に始めます。始めてから 6 が終わるまで、サイトの設定を変えず、もう 1 人のデプロイ担当にもデプロイを流さないよう伝えます。画面を使う人には、7 が終わるまで、画面の「サイト」で足す・直す・外す操作をしないよう伝えます（5 の後は誰でも操作できますが、7 の前に移す前へ戻すと、その変更が消えるためです）。

1. 複製の `config/sites/` のサイトが、今の世代のサイトと同じことを確かめます。違うと、4 と 5 の間で枠がずれます。差があれば、YAML を今の世代に合わせる PR を先にマージします。

   ```sh
   I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   A=$(gcloud storage cat gs://vg-example-123456-config/sites/active $I)
   [[ $A =~ ^[A-Za-z0-9_-]+$ ]] && echo "$A" || { A=; echo "世代の名前の形ではありません。進めずに確かめてください"; }
   [[ -n $A ]] && gcloud storage cat "gs://vg-example-123456-config/sites/$A.json" $I | jq -a '.sites[].id' | tr -d '"' | sort
   ls config/sites/*.yaml | grep -v '/example.yaml' | xargs -n1 basename | sed 's/\.yaml$//' | sort
   ```

   `echo` で出た世代の名前（`A`）は、戻すときに使うので控えます。

2. この版を取り込むブランチの checkout で、枠の割り当てとシークレットの対応を出します（移す前の main には、このコマンドがありません）。`--slots` には、作る枠の名前を並べます（`capture_slots` を書いていなければ `s01` から `s10`）。出力のファイルには社員のメールが入るので、すぐ消します。

   ```sh
   pnpm vg config migrate --slots s01,s02,s03,s04,s05,s06,s07,s08,s09,s10 --out /tmp/vg-migrate.json; rm -f /tmp/vg-migrate.json
   ```

   - `枠   <サイト id> → <枠>`: サイトは id の順に `s01` から割り当てます。サイトが `capture_slots` より多ければ、2 名の tfvars の `capture_slots` を増やします（増やす前に、サービスアカウントの数がプロジェクトの割り当てに収まることを、Cloud Console の「IAM と管理」→「割り当て」で確かめます。枠 1 つに 1 個使います）。多いときは「枠 … はありません」で止まり、対応は出ません。`--slots` にもサイトの数まで足して流し直します
   - `作る <前の名前> → <後の名前>`: 運用チームが、後の名前でシークレットを作ります（6 章「サイトのシークレット（ロールのログインと Basic 認証）」）。値と `vg-origin` は前のものと同じにします。値は運用チームにも読めないので、控えが無ければ、業務システムの側でパスワードを変えて新しい値を入れます。`vg-pin` は付けません。作り終えたら、デプロイ担当が、4 のデプロイの前に、次のコマンドで使い道を出し、6 章「使い道を確かめて vg-pin を書く」の 2〜4 のとおりに確かめて、作った全てのシークレットへ `vg-pin` を書きます。書くまで、そのロールは撮れません

     ```sh
     I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
     D=$(mktemp -d); pnpm vg config migrate --slots s01,s02,s03,s04,s05,s06,s07,s08,s09,s10 --out "$D/active.json"
     pnpm -s vg config pin --active "$D/active.json" --site <サイト id> --env <stg か prod>
     ```

     最後のコマンドは、`作る` と出たサイトと環境ごとに流します。

   - `値だけ <前の名前> → vg-<枠>-prod-basic`: **ここでは作りません。** 4 の Terraform が同じ名前で作るので、先にあると apply が失敗します
   - 「別々のシークレット … が、同じ … になります」で止まったら、YAML のロールの `secret` の用途の名前を変える PR をマージし、取り込むブランチに main を取り込んでから流し直します。このとき `作る` の行の左側は、変えた後の名前です。値は、変える前の名前のシークレットと同じにします。5 が終わるまで、そのサイトは撮りません
   - 固定の IP を使っていれば、2 名とも tfvars の `static_egress_sites = ["<サイト id>"]` を、`static_egress_slots = { "<そのサイトの枠>" = ["<本番の origin>", "<STG の origin>"] }` に書き替えます（origin は `https://` からドメインまで。STG が無ければ本番だけ）

3. 更新前後チェックとリリース前チェックの「前」を撮った人に、「後」まで終えてもらいます。撮影ジョブのイメージが変わるので、リリース前チェックの「前」は、移した後は組にできません。更新前後チェックの「前」は組にできますが、撮影の版の違いが差に出ることがあります（本番の Basic 認証の名前が `vg-<サイト id>-prod-basic` でなかったサイトは、設定が変わった扱いになり、組にできません）。まだリリースや更新をしていなければ、どちらも 6 の後に撮り直します。この版を取り込む PR をマージします。`vg-ci` は、動いているトリガーが古いコマンドを呼ぶので失敗します。想定どおりで、4 の apply で直ります（複製の main で `vg-ci` を必須のチェックにしていれば、このマージのあいだだけ外します）。
4. `scripts/deploy.sh`（通常のデプロイ）を流します。
   - `実行中` で始まる行が出て止まったら、終わるのを待って流し直します。`--force` で続けません（その run の撮影と取り込みが失敗します）
   - `前` で始まる行だけなら、撮った人に「後」まで終えたか、6 の後に撮り直すことを確かめて、`--force` を付けて流し直します（「後」まで終えた「前」も、24 時間は一覧に出ます）。5 でも同じです
   - plan には、サイトごとの撮影ジョブ・サービスアカウント・フォルダの削除と、枠の分の作成、枠のシークレット `vg-<枠>-prod-basic` の作成が出ます。画面でサイトの設定を変えられる版も一緒に取り込んだときは、カスタムロール `vgWebSiteSecretWriter` と枠のシークレットごとの付与、`config` バケットの `vg-web` の付与の差し替え（条件の無い 1 つから、条件付きの 3 つに）、アラート `site_needs_deployer` の作成、sink の条件の変更も出ます。plan が `Error: Instance cannot be destroyed`（`google_compute_address.egress[0]`）で失敗したら、2 の tfvars の書き替えが漏れています（固定の IP を守るために止まります）。書き替えてから流し直します
   - 最後に「設定は切り替えていません」と出れば成功です。設定は移す前の世代のままで、新しい版が 5 と同じ割り当てで読みます
   - apply が途中で失敗したら、最後まで成功するまで流し直します（作ったばかりのサービスアカウントへの付与は、反映が遅れて失敗することがあります）。5 には進みません。Workflows だけが新しくなっていると、全ての撮影が失敗します
   - 2 で `値だけ` と出たサイトがあれば、続けて `vg-<枠>-prod-basic` に値を入れます（6 章「本番の Basic 認証」）。入れるまで、そのサイトの撮影は失敗します
5. `scripts/deploy.sh --config-only --migrate` を流します。差に、サイトごとの `slot`・`state` の追加、`sources` と空の `retired`・`activated` の追加、シークレット名の変更、WordPress のサイトの `pages.sitemap`（`/wp-sitemap.xml`。前の既定と同じ値）だけが出ることを確かめて `yes` を入力します。ほかの差が出たら、YAML が今の設定と違っています。`yes` を入力せずに止め、YAML を直す PR をマージしてから流し直します。
6. サイトを 1 つずつ、次のコマンドで撮り、通ることを確かめます。撮り直すときは、`idempotencyKey` の末尾の番号を増やします。ほかの種類（`kind`）で撮ると、その日の完了確認が `daily_overdue` を出します。

   ```sh
   gcloud workflows execute vg-run --location=asia-northeast1 --project=vg-example-123456 \
     --data='{"kind":"daily","siteId":"<サイト id>","env":"prod","idempotencyKey":"ops-slots-<サイト id>-1","triggeredBy":"ops:<実行者のメール>"}'
   ```

   撮るページと結果が、移す前と大きく変わらないことを見ます。このコマンドが撮るのは本番だけです。STG のシークレットを作り直したサイトは、STG の更新前後チェックかリリース前チェックの「前」も画面から撮り、通ることを確かめます。本番の無いサイトは、このコマンドでは撮れないので、STG の「前」だけで確かめます。
7. 毎日の見守りが数日通り、6 の STG の確認も済んでから、`vg-<サイト id>-` のシークレットと、複製の `config/sites/` のサイトの YAML（`example.yaml` は残します）を消します。**ここから先は、移す前に戻せません。** 一覧を出し、消してよい名前だけであることを目で確かめてから、名前ごとに消します。

   ```sh
   I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   gcloud secrets list --project=vg-example-123456 $I --format='value(name.basename())' | grep -E '^vg-<サイト id>-'
   gcloud secrets delete <上の一覧の名前> --quiet --project=vg-example-123456 $I
   ```

戻すとき（7 の前まで）:

戻すと、5 の後に画面で行った変更は消えます。足したサイトは無くなり、外したサイトと止めたサイトは、また撮られます。先に「監査ログを見る」の `site_config_changed` の行で、5 の後の変更を書き出し、変えた人に伝えます。残したい変更は、3 の revert と一緒に、`config/sites/` の YAML に写す PR を出します。

1. 設定の切り替え（5）の後なら、先に `sites/active` を 1 で控えた世代に戻します。古い版は、枠のある世代を読めないためです。

   ```sh
   I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   A=<控えた世代の名前>
   G=$(gcloud storage objects describe gs://vg-example-123456-config/sites/active $I --format='value(generation)')
   [[ $A =~ ^[A-Za-z0-9_-]+$ ]] && printf '%s' "$A" | gcloud storage cp --if-generation-match="$G" - gs://vg-example-123456-config/sites/active $I
   [[ $(gcloud storage cat gs://vg-example-123456-config/sites/active $I) == "$A" ]] && echo "$A に戻りました"
   ```

   「戻りました」と出れば、戻っています。

2. 画面で設定を変えられる版を一緒に取り込んでいたら、設定を切り替えた（移すときの 5 の）前でも後でも、画面が設定を切り替える権限を外します。4 のデプロイの途中で、パスワードの使い道を確かめない前の版の撮影ジョブと、この権限が同時に動かないようにするためです。

   ```sh
   I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   gcloud storage buckets remove-iam-policy-binding gs://vg-example-123456-config --member=serviceAccount:vg-web@vg-example-123456.iam.gserviceaccount.com --role=roles/storage.objectUser --all $I
   ```

3. 取り込みの merge を revert する PR をマージします（`git revert -m 1 <merge のコミット>`）。「枠に移す」の 2 で YAML のロールの `secret` の用途の名前を変えていれば、その PR も revert します（変えた後の名前のシークレットは無いので、ログインが失敗します）。固定の IP を使っていれば、2 名の tfvars を `static_egress_sites` に書き戻します（戻さないと、plan が IP の削除で止まります）。
4. `scripts/deploy.sh` を流します。枠の撮影ジョブと、`vg-<枠>-prod-basic` が値ごと消え、サイトごとの撮影ジョブが戻ります。次の毎日の見守りまでに終えます。

「枠に移す」の 2 で手で作った `vg-<枠>-` のシークレットは残ります。古い版は読まないので、残しておいてかまいません。もう一度移すときは、作り直さずに、戻しているあいだに値（ユーザー名・パスワード）か `vg-origin` を変えたもの（分からなければ全て）に版を足し、`vg-origin` も合わせます（割り当てる枠が前と変わっていないことを、2 の出力で確かめます）。`vg-origin` と `vg-pin` は、デプロイ担当が確かめて一緒に書き直します（6 章「使い道を確かめて vg-pin を書く」）。本番の Basic 認証のあるサイトの画面に出る「設定済み」の日時と人は、戻す前のもののことがあります。値は、画面から入れ直します。

#### 新しい環境で最初の世代を作る

1. 複製に `config/sites/<サイト id>.yaml` と `config/mattermost-users.yaml` を用意し、`git add -f` して PR を出します。CI がスキーマを確かめ、運用チームがレビューします（設定は認証情報の送り先を決めるため）。書式の見本は `config/sites/example.yaml` です（spec 4.1）。`slot` は書かず、シークレットの名前は `vg-<サイト id>-<環境>-<用途>` と書きます（枠の名前には、移行のコマンドが替えます）。WordPress のサイトで `pages.sitemap` を省くと `/wp-sitemap.xml` になるので、別の場所にあるなら書くか、`auto` にします。試験運用のあいだは `notify: false` で書きます。webhook に送る環境では、`notify: false` のあいだ、そのサイトで撮る人への本人あての投稿も届かないので、「前」の完了や拒否は結果の画面で確かめるよう伝えます（3 章「webhook に送る」）。
2. `scripts/deploy.sh` が最後まで成功していること（2 章の段 E）を確かめます。「設定は切り替えていません」と出ていれば成功です。
3. 上の「動いている環境を移す」の 2 のコマンドで枠の割り当てを出し、要るシークレットを作ります（`作る` と出たものには、2 と同じ手順で、デプロイ担当が `vg-pin` を書きます）。`vg-<枠>-prod-basic` は入れ物があるので、作らずに、デプロイ担当が annotation の `vg-origin` と、送り先の `origin` も入れた値（`{"username": "…", "password": "…", "origin": "…"}`）を入れます。どちらかが無いと、そのサイトの撮影は失敗します（6 章「本番の Basic 認証」）。
4. `scripts/deploy.sh --config-only --migrate` を流します。
5. サイトを 1 つずつ、上の「動いている環境を移す」の 6 のコマンドで撮り、結果の画面で、止めたリクエストと撮影のエラーを確かめてから、「新しいページ」を一括承認します。4 と 5 は、撮影が 17:00 の完了確認までに集計まで終わる時刻に行います。後のサイトは、画面で足します（6 章「追加する」）。

#### 消えた設定を戻す

`config` バケットは、消したり上書きしたりしたものを 7 日間は戻せます。`sites/active` が指す世代のファイルが残っていれば、戻すのは `sites/active` だけです。`scripts/deploy.sh --config-only --migrate` では作り直しません。古い YAML の内容に戻り、移行の後の変更と、外したサイトの記録が消えるためです。

```sh
I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
gcloud storage ls -l gs://vg-example-123456-config/sites/ $I | LC_ALL=C grep -E ' gs://[a-z0-9-]+/sites/(active|[A-Za-z0-9_-]+\.json)$'
gcloud storage ls gs://vg-example-123456-config/sites/active --soft-deleted $I
gcloud storage restore "gs://vg-example-123456-config/sites/active#<世代番号>" $I
```

世代の名前は、英数字と `_`・`-` だけです。1 つ目のコマンドはこの形のものだけを出し、`deploy.sh` も、`sites/active` の中身がこの形でなければ止まります（「世代の名前の形ではありません」）。そのときは、この手順で `sites/active` を前の版に戻します。

1 つ目で残っている世代を、2 つ目で消えた `sites/active` とその世代番号を確かめ、3 つ目で戻します（番号を省くと、直近の版が戻ります）。`sites/active` が指す世代のファイルが消えていれば（`deploy.sh` が「今の設定の世代 … を読めません」で止まります）、同じ 2 つ目と 3 つ目のコマンドを `sites/<世代の名前>.json` に使います。

`sites/active` が、枠への移行の前の世代（`sources` の無いもの）を指しているときも、ここで直します。上の「戻すとき」の 1 と同じコマンドで、`A` に、移行の後の一番新しい世代の名前を入れます。次のコマンドが `true` を出す世代です。

```sh
gcloud storage cat gs://vg-example-123456-config/sites/<世代の名前>.json $I | jq 'has("sources")'
```

間違えた変更を取り消すときは、この手順ではなく、次の「サイトの設定を前の世代に戻す」を使います。

#### サイトの設定を前の世代に戻す

まず画面で直せないかを考えます。多くのサイトをまとめて戻すときと、画面で直せないときに使います。

```sh
scripts/deploy.sh --config-only --restore <戻したい世代の名前>
```

名前は、`gs://…/sites/` と `.json` を除いたものです。今の世代と、これから切り替える世代の差が出るので（手元の対応表の変更も含みます）、確かめて `yes` を入力します。前の世代のサイトの設定から新しい世代を作って切り替えるので、`sites/active` を前の世代に直接向けません。直接向けると、見守りの状態（止めた・始めた）も古い値に戻り、外したサイトの id と片付け待ちの枠の記録も消えるためです。

- 戻るのはサイトの設定だけです。見守りの状態、外したサイトの記録、見守りを始めた日時は今のままです。
- サイトの一覧、枠、本番の URL、Basic 認証の要否のどれかが今と違うと、「画面で直してください」と出て止まります。枠と、画面から入れた Basic 認証の値は、設定と一緒には戻らないためです。
- ログインのロールと STG の設定は、前の内容に戻ります。差に出たら、書いてあるシークレットが今もあることを確かめ、戻した後にそのサイトを撮って、ログインと Basic 認証が通ることを見ます。使い道を決める項目が戻す前と違えば、デプロイ担当が確かめて `vg-pin` を書き直します（6 章「使い道を確かめて vg-pin を書く」）。書くまで、そのロールは撮れません。固定の IP の枠のサイトで STG の URL が変わるなら、`static_egress_slots` の origin も書き替えます（4 章「撮影ジョブの出口の IP を固定する」）。
- 使っている世代を含めて、新しい順に 20 個が残っています。名前と日時は、上の「消えた設定を戻す」の 1 つ目のコマンドで確かめます。

コードを、サイトマップの失敗の理由 `moved_origin`・`auth_required` を知らない前の版に戻すと、直近 3 日にその理由の記録があるあいだ（最長 3 日）、完了確認が `check_daily_step_failed`（`step: 4`）で失敗します。また、その理由のある実行の結果の画面は、前の版で動いているあいだ 500 になり、開くと `web_error` のアラートが届きます。撮影は止まりません。

コードを、`retired` の理由 `secrets_dropped` を知らない前の版に戻すと、その理由の記録がある世代を読めず、撮影と画面が止まります。次のコマンドが「戻せます」と出したときだけ、前の版に戻せます（`I` と `A` は「枠に移す」の 1 と同じコマンドで入れます）。「戻せません」なら、直した版を出します。どちらも出なければ読めていないので、上のエラーを直して流し直します。

```sh
[[ -n $A ]] && J=$(gcloud storage cat "gs://vg-example-123456-config/sites/$A.json" $I) && { grep -q secrets_dropped <<<"$J" && echo 戻せません || echo 戻せます; }
```

### 最初の撮影の結果を基準画像にする

P3 の結果画面を入れた後に行います。基準画像が無いあいだの毎日の見守りでは、全ページが「新しいページ」になります。承認するのは、この手順のために撮った run です（古い run を承認すると、翌朝はその古い画像と比べるので変化が出ます。P2 の完了条件を確かめた run は、壊した URL などで一部のページが欠けています）。

1. 運用チームが、`gcloud workflows execute vg-run --location=asia-northeast1 --project=vg-example-123456 --data='{"kind":"daily","env":"prod","idempotencyKey":"ops-baseline-<日付>","triggeredBy":"ops:<実行者のメール>"}'` で全サイトを撮ります（run は `ops-all-baseline-<日付>`。`execute` は終わるまで待ちません）。
2. 集計の投稿の `結果:` のリンクから、その run のチェック結果の画面（`/runs/<runId>`）を開き、サイトごとの「新しいページ」の「全て選ぶ」で選んで「選んだ結果を承認する」を押します。画面が 100 件ずつに分けて順に送り、進み具合と、記録できなかった結果の一覧を出します。承認した人は、ログインした利用者として記録され、監査ログに残ります。P3 のデプロイの後の最初の承認なら、「監査ログを見る」で `approval` の行が出ることも確かめます。
3. 承認し終えたら、デプロイ担当に伝え、下の「毎日の見守りと完了確認を動かす・止める」に進んでもらいます。

- 投稿に「撮影ジョブが失敗しました」などの失敗の行があるサイトは、結果が一覧に出ません。計画 9 章のとおり、そのサイトを `ops-` のキーで撮り直し（`siteId` を指定した `daily`）、撮り直した run で承認します
- 確認できなかったページ（`unconfirmed`）は、次の毎日の見守り（`ops-` のキーで撮り直した run か、`vg-daily` を動かした後の最初の朝の run）で新しいページとして出るので、その run で同じように承認します
- 「途中で止まりました」と出たら、10 分待ってから画面を開き直し、承認済みの印が付いていない結果をもう一度選んで送ります（承認済みの結果にはチェックボックスが出ません。止まった要求の分は、画面に出なくてもサーバーが処理を続けていることがあり、すぐに送り直すと次の「先に別の判断」になります）
- 送り終わるまで画面を閉じません（100 件ずつ順に送るので、閉じると残りは送られません。iPhone の Safari は閉じるときに引き止めません）
- チェックボックスが出ないサイトは、画像の保存期間が過ぎています。`ops-` のキーでそのサイトを撮り直し、撮り直した run で承認します
- 「先に別の判断が記録されています」と出た結果は、ほかの人か、止まる前の自分の送信が先に判断しています。開き直して、印の人と時刻を確かめます
- 「より新しい結果で基準が更新されています」と出た結果は、開き直しても承認できません。次の毎日の見守りが今の基準と比べるので、そこで確かめます

### 毎日の見守りと完了確認を動かす・止める

`vg-daily`（毎日の見守り）は Terraform の変数 `daily_paused`、`vg-check-daily`（毎朝の完了確認）は `check_daily_paused` で止めてあります（どちらも既定 `true`）。最初の撮影の結果を基準画像にしてから（上の「最初の撮影の結果を基準画像にする」。P3 の結果画面が要ります）、次の手順で動かします。それより前に `vg-daily` を動かすと、毎朝全ページが「新しいページ」として届きます。`vg-daily` が結果を揃える前に `vg-check-daily` を動かすと、5:00 と 17:00 に `daily_overdue` のメールと「今朝のチェックが完了していません」の投稿が出ます。

動かす順は `vg-daily` → `vg-check-daily` です。

1. デプロイ担当の 2 名とも、手元の `infra/terraform.tfvars` に `daily_paused = false` を書きます。片方だけ書くと、もう 1 人のデプロイで既定の `true` に戻り、`vg-daily` が止まります。
2. `scripts/deploy.sh --infra-only` で反映し、`gcloud scheduler jobs describe vg-daily --location=asia-northeast1 --project=vg-example-123456` で `state: ENABLED` を確かめます。
3. `vg-daily` が一度集計まで終えた後（翌朝の投稿が来た後）に、2 名とも `check_daily_paused = false` を書きます。外した日の昼間に書くと、その日の 17:00 の回が `daily_overdue` を出すので、`vg-daily` が集計まで終えた日に行います。初めて動かすときは、通知チャンネルに断っておきます（最初の完了確認が、送れずに残った集計の投稿をまとめて送り直しうるため）。
4. `scripts/deploy.sh --infra-only` で反映し、`vg-check-daily` の `state: ENABLED` を確かめます。最初の回（5:00 か 17:00）の後で、生存の指標に 1 点入ったことを Metrics Explorer（`logging.googleapis.com/user/vg_check_daily_alive`）で確かめます。一度も点が入っていないと、途絶のアラートは鳴りません。

片方が書き忘れると、そのデプロイで Scheduler が止まります。`vg-check-daily` が止まると、最後の生存のログから 13 時間後に「vg: check_daily_alive の途絶」が届きます。`vg-daily` だけが止まると、5:00 に `daily_overdue` が届きます。

止めるときは逆の順に、2 名とも `check_daily_paused = true` → `daily_paused = true` に戻して、それぞれ `--infra-only` で反映します。`vg-check-daily` を止めると、最後の生存のログから 13 時間後に途絶のメールが 1 通届きます（想定どおりです。通知は開いたときの 1 回だけで、動かして最初の回で閉じます）。一度も動かしていない間（最初の構築から）は、途絶の条件が成り立たないので鳴りません。ただし、その間に check-daily を手で起動すると、13 時間後に開いたまま残ります。開いたまま 7 日（途絶のポリシーの自動で閉じるまでの既定）を過ぎた後に、値が無いまままた開くかは公式に記述がありません。また届いたら、`vg-check-daily` を止めているあいだの想定どおりのメールとして扱い、GCP で確かめた結果でこの文を直します。

途絶のアラートポリシーを変える apply（`alert_emails` の変更、upstream の取り込みなど）の後は、次に 1 点書かれるまで途絶の条件が成り立ちません。同じ apply で片方の書き忘れにより `vg-check-daily` が止まると気づけないので、そうした apply の後は `vg-check-daily` の `state` を確かめます。

デプロイ担当を替えるときと、端末を作り直したときは、`terraform.tfvars` を例から写さず、今の担当の `infra/terraform.tfvars` を丸ごと写します。例の値には形の検査を通るものがあり（`mattermost_token_version` など）、一部の変数（`daily_paused`・`check_daily_paused`・`alert_emails`・`billing_account`・`budget` など）だけを合わせても、残りが黙って食い違うためです。例のままでは Scheduler が既定の `true` になって次のデプロイで止まり、`budget` は既定の USD に戻り、請求先アカウントの通貨と違えば apply が予算で止まります。

### Scheduler を止めて試し、再開する

計画 P4 の完了条件の確認（`vg-daily` を止めた日の `daily_overdue`、`vg-check-daily` を止めた後の途絶のメール）のように、Scheduler を一時的に止めて試すときは、デプロイ担当が `vg-tf-admin` を借りて行います（運用チームは Scheduler を参照しかできません）。変数ではなく `gcloud` で止めるのは、片方だけを短い間止めて、試した後に戻すためです。

- `vg-daily` を止める試験: `vg-check-daily` が `ENABLED` であること（「毎日の見守りと完了確認を動かす・止める」の後）を確かめてから行います（`daily_overdue` を出すのは `vg-check-daily` の回のため）。試す日の 3:00 の回より前（前日のうち）に止めます。3:00 の後に止めると、その日は結果が揃っているので何も鳴りません。その日の 5:00 過ぎに `daily_overdue` のメールと「今朝のチェックが完了していません」の投稿が届き、17:00 の回でもう一度届きます。通知チャンネルに先に断っておきます。その日は全サイトの毎日の見守りが欠けるので、再開した後に `ops-` のキーで撮り直すか（計画 9 章の撮り直し）を決めます。撮り直さないと、その日の結果は無く、3 日続きの失敗の数えも数え直しになります
- `vg-check-daily` を止める試験: 止めると、最後の生存のログ（5:00 か 17:00 の回）から 13 時間後に「vg: check_daily_alive の途絶」が届きます。止めている間の完了確認（止まった run の後始末、集計の送り直し、監査ログの出し直し）は行われないので、試験が終わったらすぐ再開します。再開した後の最初の回でアラートは閉じます

```sh
I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
J=vg-daily   # vg-check-daily を試すときは J=vg-check-daily
gcloud scheduler jobs pause $J --location=asia-northeast1 --project=vg-example-123456 $I
# 試験
gcloud scheduler jobs resume $J --location=asia-northeast1 --project=vg-example-123456 $I
gcloud scheduler jobs describe $J --location=asia-northeast1 --project=vg-example-123456 --format='value(state)'
```

最後のコマンドが `ENABLED` を返すことを確かめます。戻し忘れたまま次の `scripts/deploy.sh` を流すと、plan に `paused` の変更が出るので、「実行する」の 3 のとおり `yes` を押さずに止め、ここで戻し忘れていないかを確かめます。止めている間に `vg-check-daily` の途絶のメールが届くのは想定どおりです。

### アラートの表

アラートは、`alert_emails` の宛先にメールで届きます（計画 4 章「監視」）。件名の「vg: 〜」が、下の表の 1 列目です（予算の通知は Cloud Billing から届き、件名に「vg:」は付きません）。ログ一致のアラートは、メールの本文の Cloud Logging のクエリで、同じ時刻の行を全て探します。

- メールに出た 1 件だけが起きたとは限りません。ログ一致のポリシーは、新しいアラートが毎分 2 件まで、開いているアラートへの追加の一致は 5 分おきの通知になり、1 日 20 件までです（https://docs.cloud.google.com/monitoring/quotas ）。全サイトのシャードが同じ朝に落ちても、メールは 1 通のことがあります
- 黙らせるのは、Cloud Monitoring の期限付きの snooze だけにします。ポリシーと通知チャンネルを無効にしたり消したりしません。運用チームは `monitoring.editor` で変えられますが、次の apply まで黙ったままになり、チャンネルを消すと予算のメールも届きません
- 条件は、送り元を `vg-ops` の Job と `vg-web` に限っています。撮影ジョブと `vg-ingest` が出した同じ名前の行では鳴りません（メールのクエリも同じ条件で探します）
- デプロイの `terraform plan` にポリシー・通知チャンネル・予算の更新が出たときに、Terraform の外での変更かを見分ける方法は、上の「実行する」の 3 にあります

| アラート | 意味 | 最初に見るもの |
|---|---|---|
| vg: run_failed | 後始末が run を失敗にした（撮影が途中で止まった） | 同じ時刻の Workflows の ERROR のログ（下の「`vg-run` の失敗を見る」） |
| vg: shard_failed | 撮影ジョブが落ちたか、出力を取り込めなかったシャードがある（finalize が出す。`busy`・`sitemap_failed`・`version_changed` では出さない） | 結果画面とそのシャードの取り込みのログ。撮影ジョブの `basic_auth_failed` の `kind` が `pin_mismatch` なら、「使い道を確かめて vg-pin を書く」 |
| vg: lock_check_failed | ロックの持ち主の Workflows の実行の状態を確かめられなかった。check-daily では後始末をしなかった run（`runId` 付き）、prepare では拒否した要求、finalize では撮らなかったシャード（`shard` 付き）。手動の unlock はこの event を出さず、`unlock_skipped` を出す | `reason` を、下の「unlock の結果を読む」の `unknown` と同じく読む。prepare・finalize のものは、時間をおいて撮り直す（`ops-` のキー）か、続くなら Workflows API の障害を疑う |
| vg: daily_overdue | 今日の毎日の見守りが揃っていない | その日の `vg-run` の実行と、下の「`vg-run` の失敗を見る」。実行が「デプロイ中です」で拒まれていれば、外れ損ねたデプロイのロックなので、デプロイ担当に「ロックを外す」を頼み、外れた後に、計画 9 章の撮り直し（`kind: daily`、`ops-` のキー）で撮り直します |
| vg: notify_post_failed | 通知の投稿に失敗した（`vg-ops` と、迂回の記録と記録の後の DM を投稿する `vg-web`）。`post` が `summary`（集計）と `bypass`（迂回の記録。`deploymentId` 付き）のものは、1 時間後から完了確認が 3 回まで送り直す（`vg-check-daily` を止めている間は、手で起動した完了確認だけが送り直す）。`deploy_recorded`（記録した本人あて）と `before_invalidated`（使えなくなった「前」を撮った人あて）は vg-web が出し、送り直さない。`stopped`・`rejected` などは送り直さない（止まった run は `run_failed` でも届き、拒否は画面に出る） | 通知先の状態と、通知の環境変数・シークレット（3 章）。`error` に理由。webhook では、`HTTP 403`・`404`・`410` は URL の失効か投稿先の廃止、`HTTP 429` は短い時間の送りすぎ、`HTTP 3xx` は転送（追わない）。「通知の環境変数が…」のときは、書かれた名前で直す先が違う。`VG_NOTIFY_WEBHOOK_URL`・`VG_MATTERMOST_TOKEN` はシークレットの値の誤り（webhook の URL は `https://` で、利用者名を含まないもの）なので、正しい値の版を足して版の番号を替える。ほかは Terraform の値の誤り。どちらも当日中に直す（完了確認は 3 回で送り直しを諦める。毎日の見守りの集計なら、早ければ翌朝 5:00 の回まで）。イメージが前の版のあいだは、ログの event は旧名の `mattermost_post_failed` で出る。`error` が「集計の文書を読めません」で始まるときは通知先ではなく、`runSummaries/<runId>` と `runs/<runId>/shards` の形か、`runs/<runId>/results` の問い合わせを疑う（この失敗も送り直しの回数に数えられ、3 回で諦める） |
| vg: dm_unresolved | 本人あての DM を送れず、通知チャンネルに宛先を書いて送った（`vg-ops` と、「本番に出した」の記録の後に DM を送る `vg-web`） | `reason` が `not_found` なら `config/mattermost-users.yaml` にその人が無い（3 章「本人あての DM の宛先」）。Mattermost でログインする環境で、画面から起動した人なら、`web_login_record_failed` が出ていないかを見て、ログインし直してもらう。`lookup_error` なら Mattermost の状態と、ボットのトークンの版（無効だと 401 になる）と、設定の世代（`sites/active`）を読めるか。`dm_failed` なら Mattermost の状態と、対応表の ID が古くないか（Mattermost でログインした人は、ログインし直すと、先に使う記録の ID が書き直される）。メールに本文に書けない文字があると、宛先は「表示できない宛先」と出る（値はログにも出さない） |
| vg: sitemap_failed_repeated | 同じサイトのサイトマップの取得の失敗が、毎日の見守りで 3 日続いた（`siteId`） | サイトマップの URL（`pages.sitemap`。リダイレクトは追わない。`auto` なら `/sitemap.xml`、`/sitemap_index.xml`、`/wp-sitemap.xml` の順に試し、同じ origin へのリダイレクトだけを追う。撮影ジョブのログの `sitemap_failed` に、残した失敗の URL が出る）と WAF。完了確認は 1 日 2 回（5:00・17:00）動くので、直るまで 1 日 2 通届きます |
| vg: login_failed_repeated | 同じサイト・ロールで、全ページが「ログインの失敗」の毎日の見守りが 3 日続いた（`siteId`、`roleId`）。設定の確認待ち（`pin_mismatch`）も数えます | 結果の画面の理由が「ログインに関わる設定の変更を、デプロイ担当がまだ確かめていません」なら、「使い道を確かめて vg-pin を書く」。「ログインできませんでした」なら、撮影用アカウントのパスワード（期限切れなど。「サイトのシークレット（ロールのログインと Basic 認証）」）と、シークレットの `vg-origin`。撮影ジョブの `login_failed` の `kind` が `wrong_use` なら、ロールの `secret` に本番の Basic 認証のシークレットを書いているので、設定を直します。直るまで 1 日 2 通届きます |
| vg: baseline_unreadable | 基準画像の文書（`baselines/<baselineKey>`）が読み取りのスキーマに合わず、撮るページの一覧から飛ばした（`baselineKey`）。そのページは後ろに回り、`maxPages` を超えるサイトでは撮られなくなりうる（見つからなくなったページにもならない） | Firestore のコンソールで `baselines/<baselineKey>` の形を見る。複数の文書に出ていれば、コードの版のずれ（読み取りのスキーマの変更）を疑う。1 件だけなら issue にする（文書 ID にはサイト id が入るので、issue には書かない） |
| vg: run_unreadable | 毎日の見守りの run の文書（`runs/<runId>`）を読めず、完了確認の数えから外した（`runId`）。今日の揃いの確認では揃っていない側（`daily_overdue` が鳴る側）、3 日続きの確認では続いたとみなさない側（鳴らない側）に倒れる | Firestore のコンソールで `runs/<runId>` の形を見る。複数の run に出ていれば、コードの版のずれを疑う |
| vg: orphan_capture | ロックの後始末で、ロックの外で動いていた撮影ジョブの実行を見つけ、取り消した（`runId`、`job`、`execution`） | 同じ時刻の unlock・check-daily・prepare のログ。取り消しに失敗したときは、別に `orphan_capture_cancel_failed` が出る（「vg: Workflows の失敗」の行） |
| vg: finished_post_failed | 後始末で終わらせた run を読めず、「撮影が途中で止まりました」（または拒否）を投稿できなかった（`runId` 付き）。run が `failed` のときは `run_failed` は出ている（読めないので `failReason` は付かない）。`rejected` のときは拒否の投稿が落ちている | `runs/<runId>` の `state` と `failReason` を見る。prepare で出たときは Workflows の失敗にならないので、このアラートだけで届く。check-daily・unlock で出たときは、vg-ops が 1 で終わるので「vg: Workflows の失敗」（run が `failed` なら「vg: run_failed」）も届く |
| vg: baseline_orphans_exhausted | 承認で基準画像の次の版のファイルを作ろうとして、既にあるファイル（前に落ちた承認の孤児）に 5 つ続けて当たった（`baselineKey`、`skipped` に飛ばしたファイルのパスと作成時刻）。同じ結果の承認が何度押しても失敗する | 同じ鍵の承認が 6 件以上同時に進んでいたのでなければ、承認し直しても直らない。`skipped` のファイルのうち、作ってから 1 時間を過ぎたものを、デプロイ担当が `gcloud storage rm gs://vg-example-123456-baselines/<パス> --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` で消してから承認し直す。1 時間を過ぎていないものがあれば、過ぎるまで待つ（待つ間に承認し直しても直らない）。承認は、ファイルを作ってから 10 分を超えた試行では書かないので、1 時間を過ぎたファイルを指す版が後からコミットされることはない。消すのは `skipped` に出たパスだけ（パスにはサイト id が入るので、issue には書かない）。消す前に Console で `baselines/<baselineKey>` の `version`・`object` を確かめ、`object` と同じパスと、`version` 以下の番号のパスは除く（`skipped` を記録した後に、同時に進んでいた承認がそのファイルを現行の版にしていることがあるため）。作成時刻が `unknown` のパスは既に消えているので触らない。`skipped` には、写しの応答が失われてクライアントがやり直したときの、承認自身が作ったファイルが入ることもある（それも孤児なので同じ条件で消してよい） |
| vg: web_error | 画面の要求が例外で 500 になった（`path`、`message`）。操作の途中なら、画面には「操作できたか分かりません」（サイトの追加・編集では「変更できたか分かりません」）と出る | 操作の途中なら、できたかを画面で確かめてから、送り直してもらう（サイトの追加・編集は `/sites`、チェックはトップの「最近のチェック」）。`message` で切り分ける。Firestore・GCS の一時的な失敗なら様子を見る。続くなら、直前にデプロイした版と、vg-web のサービスアカウントの権限を確かめる |
| vg: decision_failed | 判断の記録の途中で例外になった（`runId`、`scope`、`resultId`（ID の形でなければ null）、一括承認なら要求の中の `index`、`message`）。画面には「記録できたか確かめられませんでした」と出る | 記録できたかは、比較の画面 `/runs/<runId>/results/<resultId>` の判断の記録で確かめる。`message` が Firestore・GCS の一時的な失敗なら、利用者に開き直して送り直してもらう。`message` が「結果の baselineKey（…）が」で始まるなら取り込みの不具合で、送り直しても直らないので issue にする（結果の ID とサイトは issue に書かない） |
| vg: site_needs_deployer | 画面でサイトの設定が変わり、デプロイ担当の作業が要る（`siteId`・`reason`） | `reason: pin` は、ログインや STG の Basic 認証の使い道を決める項目が変わった。確かめて固定を書き直すまで、そのロールは撮れない（6 章「サイトのシークレット」）。`reason: egress` は、固定の IP から撮るサイトの URL が変わった。許すまで撮れない（4 章「撮影ジョブの出口の IP を固定する」の「サイトの URL が変わったとき」）。`reason: cleanup` は、サイトが離れた枠に、消すシークレットが残っている。6 章「離れた枠を片付ける」 |
| vg: iap_keys_fetch_failed | IAP の JWT を検証する公開鍵（`https://www.gstatic.com/iap/verify/public_key`）を取得できなかった（`message`、`hasKeys`） | `hasKeys: true` は前に取れた鍵で動いていて、1 回だけなら次の取得で直るので様子を見てよい。続くと、最後に取れてから 24 時間で全員が 503（「IAP の公開鍵を取得できません」）になる。`hasKeys: false` は今、全員が 503。vg-web からその URL に届くか（外への通信）を確かめる |
| vg: iap_rejected | IAP の JWT を拒み、401（「ログインを確かめられませんでした」）を返した（`cause`、`path`）。`cause` は、`shape`（JWT の形が崩れている）、`kid`（鍵の ID が公開鍵に無い。鍵の入れ替えの直後なら次の取得で直る）、`signature`（署名が合わない）、`iss`（発行者が IAP でない）、`aud`（audience が `VG_IAP_AUDIENCE` と違う）、`time`（期限切れか未来の時刻）、`email`（メールが無い） | IAP を通らない経路は無いので、利用者の操作では出ない（Mattermost に切り替える途中と、その apply が失敗した後は、画面を開くだけで出る。「画面のログインを Mattermost にする」）。デプロイの直後に全員が 401 で `aud` なら、Terraform の `VG_IAP_AUDIENCE`（`infra/run.tf`）を確かめる。`signature`・`iss`・`aud` が続くなら、設定の誤りか改ざんを疑い、組織管理者に知らせる |
| vg: web_login_failed | Mattermost のログインで、Mattermost に確かめられなかったか、設定に誤りがある（`reason`）。`client_refused` は設定の誤り、`*_unreachable` は届かない・10 秒で応答が無い・別の URL へのリダイレクトが返る（`mattermost_url` の誤り）、`token_5xx`・`token_internal_error`・`*_unexpected_status`・`*_unexpected_body`・`token_unreadable_error` は Mattermost かその手前の応答の異常。このアラートは、Mattermost のログインにした環境だけにある | `client_refused` なら、クライアント ID・シークレットの版・公開クライアントの設定（「画面のログインを Mattermost にする」）。ほかは Mattermost の状態と、手前のプロキシや WAF。入っている人は期限（4 時間）まで使える。長引くなら「Google に戻す」。`token_5xx` だけが散発するときは、複数のタブで同時にログインした人がいたか（開き直して入れれば、対処は要らない）、チームの外の人が同時のログインを繰り返しているかの、どちらかのこともある |
| vg: Workflows の失敗 | `vg-run` の実行が失敗したか、撮影の種類で例外を後始末した（`workflow_error`・`cleanup_failed`・`ingest_cancel_failed`・`stop_failed` の ERROR のログ）。check-daily・unlock では、vg-ops が 1 で終わった（下の「vg-ops のログの event」の表の event）ときも届く。ロックを外した後も撮影ジョブが本番を撮り続けているかもしれない `orphan_capture_cancel_failed`・`orphan_capture_check_failed` も、check-daily・unlock ではここで届く（prepare で出たときは vg-ops を 1 で終えない（新しい run を失敗にしないため）ので届かず、ログの検索でだけ見つかる） | 下の「`vg-run` の失敗を見る」。同じ時刻の vg-ops のログで、下の表の event と `orphan_capture_*` を探す。`orphan_capture_*` なら、ログの `job` の撮影ジョブ（`orphan_capture_check_failed` のログには `job` が無いので、`runId` の Firestore の `runs/<runId>` の `slots` にある枠の `vg-cap-<枠>` の全て）について、`gcloud run jobs executions list --job=vg-cap-<枠> --region=asia-northeast1 --project=vg-example-123456` で終わっていない実行を確かめ、`gcloud run jobs executions describe <実行名> --region=asia-northeast1 --project=vg-example-123456` の引数にログの `runId` があるものだけを（ロックを外した後なので、同じ枠で次の run の正常な撮影が動いていることがある）、デプロイ担当が `gcloud run jobs executions cancel <実行名> --region=asia-northeast1 --project=vg-example-123456 --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` で取り消す（運用チームの権限では取り消せない） |
| vg: check_daily_alive の途絶 | 毎朝の完了確認の生存のログ（`check_daily_alive`。完了確認の最後に、手順の成否に関わらず出る）が 13 時間無い。`vg-check-daily` を動かす前に手で check-daily を起動した後と、止めた後に 1 通届くのは想定どおり | `gcloud scheduler jobs describe vg-check-daily --location=asia-northeast1 --project=vg-example-123456` の `state`、check-daily の `vg-run` の実行の一覧、`gcloud run jobs executions list --job=vg-ops --region=asia-northeast1 --project=vg-example-123456` の実行の状態と、vg-ops のログ（クライアントの組み立ての失敗は `mode_failed`、落ちたときは stderr）。完了確認が長引いて遅れただけのこともある（5:00 と 17:00 の間隔 12 時間に対し、余裕は約 50 分）ので、check-daily の `vg-run` の実行の所要時間も見る |
| 予算（50%・90%・100%） | このプロジェクトの月の費用が、予算（`budget`。既定 USD 50）の割合を超えた。請求先アカウントの管理者にも届く | 50% が月の後半なら想定どおり。月の前半の 50% と、90%・100% は、Cloud Console の請求のレポートで増えたサービスを確かめ、撮影の枚数か保存期間の設定を見直す。`create_project = false` の環境で一度も届かないときは、プロジェクトの請求先が `billing_account` と同じか（「P4（監視と予算）を動いている環境に入れる」の 2）を確かめる |

### `vg-run` の失敗を見る

撮影の種類（`daily` など）の `vg-run` は、途中で例外になっても、`unlock` で後始末をしてから値（`outcome: error`）を返して終わります。そのため Workflows の実行の一覧では「成功」と表示されます。エラーは、Cloud Logging で `resource.type="workflows.googleapis.com/Workflow" severity>=ERROR` のログを見ます。ログの `event`（`workflow_error`・`cleanup_failed`・`ingest_cancel_failed`・`stop_failed`）と `error` に理由が出ます。この ERROR のログと失敗した実行は、「アラートの表」の「vg: Workflows の失敗」で届きます。毎日の見守りの朝の投稿が来なかった日と、「撮影が途中で止まりました」が届いた日は、このログを見ます。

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

解放されていなければ、vg-ops のログの `event="unlock_skipped"` の `liveness` と `reason` を見ます。vg-ops が 1 で終わったときは戻り値が無いので、vg-ops のログで、下の「vg-ops のログの event」の表の event（`mode_failed`・`cleanup_failed` など）と、`orphan_capture_cancel_failed`・`orphan_capture_check_failed`・`finished_post_failed`（「アラートの表」）を探します。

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

`vg-check-daily` を止めている間（`check_daily_paused = true`）や、すぐに確かめたいときに手で起動します。止まった run の失敗の記録とロックの解放、送れなかった集計の通知の送り直し、今日の結果が揃っているかの確認、監査ログを出せずに残った承認とデプロイ記録（`auditPending: true`）の出し直しを行います。

```sh
gcloud workflows run vg-run --location=asia-northeast1 --project=vg-example-123456 \
  --data='{"kind":"check-daily","env":"prod"}'
```

その日の毎日の見守りが集計済みになる前（`vg-daily` を動かす前を含む）に起動すると、通知チャンネルに「今朝のチェックが完了していません」が投稿され、`daily_overdue` のメールも届きます。P2 の完了条件の確認で起動するときは、チャンネルに先に断っておきます。`vg-check-daily` を動かす前に手で起動すると、その 13 時間後に「vg: check_daily_alive の途絶」が 1 通届きます（生存の指標に点が入り、その後の点が無いため。想定どおりです）。

#### vg-ops のログの event

アラートを持つ event は、上の「アラートの表」にあります。

次の event は独自のアラートを持たず、vg-ops を 1 で終えて Workflows の実行の失敗（「vg: Workflows の失敗」）として届きます。Workflows の実行の失敗を受けたら、同じ時刻の vg-ops のログでこれらを探します。

| event | 意味 |
|---|---|
| `mode_failed` | モードが例外で落ちた（`mode` と `error` に理由）。prepare・finalize なら Workflows は後始末に回る |
| `cleanup_failed` | run の後始末（撮影ジョブの取り消しとロックの解放）が失敗した。unlock を押し直す |
| `notify_resend_error` | 通知の送り直しで、run か集計の記録（`runId`）、または迂回のデプロイ記録（`deploymentId`。`*` は `deployments` の問い合わせそのものの失敗）を読めなかった。送れた後に送った印を書けなかったときも出る（次の完了確認でもう一度投稿される）。直すまで完了確認のたびに出る |
| `check_daily_step_failed` | 毎朝の完了確認の手順の 1 つが失敗した（`step` の番号と `error`）。番号は計画 2.4 の手順と同じで、1 は止まった run の後始末、2 は通知の送り直し、3 は今日の結果の揃い、4 は 3 日続きの失敗、5 は監査ログの出し直し（5 は同じ時刻の `audit_resend_failed` を見る） |
| `audit_resend_failed` | 監査ログの出し直しで、1 件を出せなかった（`collection`、`docId`、`error` は理由のコード。`query_failed` では `docId` が `*` で、`detail` に例外の文）。印（`auditPending`）は残り、次の完了確認でもう一度試す。対処は下の「監査ログの出し直しの失敗」 |

次の event はアラートを持ちません。`image_upload_failed` と `web_url_unset` は WARNING で、投稿は続け、欠けるのは画像かリンクだけです（投稿そのものが失敗したときは、別に `notify_post_failed` が出ます）。通知の画像やリンクが無いと言われたときに、ログの検索で探します。`image_upload_failed` が出ていないのに画像が無ければ、添付する新しい変化が無かった（変化が持ち越しだけ、または `notify: false` のサイトだけ）か、結果に通知用の画像が作られていない（その run の取り込みのログを見ます）。毎日の見守り以外の種類と、本人あての投稿には、もともと画像を付けません。webhook に送る環境では、どの投稿にも付きません（画像の読み取りは行うので、`image_upload_failed` の `artifacts_read_failed`・`no_image_found` は出ることがありますが、投稿には影響しません）。

| event | 意味 | 最初に見るもの |
|---|---|---|
| `image_upload_failed` | 集計の投稿に画像を付けられず、テキストだけで投稿しようとした。`count` は添付しようとした画像の枚数（多くて 3。`artifacts_read_failed`・`no_image_found` では、画像の候補の数（多くて 3）） | `reason` で分ける。`files_403` は、Mattermost のファイルの添付が無効（`FileSettings.EnableFileAttachments`）か、bot が通知チャンネルのメンバーでない。`files_413` は要求がサーバーの `FileSettings.MaxFileSize`（または Mattermost の前段のプロキシの上限）を超えた。`files_<そのほかの番号>`・`files_invalid_response`・`request_failed` は Mattermost の状態。`posts_<4xx の番号>` は画像を付けた投稿が拒まれた（画像を外して投稿し直している）。`artifacts_read_failed` は artifacts バケットを読めなかった（待ちの上限を超えたときも含む）。`no_image_found` は、画像の候補を先頭から 10 件まで試して 1 枚も読めなかった（画像の保存期間が過ぎたか消された、または大きすぎるか gzip の印が付いている） |
| `person_post_skipped`（INFO） | 本人あての手段が無い通知先（webhook）で、対象のサイトが全て `notify: false` なので、本人あての投稿を送らなかった（`post` は投稿の種類。`runId` と `deploymentId` は、あるものが付く。vg-web も出す） | 「通知が来ない」と言われたらこれを探す。意図した動きなので、結果の画面で確かめてもらう（3 章「webhook に送る」）。`post` が `rejected` で実行の画面が無いときは、同じ `runId` の `prepare` のログの `rejectReason` を見る |
| `web_url_unset` | 集計の投稿に結果画面のリンクを付けなかった（`runId` 付き） | vg-ops のジョブの環境変数 `VG_WEB_URL` が無いか、`https://` の URL でない。値は Terraform（`infra/run.tf`）で渡すので、`gcloud` で足さずに Terraform を直す（手で足すと次の apply で消える） |
| `daily_no_sites`（INFO） | 見守り中（`active`）のサイトが 1 つも無いので、毎日の見守りを投稿せずに終えた（`runId` 付き） | 全サイトを止めている間なら想定どおり |
| `job_args_unreadable`（WARNING） | 撮影ジョブか取り込みの実行の引数を読めず、どの run のものか分からないので取り消さなかった（`job`・`execution`） | その実行がまだ動いていれば、`gcloud run jobs executions describe <実行名>` の args の runId で、終わった run のものかを確かめてから取り消す |

#### 監査ログの出し直しの失敗

`audit_resend_failed` の `error` で分けます。

- `write_failed`: ログの出力か印の更新の一時的な失敗。次の完了確認に任せます。同じ文書で 2 回続けて出たら、vg-ops の `datastore.user`（プロジェクトの IAM）と Firestore の状態を確かめます。
- `query_failed`（`docId` は `*`）: コレクションの問い合わせそのものが失敗した。`detail` の例外の文で、権限（PERMISSION_DENIED）か一時的な障害（UNAVAILABLE など）かを見分けます。

形の崩れた文書が残っているあいだは、完了確認が毎回 1 で終わり、Workflows の失敗が届き続けます。直すまでは、Workflows の失敗を受けるたびに `check_daily_step_failed` の `step` が 5 だけか（ほかの手順の新しい失敗が混ざっていないか）を確かめます。

- `schema_mismatch`・`audit_id_mismatch`: 文書の形が崩れている（読み取りのスキーマに合わない、承認の欄の `auditId` が文書 ID と違う）。この文書は中身を出さずに `unreadable: true` の行だけを監査ログに出していて、印は残したままです。
  - 同じ理由で複数の文書に出ているときは、コードの側（読み取りのスキーマの変更、vg-web と vg-ops の版のずれ）を疑い、直して次の回の出し直しに任せます。印は外しません。
  - 1 件だけのときは、まず監査ログのバケットにその文書 ID の `unreadable: true` の行が出ていることを確かめます（承認は `auditId`、デプロイ記録は `deploymentId`、サイトの設定の変更は `siteChangeId` の欄に文書 ID が入ります。`gcloud logging read 'jsonPayload.unreadable=true AND jsonPayload.auditId="<docId>"' --freshness=30d --bucket=vg-audit --location=asia-northeast1 --view=_AllLogs --project=vg-example-123456`。デプロイ記録は `jsonPayload.auditId` を `jsonPayload.deploymentId` に、サイトの設定の変更は `jsonPayload.siteChangeId` に替える。`--freshness` を付けないと 1 日より前の行は返らない）。そのうえでデプロイ担当が `vg-tf-admin` を借りて、印だけを外します（内容は書き換えません。人のアカウントは Firestore を読むことしかできません）。

```sh
TOKEN=$(gcloud auth print-access-token --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com)
curl -sS --fail -o /dev/null -w '%{http_code}\n' -X PATCH -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  "https://firestore.googleapis.com/v1/projects/vg-example-123456/databases/(default)/documents/<approvals か deployments か siteChanges>/<docId>?updateMask.fieldPaths=auditPending&currentDocument.exists=true" \
  -d '{"fields":{"auditPending":{"booleanValue":false}}}'
```

issue に残すのは、コレクションと理由のコードと `audit_resend_failed` のログの時刻だけです。文書 ID と承認の中身（メール、コメント、サイト）は書きません。リポジトリは公開で、デプロイ記録の文書 ID にはサイト id が入るためです。文書 ID はログの行からたどります。PATCH の応答の本文は文書の中身（メール、コメント）を含むので、上のコマンドは状態コードだけを出します。文書そのものは削除も更新もされない（`auditPending` を除く）ので、中身は Firestore に残ります。

#### vg-web のログの event

アラートを持つ vg-web の event（`web_error`・`decision_failed`・`baseline_orphans_exhausted`・`site_needs_deployer`・`iap_keys_fetch_failed`・`iap_rejected`・`web_login_failed`）は、上の「アラートの表」にあります。次の event は独自のアラートを持ちません。どれも 1 画面の一部が欠けるだけか、外から起こせるか、次の完了確認が直すか、押した人の画面に失敗が出るものです（`deployment_failed` は画面に「記録できたか確かめられませんでした」と出て、判定に使う文書の崩れは画面を開いたときの `web_error` のアラートでも届きます。「前」の DM が欠けても、その「前」で「後」を押すと拒否されて気づけます）。利用者からの問い合わせを受けたら、vg-web のログを `jsonPayload.event="<event>"` で探します。`audit_emit_failed` は、画面で承認・差し戻し・確認不要を記録したとき（vg-web が `decide` を呼んだとき）に出ます。`audit_emit_failed`・`deployment_failed`・`before_unreadable`・`before_lookup_failed`・`post_commit_timeout`・`bypass_mark_failed` は「本番に出した」を記録したときに出ます。

| event | 意味 | 最初に見るもの |
|---|---|---|
| `web_login_record_failed`（WARNING） | Mattermost でログインした人の利用者 ID を、DM の宛先のために Firestore に書けなかった。ログインはできている | その人が起動した分の DM が `dm_unresolved` になることがある。ログアウトしてログインし直してもらえば書き直す。続くなら vg-web の Firestore の権限を見る |
| `login_record_read_failed`（WARNING。`vg-ops` も出す） | ログインの記録を読めず、メールの検索と対応表で DM の宛先を引いた | Firestore の一時的な失敗なら様子を見る。続くなら、出した側のサービスアカウントの Firestore の権限を見る |
| `web_login_revoke_failed`（WARNING） | ログインの確かめに使った Mattermost の token を失効できなかった（`reason`）。拒んだ人や、確かめられなかった人のときにも出るので、入れたかは、同じ時刻に `web_login` があるかで見る。token は vg-web に残っていない | 続くなら Mattermost の状態を見る。残った token は、Mattermost の SSO のセッションの期限で切れる。本人が Mattermost の設定の「OAuth 2.0 アプリケーション」で許可を取り消しても消える |
| `web_login_retried`（INFO） | 同時のログインなどで Mattermost が 5xx か 401 を返し、自動で 1 回やり直した（`reason`） | 対処は要らない。やり直しても失敗すれば、ほかの event が出る |
| `web_login_callback_invalid`（INFO） | ログインの戻りが使えなかった（`reason`） | 「ログインできないと言われたら」 |
| `web_site_status_failed`（WARNING） | トップの画面で、サイトごとの最新の状態を読めなかった（`siteId`、`message`）。そのサイトだけ状態が出ない | `message` が Firestore の一時的な失敗なら、開き直してもらう。続くなら、そのサイトの run の文書の形を疑う |
| `web_config_unreadable`（WARNING） | サイト設定（`sites/active` の世代）を読めなかった（`message`）。画面はサイト名の代わりにサイト id を出し、「サイト設定を読めませんでした」と表示する | config バケットの `sites/active` と、それが指す世代のファイルがあるか。直前のデプロイが途中で止まっていないか |
| `web_malformed_doc`（WARNING） | Firestore の文書が読み取りのスキーマに合わず、画面に出さなかった（`path`、合わなかった欄の `issues`） | 複数の文書に出ていれば、vg-web と vg-ops・vg-ingest の版のずれ（書く側と読む側のスキーマ）を疑う。1 件だけなら issue にする（`path` にはサイト id が入りうるので、issue には書かない） |
| `relay_failed`（WARNING） | 画像や通信の一覧の中継で、GCS のファイルを開けず 502 を返した（`bucket`、`message`） | 保存期間を過ぎて消えたファイルは 404 で、この event は出ない。`message` が権限なら vg-web のバケットの付与、一時的な失敗なら開き直してもらう |
| `web_result_list_failed`（WARNING） | 比較の画面で、前後の移動に使う run の結果の一覧を読めなかった（`runId`、`message`）。画面は「前後の結果を読めませんでした」と出し、判断はできる | Firestore の問い合わせ自体の失敗でだけ出る（形の崩れた結果の文書は読み飛ばし、`web_malformed_doc` に出る）。`message` が一時的な失敗なら、開き直してもらう。続くなら、vg-web のサービスアカウントの Firestore の権限・クォータ・障害を見る。同じ run のチェック結果の画面も開けなければ `web_error` も出ている |
| `web_before_unreadable`（WARNING） | 更新前後チェックの比較の画面で、「前」の run の文書を読めず、「前」の画像なしで出した（`beforeRunId`、`message`） | 「前」の run が消えていないか、文書の形が崩れていないか |
| `origin_rejected`（WARNING） | 状態を変える要求の `Origin` が画面自身の origin（`https://<Host>`）と違ったので 403 にした（`origin`、`host`、`path`）。Mattermost でログインする環境では、正規の URL と比べ、出る欄が 3 通りに分かれる。`host` だけ: 正規でない URL への、ページを開く以外の要求（画像や HEAD も含む）。`origin` だけ: ログアウト。`origin` と `path`: ログインした後の要求。前の 2 つは、届いた値の代わりに `missing`・`null`・`other` の種類が出る | 利用者が「この操作は受け付けられません」と言うときは、`host` が開いた run.app の URL か独自ドメイン（「vg-web に独自ドメインを付ける」）か、`origin` が `null` でないかを見る（Mattermost でログインする環境では、`host` だけの行なら正規の URL で開き直してもらい、ほかの行なら `origin` を見る）。外のサイトが利用者のブラウザから送らせても出るので、アラートにはしない |
| `audit_emit_failed`（WARNING） | 承認（`auditId` 付き）かデプロイ記録（`deploymentId` 付き）かサイトの設定の変更（`siteChangeId` 付き）は記録できたが、直後の監査ログの 1 行を出せなかったか、出した後に印（`auditPending`）を外せなかった。デプロイ記録で、記録を読み直せなかったとき（`error` が読み取りの失敗か `schema_mismatch`）は、使えなくなった「前」の DM も送られない（記録の時刻を読めないため）。印が残る（出した後なら、出し直しで同じ承認がもう 1 行出る） | 対処は要らない。次の完了確認が `reemitted: true` 付きで出し直す（`vg-check-daily` を止めている間は、手で起動した完了確認だけ）。同じ日に何件も出ていれば、`error` で切り分ける。`schema_mismatch`・`audit_id_mismatch` なら、書いた文書が読み取りのスキーマに合わないコードの不具合。それ以外なら Firestore の一時的な障害か stdout への書き出し（その間の承認は `reemitted` の行だけで監査ログに入る） |
| `site_change_uncertain`（ERROR） | サイトの設定の切り替えが例外で終わり、切り替わったか分からない（`siteId`、`message`）。画面には「変更できたか確かめられませんでした」と出る。切り替わっていても、担当への知らせ（`site_needs_deployer`）は出ない | `/sites` の一覧とサイトの画面で、変更が入っているかを見る。入っていて、ログインや固定の IP に関わる変更なら、`site_needs_deployer` と同じ作業をする。`message` が一時的な失敗なら、入っていないときだけやり直してもらう |
| `site_change_record_failed`（ERROR） | 監査の記録（`siteChanges`）を書けず、設定を変えなかった（`siteId`、`message`） | Firestore の一時的な失敗なら、やり直してもらう。続くなら、vg-web の Firestore の権限を見る |
| `site_secret_failed`（ERROR） | 枠の本番の Basic 認証のシークレットか準備の記録を書けなかった（`siteId`、失敗した段階の `step`、`code`）。画面には、入れ直しか、保存し直しか、「準備をやり直す」の案内が出る。サイトを外したときのものは、次に使うサイトの準備でもう一度無効にする | `code` が 7 なら vg-web の `vgWebSiteSecretWriter` の付与、5 なら入れ物（Terraform）の有無、9・10 なら、同時の書き込みか、直前の書き込みがまだ読めていないので、数分おいてやり直してもらう。`step` が `begin_record`・`finish_record` なら Firestore |
| `site_secret_record_failed`（ERROR） | Basic 認証の値の操作を、監査の記録（`siteChanges` の `basic_auth`）に残せなかった（`siteId`、`continued`、`message`）。**サイトの設定の変更は済んでいる** | `continued: false` は、値を入れる操作を止めた。足し直さず、サイトの画面で両方を入れ直すか、「準備をやり直す」を押してもらう。`continued: true` は、値を使えなくする操作で、記録なしで行った。使えなくできたかは、画面と `site_secret_failed` で見る |
| `site_befores_unreadable`（WARNING） | 使えなくなる「前」が残っているかを読めず、設定を変えなかった（`siteId`、`message`） | 同上。`FAILED_PRECONDITION` なら `runs` のインデックスの不足 |
| `launch_failed`（ERROR） | 撮影を始める `vg-run` の起動が失敗した（`siteId`、`kind`、`message`）。画面には、始められなかったことが出る | Workflows の状態と、vg-web の `workflows.invoker`。直ったら押し直してもらう |
| `deployment_failed`（ERROR） | 「本番に出した」の記録の途中で例外になった（`siteId`、`message`）。画面には「記録できたか確かめられませんでした」と出る | 記録できたかは、判定の画面 `/sites/<siteId>/release` の最新のデプロイ記録で確かめる。`message` が Firestore の一時的な失敗なら、押し直してもらう（記録できたか分からないときに戻る画面は同じ冪等キーを引き継ぐので、1 本目が記録されていても押し直しは 1 件にまとまる。1 本目が記録されていても、それが最新の記録でないか版が画面と違うときは、キーを引き継がずに「記録できていました」と出る。画面を開き直すとキーが変わり、記録済みかを画面で見分けられないので、押し直しは記録できたか分からなかった直後の画面で行う）。`message` が zod の検証エラー（`runs`・`runSummaries`・`approvals`・`deploymentGuards` の欄の名前が出る）なら、判定に使う文書の形が崩れていて、直すまで判定の画面も記録も止まる（崩れた文書を外して「大丈夫」に倒さないため）。`web_error` に同じ文書の崩れが出ていれば同じ原因。「が指す deployments/」を含むなら `deploymentGuards/<siteId>` が指す記録が無く、手で消されたものを疑う。「が別のサイトの記録」を含むなら `deploymentGuards/<siteId>` の `latestDeploymentId` が他のサイトの記録を指していて、手での書き換えを疑う（押し直しても直らない） |
| `before_unreadable`（WARNING） | 記録の後に、使えなくなった「前」を探したとき、読めない「前」の run を飛ばした（`runId`）。その「前」を撮った人に DM は届いていない | `runs/<runId>` の形。DM は送り直さない（その「前」で「後」を押すと拒否されて気づける） |
| `before_lookup_failed`（WARNING） | 記録の後に、使えなくなった「前」を探す問い合わせが失敗した（`deploymentId`、`error`）。「前」を撮った人に DM は届いていない | `error` が `FAILED_PRECONDITION` ならインデックス（`runs` の `kind` + `siteIds` + `env` + `startedAt`）の不足。DM は送り直さない |
| `post_commit_timeout`（WARNING） | 記録の後の監査ログ・投稿・DM が 120 秒で終わらず、打ち切って応答した（`deploymentId`） | 通知先の応答の遅さ。迂回の投稿と監査ログは印が残っていれば完了確認が送り直す。本人あてと「前」の DM は送り直さない |
| `bypass_mark_failed`（WARNING） | 迂回の投稿は送れたが、送った印（`notifyPending`）を外せなかった（`deploymentId`） | 対処は要らない。1 時間後からの完了確認が同じ投稿をもう一度送る（完了確認の送り直しで同じことが起きたときは `notify_resend_error` になる） |

#### 承認したのに基準が変わらない

「本番の更新前後チェックで承認したのに、翌朝また変化ありになった」という問い合わせは、その結果の `approvals` の `baselineKept`（監査ログの `approval` の行にもある）を見ます。`before_mismatch` は「前」が基準の画像と違っていたか、「前」の時点で基準画像が無かった、`advanced` は「前」を撮った後に基準が動いていた、`exists` は既に基準があった、`missing_after` は「後」に無いページで、どれも基準を更新していません。

### 監査ログを見る

承認・デプロイ記録・画面からのサイトの設定の変更と、Mattermost でログインする環境ではログイン・拒否・ログアウト（`sub` と、拒否のほかはメール）と、サービスアカウントを誰がいつ借りたか（`vg-tf-admin` を含む）と、シークレットの値を誰がいつ読んだかと、`config` バケットにどの主体がいつ書いたか・消したかの記録は、ロックしたログバケット `vg-audit` に 400 日残ります（計画 4 章）。運用チーム（デプロイ担当を含む）は、自分のアカウントで `_AllLogs` のビューを読みます。`--freshness` の既定は 1 日なので、遡る日数を付けます。

```sh
gcloud logging read 'jsonPayload.event="approval" OR jsonPayload.event="deployment"' --project=vg-example-123456 \
  --bucket=vg-audit --location=asia-northeast1 --view=_AllLogs --freshness=30d
# Mattermost でログインする環境だけ。入った人・拒んだ人・ログアウト
gcloud logging read 'jsonPayload.event="web_login" OR jsonPayload.event="web_login_rejected" OR jsonPayload.event="web_logout"' --project=vg-example-123456 \
  --bucket=vg-audit --location=asia-northeast1 --view=_AllLogs --freshness=30d \
  --format='table(timestamp,jsonPayload.event,jsonPayload.sub,jsonPayload.email,jsonPayload.reason)'
gcloud logging read 'jsonPayload.event="site_config_changed"' --project=vg-example-123456 \
  --bucket=vg-audit --location=asia-northeast1 --view=_AllLogs --freshness=30d \
  --format='json(timestamp,jsonPayload)'
gcloud logging read 'protoPayload.serviceName="iamcredentials.googleapis.com"' --project=vg-example-123456 \
  --bucket=vg-audit --location=asia-northeast1 --view=_AllLogs --freshness=30d \
  --format='table(timestamp,protoPayload.authenticationInfo.principalEmail,resource.labels.email_id,protoPayload.methodName)'
gcloud logging read 'protoPayload.serviceName="secretmanager.googleapis.com"' --project=vg-example-123456 \
  --bucket=vg-audit --location=asia-northeast1 --view=_AllLogs --freshness=30d \
  --format='table(timestamp,protoPayload.authenticationInfo.principalEmail,protoPayload.resourceName,protoPayload.methodName)'
gcloud logging read 'protoPayload.serviceName="storage.googleapis.com"' --project=vg-example-123456 \
  --bucket=vg-audit --location=asia-northeast1 --view=_AllLogs --freshness=30d \
  --format='json(timestamp,protoPayload.authenticationInfo,protoPayload.resourceName,protoPayload.methodName)'
```

- 人を特定するのは `sub` です。`mattermost:` で始まる値は Mattermost の利用者 ID で、変わりません。Mattermost のメールは本人が変えられるので、メールだけが残る記録（チェックの起動）は、同じ時刻より前の `web_login` の行で `sub` とメールの組を引いて確かめます。同じ人でも、Google で入ったとき（`accounts.google.com:`）とは別の利用者として残ります
- 承認の行は監査 ID（`jsonPayload.auditId`）、デプロイ記録の行は記録の ID（`jsonPayload.deploymentId`）で重複を見分けます。毎朝の完了確認が、出し損ねた行を `reemitted: true` を付けて出し直すためです（計画 2.4）
- サイトの設定の変更の行は、`by` が変えた人、`action` が操作、`before`・`after` が前後の設定、`generation` が切り替えた世代です。`scripts/deploy.sh --restore` に渡す名前は、戻したい時点の行の `generation` で見つけます。`outcome` が `unknown` の行は、切り替わったか分からないまま終わった操作です。前後の設定が大きすぎるときは、中身の代わりに `contentOmitted: true` が出るので、世代のファイルで見ます
- シークレットの読み取りの行の `principalEmail` が読んだ主体、`resourceName` が読んだシークレットと版です。行に値は入りません。`vg-ops` の SA の読み取りには、同じ SA で動く `vg-ingest` からのものも含まれ、区別できません（#177）。Cloud Run が環境変数のシークレットを起動時に解決する読み取りが記録されるか、記録されるならどの主体になるかは、まだ GCP で確かめていません（P4 の導入の 6）。記録される場合、`vg-web` は最小インスタンス 0 の service なので、画面を開いてインスタンスが起動するたびに読み取りの行が出ます（時刻では見分けられません）。`vg-ops` は Job の実行のたびに出るので、Job の実行の時刻と合わない `vg-ops` の SA の読み取りと、人のアカウント・`vg-tf-admin` の読み取りは調べる対象です。P5 からは、撮影ジョブの SA（`vg-cap-<枠>`）がログインのシークレットを撮影のたびに読むので、撮影の時刻と突き合わせます
- `config` バケットへの書き込みの行に、設定の中身は入りません。設定の世代は新しい順に 20 個が残るので、残っていれば `resourceName` の世代のファイルで中身を見ます。`sites/active` の行には、どの世代に切り替えたかが出ないので、デプロイと画面の切り替えなら、直前の世代のファイルの作成の行で見ます（手で前の世代に戻したときは、新しいファイルが無く、行からは分かりません）。`principalEmail` が `vg-tf-admin` の行（デプロイ）は、`serviceAccountDelegationInfo` か、同じ時刻の借用の記録で、借りた人を見ます。ほかのバケットへの書き込みは、`_Default` に 30 日だけ残ります（運用チームのロールでは読めないので、デプロイ担当が `vg-tf-admin` を借りて読みます）
- 借用の記録の `principalEmail` が借りた人、`email_id` が借りられた SA です。人で絞るときは、フィルタに `AND protoPayload.authenticationInfo.principalEmail="<メール>"` を足します
- 借用の記録が空のときは、「読めない」と「借用が無い」を見分けるため、先に直近の `scripts/deploy.sh` での借用（誰のものでもよい）が出ることを確かめます。`--freshness` は直近のデプロイが入る日数にします。出なければ読めていないので、デプロイ担当が `--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` を付けて読みます（借りた分だけ、自分の借用の行が増えます）。借りて読んでも出なければ、記録そのものが止まっています。段 D の「Policy Analyzer で見えないもの」の監査の設定と、`gcloud logging sinks describe vg-audit --project=vg-example-123456` を確かめます
- 限界: 監査ログが守るのは、入った行を消せないことまでです。次の行は偽れるか、残りません（計画 4 章「監査ログ」）
  - Firestore に書けるサービスアカウントの中のコードは、出し直しを通して偽の承認・デプロイ記録の行を足せます
  - `vg-ops`・`vg-web` が stdout に出す素の文字列に、外から来た改行と JSON が入ると、偽の行が入りえます（#179）
  - ログを直接書ける主体（`vg-launcher`、`vg-tf-admin`）は、リソースを名乗った行を書けます
  - 廃止予定の IAM API の `signJwt`・`signBlob` で SA に署名させた操作は、借用の記録に残りません。その JWT で `vg-tf-admin` として行った操作の記録は、主体が `vg-tf-admin` になり、デプロイ担当のどちらかはたどれません

### デプロイ担当を替える

1. 2 名とも、手元の `infra/terraform.tfvars` の `deployers` を新しい顔ぶれに替えます。片方だけ替えると、もう 1 人のデプロイで外した人の権限が付け直されます。新しい担当の tfvars は、例から写さず、今の担当の `infra/terraform.tfvars` を丸ごと写してから `deployers` を替えます（「毎日の見守りと完了確認を動かす・止める」の最後の段落）。運用する組織の複製のアクセス権から外した人を外し、新しい担当に付けて、新しい担当は 6 章「運用する組織の複製」の「自分の clone を作る」で clone を作ります（外した人は、顧客の設定と社員のメールを含む複製を読み書きできるままになり、Free プランでは main へ直接 push もできるため）。外した人の個人のアドレスが `alert_emails` にあれば、「通知の先を替える」で替えます。`create_project = false` の環境では、`gcloud billing projects describe` でプロジェクトの請求先が `billing_account` と同じかも確かめます（付け替えられると、予算は一度も鳴りません）。
2. `scripts/deploy.sh --infra-only` で反映します。Cloud Build の CI を作っていれば、外した人が読めた token の扱いを 6 章「Cloud Build の CI」の「やめるとき」の段落で判断します。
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

4. 段 D の全てのロールの表、Policy Analyzer の結果（組織管理者に依頼）、段 D の「Policy Analyzer で見えないもの」をもう一度出し、外した人や知らない主体が無いことを確かめます。あわせて、次も見ます。
   - 「監査ログを見る」の借用の記録で、外した人の借用が外した後に無いこと（`principalEmail` で絞ります）。外した直後は確かめられる時間が短いので、替えた担当が、運用チームの非公開の予定（カレンダーなど）に 7 日後の確認を入れ、その日にもう一度見ます。公開リポジトリの issue には、担当者のメールなどを書きません
   - Mattermost でログインする環境では、入れる人のチームが招待制のままか（「画面のログインを Mattermost にする」の「Mattermost に切り替える」の 4）と、担当を外れた人がチームに残っていないかを見ます
   - 組織管理者に、`users_group` と `ops_group` の参加の設定（2 章の前提）を見てもらうこと。招待だけになっていなかったなら、2 つのグループの今のメンバーを、運用チームが把握している顔ぶれと突き合わせます（自分で入った人は、設定を直しても残り、Policy Analyzer にも出ないため）

5. Mattermost でログインする環境では、外した人が在任中に読めた値を使えなくするため、「全員のセッションを切る・鍵を替える」と「クライアントシークレットを替える」を行います。

### 通知の先を替える

- 通知のチャンネル（webhook に送る環境では、3 章「URL か投稿先のチャンネルを替える」に従います）: Mattermost では、先に bot を新しいチャンネルに入れてから、2 名とも `infra/terraform.tfvars` の `mattermost_channel_id` を替え、`scripts/deploy.sh --infra-only` で反映します（逆の順だと、そのあいだの投稿が失敗します）。試験運用のあいだは、運用チーム専用のチャンネルにします
- アラートのメールの宛先: 2 名とも `alert_emails` を替え、`scripts/deploy.sh --infra-only` で反映します。個人のアドレスか、通知の受け取り専用のグループにし、`ops_group` のアドレスは使いません（1 章）。反映した後、「毎日の見守りと完了確認を動かす・止める」のとおり `vg-check-daily` の `state` を確かめ（途絶のポリシーが変わるため）、2 章の段 C の後と同じく、未知の `kind` の Workflows の失敗で全ての宛先に届くことを確かめます
- 運用チームのメンバーやデプロイ担当が替わったら、`alert_emails` と、運用する組織の複製のアクセス権（「運用する組織の複製」）を見直します

### 画面のログインを Mattermost にする

画面のログインは、環境ごとに Google（IAP）か Mattermost のどちらか 1 つです。`infra/terraform.tfvars` の `mattermost_login` を書くと Mattermost になり、書かなければ IAP のままです。Mattermost にすると、`mattermost_login` の `team_id` のチームのメンバー（無効・ゲスト・ボットを除く）だけが入れ、承認や起動に個人が残ります。URL・独自ドメイン・通知のリンクは変わりません。

どの手順にも共通:

- `mattermost_login` を変えるときは、デプロイ担当の 2 名とも手元の `infra/terraform.tfvars` に同じ値を書き、書き終えるまで、もう 1 人はデプロイしません。片方が古いままだと、次のデプロイで方法や鍵が元に戻ります
- 「反映する」は `scripts/deploy.sh --infra-only` です。実行中のチェックが終わるのを最大 60 分待ちます。**急ぐときは `scripts/deploy.sh --infra-only --login-only`** を使います。待たない代わりに、plan に、ログインに関わるリソースのほかの差があると止まります。見分けるのはリソースの単位なので、`google_cloud_run_v2_service.web` と `google_logging_project_sink.audit` の中の、ログインと関係の無い変更（main に入ったがまだ反映していないもの）では止まりません。plan を読み、そういう変更が混ざっていたら、`yes` と答えずに止め、一緒に反映してよいかを決めます。先に反映するなら、2 名とも `mattermost_login` を元の値に戻してから `--infra-only` を流し、終わったら書き直します（戻さずに流すと、ログインの変更も一緒に反映されます）。急ぐときと、Mattermost の側の値を既に替えた後は、先に反映しません。そのあいだ、古い値のまま待つことになるためです
  - 止まったら、出た差を確かめ、`--login-only` を外して流します
  - 「別のデプロイがロックを持っています」と出たら、持ち主に中断（Ctrl-C。ロックは外れます）を頼みます
- 反映した後は、必ずシークレットウィンドウで画面を開き、ログインから試します。残ったセッションで開けると、ログインの失敗に気づけません

#### Mattermost に切り替える

1. `mattermost_url` が、ログインに使うサーバーであることを確かめます。通知を webhook に送る環境では、形だけ合う仮の値のことがあります。違えば 2 名とも直します。そのうえで、`mattermost_login` は書かずに `scripts/deploy.sh` でデプロイし、最後まで成功させます。切り替えと同時に `mattermost_url` を変えると全ての Job に差が出て、失敗したときに `--login-only` を使えません。切り替えた後に別のサーバーへ替えるときは、「入れるチームを替える」に従います
2. 画面の正規の URL を決めます。`web_domain` があれば `https://<web_domain>`、無ければ `https://vg-web-<プロジェクト番号>.asia-northeast1.run.app` です（番号は `gcloud projects describe vg-example-123456 --format='value(projectNumber)'`。`gcloud run services describe` が返すもう 1 つの run.app の URL ではありません。そちらを開いた人は、正規の URL へ送られます）
3. Mattermost のシステム管理者に頼み、システムコンソールで OAuth 2.0 サービスプロバイダーが有効なことを確かめ（無効だとアプリを作れません）、「統合機能」で OAuth 2.0 アプリケーションを作ります。コールバック URL は `<正規の URL>/auth/callback` の 1 つだけにし、公開クライアント（public client）にはしません。クライアント ID を控えます。クライアントシークレットは、5 でデプロイ担当が入れるまで画面を開いたままにし、チャットやメールで送りません（アプリを作った人がデプロイ担当でなければ、同じ画面の前で入れます）。アプリを消したりシークレットを作り直したりすると誰も入れなくなることを、管理者に伝えます
4. 入れる人のチームを確かめます。Mattermost にログインしたブラウザで `https://<Mattermost のサーバー>/api/v4/teams/name/<URL に出るチーム名>` を開き、`id`（26 文字）を控えます。**`allow_open_invite` が `false` であること**を確かめます。`true` のチームには、サーバーのアカウントを持つ全員が自分で参加でき、この画面にも入れてしまいます。チームの管理者には、次の 2 つを伝えます。このチームを誰でも参加できる設定に変えないこと（変えると画面も全員に開き、どこにも通知されません）、チームに人を招ける人と、チームの招待リンクを持つ人は、画面に入れる人を増やせること（リンクは、作り直すまで何度でも使えます。https://docs.mattermost.com/end-user-guide/collaborate/invite-people ）。設定は、2 名のデプロイ担当のどちらかが、デプロイ担当を替えるときと、半年に 1 回、同じ URL で見直します
5. デプロイ担当が、シークレットを 2 つ作ります。セッションの鍵を知る人は、ログインの跡を残さずに誰でも名乗れるので、値を画面にもファイルにも出しません

   ```sh
   P=vg-example-123456
   I=--impersonate-service-account=vg-tf-admin@$P.iam.gserviceaccount.com
   for s in mattermost-login-client-secret web-session-key; do
     gcloud secrets create $s --replication-policy=user-managed --locations=asia-northeast1 --project=$P $I
   done
   openssl rand -base64 48 | tr -d '\n' | gcloud secrets versions add web-session-key --data-file=- --project=$P $I
   read -rs T && printf %s "$T" | gcloud secrets versions add mattermost-login-client-secret --data-file=- --project=$P $I; unset T
   ```

   最後の `read` の行は、入力を表示せずにクライアントシークレットを読みます（貼り付けて Enter）。版の番号には、自分のコマンドが出した番号だけを使います。運用チームも版を足せるため、一覧から選ぶと、ほかの人の知る鍵を使うおそれがあります
6. `vg-web` のサービスアカウントに、2 つのシークレットを読む権限を先に付け、**10 分ほど待ちます**。権限が行き渡る前に切り替えると、新しい版が起動できず、全員が入れなくなります

   ```sh
   P=vg-example-123456
   I=--impersonate-service-account=vg-tf-admin@$P.iam.gserviceaccount.com
   for s in mattermost-login-client-secret web-session-key; do
     gcloud secrets add-iam-policy-binding $s --member=serviceAccount:vg-web@$P.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor --project=$P $I
   done
   ```

7. 組織管理者に、組織ポリシー `constraints/run.managed.requireInvokerIam` がこのプロジェクトで強制されていないことを確かめてもらいます。強制されていると、invoker の検査を切れず、apply が失敗します
8. Google に戻れることを確かめます。共用の Google アカウントなど、`users_group` に残す人を決め、今その人で画面に入れることを見ます。切り替えた後も残し、誰が管理するかを決めておきます
9. 今の利用者とデプロイ担当の全員が、4 のチームに、ゲストでない自分のアカウントで入っていることを確かめます。漏れた人は、切り替えた後に初めて拒まれます。あわせて、チームの外の人の確認に使うアカウントを、Mattermost の管理者に 1 つ用意してもらい、Mattermost の回数制限（`RateLimitSettings`）が有効かを確かめてもらいます。画面からのログインは、全員分がまとめて 1 つの送信元として数えられるためです
10. `mattermost_login` を書く前に、`scripts/deploy.sh --infra-only --login-only` を流し、止まらずに plan まで進み、差が無いことを見て、`yes` と答えずに止めます。ほかの差が残っていると、切り替えに失敗して急いで戻すときに `--login-only` が止まるためです。差があれば、先に `--infra-only` で反映します
11. 使う人が少ない時間に、2 名とも `mattermost_login` を書き、反映します。plan に出てよい差は、次のものだけです
    - `google_cloud_run_v2_service.web` の `iap_enabled`・`invoker_iam_disabled`・`VG_IAP_AUDIENCE`・`VG_LOGIN_*`・`scaling`
    - `google_secret_manager_secret_iam_member.web_login` の 2 つ、`google_monitoring_alert_policy.log_match["web_login_failed"]`、`google_logging_project_exclusion.login_callback` の作成
    - `google_logging_project_sink.audit` の `filter`
12. apply が失敗したら、全員が 401 のままになりえます。権限（Secret Manager）が理由なら、10 分待って、`--login-only` で 1 回だけ流し直します。ほかの理由のとき、流し直しの plan に `google_cloud_run_v2_service.web` の差が出ないとき（新しい版が作られません）、流し直しても失敗したときは、「Google に戻す」に進みます
13. すぐに、シークレットウィンドウで次を確かめます
    - 自分が入れ、右上に自分のメールが出ること。入れなければ「Google に戻す」に進みます
    - シークレットウィンドウを全て閉じて開き直し（自分のログインが残っていると、入れたように見えます）、9 のアカウントでは「この画面を使えません」になること。**入れてしまったら、すぐ Google に戻します**。`team_id` の誤りか、誰でも参加できるチームが原因です。直して切り替え直すときは、`session_key_version` も替えます。同じ鍵のままだと、発行済みのセッションが最長 4 時間使えます。戻した後に、監査ログで、切り替えてから後の `web_login` にほかの知らない人がいないか、いればその `sub` の承認・デプロイ記録・サイトの設定の変更が無いかを調べます
    - 数分待ってから（sink の条件が効くまでに時間がかかります）、監査ログに自分の `web_login` の行が、`mattermost:` で始まる `sub` で出ること。出なければ、シークレットウィンドウを開き直して自分でログインし直し、もう一度見ます

      ```sh
      gcloud logging read 'jsonPayload.event="web_login" OR jsonPayload.event="web_login_rejected"' --project=vg-example-123456 \
        --bucket=vg-audit --location=asia-northeast1 --view=_AllLogs --freshness=1d --format='table(timestamp,jsonPayload.event,jsonPayload.sub,jsonPayload.email,jsonPayload.reason)'
      ```
14. 利用者に伝えます。最初の 1 回は Mattermost の許可の画面が出ること、4 時間ごとにログインし直すこと（ふだんは自動で済みます）、切り替えの前に共用のアカウントで撮った「前」は既定では選ばれないので自分で選ぶこと

切り替えの途中の数秒から数十秒は、全員が 401（「ログインを確かめられませんでした」）になり、`iap_rejected` のアラートが届くことがあります。

#### Google に戻す

Mattermost が長く使えないときや、切り替えに失敗したときに使います。

1. 2 名とも `mattermost_login` を消し、反映します（誰も入れないときは `--login-only`）。IAP の付与は残してあるので、apply が終わればすぐ `users_group` と `ops_group` の人が入れます
2. ブラウザで開いて、一覧が出ることを確かめます

- 記録、シークレット、Mattermost のアプリは残ります。**もう一度 Mattermost にするときは、「Mattermost に切り替える」の 6（権限を付けて 10 分待つ）から**行います。シークレットを読む権限は、戻したときに消えるためです
- 戻した後も、最後の Mattermost でのログインから 7 日のあいだは、同じメールの人への DM は、そのときの Mattermost の利用者に届きます
- apply の途中の短い間、Mattermost で入った人の記録が監査ログに入らないことがあります
- `vg-web` のインスタンスの上限は 3 のまま残り、plan にも出ません。外すなら `gcloud run services update vg-web --max-instances=default --region=asia-northeast1 --project=vg-example-123456 --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` を流します

#### 入れる人を足す・外す

- 足す・外すのは、Mattermost のチームのメンバーです。`users_group` は、Google に戻したときにだけ効きます
- 外した人（Mattermost で無効にした人を含む）は、最後のログインから最長 4 時間入れます。急ぐときは、次の「全員のセッションを切る」を行います。1 人だけを切ることはできません
- チームをアーカイブしても、メンバーはそのまま画面に入れます（Mattermost にメンバーの行が残るため）。人を外すか、「入れるチームを替える」に従います
- チームから外すだけでは、招待リンクを控えている人は自分で入り直せ、どこにも通知されません。外した後に、チームの管理者がチームの設定で招待コードを作り直します。組織を離れた人は、Mattermost のアカウントも無効にしてもらいます
- 自分が起動したチェックの DM は、最後のログインから 7 日のあいだ届くことがあります
- 組織を離れた人は、`users_group` からも外し、Google に戻すために残した共用のアカウントのパスワードを替えます。Google に戻したときに入れてしまうためです

#### 全員のセッションを切る・鍵を替える

1. デプロイ担当が、新しい鍵で `web-session-key` に版を足します

   ```sh
   P=vg-example-123456
   I=--impersonate-service-account=vg-tf-admin@$P.iam.gserviceaccount.com
   openssl rand -base64 48 | tr -d '\n' | gcloud secrets versions add web-session-key --data-file=- --project=$P $I
   ```

2. 2 名とも `session_key_version` を出た番号に替え、反映します（急ぐときは `--login-only`）。全員が、次に画面を開いたときにログインし直します
3. `gcloud run services describe vg-web --region=asia-northeast1 --project=vg-example-123456 --format=yaml` の `spec` の `VG_LOGIN_SESSION_KEY` の版が新しい番号で、`status` の `latestCreatedRevisionName` と `latestReadyRevisionName` が同じことを確かめてから、古い版を無効にします。番号を替え忘れたまま古い版を無効にすると、次に起動するインスタンスが立ち上がらず、全員が入れなくなります（`gcloud secrets versions disable <古い版の番号> --secret=web-session-key --project=vg-example-123456 --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com`）

#### クライアントシークレットを替える

Mattermost でシークレットを作り直すと、古い値はその場で使えなくなり、反映するまで新しいログインが止まります（入っている人は、期限まで使えます）。

1. 先に `scripts/deploy.sh --infra-only --login-only` を流し、止まらずに plan まで進み、差が無いことを見て、`yes` と答えずに止めます
2. Mattermost で作り直し、続けて、版を足し（`read` の行は、入力を表示せずに読みます。貼り付けて Enter）、2 名とも `client_secret_version` を出た番号に替え、`--login-only` で反映します

   ```sh
   P=vg-example-123456
   I=--impersonate-service-account=vg-tf-admin@$P.iam.gserviceaccount.com
   read -rs T && printf %s "$T" | gcloud secrets versions add mattermost-login-client-secret --data-file=- --project=$P $I; unset T
   ```

3. シークレットウィンドウで入れることと、`gcloud run services describe vg-web --region=asia-northeast1 --project=vg-example-123456 --format=yaml` の `spec` の `VG_LOGIN_CLIENT_SECRET` の版が新しい番号で、`status` の `latestCreatedRevisionName` と `latestReadyRevisionName` が同じことを確かめてから、古い版を無効にします（「全員のセッションを切る・鍵を替える」の 3 と同じ理由です）

#### 入れるチームを替える

新しいチームが招待制であることを、「Mattermost に切り替える」の 4 と同じように確かめます。「全員のセッションを切る・鍵を替える」の 1 で `web-session-key` に版を足し、2 名とも `team_id` と `session_key_version` を一緒に替えて反映します。鍵も替えるのは、前のチームの人のセッションが最長 4 時間残るためです。

Mattermost のサーバーごと替えるときは、新しいサーバーで「Mattermost に切り替える」の 3・4 を行い、`mattermost-login-client-secret` にも版を足し、`mattermost_url`・`client_id`・`client_secret_version` も同じ反映で一緒に替えます（通知の bot とチャンネルも新しいサーバーのものにします。3 章）。全ての Job に差が出るので、`--login-only` は使えません。対応表 `config/mattermost-users.yaml` に書いた人がいれば、利用者 ID も新しいサーバーのものに直します（3 章「本人あての DM の宛先」）。まだログインし直していない人への DM は、最長 7 日、前のサーバーの利用者 ID あてになって失敗し、通知チャンネルに出ます。

#### 鍵・クライアントシークレット・チームを替える反映が失敗したら

同じ番号のまま流し直しません。差なしで成功に見え、古い値の版が応え続けることがあります。正しい値で版を足し、その番号に替えて反映し、`gcloud run services describe vg-web --region=asia-northeast1 --project=vg-example-123456 --format='yaml(status.latestCreatedRevisionName,status.latestReadyRevisionName,status.traffic)'` で、最新のリビジョンが Ready で、トラフィックを受けていることを確かめます。

#### `vg-web` が侵害された後に、ログインを立て直す

Mattermost でログインする環境で、ログインのために増えた分だけを扱います。承認・デプロイ記録・基準画像などに届く範囲は、計画 4.1「`vg-web` が侵害されたとき」にあります。

1. 直した版をデプロイし、最新のリビジョンだけがトラフィックを受けていることを確かめます。先に下の手順を行うと、侵害された版が新しい値を読み、宛先を書き直します
2. 「全員のセッションを切る・鍵を替える」と「クライアントシークレットを替える」を行います。鍵を読まれていると、ログインの記録を残さずに、誰のセッションでも作られます。1 を確かめてから 1 時間半以上たった後に、もう一度行ってから 3 に進みます。持ち出された `vg-web` のサービスアカウントの token は、版を替えても期限（既定で最長 1 時間。https://docs.cloud.google.com/docs/security/compromised-credentials ）まで使え、1 回目に足した値も読めるためです（前の版のインスタンスが、トラフィックを受けなくなった後もしばらく残る分を足しています）
3. DM の宛先の記録を全て消します。人のアカウントは Firestore に書けないので、デプロイ担当が `vg-tf-admin` を借ります。宛先はメールの検索と対応表に戻り、次のログインで書き直されます

   ```sh
   T=$(gcloud auth print-access-token --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com)
   D='https://firestore.googleapis.com/v1/projects/vg-example-123456/databases/(default)/documents'
   curl -s -H "Authorization: Bearer $T" "$D/mattermostLogins?pageSize=300" | jq '{writes: [.documents[]? | {delete: .name}]}' \
     | curl -s -X POST -H "Authorization: Bearer $T" -H 'Content-Type: application/json' --data @- "${D}:commit"
   curl -s -H "Authorization: Bearer $T" "$D/mattermostLogins"
   unset T
   ```

   最後の `curl` が `{}` を返せば、残っていません。返らなければ、もう一度流します
4. 画面を使う全員と、侵害されているあいだにログインを試して拒まれた人に、Mattermost の設定の「OAuth 2.0 アプリケーション」で、この画面の許可を取り消してもらいます。クライアントシークレットを替えても、発行済みの token は消えません。侵害された版は記録を残さないこともできるので、ログインの記録の有無で人を絞りません
5. Mattermost のシステム管理者に、侵害されていたあいだの、身に覚えの無い操作（新しい統合機能やボットなど）を見てもらいます。token は本人の権限をほぼそのまま持つためです

#### ログインできないと言われたら

画面に出た文と、vg-web のログの event で切り分けます。

| 画面 | event と `reason` | すること |
|---|---|---|
| この画面を使えません | `web_login_rejected`。下の「拒まれた人を調べる」で `reason` を見る | `not_member`: 使う人なら、チームに入れる。`guest`: ゲストでは入れないので、使う人なら Mattermost の管理者に通常のメンバーに替えてもらう。`deactivated`: 無効なアカウント。使う人なら有効に戻してもらう。`email`: メールが空か使えない形。Mattermost のメールを直してもらう。`bot`: 人のアカウントで入ってもらう。直した後は、画面の「もう一度ログインする」で入れる |
| ログインしていません | `web_login_callback_invalid` の `denied` | 許可の画面で「許可」を押してもらう |
| ログインできませんでした | `web_login_callback_invalid`。`state_mismatch`・`state_expired`（時間がたった、ほかのタブと重なった）、`code_refused`・`code_shape`、`server_error`・`other_error` | もう一度ログインしてもらう。`server_error` が続くなら Mattermost の状態を見る |
| Mattermost に確かめられませんでした | `web_login_failed`（「アラートの表」の「vg: web_login_failed」）か、`web_login_callback_invalid` の `*_rate_limited`（Mattermost の回数制限。アラートは出ない）・`*_unauthorized` | 同じ人だけ続くときは、その人に Mattermost の設定の「OAuth 2.0 アプリケーション」でこの画面の許可を取り消し、入り直してもらう |
| ログインの設定に誤りがあります | `web_login_failed` の `client_refused` | クライアント ID・シークレット・公開クライアントの設定を確かめる |
| Mattermost のエラーの画面か、ログインの画面で止まる | **vg-web のログにもアラートにも出ない** | クライアント ID の誤り、コールバック URL の不一致（独自ドメインを付け外しした後など）、Mattermost の OAuth 2.0 の無効化、アプリの削除を確かめる。1 人だけなら、その人のアカウントが無効になっていないかを見る |
| Google のエラーの画面で、全員が開けない | **event もアラートも出ない**（vg-web が起動できていない） | vg-web のリビジョンのログと、`VG_LOGIN_CLIENT_SECRET`・`VG_LOGIN_SESSION_KEY` が指すシークレットの版が有効か、`vg-web` に読む権限があるかを見る。急ぐなら「Google に戻す」 |

拒まれた人を調べる: 記録に残るのは利用者 ID（`sub`）と理由だけなので、先に ID を引きます。Mattermost にログインしたブラウザで `https://<Mattermost のサーバー>/api/v4/users/username/<ユーザー名>` を開き、`id` を次のコマンドに入れます。

```sh
gcloud logging read 'jsonPayload.sub="mattermost:<id>" AND (jsonPayload.event="web_login" OR jsonPayload.event="web_login_rejected")' --project=vg-example-123456 \
  --bucket=vg-audit --location=asia-northeast1 --view=_AllLogs --freshness=7d --format='table(timestamp,jsonPayload.event,jsonPayload.reason)'
```

行が無ければ、数分待って引き直します。それでも無ければ、利用者を確かめる前に止まっています。上の表を画面の文で引き、`web_login_callback_invalid` と `web_login_failed` は、vg-web のログを開いた時刻で探します（この 2 つには `sub` が付きません）。

### vg-web に独自ドメインを付ける

`vg-web` を `run.app` の URL の代わりに独自ドメイン（例 `vg.example.com`）で開けるようにし、通知のリンクもそのドメインにします。Cloud Run のドメインマッピングを使います。

前提:

- ドメインマッピングは Preview の機能です（https://docs.cloud.google.com/run/docs/mapping-custom-domains ）。asia-northeast1 で使えます。ドメインは 64 文字までで、マップできるのは `/` だけです
- マッピングを作れる・消せるのは、ベースのドメイン（`vg.example.com` なら `example.com`）の Search Console での確認済みの所有者で、かつプロジェクトの Editor を持つアカウントだけです（Cloud Run のロールはマッピングに効きません。https://docs.cloud.google.com/run/docs/reference/iam/roles ）。Terraform（`vg-tf-admin`）では作らず、作ったものを取り込んで追跡します。`vg-tf-admin` を所有者にすると、借りられる人がそのドメインの任意のサブドメインのマッピングを作り、ほかのプロジェクトのマッピングも上書きできるためです
- ベースのドメインの所有者は、どれも同じ理由で、このマッピングを上書きできます。Search Console の所有者の一覧を組織管理者と確かめて受け入れ、一覧を控えておきます
- デプロイ担当が所有者でなければ、下の「作る」「外す」と証明書を見直すときに、デプロイ担当を一時的に所有者に足します。そのあいだ、デプロイ担当（とその端末を乗っ取った人）は、Editor を持つどのプロジェクトからでも、そのドメインの任意のサブドメインのマッピングを作り、ほかのプロジェクトのマッピングを上書きでき、作ったものは所有者を外した後も残ります。プロジェクトの外に及ぶ権限なので、ドメインの所有者と組織管理者に、このことを伝えて受け入れてもらってから行い、どの場面でも、足してから外すまでを同じ日のうちに済ませ、外した後に所有者の一覧が元に戻ったことを確かめます（「作る」の 3）。受け入れられないときは、vg-web 専用に登録したドメインを使うか、ロードバランサーで独自ドメインを付けます（この runbook と `infra/` は扱いません）
- Mattermost でログインする環境では、ドメインを付け外しすると正規の URL が変わります。**先に** Mattermost のアプリのコールバック URL に、新しい `https://<新しい正規の URL>/auth/callback` を足します（複数書けます）。足さずに `web_domain` を反映すると、全員がログインできなくなります。反映して入れることを確かめてから、古い方を消します。外すときも同じ順です
- 証明書は CT ログで公開されます。ホスト名に、顧客名や社内の事情が分かる語を入れません

作る（デプロイ担当）:

1. デプロイ担当が所有者でなければ、所有者が Search Console でデプロイ担当を一時的に所有者に足します
2. デプロイ担当が、自分にプロジェクトの `roles/editor` を一時的に付けて、自分の権限でマッピングを作り、`roles/editor` を外します。所有者に Editor を付けないのは、デプロイ担当でない人が、上書き付きの起動で Secret を読めるようになるためです（デプロイ担当はもともと `vg-tf-admin` を借りられるので、権限は広がりません）

   ```sh
   I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   ME=user:$(gcloud config get account)
   gcloud projects add-iam-policy-binding vg-example-123456 --member="$ME" --role=roles/editor --condition=None $I
   gcloud beta run domain-mappings create --service=vg-web --domain=vg.example.com --region=asia-northeast1 --project=vg-example-123456
   ```

   付与の反映には数分かかることがあります。`create` が権限（403）で失敗したら、1〜数分待って `create` だけを流し直します。成功しても、失敗してやめるときも、最後に必ず `roles/editor` を外します。

   ```sh
   gcloud projects remove-iam-policy-binding vg-example-123456 --member="$ME" --role=roles/editor --condition=None $I
   ```

3. 1 で足したなら、所有者が Search Console のデプロイ担当を外し、所有者の一覧が前提で控えたものと同じ顔ぶれに戻ったことを確かめます（一時的な所有者は、そのあいだに別の所有者を足せるため）
4. 段 D の全てのロールの表を出し、自分のアカウントに `roles/editor` が残っていないことを確かめます（端末が落ちるなどで残っていたら、2 の `I=`・`ME=` を定義し直してから `remove-iam-policy-binding` を流します）
5. `I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` を定義し直してから（DNS と証明書を待つあいだに別のシェルになることがあるため）、`gcloud beta run domain-mappings describe --domain=vg.example.com --region=asia-northeast1 --project=vg-example-123456 $I --format='yaml(status.resourceRecords,status.conditions)'` の `resourceRecords` のレコードを DNS に足し、`conditions` が全て `True` になる（証明書の発行。通常 15 分、最大 24 時間）のを待ちます

確かめる（取り込む前に）:

```sh
I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
T0=$(date -u +%Y-%m-%dT%H:%M:%SZ)
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' https://vg.example.com/
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' -X POST https://vg.example.com/
```

**Mattermost でログインする環境では**、代わりに次を確かめます。`curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' -H 'Accept: text/html' https://vg.example.com/` が、今の正規の URL への `302` になり、上の POST が `403` になること。ブラウザで一覧と承認を確かめるのは、`web_domain` を反映した後にします（前は今の正規の URL へ送られるため）。違う応答なら、取り込まずに組織管理者に知らせ、下の「外す」の 3・4・5 でマッピングを消します。合えば「取り込む」に進みます。次の段落は IAP の環境のものです。

GET は、`302` で `https://accounts.google.com/` へ送られることを確かめます（IAP がこのドメインの要求を止めてログインに送っています）。POST は、`2xx` でないことを確かめたうえで、2 分ほど待ってから（ログの書き込みには遅れがあり、直後に読むと届いた要求を見逃すため）、vg-web のログに `T0` 以降の `iap_rejected` が出ていないことを見ます（`gcloud logging read "resource.labels.service_name=\"vg-web\" AND jsonPayload.event=\"iap_rejected\" AND timestamp>=\"$T0\"" --project=vg-example-123456 $I`）。何も出ないのが読めていないためでないことは、下のブラウザの確認で一度開いた後に、同じコマンドから `jsonPayload.event` の条件を外して、`T0` 以降の vg-web の行（ブラウザで開いた要求）が出ることで確かめます。vg-web 自身も JWT の無い要求に `401` を返す（そのとき `iap_rejected` を出す）ので、応答のコードだけでは、IAP が止めたのか vg-web まで届いたのかを見分けられないためです。GET が `302` で `accounts.google.com` へ送られない、`2xx` が返る、`iap_rejected` が出る、本文が「IAP の公開鍵を取得できません」の `503` が返る（vg-web が返すもので、`iap_rejected` を出しません）、のどれかなら、IAP を通らずに vg-web に届いているか確かめられていないので、取り込まずに組織管理者に知らせ、下の「外す」の 3・4・5 でマッピングを消します（取り込んでいないので、1・2 は要りません）。続けて、ブラウザでこの URL を開いて一覧が出ることと、承認などの操作が通ることを確かめます（状態を変える POST は `Origin` を `https://<Host>` と比べるので、独自ドメインでも通ります）。あわせて、`users_group` にも `ops_group` にもいない組織のアカウントで開き、IAP の 403 になることを確かめます。認証だけでなく、IAP のアクセスの付与もこのドメインで効いていることを見るためです。そういうアカウントが手元に無ければ、組織管理者に頼みます。403 にならず画面が開いたら、組織の誰でも開ける入口になっているので、取り込まずに組織管理者に知らせ、下の「外す」の 3・4・5 でマッピングを消します。ここまで済んでから取り込みます。通知のリンクを、開けると確かめたドメインに切り替えるためです。

取り込む（2 名とも）:

1. Mattermost でログインする環境では、先に Mattermost のアプリのコールバック URL に `https://vg.example.com/auth/callback` を足します。続けて、2 名とも、手元の `infra/terraform.tfvars` に `web_domain = "vg.example.com"` を書きます。片方だけだと、もう 1 人のデプロイの plan にマッピングの削除が出ます（3 の後は `deletion_policy` で止まり、apply が失敗します。2 と 3 のあいだは止まらないので、取り込む人は、もう 1 人が書き終えたことを確かめ、3 が終わるまでデプロイしないよう頼みます）
2. 1 章「手で terraform を流すとき」で、マッピングを state に取り込みます。ほかのデプロイ担当のデプロイと重ねません。`capture_digest`・`web_digest` は取り込みでは使わないので、0 を並べた値を渡します

   ```sh
   Z=sha256:0000000000000000000000000000000000000000000000000000000000000000
   vg_tf import -var capture_digest=$Z -var web_digest=$Z 'google_cloud_run_domain_mapping.web[0]' \
     locations/asia-northeast1/namespaces/vg-example-123456/domainmappings/vg.example.com
   ```

3. `scripts/deploy.sh --infra-only` を流します。plan に出てよいのは、マッピングの `deletion_policy` の変更と、`vg-ops` の `VG_WEB_URL` の変更（`https://vg.example.com`）だけです（Mattermost でログインする環境では、`vg-web` の `VG_LOGIN_ORIGIN` の変更も出ます）

plan にマッピングの置き換え（`-/+`）・削除・作成が出たら: マッピングの属性の差は、`deletion_policy` のほかは全て置き換えになります。作成は、ほかのプロジェクトで同じドメインのマッピングが作られ、こちらが消えたときに出ます。どれも `yes` を押さずに止め、次の順で Terraform の管理から外します（マッピングそのものは消えません）。作成が出たときは、ほかのプロジェクトがこのドメインを受けているので、1 の前に DNS のレコードを消し、組織管理者に知らせて、`SECURITY.md` の「メンテナーの扱い」の 1（Security Advisory の下書き）で扱います。過去の通知のリンクとブックマークが、そのプロジェクトのサービスに届き続けるためです。

1. 1 章「手で terraform を流すとき」で `vg_tf state rm 'google_cloud_run_domain_mapping.web[0]'`
2. Mattermost でログインする環境では、先に Mattermost のアプリのコールバック URL に、`run.app` の正規の URL の `/auth/callback` を足します。作成が出たときは、独自ドメインの方をここで消します（反映が終わるまで、新しいログインはできません）。続けて、2 名の tfvars から `web_domain` を消し、`scripts/deploy.sh --infra-only` で `VG_WEB_URL` を `run.app` に戻します。Mattermost でログインする環境で、作成のほかのときは、入れることを確かめてから、独自ドメインのコールバック URL を消します
3. 差の出た属性か、作成が出た経緯（Cloud Run のマッピングの一覧とドメインの所有者の一覧）を調べ、issue にします。攻撃が疑われるときは、公開の issue にせず `SECURITY.md` の「メンテナーの扱い」に従います

外す:

1. 1 章「手で terraform を流すとき」で `vg_tf state rm 'google_cloud_run_domain_mapping.web[0]'`（Terraform は `deletion_policy` でマッピングを消しません）。もう 1 人のデプロイ担当に、2 が終わるまでデプロイしないよう頼みます（そのあいだのデプロイは、plan にマッピングの作成を出します）
2. Mattermost でログインする環境では、先に Mattermost のアプリのコールバック URL に、`run.app` の正規の URL の `/auth/callback` を足します。続けて、2 名の tfvars から `web_domain` を消し、`scripts/deploy.sh --infra-only` を流します（`VG_WEB_URL` が `run.app` に戻ります。DNS を消す前に戻すのは、そのあいだ通知のリンクが開けないドメインを指さないようにするためです）
3. DNS のレコードを消します。マッピングより先に消すのは、マッピングを消してから DNS を消すと、そのあいだ、ほかの人が同じドメインのマッピングを作って受けられる宙に浮いたレコードが残るためです
4. 作るときの 1〜3 と同じく（2 の `I=`・`ME=` を定義し直します）、一時的な所有者と `roles/editor` を付けてから `gcloud beta run domain-mappings delete --domain=vg.example.com --region=asia-northeast1 --project=vg-example-123456` を流し、両方を外します
5. 段 D の全てのロールの表で、`roles/editor` が残っていないことを確かめます

証明書が切れて独自ドメインで開けなくなったら、`describe` の `conditions` の理由を見ます（ドメインの所有者から一時的な所有者を外した後も、証明書は発行・更新される前提です。作るときの 5 で Ready にならないか、後から切れたら、作るときの 1 と 3 と同じく一時的な所有者を足して外し、そのあいだに `describe` を見直して、issue にします）。

### 撮影ジョブの出口の IP を固定する

撮影ジョブは、ふだん Cloud Run の共用の出口の IP から外へ出ます。この IP からの接続を落とすサイトや、送信元 IP の許可が要るサイトは、撮影ジョブの通信を Cloud NAT の固定の IP から出します（spec 7 章）。対象は `infra/terraform.tfvars` の `static_egress_slots` に書いた枠（`s01` など）の撮影ジョブだけで、枠ごとに書いた origin だけを撮ります。サイトがどの枠と URL を使うかは、今の世代で見ます。

```sh
I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
A=$(gcloud storage cat gs://vg-example-123456-config/sites/active $I)
[[ $A =~ ^[A-Za-z0-9_-]+$ ]] || { A=; echo "世代の名前の形ではありません。進めずに確かめてください"; }
[[ -n $A ]] && gcloud storage cat "gs://vg-example-123456-config/sites/$A.json" $I | jq -a '.sites[] | "\(.id) \(.slot) \(.state) \([.environments[].baseUrl] | join(" "))"' | tr -d '"'
```

`static_egress_slots = ["s01"]` のように枠の名前だけの一覧で書いてあれば、この版をデプロイする前に、2 名とも `{ "s01" = ["<本番の origin>", "<STG の origin>"] }` の形に書き替えます。書き替えないと、`terraform plan` が型の誤りで止まります（イメージの push は済んだ後で、動いているものは変わりません）。

前提:

- 費用は 1 サイトで月 $6〜9 の見込みです（spec 8 章）。固定の IP の月 $3.65 は、撮影をしなくてもかかります。サイトを増やすときは、`budget` を見直します
- Direct VPC egress は Cloud Run Jobs の gen2 で使えます。サブネットは `/26` 以上が要り、`10.0.0.0/26` を専用の VPC に作ります。`vg-tf-admin` は `owner` を持ち、Cloud Run のサービスエージェントは既定の `roles/run.serviceAgent` で足りるので、付ける権限はありません（https://docs.cloud.google.com/run/docs/configuring/vpc-direct-vpc ）
- 使うのは、つながらないか、IP の許可が要ると確かめたサイトだけにします。同じ IP から出るサイトは、互いに相手の許可を通れるためです
- `run.app` など Google の上で受けるサイトへの通信は、固定の IP にならないことがあります（NAT は Google の API のアドレスへの通信を変換しないため）
- この VPC（`vg-egress`）に、ほかのリソース、受信を許すファイアウォールの規則、ピアリングや VPN を足しません。撮影ジョブから届く内部の宛先になるためです（spec 5.3）

有効にする（デプロイ担当）:

1. この機能を含む版を、通常のデプロイで一度出しておきます。`--infra-only` は動いている版のイメージのまま流すので、古い版だと、起動の直後の接続の遅れを待たずに撮影が失敗します
2. Compute Engine の API を先に有効にします。有効にすると、既定の SA に `roles/editor` が付くことがあり、先に済ませておけば 4 の plan で外せます

   ```sh
   I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   gcloud services enable compute.googleapis.com --project=vg-example-123456 $I
   gcloud compute networks list --project=vg-example-123456 $I
   gcloud compute firewall-rules list --filter='network:default' --project=vg-example-123456 $I
   gcloud compute instances list --project=vg-example-123456 $I
   ```

   `default` のネットワークができていて、使うものが無ければ（最後のコマンドが何も出さない）、消します。SSH と RDP をどこからでも受ける規則が付いていて、後で VM を置いたときに外から届くためです。規則が残っているとネットワークを消せないので、規則を先に消します。組織ポリシーで作られていなければ、この作業は要りません

   ```sh
   gcloud compute firewall-rules delete <上の一覧の名前> --project=vg-example-123456 $I   # 名前ごとに
   gcloud compute networks delete default --project=vg-example-123456 $I
   ```

3. 2 名とも、手元の `infra/terraform.tfvars` に `static_egress_slots = { "<枠>" = ["<本番の origin>", "<STG の origin>"] }` を書きます。origin は、撮ってよいと自分で確かめたサイトのものを、`https://` からドメインまで（末尾の `/` なし）で書きます。もう 1 人の値が空のままだと、そのデプロイの plan が `Instance cannot be destroyed` で止まります（IP を守るため）。空でなくても中身が違うと、plan は止まらず、そのデプロイで対象の枠や origin が変わります。枠や origin を足す・外すときも、2 名の値をそろえてから流します
4. `scripts/deploy.sh --infra-only` を流します。plan に出てよいのは、`vg-egress` の作成（VPC・サブネット・IP・Router・NAT）、`google_project_service.compute` の作成、対象の `vg-cap-<枠>` の変更（`vpc_access`・`VG_STATIC_EGRESS`・`VG_STATIC_EGRESS_ORIGINS`）、`compute_default_editor` の作成（既定の SA の `roles/editor` を外す）、output の追加です
5. 2 章の段 D の全てのロールの表で、既定の SA に `roles/editor` が無いことを確かめます。付与が遅れて後から付くことがあるので、残っていれば `scripts/deploy.sh --infra-only` をもう一度流します。Google が管理する `<プロジェクト番号>@cloudservices.gserviceaccount.com` の `roles/editor` と、`service-<プロジェクト番号>@compute-system.iam.gserviceaccount.com` の `roles/compute.serviceAgent` は、出てかまいません。2 の `gcloud compute networks list` ももう一度流し、`vg-egress` だけであることを確かめます
6. 1 章「手で terraform を流すとき」の準備をして、IP を読みます

   ```sh
   vg_tf output -raw static_egress_ip
   ```

7. 許可が要るサイトなら、下のとおり IP を伝えて許可してもらいます。その後、運用チームがそのサイトを 1 回撮り（4 章「枠に移す」の「動いている環境を移す」の 6 と同じコマンド。キーは `ops-egress-<サイト id>-1` など新しいものにします）、サイトマップの取得とページの撮影が済むことを確かめます
8. 最初に有効にしたときは、この枠の撮影ジョブでも、ブラウザからメタデータサーバーのトークンを読めないことを確かめます（計画 P5 の完了条件と同じ確かめ方。spec 5.3）

撮るサイトの側への伝え方:

- 伝えるのは、6 の IP（1 つ）、User-Agent に `visual-guardian` が入ること、撮る時刻（毎日 3:00 ごろと、手で撮るとき）です。IP は公開の場（公開のリポジトリの issue・PR など）に書きません
- 許可は、その IP から出る全ての撮影に効きます。1 サイトだけでも、本番のページに載った第三者の JS から、同じ IP を許可した STG に要求が届きます。IP の許可だけで非公開の環境を守らず、Basic 認証かログインを必ず併用してもらいます
- 使わなくなったときは、こちらから知らせるので、許可を消して返答をもらえるよう頼んでおきます

サイトの URL が変わったとき（アラート `site_needs_deployer` の `reason: egress`、撮影ジョブのログの `capture_refused` の `reason: egress_origin_mismatch`）:

1. 変えた人に、そのサイトの新しい URL で正しいかを確かめます
2. 許可が要るサイトなら、新しい宛先でも許可してもらいます
3. 2 名の tfvars の `static_egress_slots` の origin を書き替え、`scripts/deploy.sh --infra-only` を流します。流し終わるまで、その URL は撮れません

つながらないとき:

- 対象のサイトの撮影ジョブのログに `egress_wait_timeout` が出ていれば、起動から 2 分待っても外へつながっていません。`target` が `gcs` なら、サブネットの限定公開の Google アクセスを、`site` なら、NAT か、サイトの側の拒否を疑います
- NAT のポート不足などで落ちた通信は、NAT のエラーのログに出ます。ポートは動的に割り当て（1,024〜65,536）、TIME_WAIT は 30 秒にしてあります。それでも出るなら、撮影の並列数を疑います

  ```sh
  gcloud logging read 'resource.type="nat_gateway"' --project=vg-example-123456 --freshness=1d --limit=20 $I
  ```

一部のサイトを外すとき:

1. サイトの側に許可を消してもらい、消したと返答をもらいます。残ったサイトのページの JS に、許可が効き続けるためです
2. 2 名の tfvars の `static_egress_slots` から枠の名前を消し、`scripts/deploy.sh --infra-only` を流します

最後の 1 サイトを外すとき（固定の IP をやめる）:

1. 上の 1 と同じく、許可を消したと返答をもらいます。確かめられるまでは進みません。解放した IP はほかの人に割り当てられ、許可が残っていると、その人が許可された送信元になるためです
2. もう 1 人のデプロイ担当に、6 が終わるまでデプロイしないよう頼みます
3. 2 名の tfvars から `static_egress_slots` を消します
4. 1 章「手で terraform を流すとき」で、IP を Terraform の管理から外します（IP そのものは残ります）

   ```sh
   vg_tf state rm 'google_compute_address.egress[0]'
   ```

5. `scripts/deploy.sh --infra-only` を流します。plan に出てよいのは、撮影ジョブの `vpc_access`・`VG_STATIC_EGRESS`・`VG_STATIC_EGRESS_ORIGINS` の削除と、`vg-egress` の削除、`google_project_service.compute` の削除（API は有効のまま残ります）、output の削除です。撮影ジョブが先に VPC から離れ、その後に削除が走ります。サブネットの削除は、Cloud Run がアドレスを離すまで失敗するので、失敗したら 1〜2 時間後に流し直します
6. IP を解放します。使っていない固定の IP は $0.01/時と、使用中の 2 倍かかるので、NAT が消えたらすぐ行います

   ```sh
   I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   gcloud compute addresses delete vg-egress --region=asia-northeast1 --project=vg-example-123456 $I
   ```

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
6. 2 章の段 C の後の未知の `kind` の試験を 1 回流し、アラートのメールが全ての宛先に届くことを確かめます（何も届かない平常時と、メールの経路が壊れた状態を見分けられないため）

## 5. 閾値を比べ直す（`vg rediff`）

試験運用で閾値（`pixelThreshold`・`shiftTolerancePx`・`dilatePx`・`minRegionPx`）を決めるときに、運用チームが手元で使います。保存済みの画像を撮り直さずに別の閾値で比べ直し、判定が変わるページを端末に出します。Firestore にも GCS にも書き込みません。設計は計画 9 章にあります。

### 準備（端末ごとに 1 回）

1 章のコマンドのうち `node`・`pnpm`・`gcloud` を用意し、リポジトリを手元に取ります。

1. リポジトリのルートで `pnpm install --frozen-lockfile`
2. `gcloud auth application-default login`（rediff が使う認証）と `gcloud auth login`（画像を手元に取る `gcloud storage cp` が使う認証）

rediff は、ADC や手元のシェルの環境変数 `GOOGLE_CLOUD_QUOTA_PROJECT` に入っているクォータプロジェクトではなく、`--project` のプロジェクトをクォータプロジェクトにして読みます（ADC のファイルもシェルの環境変数も書き換えません）。そのため、運用チームのグループに Service Usage Consumer（`roles/serviceusage.serviceUsageConsumer`）が要ります。データの読み取りに使うのは、運用チームのグループの `roles/datastore.viewer` と `roles/storage.objectViewer` です。

### 使い方

```sh
pnpm vg rediff --project vg-example-123456 --run <runId> --site <siteId> --min-region-px 600 --shift-tolerance 2
```

- 閾値のオプションとサイト設定の `threshold` の名前は、`--pixel-threshold` が `pixelThreshold`、`--shift-tolerance` が `shiftTolerancePx`、`--dilate` が `dilatePx`、`--min-region-px` が `minRegionPx` に当たります。
- `<runId>` は、結果画面の URL の `/runs/<runId>` です。結果画面の「状態」が「集計済み」の run を使います。撮影中の run や失敗した run は、結果が一部しか無いので件数が欠けます（rediff の出力の 1 行目の括弧の 3 つ目に、run の状態が `finalized`・`notified` などで出ます）。
- `--site` を省くと、run の全サイトを比べ直します。1 ページずつ画像を読んで比べるので、`keepAllImages` のサイトを全部比べ直すと時間がかかります。調整するサイトに絞ってください。1 ページにつき画像を 2 枚、GCS から手元に読みます。比べ直すたびに読み直すので、繰り返すほど GCS からの下りの転送量（課金の対象）が増えます。サイトごとに始めるときと、100 件比べ直すごとに標準エラーに進み具合を出し、結果は最後にまとめて標準出力に出します。何も書き込まないので、途中で止めてやり直してかまいません。
- 付けなかった閾値は、その run を取り込んだときの設定の値を使います。今の設定は読みません。閾値を何も付けなければ、取り込みと同じ判定になります（判定が変わるページは 0 件）。ただし比較は手元の checkout のコードで行うので、これが成り立つのは、その run を取り込んだイメージと同じ commit で実行したときです。出力の 1 行目に、その run を取り込んだイメージのダイジェスト（`取り込んだイメージ sha256:…`）を出します。イメージと commit の対応は記録していないので、閾値を変えて試す前に、閾値を付けずに 1 回実行し、判定が変わるページが 0 件であることを確かめます。0 件でなければ、手元の比較のコード（差分の計算、その依存の版、閾値の既定値）が取り込みのときと違います。`git log -- packages/shared/src/diff.ts packages/shared/src/config.ts pnpm-lock.yaml` で変わった commit を確かめ、run の日付より前の最後の main の commit に合わせてから試します。
- 閾値の範囲はサイト設定のスキーマと同じです。外れていれば、画像を読む前に終了コード 2 で止まります。
- `--shift-tolerance` は、差のある画素ごとに周りの (2N+1)² 画素を調べるので、大きくするほど時間が急に延びます。1 ずつ上げて試してください。

### 出力の読み方

```
run daily-20261201-1（daily・prod・notified）  取り込んだイメージ sha256:<ダイジェスト>
サイト s1: pixelThreshold=0.1 shiftTolerancePx=2（設定 1） dilatePx=8 minRegionPx=600（設定 400）
  changed → unchanged  https://s1.example.com/a  anon desktop  /runs/daily-20261201-1/results/s1_prod_anon_desktop_<pageKey>
  unchanged → changed  https://s1.example.com/b  anon mobile  /runs/daily-20261201-1/results/s1_prod_anon_mobile_<pageKey>
      領域 3 件: 120x40+0+880, 30x20+200+1500, 25x25+10+10
      比較元 gs://vg-example-123456-baselines/s1/prod/anon/mobile/<pageKey>/v1.png
      今回   gs://vg-example-123456-artifacts/public/runs/daily-20261201-1/<実行 ID>/s1/prod/anon/mobile/<pageKey>/shot.png
  比べ直した 120 件: changed → unchanged 5 件、unchanged → changed 1 件、変わらない 114 件
  比べ直せなかった 80 件: 撮影画像を残していない unchanged 78 件、artifacts の画像が無い 2 件
```

- 上書きした閾値には、`（設定 …）` で取り込んだときの値を添えます。
- `changed → unchanged` は、その閾値なら変化として出なくなるページです。誤報だったものが消え、本物の変化が消えていないかを確かめます。画像の幅か高さが比較元と違うページは、閾値によらず changed のままです（はみ出した部分を変化として出すため）。高さが変わる誤報は、閾値ではなく `ignore` の `mode: remove` で直します。
- `unchanged → changed` は、その閾値なら変化として出るページです。`領域 N 件` の N は領域の総数で、そのうち大きい順に 3 つまでを `幅x高さ+x+y`（画像の左上が原点）で出します。
- 行末のパスを結果画面のオリジン（`https://<画面のホスト>`）の後ろに付けると、そのページの結果を開けます。判定が変わったページだけを 1 行ずつ出し、変わらないページは件数だけを出します。
- `unchanged → changed` のページは、取り込みでは「異常なし」だったので、結果画面には今回の画像しか出ません。`比較元` と `今回` の画像を `gcloud storage cp <gs:// の場所> <ページごとのフォルダ>/` で手元に取り（ファイル名が `shot.png`・`v1.png` などで重なるので、ページごとにフォルダを分けます）、領域の座標の場所を見比べて、本物の変化か誤報かを確かめます。
- 比べ直したのは、取り込みで比べた「変化あり」と「異常なし」だけです。「新しいページ」「見つからなくなったページ」「確認できなかった」「撮影済み」は対象外です。

画面と集計が数えないシャード（取り込みに失敗したもの、撮影が `busy` や `sitemap_failed` などで終わったもの）のサイトは、残っている結果を比べ直さず、`画面と集計が数えないシャード（status=… ingest=…）なので、比べ直していません` と出します。シャードの記録が無いか読めないときは、括弧の中が `記録が無いか読めない` になります。

比べ直せなかったページは、止めずに理由ごとに数えます。

| 理由 | 意味 |
|---|---|
| 撮影画像を残していない unchanged | `keepAllImages` でないサイトの「異常なし」。画像を残していないので比べ直せない |
| 「前」と比べた unchanged | リリース前チェック・更新前後チェックの「後」の「異常なし」。比べ直しの対象外 |
| artifacts の画像が無い | 保存期間（public 90 日、confidential 30 日）を過ぎた |
| 基準画像の古い版が無い | 取り込みの後に承認で基準画像が替わり、古い版が消えた（次の版ができてから 30 日） |
| 上限を超えるかデコードできない画像 | 画像の大きさの上限を超えるか、壊れている |
| 結果の文書の形が崩れている | 結果の文書に必要な欄が無いか、文書 ID を分けられないか、画像の場所の形が違う |

### 終了コード

| 終了コード | 意味 |
|---|---|
| 0 | 比べ直し終えた（判定が変わったかどうかによらない） |
| 1 | 止まった（run が無い、run の文書を読めない、`--site` が run に無い、run の設定の閾値を読めない、Firestore の読み取りの失敗、GCS の読み取りの失敗（画像が無い 404 を除く））。`止まりました:` の後に理由を出す |
| 2 | 使い方の誤り（引数の誤り、範囲外の閾値） |

GCS の読み取りが権限で失敗したとき（403）は、保存期間切れと区別するため、数えずに 1 で止まります。Firestore か GCS の権限の拒否（`PERMISSION_DENIED`・403）や、あるはずの run で `run … がありません` が出たときは、`--project` の値、ADC のアカウント（`gcloud auth application-default login` で選んだもの）、運用チームのグループの権限（準備の段落）を確かめます。

## 6. サイトと試験運用

### 運用する組織の複製

このリポジトリは public なので、実際のサイト設定（顧客の名前と URL）、`config/mattermost-users.yaml`（社員のメール）、試験運用の記録を置きません。運用する組織は、このリポジトリの private な複製を作り、そこで設定を追跡してデプロイします（spec 4.1）。fork にしないのは、public なリポジトリの fork は private にできないためです（https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/about-forks ）。

#### 作る

GitHub で空の private リポジトリを作ってから、次のコマンドで写します（https://docs.github.com/en/repositories/creating-and-managing-repositories/duplicating-a-repository ）。

```sh
git clone --bare <このリポジトリの URL> vg-upstream.git
git -C vg-upstream.git push --mirror <複製の URL>
rm -rf vg-upstream.git
```

続けて、下の「自分の clone を作る」で作業用の clone を作ります。

`push --mirror` はリポジトリの設定を写さないので、複製で次を設定します。

- 読み書きできるのは運用チームとデプロイ担当だけにする（メンバーが替わったら見直す。4 章「通知の先を替える」）。業務システムを追加するときは、そのシステムの開発者に Read だけを付ける（計画 6 章の手順 1 の一覧と STG の通信確認の承認を、複製の PR のコメントで受けるため）。導入が終わったら外す
- Pull Request のマージは「merge commit」だけを許し、squash と rebase を無効にする（下の取り込みのため）
- PR のサイト設定を確かめる CI を用意する。Actions を使えるなら、Actions を有効にし、最初の CI（`.github/workflows/ci.yml`）が通ることを確かめます。サイト設定のスキーマは CI の `pnpm check:config` で確かめます。Actions を使えない（組織のプランや支払いの設定で private のリポジトリのワークフローが動かない）なら、下の「Cloud Build の CI」で作ります
- 組織のプランで使えるなら、main の保護（PR と CI の通過を必須にする）。使えないプランでは、レビュー済みの main だけをデプロイする運用で守ります（spec 4.1）

#### 自分の clone を作る

デプロイ担当と、複製で作業する運用チームのメンバーは、端末ごとに次の手順で clone を作ります（端末を作り直したとき、担当が替わったときも同じです）。remote の設定は clone に写らないので、複製を作った人の設定は、ほかの人の clone には入っていません。

```sh
git clone <複製の URL> vg && cd vg
git remote add upstream <このリポジトリの URL>
git remote set-url --push upstream no_push
git remote -v   # upstream の (push) が no_push であること
```

gh を使う端末では、あわせて `gh repo set-default <複製のオーナー>/<複製の名前>` を実行し、`gh repo set-default --view` で複製が出ることを確かめます（後から gh を入れたときも、その clone で実行します）。gh は remote の upstream を PR の宛先の候補の先頭に置き、upstream に書けない人には fork を作るよう勧めることがあり、fork は public になるためです。

`no_push` は、この clone から upstream（public）へ push できなくします。複製のブランチにはサイト設定が入っているので、誤って push すると公開の履歴に残り、取り消せないためです。

複製で追跡するファイルは、`git add -f` で足します（`.gitignore` は書き換えません。upstream を取り込むたびに競合しないためです）。

- `config/mattermost-users.yaml`、最初の世代を作るための `config/sites/<サイト id>.yaml`、`config/trial-log.md`（試験運用の記録。下の「試験運用の記録」）
- 複製だけに置くファイルは、全て `config/` の下に置きます（下の持ち出しの確認が `config/` を見るため）

`scripts/deploy.sh` は、`config/` に追跡していない YAML があれば止まります（`-f` の付け忘れや古い clone に残った設定が、レビューを経ずにデプロイされないため）。

#### Cloud Build の CI

複製の PR ごとに、Cloud Build が `config/mattermost-users.yaml` があることを確かめて `pnpm vg config check`（対応表と、あればサイトの YAML の検証）を流し、結果を GitHub の PR の Checks に出します（`infra/ci.tf`）。型検査と単体テストは流しません（複製が変えるのは `config/` だけで、コードは upstream の CI を通っているため）。ビルドは `vg-ci-build` で動き、届くのは CI のログのバケットだけです（spec 7 章）。費用は無料枠（既定のプールの e2-standard-2 で、ビルドの時間が月 2,500 分。請求先アカウントの全体で分け合う）に収まる量です（https://cloud.google.com/build/pricing ）。

デプロイ担当が、次の順で作ります。2 の承認は、複製の組織が持つ共有の owner のアカウントで行います。承認したアカウントの token が Secret Manager に入って接続が使い続けるので、個人のアカウントだと、その人が外れたときに作り直しになるためです。token が届くのは、アカウントが届くリポジトリのうち App を入れたものに、App が持つ権限（中身の読み取りと Checks・commit status の書き込み。組織の設定の GitHub Apps の Google Cloud Build で確かめます）の範囲です（https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user ）。組織の App が全てのリポジトリに入っていると、owner のアカウントの token は組織の全てのリポジトリの中身を読めます。この token は `vg-tf-admin` を借りるデプロイ担当が読めるので、デプロイ担当がもともと組織の全てのリポジトリを読める立場であることが前提です。そうでなければ、複製だけに入れる CI 専用のアカウントで承認します。

1. Cloud Build API を有効にし、GitHub との接続を作ります。接続を作るとき、Cloud Build のサービスエージェントが承認の token のシークレットを作り、その IAM を設定するので、プロジェクトの `roles/secretmanager.admin` を一時的に付けます（名前で絞る条件付きの付与では、作成の前の権限の確認で通りません）。3 で外します。

   ```sh
   I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   N=$(gcloud projects describe vg-example-123456 $I --format='value(projectNumber)')
   A=serviceAccount:service-$N@gcp-sa-cloudbuild.iam.gserviceaccount.com
   gcloud services enable cloudbuild.googleapis.com --project=vg-example-123456 $I
   gcloud projects add-iam-policy-binding vg-example-123456 --member=$A --role=roles/secretmanager.admin --condition=None $I
   gcloud builds connections create github vg-github --region=asia-northeast1 --project=vg-example-123456 $I
   ```

2. 出力の URL を開き、Cloud Build の GitHub App を承認して、複製の組織に入れます。組織に App がまだ入っていなければ、入れる先は「Only select repositories」で複製だけにします（token が届くリポジトリを複製に限るため）。すでに全てのリポジトリに入っていれば、そのままにします（組織のほかの Cloud Build の連携が使っているため。上の前提で受け入れます）。承認とインストールには複製の admin の権限が要り、owner のアカウントはそれを持っています（https://docs.cloud.google.com/build/docs/automating-builds/github/connect-repo-github ）。
3. 接続ができたことを確かめます。`COMPLETE` が出れば済みです。1 と別の端末やシェルで進めるときは、1 の `I=`・`N=`・`A=` の 3 行を流し直してから実行します。

   ```sh
   gcloud builds connections describe vg-github --region=asia-northeast1 --project=vg-example-123456 $I --format='value(installationState.stage)'
   ```

   `COMPLETE` でなければ、`--format='value(installationState.message,installationState.actionUri)'` で残りの操作とその URL を出し、済ませてから確かめ直します。`COMPLETE` になったら、1 で付けた権限を外します。`COMPLETE` にならずに作るのをやめるときも、外します。サービスエージェントには token のシークレットだけの `secretAccessor` が残り、ビルドはそれで動きます。

   ```sh
   gcloud projects remove-iam-policy-binding vg-example-123456 --member=$A --role=roles/secretmanager.admin --condition=None $I
   ```

4. 2 名とも、手元の `infra/terraform.tfvars` に次を書きます（片方だけだと、もう 1 人のデプロイで CI が消えます）。

   ```hcl
   ci = { connection = "vg-github", remote_uri = "https://github.com/<複製のオーナー>/<複製の名前>.git" }
   ```

5. `scripts/deploy.sh --infra-only` で作ります。plan に、旧来の Cloud Build の SA（`<プロジェクト番号>@cloudbuild.gserviceaccount.com`）の `roles/cloudbuild.builds.builder` を外す `google_project_iam_member_remove` が出ます。API を有効にしたときに付くロールで、プロジェクト全体のログとオブジェクトに書けるため外します。
6. 複製に PR を出し、Checks に `vg-ci` が出て通ることを確かめます。

複製に書けない人（Read だけの業務システムの開発者など）が出した PR は、複製に書けるメンバーが PR に `/gcbrun` とコメントするまで流れません（PR のコードがビルドの中で動くため）。`config/` の外を変える PR にはコメントしません。コメントの直前に、読んだ差分が PR の最新のコミットのものであることを確かめます。

Checks に出るのは結果だけです。ログは、Checks の詳細に出るビルドの ID で `gcloud storage cat gs://vg-example-123456-ci-logs/log-<ビルドの ID>.txt` で読みます（30 日で消えます。運用チームはプロジェクトの `storage.objectViewer` で読めます）。PR のコードはこのバケットを書き換えられるので、ログは失敗の理由を読むためだけに使い、調査の証拠にはしません。

やめるときは、1 の `I=`・`N=`・`A=` の 3 行を流してから、次の順で進めます。2 名とも tfvars の `ci` を消して `scripts/deploy.sh --infra-only` を流した後、`gcloud builds connections delete vg-github --region=asia-northeast1 --project=vg-example-123456 $I` で接続を消します。続けて、接続を作ったときに Secret Manager にできた token のシークレット（接続と同じリージョンのシークレットで、名前に接続の名前を含みます。リージョンのシークレットはリージョンのエンドポイントでしか扱えないので、`export CLOUDSDK_API_ENDPOINT_OVERRIDES_SECRETMANAGER=https://secretmanager.asia-northeast1.rep.googleapis.com/` を先に流してから、`gcloud secrets list --location=asia-northeast1 --project=vg-example-123456 $I` で出し、`gcloud secrets delete <名前> --location=asia-northeast1 --project=vg-example-123456 $I` で消します）を消し、2 で App を複製だけに入れたなら、複製の組織の設定から App を外します。全てのリポジトリに入っていたなら、外しません（組織のほかの Cloud Build の連携が使っているため）。

共有のアカウントの承認なので、デプロイ担当が替わっても作り直しは要りません。ただし、外れた人は在任中に token を読めました。4 章「監査ログを見る」のシークレットの読み取りの記録で、token のシークレットを Cloud Build のサービスエージェント以外の主体（`vg-tf-admin` など）が読んでいて、それが外れた人のものでないと借用の記録の時刻から言えなければ、token を替えます。在任の始まりが記録の保持期間（400 日）より前なら、記録にかかわらず替えます。替えるときは、共有のアカウントの GitHub の設定（Applications の Authorized GitHub Apps）で Google Cloud Build の承認を取り消します。取り消すと、そのアカウントで承認したほかの Cloud Build の接続も token を失うので、それらも承認し直します。続けて 1 の `add-iam-policy-binding` を流し（新しい token をシークレットに書くため）、3 のコマンドで残りの操作とその URL を出して承認し直し、`COMPLETE` になったら 3 の `remove-iam-policy-binding` で外します。出なければ、上のやめる手順で消してから、1〜6 で作り直します。

#### upstream を取り込む

1. 取り込む前に、取り込む範囲を見ます。
   - 新しい必須の変数と「〜を動いている環境に入れる」の節が無いか。あれば、その準備（tfvars、組織管理者への依頼）を先に済ませます。マージした後は、誰がどのモードでデプロイしても導入になるためです
   - CI と依存（`.github/`、全ての `package.json`、`pnpm-workspace.yaml`、`pnpm-lock.yaml`、`.npmrc`、`.pnpmfile.cjs`・`.pnpmfile.mjs`。pnpm が install のときに読む・実行するもの）に知らない変更が無いか。知らない変更があれば、取り込まずに upstream で確かめます
   - 取り込みの差分の全体（テスト、`scripts/`、`packages/`、`infra/`、Dockerfile を含む）。push の前に読みます。取り込みのブランチを push すると、複製の CI がサイト設定と対応表の入った作業ツリーで upstream のテストとコードを動かし、マージの後はデプロイ担当がそのコードで `vg-tf-admin` を借りてデプロイするためです（spec 7 章「信頼境界」）
   - 戻した取り込みがあるときは、upstream でその変更が直っているか（手順 4）

   ```sh
   git fetch origin && git fetch upstream
   git diff origin/main...upstream/main -- infra/variables.tf docs/runbook.md
   git diff --stat origin/main...upstream/main   # 差分の全体の一覧。中身は git diff origin/main...upstream/main で読む
   git diff --name-only origin/main...upstream/main | grep -E '^(\.github/|pnpm-|\.npmrc$|\.pnpmfile\.(cjs|mjs)$)|(^|/)package\.json$'   # 出たファイルは git diff で中身を読む
   ```

2. 取り込みのブランチを作り、PR を出します。

   ```sh
   git switch -c sync-upstream-<日付> origin/main
   git revert <revert のコミット>   # 戻した取り込みがあり、upstream で直っているときだけ（手順 4）
   git merge upstream/main
   git push -u origin HEAD
   ```

3. PR は merge commit でマージします。squash すると upstream のコミットが複製の祖先にならず、次の取り込みで同じ行が何度も競合するためです。
   - event 名 `notify_post_failed`（前は `mattermost_post_failed`）を含む取り込みでは、マージの後に通常のデプロイ（`scripts/deploy.sh`）を行います。最初の `terraform plan` では、アラートポリシー `log_match["notify_post_failed"]` が `will be updated in-place` になり、次の行に `(moved from …log_match["mattermost_post_failed"])` が付きます。ほかに、全ての Job と vg-web に `VG_NOTIFY_KIND` の追加とイメージの更新が出ます。`log_match` の削除・作成が出たら、`yes` を押さずに止めます（投稿の失敗がどのアラートにも届かない時間ができるため）。アラートのメールのポリシー名は `vg: notify_post_failed` に変わるので、受信側で名前で振り分けていれば直します
4. 取り込んだ変更を revert で戻したときは、upstream で直った後の取り込みのブランチで、`git merge upstream/main` の前にその revert を revert します（単独の PR で先に戻すと、直っていない変更がそのまま main に戻るため）。直る前の取り込みでは revert を残したまま merge します（戻した変更はもう祖先にあるので戻ってきません）。merge を revert したままだと、後の取り込みで同じ変更が戻ってこないためです（https://git-scm.com/docs/git-revert ）。

#### 汎用の修正を upstream に出す

サイト設定に関わらない修正（コード、Terraform、文書）は upstream に出します。複製から upstream へは PR を出せないので、upstream の clone で行います。攻撃の手順か動いている環境の弱点に関わる修正は、複製でのデプロイが済んでから出します（`SECURITY.md` の「メンテナーの扱い」）。

```sh
git clone <このリポジトリの URL> vg-upstream && cd vg-upstream   # remote の origin が upstream
git fetch origin && git switch -c fix-<名前> origin/main
# 複製で直したコミットを使うときは、複製を remote に登録せずに取って cherry-pick する
git fetch <複製の URL> <複製のブランチ> && git cherry-pick FETCH_HEAD   # ブランチの先頭の 1 コミットだけなら FETCH_HEAD、ほかは <コミット>
```

push の前に、次の 3 つを確かめます。どれかに当たれば push しません。

```sh
git log --merges origin/main..HEAD                                          # 空であること（merge を含めない。cherry-pick だけで作る）
git log --full-history --name-only --format= origin/main..HEAD -- config/  # 空であること（途中のコミットも config/ に触れていない）
git log -p origin/main..HEAD                                                # メッセージと差分に、サイト名・顧客名・実サイトの URL・プロジェクト ID・SA やバケットの名前が無いことを目で見る
```

cherry-pick はコミットのメッセージも運ぶので、3 つ目を省きません。2 つ目に `config/sites/example.yaml`（upstream で追跡している書式の見本）だけが出るときは、3 つ目でその差分に実在の値が無いことを確かめれば push してよいです。ブランチ名と、upstream に出す PR のタイトルと本文にも、サイト名・顧客名・実サイトの URL・プロジェクト ID・SA やバケットの名前を書きません（公開されるため）。

### サイトのシークレット（ロールのログインと Basic 認証）

業務システムのログイン情報と、本番以外の Basic 認証の情報は、運用チームが Secret Manager に手で作ります（spec 6 章。Terraform とサイト設定からは作りません）。運用チームは `vgSecretEditor` で作って版を足せますが、値は読めず、作った後の annotation も変えられません。作った後に、デプロイ担当が「使い道を確かめて vg-pin を書く」の手順を行うまで、そのロールは撮れません（本番の Basic 認証には要りません）。

- 名前は `vg-<枠>-<環境>-<用途>`（例 `vg-s03-stg-admin`。英小文字・数字・ハイフン）にします。`<枠>` はサイトが使う枠です（見方は 4 章「撮影ジョブの出口の IP を固定する」のコマンド）。その枠の撮影ジョブだけが `vg-<枠>-` で始まるシークレットを読めます（`infra/iam.tf`）。スキーマは、枠と環境が一致しない名前を弾きます（spec 4.1）。最初の世代を作る YAML だけは `vg-<サイト id>-<環境>-<用途>` と書き、作るシークレットの名前は、移行のコマンドが出す `作る` の行の右側に従います。サイト設定にはシークレットの名前だけを書き、`vg-s03-{env}-admin` のように `{env}` で書くと環境名に置き換わります
- 本番の Basic 認証だけは、名前が `vg-<枠>-prod-basic` に決まっていて、入れ物を Terraform が作り、値は画面で入れます。手で作りません（下の「本番の Basic 認証」）
- 環境（STG・本番）ごとに別のシークレットにします。`vg-origin` に書ける送り先は 1 つで、環境ごとに origin が違うためです
- annotation `vg-origin` に、値を送ってよい送り先の origin（例 `https://stg.biz.example.com`）を書きます。撮影ジョブは、`vg-origin` がその環境の `baseUrl`・`login.url`・`login.postUrl` の origin と一致しないと、値を使わずにそのロールを「ログインの失敗」にします
- 値は標準入力から渡し、シェルの履歴に残しません

```sh
gcloud secrets create vg-<枠>-<環境>-<用途> --replication-policy=user-managed --locations=asia-northeast1 \
  --set-annotations=vg-origin=<送り先の origin> --project=vg-example-123456
read -rs T && printf '%s' "$T" | gcloud secrets versions add vg-<枠>-<環境>-<用途> --data-file=- --project=vg-example-123456; unset T
```

`vg-origin` と `vg-pin` は、次のコマンドで確かめます（運用チームでもできます）。`login_failed_repeated` が届き、パスワードが正しいときは、`vg-origin` がその環境の `baseUrl`・`login.url`・`login.postUrl` の origin と一致しているかを見ます。

```sh
gcloud secrets describe vg-<枠>-<環境>-<用途> --project=vg-example-123456 --format='value(annotations)'
```

`vg-origin` を直すのはデプロイ担当の作業です。「使い道を確かめて vg-pin を書く」の手順で出るコマンドが、`vg-origin` と `vg-pin` を一緒に書きます。手で片方だけを `gcloud secrets update --update-annotations` に渡しません。このコマンドは annotation 全体を置き換え（公式の文書に無く、gcloud 556.0.0 の実装で確かめました）、渡さなかった方が消えて、そのロールが撮れなくなるためです。

撮影ジョブは、最新の版（`latest`。最後に足した版）を読みます。値は `{"username": "…", "password": "…"}` の JSON です。

#### 本番の Basic 認証

`vg-<枠>-prod-basic` の値には、送り先の origin も入れます（`{"username": "…", "password": "…", "origin": "https://www.example.com"}`）。撮影ジョブは、`vg-origin` と値の中の `origin` の両方が、撮るサイトの本番の `baseUrl` の origin と一致するときだけ使います。送り先を値と一緒に固定し、送り先だけを差し替えられないようにするためです。`origin` が無いと、そのサイトの撮影は失敗します（撮影ジョブのログの `basic_auth_failed`）。

値は、画面で入れます。サイトの画面の「Basic 認証（本番）」で「要る」を選び、ユーザー名とパスワードを書いて「保存する」を押します。画面が、送り先（本番の URL の origin）と一緒に新しい版を足し、前の版を無効にします。誰がいつ入れたかは、画面と監査ログ（`site_config_changed` の `action: basic_auth`）で分かります。値は画面にもログにも出ません。

- パスワードを替えるときも、同じ画面で両方を入れ直します。URL のドメインを変える保存では、入れ直しが要ります
- 入れた直後の撮影が Basic 認証で失敗したら、数分おいて撮り直します。Secret Manager は、書いた直後に古い版を返すことがあるためです
- 「書けませんでした」と出たら、両方を入れてもう一度保存します。「使えなくできませんでした」と出たら、そのままもう一度保存します。続くなら、vg-web のログの `site_secret_failed` と `site_secret_record_failed` を見ます
- 入れてから数分以内に「要る」を外すかサイトを外すと、入れたばかりの版が一覧に出ず、有効なまま残ることがあります（Secret Manager の一覧は遅れてそろうため。送り先は消えるので撮影には使われません）。気になるときは、デプロイ担当が `gcloud secrets versions list` で確かめて無効にします
- 無効にした版は、消すまで費用がかかります（1 版あたり月 $0.06）。気になるほど増えたら、デプロイ担当が `gcloud secrets versions destroy` で消します。有効な版は消しません

画面を使えないときだけ、デプロイ担当が次を流します。`--update-annotations` は annotation 全体を置き換えますが、このシークレットの annotation は `vg-origin` だけです（`vg-pin` は付けません）。

```sh
N=vg-<枠>-prod-basic
gcloud secrets update $N --update-annotations=vg-origin=<本番の origin> --project=vg-example-123456 --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
read -rs T && printf '%s' "$T" | gcloud secrets versions add $N --data-file=- --project=vg-example-123456; unset T
```

`read` の行を打つと入力を待つので、値の JSON を 1 行で貼って Enter を押します（画面には出ません）。準備中のサイトは、手で入れても撮影を始められません。画面の「準備をやり直す」で入れます。

#### 使い道を確かめて vg-pin を書く

ロールのログインと本番以外の Basic 認証のパスワードは、デプロイ担当が確かめた設定でしか使われません（spec 6 章）。確かめた印が、シークレットの annotation `vg-pin` です。次のときに、デプロイ担当が行います。書くまで、そのロールは「確認できなかった」（ログインに関わる設定の変更を、デプロイ担当がまだ確かめていません）になり、本番以外の Basic 認証では、その環境の撮影が失敗します（撮影ジョブのログの `basic_auth_failed` の `kind` が `pin_mismatch`）。

- 対象のシークレットを作ったとき、対象のシークレットを使うサイトを足したとき
- サイトの設定を直したとき。表示の名前・状態・通知・閾値（高さの上限を除く）・想定内のエラー・`keepAllImages` だけなら要りません
- 設定を前の世代に戻したとき
- ハッシュの作り方か既定値の変わる版を入れるとき（取り込む変更で `packages/shared/test/config.test.ts` の「版をまたいで同じ値になる」の値が変わっている）。この版の checkout でコマンドを流し、毎日の見守りを避けて、デプロイに続けて書きます。先に書くと、デプロイが終わるまで撮れません

1. デプロイ済みの版の checkout（上の、版を入れるときだけは、入れる版）で、今の世代のファイルを取り、使い道を出します。違う版で出すと、ハッシュが撮影ジョブと合わないことがあります。ファイルには社員のメールが入るので、終わったら消します。

   ```sh
   I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   D=$(mktemp -d); A=$(gcloud storage cat gs://vg-example-123456-config/sites/active $I | LC_ALL=C tr -cd '0-9A-Za-z_-')
   gcloud storage cat "gs://vg-example-123456-config/sites/$A.json" $I > "$D/active.json"
   pnpm -s vg config pin --active "$D/active.json" --site <サイト id> --env <stg か prod>
   ```

   「vg-pin を書くシークレットがありません」と出たら、その環境ですることはありません。もう片方の環境があれば、`--env` を替えて流します。

2. 出た中身を、全て読んで確かめます。日本語と英数字のほかの文字は `\u` で始まる符号で出るので、あれば、その文字が要る理由を確かめます。`vg-pin` の今の値にかかわらず、毎回確かめてから書きます。
   - 「送り先の origin」が、そのサイトの正しい origin であること（この値が `vg-origin` になります）
   - `roles` の `login` の URL・送信先・セレクタが、ログインのページとその入力欄を指すこと。`secret` が、そのロールのシークレットであること
   - `pages` の範囲が、そのロールで撮ってよいページだけであること（`include` は、開いただけでデータが変わらないページだけ。spec 4.1）
   - `allowPost` が、読み取りの POST だけであること。`block`・`ignore`・`apiOrigins`・`dataClass` の値に、サイトの担当者に聞いて分かる理由があること

   前の世代との差だけを見て済ませません。残っている世代には、誰も確かめていないものが混ざるためです。

3. 確かめたら、1 で出た `gcloud secrets update …` の `<プロジェクト ID>` を埋めて、全て流します。サイトに両方の環境があれば、`--env` を替えて 1 から 3 を繰り返します。確かめた後に設定が変わっていれば、ハッシュが合わず、撮れないだけで済みます。
4. `rm -r "$D"` で消します。
5. 次の撮影で、そのロールが撮れることを確かめます。STG は毎日の見守りで撮らないので、STG の `vg-pin` を書いたら、画面から STG の「前」を撮って確かめます。

#### パスワードを替える

撮影用アカウントのパスワードは 90 日ごとに変えます（spec 6 章）。

1. 業務システムで撮影用アカウントのパスワードを変えます。
2. 運用チームが、上の `gcloud secrets versions add` のコマンドで新しい版を足します。1 と 2 は続けて行い、毎日の見守りの時間帯（3:00〜5:00）と、そのサイトのチェックが動いている間を避けます（あいだに撮影が走ると、古いパスワードでログインに失敗し、業務システムが失敗の回数を数えるため）。
3. 次の撮影でログインできることを確かめてから、デプロイ担当が古い版を無効にします（運用チームの `vgSecretEditor` は無効にする権限を持ちません）。

   ```sh
   gcloud secrets versions disable <古い版の番号> --secret=vg-<枠>-<環境>-<用途> --project=vg-example-123456 \
     --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   ```

4. 次の交代日（90 日後）を、運用チームの非公開の予定（カレンダーなど）に入れます。忘れると、パスワードの期限が切れてから 3 日後の `login_failed_repeated` で初めて気づくためです。

### サイトを追加する・削除する

画面の「サイト」（トップの「サイトを足す・直す」）で行います。画面にログインできる人なら誰でもでき、変更は監査ログに残ります。YAML は使いません。

#### 追加する

1. 「サイトを足す」で、名前・URL・画面の幅（Basic 認証のあるサイトでは、ユーザー名とパスワードも）を入れて「足して最初の撮影をする」を押します。空いている枠が自動で割り当たります。
2. 撮り終わったら、結果の画面で「新しいページ」を確かめて一括承認します。
3. サイトの画面で「見守りを始める」を押します。押すまで、毎朝の撮影はなく、通知チャンネルには、失敗の知らせのほかは出ません。

枠に移す前に外したサイトを足し直すときは、足す画面の詳細で、前と違うサイト id を書きます。空のままだと前と同じ id になることがあり、残っている古い基準の画像と比べられるためです（移した後に外したサイトの id は、画面が使わせません）。

撮影に失敗したら、サイトの画面で設定を直し、「最初の撮影をする」を押し直します。「枠の準備が済んでいません」と出ていれば、「準備をやり直す」を先に押します。

- **ログインのロールと STG の Basic 認証のあるサイト**: 足した後に、サイトの画面に出る枠の名前（`s03` など）で、運用チームが `vg-<枠>-` のシークレットを作ります（上の「サイトのシークレット」）。その後で、サイトの画面の「詳細」にロールや STG の設定を書き、デプロイ担当が `vg-pin` を書きます（「使い道を確かめて vg-pin を書く」）
- **固定の出口の IP が要るサイト**: 足した後に、デプロイ担当がそのサイトの枠と origin を `static_egress_slots` に足して `scripts/deploy.sh --infra-only` を流します（4 章「撮影ジョブの出口の IP を固定する」）
- **本番の無いサイト**: 毎朝の撮影の対象になりません。業務システムは下の「STG の通信確認」を行い、WordPress のサイトは更新前後チェックを使います
- 空き枠が無いと出たら、`capture_slots` を増やして `scripts/deploy.sh --infra-only` を流します（上限は 50）。増やす前に、サービスアカウントの数がプロジェクトの割り当てに収まることを確かめます（枠 1 つに 1 個）。apply が途中で失敗したら、最後まで成功するまで画面でサイトを足しません（画面が、まだできていない枠を空きと数えるためです）。使っていない枠に費用はかからないので、余りを持たせておきます

#### 削除する

サイトの画面の「このサイトを外す」で行います。戻せません。しばらく止めるだけなら「見守りを止める」を使います。

- 同じサイト id では足し直せません。基準画像と Firestore の記録が残るためです。その掃除は、P7 の `scripts/delete-site.sh` で行います（それまでは残ります）
- 枠は、前のサイトの画像が消えるまでの 9 日のあいだ、空きに戻りません。固定の出口の IP の枠は、`static_egress_slots` から外すまで戻りません
- 手で作ったシークレット（ログインのロールと STG の Basic 認証）のあった枠は、次の「離れた枠を片付ける」が済むまで戻りません

#### 離れた枠を片付ける

画面の「サイト」の「空きに戻るのを待っている枠」に「デプロイ担当が、名前が `vg-<枠>-` で始まるシークレット…を消してデプロイした後に」と出ている枠が対象です。サイトが使っている枠では何も消しません。

1. 残っているシークレットの名前を出し、消してよいものだけかを確かめます。`vg-<枠>-prod-basic` は Terraform の管理なので消しません。

   ```sh
   I=--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com
   gcloud secrets list --project=vg-example-123456 --filter='name~/vg-<枠>-' --format='value(name)' $I
   ```

2. 名前ごとに `gcloud secrets delete <名前> --project=vg-example-123456 $I` で消します。
3. `scripts/deploy.sh --config-only` を流します（次の通常のデプロイでもかまいません）。残っているシークレットを一覧で確かめ、無ければ「片付け済みにする枠」と出て、設定の差に `cleanedAt` が載ります。`yes` を入力すると、画面のその文が消えます。残っていれば、「注意: どのサイトの設定にも無いシークレット…」の下に名前が出ます。サイトを外して 9 日たっていなければ、空きに戻るのはその後です。固定の IP の枠は、`static_egress_slots` からも外すまで戻りません。

枠のシークレットを作ったのに使わなかったら（名前の打ち間違いも含めて）、すぐに消します。設定に書かずにサイトを外すと、画面はシークレットがあることを知らないので、デプロイを流さないまま 9 日たつと枠が空きに戻り、次のサイトの撮影ジョブが読めるようになります。通常と `--config-only` のデプロイは、設定に無い枠のシークレットを毎回「注意」に出すので、これから使うもののほかは消します。

### STG の通信確認

業務システムを足すときの STG の通信確認は、計画 6 章の手順で行います。サイトの設定は、サイトの画面で直します。

### 基盤の更新とロックの解放

- 基盤の更新（Playwright・Chromium・フォント）は、4 章「ベースイメージを作り直す（計画 10.3）」で行います（アラートのメールの宛先の試験も、その手順に含めています）
- 撮影のロック（毎日の見守りや開発者のチェックが持つもの）は、4 章「`vg-run` の失敗を見る」の `kind: unlock` で外します
- デプロイのロックは、4 章「ロックを外す」の `scripts/deploy.sh --unlock` で外します

### 試験運用の記録

試験運用（計画の「試験運用」）のあいだ、運用チームは毎朝、「変化あり」「新しいページ」「見つからなくなったページ」「確認できなかった」を全て見て、1 件ずつ記録します。

- 置き場所は、運用する組織の複製の `config/trial-log.md`（`git add -f` で追跡します）です。サイト名とページを含むので、このリポジトリには置きません
- 列は、日付、サイト、ページ、本物か誤報か、原因、対処です。原因と対処の分け方は、計画の「試験運用」の表に従います
- 1 日分は 1 人が 1 つの PR にまとめます（同じ表の末尾に何人も行を足すと、毎回競合するため）
- デプロイに使う clone では書きません。GitHub の Web の編集か、別の worktree で書きます（書きかけの変更があると `scripts/deploy.sh` が止まるため）
- ignore や閾値を変えた設定を同期した翌朝の変化の波（下の「設定を同期したときの撮り直し」）は、誤報の件数に数えません

### ページが正当に半分以上減ったとき

「見つからなくなったページ」がそのサイト・環境の基準画像の 50% を超えると、取り込みはサイトマップを取得できなかったときと同じ扱いにし、そのサイトを撮れなかったことにします（spec 5.2）。サイトの作り替えや `include` の削減でページを本当に減らしたと確かめたら、縮小を受け入れて撮り直し（`ops-` のキーで 1 つのサイトを指定したときだけ受け付けます）、「見つからなくなったページ」を一括承認します（計画 9 章）。翌日からは通常の確認に戻ります。

```sh
gcloud workflows execute vg-run --location=asia-northeast1 --project=vg-example-123456 \
  --data='{"kind":"daily","env":"prod","siteId":"<サイト id>","idempotencyKey":"ops-shrink-<日付>-1","acceptShrink":true,"triggeredBy":"ops:<実行者のメール>"}'
```

同じ日に打ち直すときは、キーの末尾の番号を増やします（同じキーは同じ実行として扱われるため）。

### URL が多すぎるとき（`too_many_urls`）

集めた URL が 5,000 件を超えると、撮影ジョブはそのシャードを撮らずに「確認できなかった」（理由は URL が多すぎる。`too_many_urls`）として閉じます（spec 5.2）。サイトの画面の「詳細」の `pages.exclude` に、撮らなくてよいパスを足します。

### 設定を同期したときの撮り直し

ignore や閾値を変えた設定を同期すると、基準画像は旧設定で撮ったものなので、翌朝に該当ページが一斉に「変化あり」になります。設定を変えた後に、そのサイトの毎日の見守りを `ops-` のキーで撮り直し、出た変化の場所が、変えた ignore・閾値で説明できるものだけであることを見てから一括承認します（そのあいだに本当に起きた変化も混ざりうるため）。

```sh
gcloud workflows execute vg-run --location=asia-northeast1 --project=vg-example-123456 \
  --data='{"kind":"daily","env":"prod","siteId":"<サイト id>","idempotencyKey":"ops-resync-<サイト id>-<日付>-1","triggeredBy":"ops:<実行者のメール>"}'
```

### `keepAllImages` を切り替える

public のサイトは、試験運用のあいだ `keepAllImages: true` にし、「異常なし」の画像も残して見逃しを確かめます（spec 7 章。`dataClass: confidential` のサイトでは使えません）。サイトの画面の「詳細」に書き、試験運用が終わったら `false` に戻します。
