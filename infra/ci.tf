# 運用する組織の複製の CI。GitHub の無料のプランの private なリポジトリでは Actions の時間が限られるので、PR のサイト設定の確認を Cloud Build で行う。
# 型検査と単体テストを流さないのは、複製が upstream から変えるのは config/ だけで、コードは upstream の CI を通っているため
locals {
  ci_count = var.ci == null ? 0 : 1
}

resource "google_project_service" "cloudbuild" {
  count              = local.ci_count
  project            = var.project_id
  service            = "cloudbuild.googleapis.com"
  disable_on_destroy = false
  depends_on         = [google_project.vg]
}

# API を有効にすると作られる旧来の Cloud Build の SA から builds.builder を外す。残すと logging.logEntries.create と
# storage.objects.create をプロジェクト全体に持ち、監査ログの sink が絞る送り元を名乗って行を書ける（runbook 2 章の Policy Analyzer の確認）
resource "google_project_iam_member_remove" "cloudbuild_legacy" {
  count      = local.ci_count
  project    = var.project_id
  role       = "roles/cloudbuild.builds.builder"
  member     = "serviceAccount:${local.project_number}@cloudbuild.gserviceaccount.com"
  depends_on = [google_project_service.cloudbuild]
}

# PR のコードを動かす SA。持つのはログのバケットへの書き込みだけにする
resource "google_service_account" "ci" {
  count        = local.ci_count
  account_id   = "vg-ci-build"
  display_name = "vg-ci-build（複製の PR のサイト設定の確認）"
  depends_on   = [google_project_service.apis]
}

# ログを Cloud Logging（CLOUD_LOGGING_ONLY）に書かないのは、vg-ci-build に logging.logWriter が要り、PR のコードが監査ログの行を名乗れるため。
# 保持のポリシーを付けないのは、付けたバケットには Cloud Build がログを書けないため（https://docs.cloud.google.com/build/docs/securing-builds/store-view-build-logs ）
resource "google_storage_bucket" "ci_logs" {
  count                       = local.ci_count
  name                        = "${var.project_id}-ci-logs"
  location                    = local.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = true
  soft_delete_policy {
    retention_duration_seconds = 0
  }
  lifecycle_rule {
    action {
      type = "Delete"
    }
    condition {
      age = 30
    }
  }
  depends_on = [google_project_service.apis]
}

# storage.admin（ドキュメントの例）にしないのは、バケットの公開の設定と IAM まで変えられるため。objectCreator にしないのは、
# Cloud Build がログのオブジェクトを書き直すので、上書きできないとビルドが動かないまま失敗するため。legacyBucketReader が無いと、ビルドを受け付けない
resource "google_storage_bucket_iam_member" "ci_logs" {
  for_each = var.ci == null ? toset([]) : toset(["roles/storage.objectAdmin", "roles/storage.legacyBucketReader"])
  bucket   = google_storage_bucket.ci_logs[0].name
  member   = google_service_account.ci[0].member
  role     = each.value
}

resource "google_cloudbuildv2_repository" "ci" {
  count             = local.ci_count
  location          = local.region
  name              = "vg"
  parent_connection = var.ci.connection
  remote_uri        = var.ci.remote_uri
  depends_on        = [google_project_service.cloudbuild]
}

resource "google_cloudbuild_trigger" "ci" {
  count           = local.ci_count
  location        = local.region
  name            = "vg-ci"
  service_account = google_service_account.ci[0].id
  # include_build_logs で GitHub の Checks にログを出さないのは、vg-ci-build にプロジェクトの logging.viewer が要り、PR のコードが全てのログを読めるため

  repository_event_config {
    repository = google_cloudbuildv2_repository.ci[0].id
    pull_request {
      branch = "^main$"
      # 複製に書けない人（Read だけの業務システムの開発者など）の PR は、複製に書けるメンバーが /gcbrun とコメントするまで動かさない
      comment_control = "COMMENTS_ENABLED_FOR_EXTERNAL_CONTRIBUTORS_ONLY"
    }
  }

  build {
    timeout     = "600s"
    logs_bucket = "gs://${google_storage_bucket.ci_logs[0].name}"
    options {
      logging = "GCS_ONLY"
    }
    step {
      # packages/capture/Dockerfile の deps と同じイメージ
      name = "node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f"
      env  = ["COREPACK_ENABLE_DOWNLOAD_PROMPT=0"]
      # check ではなく build にするのは、scripts/deploy.sh と同じ検証にして、マージした後のデプロイで初めて止まらないようにするため
      # PR のコードを動かす前に .git を消すのは、取得に使った GitHub の token が .git の設定に残りうるため
      script = <<-EOT
        set -eu
        rm -rf .git
        corepack enable
        pnpm install --frozen-lockfile --filter "@vg/capture..."
        pnpm vg config build --out /tmp/sites.json
      EOT
    }
  }

  depends_on = [google_storage_bucket_iam_member.ci_logs, google_project_iam_member_remove.cloudbuild_legacy]
}
