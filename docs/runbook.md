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
  - `infra/terraform.tfvars`: `infra/terraform.tfvars.example` を写して値を入れます。`users_group`（画面を使う利用者のグループ）は必須で、2 名とも同じ値を書きます。書いていないと `scripts/deploy.sh` の plan が通りません（手で流す段 A・C では入力を求められます）。グループの作り方は 2 章の前提のとおりです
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

`google_logging_project_bucket_config.audit`（`vg-audit`）の作成が `locked` を理由に拒まれたときは、何度流しても同じ所で止まります。作成の要求でロックを受け付けないためなので（環境が 1 つで、ロック済みの環境が無い前提の手順です）、`infra/audit.tf` の `locked = true` を外す PR（`scripts/test/infra.test.ts` の `locked` の確認も一緒に外す）をマージし、この段の apply を流し直して作ります。`locked = true` を戻す PR は、段 E の手順 2 より前にマージし、段 E のデプロイで反映します。

手で `terraform apply` するのは、この段の apply だけです。以後は `scripts/deploy.sh` から行います（ダイジェストの変数を取り違えないため）。シークレットや IAM の反映を待たずに Job を作ろうとして失敗したときは、もう一度実行します。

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

フォルダや組織から継承した権限と、プロジェクトの中の個々のリソース（SA、バケット、Job、シークレット）への付与は、Policy Analyzer で確かめます。`--expand-resources` を付けてプロジェクトを問うと、プロジェクトとその下のリソースで権限を持つ主体が全て結果に入ります（https://docs.cloud.google.com/asset-inventory/docs/reference/rest/v1/savedQueries の `expandResources`）。範囲は組織なので、祖先のポリシーも入ります。祖先のポリシーは、`vg-tf-admin` の権限では読めません。組織の `roles/cloudasset.viewer` と `roles/iam.roleViewer`（カスタムロールの中身を読むため）を持ち、Cloud Asset API を有効にしたプロジェクトで `serviceusage.serviceUsageConsumer` を持つ組織管理者に、次のコマンドを自分の権限で実行してもらい、結果を受け取ります（1 回に問える権限は 10 個までで、確かめる理由ごとに組を分けて 4 回にします）。ロールの名前ではなく権限で問うのは、同じ結果に届くロール（カスタムロールを含む）を一覧で取りこぼさないためです。

```sh
for P in \
  'resourcemanager.projects.setIamPolicy,iam.serviceAccounts.getAccessToken,iam.serviceAccounts.setIamPolicy,iam.serviceAccounts.actAs,iam.serviceAccountKeys.create,iam.roles.update' \
  'run.jobs.runWithOverrides,run.jobs.update,workflows.workflows.update,secretmanager.versions.access,datastore.entities.update,storage.objects.create,logging.logEntries.create,logging.sinks.update,logging.views.access,iap.webServiceVersions.accessViaIAP' \
  'iap.web.setIamPolicy,iap.webTypes.setIamPolicy,iap.webServices.setIamPolicy,iap.webServiceVersions.setIamPolicy,logging.views.setIamPolicy,storage.managedFolders.setIamPolicy,run.services.setIamPolicy,run.services.update,logging.sinks.delete' \
  'iap.web.updateSettings,iap.webTypes.updateSettings,iap.webServices.updateSettings,iap.webServiceVersions.updateSettings,iap.projects.updateSettings'; do
  gcloud asset analyze-iam-policy --organization=<組織 ID> --billing-project=<Cloud Asset API を有効にしたプロジェクト> \
    --full-resource-name=//cloudresourcemanager.googleapis.com/projects/vg-example-123456 \
    --permissions="$P" --expand-groups --expand-resources
done
```

どの結果も `fullyExplored: true` であること（時間切れで途中までの結果になっていないこと）を確かめます。そのうえで、1 つ目と 2 つ目の組のどれかの権限に届く主体が、次のものだけであることを確かめます。

- 組織管理者
- `vg-tf-admin`（owner）
- デプロイ担当（`deployers`。`vg-tf-admin` の `serviceAccountTokenCreator` で `iam.serviceAccounts.getAccessToken` に届く）
- `infra/iam.tf` が付けたサービスアカウント（`vg-ops`・`vg-web`・`vg-launcher` の `datastore.user`、`vg-launcher` の `run.jobsExecutorWithOverrides`、`vg-cap-*` の条件付きの `secretmanager.secretAccessor`、`mattermost-bot-token` の `vg-ops`・`vg-web` の `secretmanager.secretAccessor`、`vg-ops` などのバケットの付与）
- Google のサービスエージェント

ただし、2 つ目の組の最後の 4 つの権限に届く主体は、上の一覧ではなく、権限ごとに次のものだけであることを確かめます。上の一覧には、運用チームのように、ほかの権限に届いてはならない主体を入れていないためです。

| 権限 | 届いてよい主体 | 確かめる理由 |
|---|---|---|
| `logging.logEntries.create` | `vg-launcher`、`vg-tf-admin`（owner）、サービスエージェント、組織管理者の付与の分 | 監査ログの sink（計画 4 章）は送り元のリソースで絞るので、任意のリソースを名乗ってログを書ける主体を限る |
| `logging.sinks.update` | `vg-tf-admin`（owner）、サービスエージェント、組織管理者の付与の分 | 監査ログの sink を変えられる |
| `logging.views.access` | `vg-tf-admin`（owner）、サービスエージェント、組織管理者の付与の分 | 全てのログビューを読める（監査ログを含む） |
| `iap.webServiceVersions.accessViaIAP` | 組織管理者の付与の分だけ（owner は含まない。`vg-tf-admin` が出たら付与を確かめる） | プロジェクト・フォルダ・組織の段で画面に入れる |

3 つ目と 4 つ目の組に届く主体は、`vg-tf-admin`（owner）、サービスエージェント、組織管理者として認められた主体だけであることを確かめます。ロールの名前（`roles/iap.admin`・`roles/iam.securityAdmin` など）では判断せず、この組の権限に届くほかの主体が出たら、組織管理者に確かめます。
- 3 つ目の組: IAP・ログビュー・managed folder のポリシーを書き換える権限。この 3 つは分析の対象外で、Terraform が次の apply で戻すまでのあいだ、書き換えた付与が効くためです。`run.services.setIamPolicy`・`run.services.update` は `vg-web` を IAP の外に開けられる（invoker の付与、`iap_enabled` の切り替え）ため、`logging.sinks.delete` は監査ログの sink を消せる（次の apply まで行が `vg-audit` に入らない）ためです
- 4 つ目の組: IAP の設定を変える権限。OAuth のクライアント、外部 ID、Workforce Identity Federation に替えると、組織外のアカウントを画面に通せるためです。IAP の設定は Terraform で決めていないので、変えられた設定は apply でも戻りません（今の値は「Policy Analyzer で見えないもの」で見ます）。組織・フォルダの段の設定を変える権限（`iap.organizations.updateSettings`・`iap.folders.updateSettings`）はこの問いに出ないので、フォルダの `setIamPolicy` と同じく組織管理者の信頼の範囲として扱います

運用チームは、2 つ目の組の最後の 4 つと 3 つ目・4 つ目の組のどの権限にも出ません（`logging.viewer` は `logging.views.access` を含まず、`vg-audit` のビューと IAP への付与は分析の対象外で、運用チームのロールは `setIamPolicy`・`updateSettings`・`run.services.update`・`logging.sinks.delete` を含まないため）。出たら、付与を確かめます。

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
    "https://iap.googleapis.com/v1/projects/$N/$r:getIamPolicy"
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
```

- IAP: 2 つの応答とも `etag` があり、`bindings` と `error` が無いこと（curl がエラーで止まったら、確認できていません）。プロジェクトの全てのウェブサービスと、リージョンの全ての Cloud Run の段の付与は、下の `vg-web` に継承されるためです。この段は、プロジェクトの IAM のポリシーとは別物です（https://docs.cloud.google.com/iap/docs/managing-access ）
- IAP の設定（`== settings` の 4 つ。上の段の設定は下の段に継承されるため、プロジェクトの段から読みます。組織・フォルダの段は、4 つ目の組と同じく組織管理者の信頼の範囲として読みません）: `accessSettings` に、組織外の利用者を通す設定（OAuth のクライアントの `oauthSettings`、外部 ID の `gcipSettings`、Workforce Identity Federation の `workforceIdentitySettings`・`identitySources`）が無いこと（Google 管理の OAuth クライアントのまま、組織のアカウントだけを通すため。https://docs.cloud.google.com/iap/docs/reference/rest/v1/IapSettings ）。あわせて、`corsSettings.allowHttpOptions` が true でないこと（true だと、認証を通らない OPTIONS のリクエストが `vg-web` に届くため）。curl がエラーで止まったら、確認できていません（プロジェクトの段は公式の例に合わせてプロジェクト ID で読みます。https://docs.cloud.google.com/iap/docs/customizing ）
- managed folder: capture のバケットに `<サイト>/in/` と `<サイト>/out/` だけがあり、ほかのバケットには無いこと（どのバケットも UBLA なので、managed folder の付与が効き、Terraform も Policy Analyzer も見ないため）。ほかのフォルダがあれば、`gcloud storage managed-folders get-iam-policy gs://<バケット>/<フォルダ> $I` で付与を見て、組織管理者に確かめます（上のフォルダのポリシーは、名前の接頭辞が一致するオブジェクトに効くため）
- ログビュー: `_AllLogs` だけであること
- 監査の設定: `iam.googleapis.com` の `DATA_READ` だけで、`exemptedMembers` が無いこと。監査の設定はプロジェクト・祖先・`allServices` の和集合で決まり、Terraform が決めるのは `iam.googleapis.com` だけなので、`allServices` に除外を足されても apply で戻らないためです。このコマンドで見えるのはプロジェクトの設定だけです。組織とフォルダの設定の除外は、組織管理者の信頼の範囲として扱います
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
2. main を取り、4 章の手順で `scripts/deploy.sh` を実行します。段 C の作成でロックが効かなかったときと、PR を 2 回に分けたとき（段 C。`locked = true` を戻す PR はこの手順の前にマージします）は、plan に `vg-audit` の `locked` の変更が出ます（知らない変更ではありません）。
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
   - tfvars と `infra/iam.tf`・`infra/audit.tf` を変えていないのに、`google_iap_web_cloud_run_service_iam_policy`・`google_logging_log_view_iam_policy`・`google_storage_managed_folder_iam_policy` の更新が出たら、Terraform の外で足された付与を外す差分です。plan の出力を保存してから `yes` で外し、誰がいつ足したかを Admin Activity 監査ログで確かめます（外すまでのあいだ、足された付与が効き続けるため、止めずに外します。記録は `_Required` に 400 日残ります）。

     ```sh
     gcloud logging read 'logName:"cloudaudit.googleapis.com%2Factivity" AND protoPayload.methodName:("SetIamPolicy" OR "setIamPermissions")' \
       --project=vg-example-123456 --freshness=400d \
       --format='table(timestamp,protoPayload.authenticationInfo.principalEmail,protoPayload.resourceName)'
     ```

     足したのが Terraform でも知っている人でもなければ、組織管理者に知らせ、段 D の確認を流します。同じ差分がデプロイのたびに出るなら、Google が自動で足す付与なので、issue にして Terraform のポリシーに取り込むかを決めます。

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
| `terraform apply` が vg-web（`google_cloud_run_v2_service.web`）の更新で失敗し、vg-web のリビジョンのログに `VG_IAP_AUDIENCE は … の形で指定してください` | vg-web の Cloud Run に IAP の audience（`/projects/<番号>/locations/asia-northeast1/services/vg-web`）が渡っていません。Terraform の vg-web の `VG_IAP_AUDIENCE`（`infra/run.tf`）を確かめます。ログは `gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="vg-web"' --limit=20 --freshness=1d --project=vg-example-123456 --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` で見ます。全ての Job（`google_cloud_run_v2_job.jobs`）は vg-ops に渡す vg-web の URL（`VG_WEB_URL`）を参照して vg-web の後に更新されるので、前のイメージのまま残ります。vg-web は前のリビジョンが応答を続け、`sites/active` も前の世代のままです。vg-web にも Job にも依存しないリソース（`vg-run` の Workflow、IAM など）は新しくなっていることがあるので、次の毎日の見守り（3:00）までに、直した版をマージするか main でその変更を revert して、`scripts/deploy.sh` を実行し直します。P3 の変更を戻すときは、表の下の「P3 の Terraform は戻さない」に従います。疎通確認で Ready でないと出たとき（apply は済んでいる）は下の行に従います |
| vg-web が Ready でない、`vg-ops --self-check` が失敗した（通常のデプロイ） | apply は済んでいて、Job と service はもう新しいイメージで動いています（`sites/active` だけが前の世代のままです）。次の毎日の見守り（3:00）までに、main でその変更を revert するか直した版をマージして、`scripts/deploy.sh` を実行し直します（`--infra-only` は今のイメージ、つまり失敗した版のまま apply するので、戻すのには使えません）。P3 の変更を戻すときは、表の下の「P3 の Terraform は戻さない」に従います |
| ロックが残りました | 下の「ロックを外す」 |
| デプロイのロックが外されています・別の人が取り直しています | 誰かが `--unlock` しました。`sites/active` は前の世代のままです（通常のデプロイで apply の後なら、Job と service はもう新しいイメージです）。ロックの持ち主に確かめてから、`scripts/deploy.sh` を流し直します |
| 切り替えは済んでいます。ロックが自分のものと確かめられないので、古い世代の削除だけを飛ばしました | デプロイは終わっています（終了コードは 0）。残った世代は次のデプロイが消します |
| `sites/active` の書き込みで `412`（Precondition Failed）などのエラー | 切り替えの直前に別の書き込みがありました。`sites/active` は前の世代のままです（通常のデプロイなら apply は済んでいて、Job と service はもう新しいイメージです。`--config-only` はイメージも Terraform も変えていません）。ほかのデプロイが動いていないことを確かめてから、同じモードで流し直します |
| 環境変数 `TF_...` があります | シェルに Terraform の環境変数が残っています。`unset` してから実行し直します。`TF_CLI_CONFIG_FILE` の中身（provider の mirror など）が要るなら、`~/.terraformrc` に移します |
| `Error acquiring the state lock`（Terraform） | apply の途中で端末が落ちると、Terraform の state のロックが残ります。表示された Lock ID を、ほかのデプロイ担当が動かしていないことを確かめてから、`GOOGLE_IMPERSONATE_SERVICE_ACCOUNT=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com terraform -chdir=infra force-unlock <Lock ID>` で外します（デプロイのロックとは別のものです） |
| 古い設定の世代を消せませんでした | デプロイは終わっています。残った世代は次のデプロイが消します |
| `terraform apply` が途中で失敗した（`Error:` の後にリソース名） | apply が済んだリソースはそのまま残り、Job と service が新しいイメージになっていることがあります（`sites/active` は前の世代のままです）。表示された理由を直してから流し直します。IAP の付与（`google_iap_web_cloud_run_service_iam_policy`）で利用者のグループが見つからないときは、グループを作り（2 章の前提）、2 名の `users_group` を確かめてから流し直します。`vg-audit` の作成が `locked` を理由に拒まれたときは、2 章の段 C のとおり PR を 2 回に分けます。P3 の変更を戻すときは、表の下の「P3 の Terraform は戻さない」に従います |

P3 の Terraform は戻さない: どの行から戻すときも、P3 の Terraform（`infra/audit.tf`、IAP の付与、capture の managed folder の付与と `removed`）は revert で戻さず、直す側で進めます。戻すと、ロックした `vg-audit` の削除で apply が止まり続け、managed folder の付与が次の apply まで消え、IAP のポリシーが消えて画面に誰も入れなくなるためです。画面や vg-ops の不具合で戻すときは、そのコードだけを戻します。

### P3（IAP と監査ログ）を動いている環境に入れる

P1・P2 を apply 済みの環境に、P3 の Terraform（IAP の付与、監査ログのバケット `vg-audit` と sink、借用の記録）を入れるときは、次の順に行います。Terraform は、監査ログの sink を作ってから `vg-web` と Job を新しい版にするので、承認・デプロイ記録の行を出すコードと同じデプロイに入ってもかまいません（`vg-audit` の作成が拒まれたときは、新しい版にする前に apply が止まります）。ただし sink がログを送り始めるまで数分かかる（https://docs.cloud.google.com/logging/docs/export/configure_export_v2 ）ので、P3 のデプロイの後の最初の承認とデプロイ記録の行が `vg-audit` に出ることを「監査ログを見る」で確かめます。出なければ、その行は出し直されない（`auditPending` が外れている）ので、`_Default` から読み出して保存し、issue にします。IAP の JWT を検証する画面（`VG_IAP_AUDIENCE` を読む版）は、この Terraform と同じかそれより後にマージします（先に main に入ると、`VG_IAP_AUDIENCE` が無いので vg-web が起動しないため）。

1〜3 は、P3 の PR をマージする前に済ませます。`scripts/deploy.sh` は main の最新しかデプロイしないので、マージした後は、どちらのデプロイ担当が流すデプロイでも P3 の導入になり、準備が済むまで Terraform を動かすデプロイ（`--config-only` 以外）が plan（`users_group` が無い）か IAP の付与で止まるためです。マージした後の最初の Terraform を動かすデプロイを、モードを問わず P3 の導入として扱い、5 を流します。

1. 組織管理者に、2 章の前提の 2 つのグループを用意してもらいます。利用者のグループを作り、運用チームのグループの参加の設定を確かめてもらいます。既にあるグループを利用者のグループに使うなら、そのグループも同じく設定を確かめてもらいます。2 つのグループのどちらかが招待だけになっていなかったなら、今のメンバーを運用チームが把握している顔ぶれと突き合わせます（自分で入った人は、設定を直しても残るため）。
2. 2 名とも、手元の `infra/terraform.tfvars` に `users_group` を書きます。
3. デプロイ担当が、今の capture の managed folder のポリシーに Terraform の付与（自サイトの撮影ジョブの SA の `in/` の `objectViewer`、`out/` の `objectViewer`・`objectCreator`）以外が無いことと、`vg-web` の IAP のポリシーに `bindings` が無いこと（P3 より前は IAP の付与を作っていないため）を確かめます。この Terraform はこれらのポリシーを「作成」として上書きするので、それまでに Terraform の外で足された付与は plan に出ずに消えるためです。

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
   - capture の managed folder の前の付与（`google_storage_managed_folder_iam_member`）を、消さずに Terraform の管理から外す表示と、同じ付与を決める `google_storage_managed_folder_iam_policy` の作成
   - `vg-audit` の作成（ロックするので、作った後は消せません）、sink、`_AllLogs` のビューの付与、`iam.googleapis.com` の監査の設定
   - `vg-web` の IAP の付与（`google_iap_web_cloud_run_service_iam_policy`）の作成
   - `vg-web` の `VG_IAP_AUDIENCE` と、`vg-ops` の Job の `VG_WEB_URL` の追加
5. 終わったら、次を確かめます。
   - `gcloud logging buckets describe vg-audit --location=asia-northeast1 --project=vg-example-123456 --format='value(locked,retentionDays)'` が `True 400`。`True 400` でなければ（`locked` の列が空か `False`）作成の要求でロックが効かなかったので、同じデプロイ担当がすぐに `scripts/deploy.sh --infra-only` を流し、`True 400` になることを確かめます（plan に `vg-audit` の `locked` の変更が出ます）。作成が拒まれて PR を 2 回に分けた（2 章の段 C）ときは、続けて `locked = true` を戻す PR をマージし、`scripts/deploy.sh --infra-only` で反映してから `True 400` を確かめます
   - 次の箇条の段 D の確認より先に、デプロイから 1 時間以上置いてから（gcloud が借りたトークンを使い回すと、新しい借用の記録が出ないため）、`gcloud projects describe vg-example-123456 --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` を 1 回流し、「監査ログを見る」で、デプロイの完了より後の時刻の `vg-tf-admin` への `GenerateAccessToken` の行が 1 件以上あること（監査の設定と sink は同じ apply で作られるので、デプロイそのものの借用は記録されないことがあるため）
   - 2 章の段 D の Policy Analyzer の問い（組織管理者に依頼）と「Policy Analyzer で見えないもの」を 1 回流すこと（段 D は P3 より前に済んでいるため）。managed folder の一覧に入れ子の `<サイト>/in/` と `<サイト>/out/` が出ることも見ます（出なければ、段 D のこの確認は上のフォルダしか見ていないことになります）

### 最初の撮影の結果を基準画像にする

P3 の結果画面を入れた後に行います。基準画像が無いあいだの毎日の見守りでは、全ページが「新しいページ」になります。承認するのは、この手順のために撮った run です（古い run を承認すると、翌朝はその古い画像と比べるので変化が出ます。P2 の完了条件を確かめた run は、壊した URL などで一部のページが欠けています）。

1. 運用チームが、`gcloud workflows execute vg-run --location=asia-northeast1 --project=vg-example-123456 --data='{"kind":"daily","env":"prod","idempotencyKey":"ops-baseline-<日付>","triggeredBy":"ops:<実行者のメール>"}'` で全サイトを撮ります（run は `ops-all-baseline-<日付>`。`execute` は終わるまで待ちません）。
2. 集計の投稿の `結果:` のリンクから、その run のチェック結果の画面（`/runs/<runId>`）を開き、サイトごとの「新しいページ」の「全て選ぶ」で選んで「選んだ結果を承認する」を押します。画面が 100 件ずつに分けて順に送り、進み具合と、記録できなかった結果の一覧を出します。承認した人は IAP の利用者として記録され、監査ログに残ります。P3 のデプロイの後の最初の承認なら、「監査ログを見る」で `approval` の行が出ることも確かめます。
3. 承認し終えたら、デプロイ担当に伝え、下の「毎日の見守り（`vg-daily`）を動かす」に進んでもらいます。

- 投稿に「撮影ジョブが失敗しました」などの失敗の行があるサイトは、結果が一覧に出ません。計画 9 章のとおり、そのサイトを `ops-` のキーで撮り直し（`siteId` を指定した `daily`）、撮り直した run で承認します
- 確認できなかったページ（`unconfirmed`）は、次の毎日の見守り（`ops-` のキーで撮り直した run か、`vg-daily` を動かした後の最初の朝の run）で新しいページとして出るので、その run で同じように承認します
- 「途中で止まりました」と出たら、10 分待ってから画面を開き直し、承認済みの印が付いていない結果をもう一度選んで送ります（承認済みの結果にはチェックボックスが出ません。止まった要求の分は、画面に出なくてもサーバーが処理を続けていることがあり、すぐに送り直すと次の「先に別の判断」になります）
- 送り終わるまで画面を閉じません（100 件ずつ順に送るので、閉じると残りは送られません。iPhone の Safari は閉じるときに引き止めません）
- チェックボックスが出ないサイトは、画像の保存期間が過ぎています。`ops-` のキーでそのサイトを撮り直し、撮り直した run で承認します
- 「先に別の判断が記録されています」と出た結果は、ほかの人か、止まる前の自分の送信が先に判断しています。開き直して、印の人と時刻を確かめます
- 「より新しい結果で基準が更新されています」と出た結果は、開き直しても承認できません。次の毎日の見守りが今の基準と比べるので、そこで確かめます

### 毎日の見守り（`vg-daily`）を動かす

`vg-daily` は Terraform の変数 `daily_paused`（既定 `true`）で止めてあります。最初の撮影の結果を基準画像にしてから（上の「最初の撮影の結果を基準画像にする」。P3 の結果画面が要ります）、次の手順で動かします。それより前に動かすと、毎朝全ページが「新しいページ」として届きます。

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

#### vg-ops のログの event

計画 4 章のアラートのうち、vg-ops とその周りで受けるものと、最初に見るものです。

| アラート（event） | 意味 | 最初に見るもの |
|---|---|---|
| `run_failed` | 後始末が run を失敗にした（撮影が途中で止まった） | 同じ時刻の Workflows の ERROR のログ（上の「`vg-run` の失敗を見る」） |
| `shard_failed` | 撮影ジョブが落ちたか、出力を取り込めなかったシャードがある（取り込みも出す） | 結果画面とそのシャードの取り込みのログ |
| `lock_check_failed` | ロックの持ち主の Workflows の実行の状態を確かめられなかった。check-daily では後始末をしなかった run（`runId` 付き）、prepare では拒否した要求、finalize では撮らなかったシャード（`shard` 付き）。手動の unlock はこの event を出さず、`unlock_skipped` を出す | `reason` を、上の「unlock の結果を読む」の `unknown` と同じく読む。prepare・finalize のものは、時間をおいて撮り直す（`ops-` のキー）か、続くなら Workflows API の障害を疑う |
| `daily_overdue` | 今日の毎日の見守りが揃っていない | その日の `vg-run` の実行と、上の「`vg-run` の失敗を見る」 |
| `mattermost_post_failed` | Mattermost への投稿に失敗した。`post` が `summary`（集計）と `bypass`（迂回の記録。`deploymentId` 付き）のものは、1 時間後から完了確認が 3 回まで送り直す（`vg-check-daily` が動く P4 までは、手で起動した完了確認だけが送り直す）。`deploy_recorded`（記録した本人あて）と `before_invalidated`（使えなくなった「前」を撮った人あて）は vg-web が出し、送り直さない。`stopped`・`rejected` などは送り直さない（止まった run は `run_failed` でも届き、拒否は画面に出る） | Mattermost の状態と `VG_MATTERMOST_*`（3 章）。`error` に理由。`error` が「集計の文書を読めません」で始まるときは Mattermost ではなく、`runSummaries/<runId>` と `runs/<runId>/shards` の形か、`runs/<runId>/results` の問い合わせを疑う（この失敗も送り直しの回数に数えられ、3 回で諦める） |
| `dm_unresolved` | 本人あての DM を送れず、通知チャンネルに宛先を書いて送った | `reason` が `not_found` なら `config/mattermost-users.yaml` にその人が無い。`lookup_error` なら Mattermost の状態と、設定の世代（`sites/active`）を読めるか。`dm_failed` なら Mattermost の状態と、対応表の ID が古くないか。メールに本文に書けない文字があると、宛先は「表示できない宛先」と出る（値はログにも出さない） |
| `sitemap_failed_repeated`・`login_failed_repeated` | 同じサイト（・ロール）の失敗が 3 日続いた | サイトマップの URL と、撮影用アカウントのパスワード |
| `check_daily_alive` の途絶（13 時間） | 毎朝の完了確認が動いていない | `gcloud scheduler jobs describe vg-check-daily --location=asia-northeast1 --project=vg-example-123456` の `state`、check-daily の `vg-run` の実行の一覧、`gcloud run jobs executions list --job=vg-ops --region=asia-northeast1 --project=vg-example-123456` の実行の状態と、vg-ops のログ（クライアントの組み立ての失敗は `mode_failed`、落ちたときは stderr） |

次の event は独自のアラートを持たず、vg-ops を 1 で終えて Workflows の実行の失敗として届きます。Workflows の実行の失敗を受けたら、同じ時刻の vg-ops のログでこれらを探します。

| event | 意味 |
|---|---|
| `mode_failed` | モードが例外で落ちた（`mode` と `error` に理由）。prepare・finalize なら Workflows は後始末に回る |
| `cleanup_failed` | run の後始末（撮影ジョブの取り消しとロックの解放）が失敗した。unlock を押し直す |
| `notify_resend_error` | 通知の送り直しで、run か集計の記録（`runId`）、または迂回のデプロイ記録（`deploymentId`。`*` は `deployments` の問い合わせそのものの失敗）を読めなかった。送れた後に送った印を書けなかったときも出る（次の完了確認でもう一度投稿される）。直すまで完了確認のたびに出る |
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

次の event は独自のアラートを持ちません。利用者からの問い合わせを受けたら、vg-web のログを `jsonPayload.event="<event>"` で探します。`baseline_orphans_exhausted`・`audit_emit_failed`・`decision_failed` は、画面で承認・差し戻し・確認不要を記録したとき（vg-web が `decide` を呼んだとき）に出ます。`audit_emit_failed`・`deployment_failed`・`before_unreadable`・`before_lookup_failed`・`post_commit_timeout`・`bypass_mark_failed` は「本番に出した」を記録したときに出ます。vg-web も Mattermost に投稿するので、`mattermost_post_failed`（`post` が `bypass`・`deploy_recorded`・`before_invalidated`）と `dm_unresolved` は vg-web からも出ます（上のアラートの表のとおり）。

| event | 意味 | 最初に見るもの |
|---|---|---|
| `baseline_orphans_exhausted` | 承認で基準画像の次の版のファイルを作ろうとして、既にあるファイル（前に落ちた承認の孤児）に 5 つ続けて当たった（`baselineKey`、`skipped` に飛ばしたファイルのパスと作成時刻）。同じ結果の承認が何度押しても失敗する、という問い合わせで見つかる | 同じ鍵の承認が 6 件以上同時に進んでいたのでなければ、承認し直しても直らない。`skipped` のファイルのうち、作ってから 1 時間を過ぎたものを、デプロイ担当が `gcloud storage rm gs://vg-example-123456-baselines/<パス> --impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` で消してから承認し直す。1 時間を過ぎていないものがあれば、過ぎるまで待つ（待つ間に承認し直しても直らない）。承認は、ファイルを作ってから 10 分を超えた試行では書かないので、1 時間を過ぎたファイルを指す版が後からコミットされることはない。消すのは `skipped` に出たパスだけ（パスにはサイト id が入るので、issue には書かない）。消す前に Console で `baselines/<baselineKey>` の `version`・`object` を確かめ、`object` と同じパスと、`version` 以下の番号のパスは除く（`skipped` を記録した後に、同時に進んでいた承認がそのファイルを現行の版にしていることがあるため）。作成時刻が `unknown` のパスは既に消えているので触らない。`skipped` には、写しの応答が失われてクライアントがやり直したときの、承認自身が作ったファイルが入ることもある（それも孤児なので同じ条件で消してよい） |
| `decision_failed`（ERROR） | 判断の記録の途中で例外になった（`runId`、`scope`、`resultId`（ID の形でなければ null）、一括承認なら要求の中の `index`、`message`）。画面には「記録できたか確かめられませんでした」と出る | 記録できたかは、比較の画面 `/runs/<runId>/results/<resultId>` の判断の記録で確かめる。`message` が Firestore・GCS の一時的な失敗なら、利用者に開き直して送り直してもらう。`message` が「結果の baselineKey（…）が」で始まるなら取り込みの不具合で、送り直しても直らないので issue にする（結果の ID とサイトは issue に書かない） |
| `origin_rejected`（WARNING） | 状態を変える要求の `Origin` が画面自身の origin（`https://<Host>`）と違ったので 403 にした（`origin`、`host`、`path`） | 利用者が「この操作は受け付けられません」と言うときは、`host` が開いた run.app の URL か、`origin` が `null` でないかを見る。外のサイトが利用者のブラウザから送らせても出るので、アラートにはしない |
| `audit_emit_failed`（WARNING） | 承認（`auditId` 付き）かデプロイ記録（`deploymentId` 付き）は記録できたが、直後の監査ログの 1 行を出せなかったか、出した後に印（`auditPending`）を外せなかった。デプロイ記録で、記録を読み直せなかったとき（`error` が読み取りの失敗か `schema_mismatch`）は、使えなくなった「前」の DM も送られない（記録の時刻を読めないため）。印が残る（出した後なら、出し直しで同じ承認がもう 1 行出る） | 対処は要らない。次の完了確認が `reemitted: true` 付きで出し直す（P4 までは手で起動した完了確認だけ）。同じ日に何件も出ていれば、`error` で切り分ける。`schema_mismatch`・`audit_id_mismatch` なら、書いた文書が読み取りのスキーマに合わないコードの不具合。それ以外なら Firestore の一時的な障害か stdout への書き出し（その間の承認は `reemitted` の行だけで監査ログに入る） |
| `deployment_failed`（ERROR） | 「本番に出した」の記録の途中で例外になった（`siteId`、`message`）。画面には「記録できたか確かめられませんでした」と出る | 記録できたかは、判定の画面 `/sites/<siteId>/release` の最新のデプロイ記録で確かめる。`message` が Firestore の一時的な失敗なら、押し直してもらう（記録できたか分からないときに戻る画面は同じ冪等キーを引き継ぐので、1 本目が記録されていても押し直しは 1 件にまとまる。画面を開き直すとキーが変わるので、開き直したら最新の記録を確かめてから押す）。`message` が zod の検証エラー（`runs`・`runSummaries`・`approvals` の欄の名前が出る）なら、判定に使う文書の形が崩れていて、直すまで判定の画面も記録も止まる（崩れた文書を外して「大丈夫」に倒さないため）。`web_error` に同じ文書の崩れが出ていれば同じ原因。「が指す deployments」で始まるなら `deploymentGuards/<siteId>` が指す記録が無く、手で消されたものを疑う |
| `before_unreadable`（WARNING） | 記録の後に、使えなくなった「前」を探したとき、読めない「前」の run を飛ばした（`runId`）。その「前」を撮った人に DM は届いていない | `runs/<runId>` の形。DM は送り直さない（その「前」で「後」を押すと拒否されて気づける） |
| `before_lookup_failed`（WARNING） | 記録の後に、使えなくなった「前」を探す問い合わせが失敗した（`deploymentId`、`error`）。「前」を撮った人に DM は届いていない | `error` が `FAILED_PRECONDITION` ならインデックス（`runs` の `kind` + `siteIds` + `env` + `startedAt`）の不足。DM は送り直さない |
| `post_commit_timeout`（WARNING） | 記録の後の監査ログ・投稿・DM が 120 秒で終わらず、打ち切って応答した（`deploymentId`） | Mattermost の応答の遅さ。迂回の投稿と監査ログは印が残っていれば完了確認が送り直す。本人あてと「前」の DM は送り直さない |
| `bypass_mark_failed`（WARNING） | 迂回の投稿は送れたが、送った印（`notifyPending`）を外せなかった（`deploymentId`） | 対処は要らない。1 時間後からの完了確認が同じ投稿をもう一度送る（完了確認の送り直しで同じことが起きたときは `notify_resend_error` になる） |

#### 承認したのに基準が変わらない

「本番の更新前後チェックで承認したのに、翌朝また変化ありになった」という問い合わせは、その結果の `approvals` の `baselineKept`（監査ログの `approval` の行にもある）を見ます。`before_mismatch` は「前」が基準の画像と違っていたか、「前」の時点で基準画像が無かった、`advanced` は「前」を撮った後に基準が動いていた、`exists` は既に基準があった、`missing_after` は「後」に無いページで、どれも基準を更新していません。

### 監査ログを見る

承認・デプロイ記録と、サービスアカウントを誰がいつ借りたか（`vg-tf-admin` を含む）の記録は、ロックしたログバケット `vg-audit` に 400 日残ります（計画 4 章）。運用チーム（デプロイ担当を含む）は、自分のアカウントで `_AllLogs` のビューを読みます。`--freshness` の既定は 1 日なので、遡る日数を付けます。

```sh
gcloud logging read 'jsonPayload.event="approval" OR jsonPayload.event="deployment"' --project=vg-example-123456 \
  --bucket=vg-audit --location=asia-northeast1 --view=_AllLogs --freshness=30d
gcloud logging read 'protoPayload.serviceName="iamcredentials.googleapis.com"' --project=vg-example-123456 \
  --bucket=vg-audit --location=asia-northeast1 --view=_AllLogs --freshness=30d \
  --format='table(timestamp,protoPayload.authenticationInfo.principalEmail,resource.labels.email_id,protoPayload.methodName)'
```

- 承認の行は監査 ID（`jsonPayload.auditId`）、デプロイ記録の行は記録の ID（`jsonPayload.deploymentId`）で重複を見分けます。毎朝の完了確認が、出し損ねた行を `reemitted: true` を付けて出し直すためです（計画 2.4）
- 借用の記録の `principalEmail` が借りた人、`email_id` が借りられた SA です。人で絞るときは、フィルタに `AND protoPayload.authenticationInfo.principalEmail="<メール>"` を足します
- 借用の記録が空のときは、「読めない」と「借用が無い」を見分けるため、先に直近の `scripts/deploy.sh` での借用（誰のものでもよい）が出ることを確かめます。`--freshness` は直近のデプロイが入る日数にします。出なければ読めていないので、デプロイ担当が `--impersonate-service-account=vg-tf-admin@vg-example-123456.iam.gserviceaccount.com` を付けて読みます（借りた分だけ、自分の借用の行が増えます）。借りて読んでも出なければ、記録そのものが止まっています。段 D の「Policy Analyzer で見えないもの」の監査の設定と、`gcloud logging sinks describe vg-audit --project=vg-example-123456` を確かめます
- 限界: 監査ログが守るのは、入った行を消せないことまでです。次の行は偽れるか、残りません（計画 4 章「監査ログ」）
  - Firestore に書けるサービスアカウントの中のコードは、出し直しを通して偽の承認・デプロイ記録の行を足せます
  - `vg-ops`・`vg-web` が stdout に出す素の文字列に、外から来た改行と JSON が入ると、偽の行が入りえます（#179）
  - ログを直接書ける主体（`vg-launcher`、`vg-tf-admin`）は、リソースを名乗った行を書けます
  - 廃止予定の IAM API の `signJwt`・`signBlob` で SA に署名させた操作は、借用の記録に残りません。その JWT で `vg-tf-admin` として行った操作の記録は、主体が `vg-tf-admin` になり、デプロイ担当のどちらかはたどれません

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

4. 段 D の全てのロールの表、Policy Analyzer の結果（組織管理者に依頼）、段 D の「Policy Analyzer で見えないもの」をもう一度出し、外した人や知らない主体が無いことを確かめます。あわせて、次の 2 つを見ます。
   - 「監査ログを見る」の借用の記録で、外した人の借用が外した後に無いこと（`principalEmail` で絞ります）。外した直後は確かめられる時間が短いので、替えた担当が、運用チームの非公開の予定（カレンダーなど）に 7 日後の確認を入れ、その日にもう一度見ます。公開リポジトリの issue には、担当者のメールなどを書きません
   - 組織管理者に、`users_group` と `ops_group` の参加の設定（2 章の前提）を見てもらうこと。招待だけになっていなかったなら、2 つのグループの今のメンバーを、運用チームが把握している顔ぶれと突き合わせます（自分で入った人は、設定を直しても残り、Policy Analyzer にも出ないため）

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
- 付けなかった閾値は、その run を取り込んだときの設定の値を使います。今の `config/sites` は読みません。閾値を何も付けなければ、取り込みと同じ判定になります（判定が変わるページは 0 件）。ただし比較は手元の checkout のコードで行うので、これが成り立つのは、その run を取り込んだイメージと同じ commit で実行したときです。出力の 1 行目に、その run を取り込んだイメージのダイジェスト（`取り込んだイメージ sha256:…`）を出します。イメージと commit の対応は記録していないので、閾値を変えて試す前に、閾値を付けずに 1 回実行し、判定が変わるページが 0 件であることを確かめます。0 件でなければ、手元の比較のコード（差分の計算、その依存の版、閾値の既定値）が取り込みのときと違います。`git log -- packages/shared/src/diff.ts packages/shared/src/config.ts pnpm-lock.yaml` で変わった commit を確かめ、run の日付より前の最後の main の commit に合わせてから試します。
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
