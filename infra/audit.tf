resource "google_logging_project_bucket_config" "audit" {
  project        = var.project_id
  location       = local.region
  bucket_id      = "vg-audit"
  retention_days = 400
  locked         = true
  depends_on     = [google_project_service.apis]
}

locals {
  # 括弧の中に足すので、先頭の OR を含める
  audit_login = var.mattermost_login == null ? "" : " OR jsonPayload.event=\"web_login\" OR jsonPayload.event=\"web_login_rejected\" OR jsonPayload.event=\"web_logout\""
  # vg-ingest・撮影ジョブを入れないのは、信頼しないページや撮影の出力を扱い、同じ event の行を stdout に出しうるため。
  # 名前をリソースの属性から取らないのは、vg-web と vg-ops を sink の後に新しい版にする依存（run.tf）と循環するため
  audit_app = "(jsonPayload.event=\"approval\" OR jsonPayload.event=\"deployment\" OR jsonPayload.event=\"site_config_changed\"${local.audit_login}) AND ((resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.web_name}\") OR (resource.type=\"cloud_run_job\" AND resource.labels.job_name=\"vg-ops\"))"
  # vg-tf-admin に限らないのは、owner は別の SA の tokenCreator を自分に付けてから借りられるため。logName をプロジェクト番号で書かないのは、保存される logName はプロジェクト ID で、番号では一致しないため。
  # 廃止予定の IAM API の signJwt・signBlob を条件に入れないのは、IAM の監査ログのページがこの 2 つを監査ログを出さないメソッドに挙げているため（https://docs.cloud.google.com/iam/docs/audit-logging ）
  audit_data_access = "logName=\"projects/${var.project_id}/logs/cloudaudit.googleapis.com%2Fdata_access\" AND (protoPayload.serviceName=\"iamcredentials.googleapis.com\" OR protoPayload.serviceName=\"secretmanager.googleapis.com\")"
  # ほかのバケットの分を送らないのは、撮影のたびに数千件の書き込みがあり、消せないバケットに要らない行がたまるため
  audit_config_write = "logName=\"projects/${var.project_id}/logs/cloudaudit.googleapis.com%2Fdata_access\" AND protoPayload.serviceName=\"storage.googleapis.com\" AND resource.type=\"gcs_bucket\" AND resource.labels.bucket_name=\"${google_storage_bucket.config.name}\""
}

resource "google_logging_project_sink" "audit" {
  name        = "vg-audit"
  destination = "logging.googleapis.com/${google_logging_project_bucket_config.audit.id}"
  # Logging のクエリは OR が AND より強く結びつくので、括弧を外すとどれも届かない
  filter     = "(${local.audit_app}) OR (${local.audit_data_access}) OR (${local.audit_config_write})"
  depends_on = [google_project_service.apis]
}

# Cloud Run が自動で残す要求のログは URL のクエリを含み、callback の行には code と state が入るため、運用チームの全員が読める _Default に残さない。
# パスの全体で比べるのは、部分の一致にすると、クエリに同じ文字列を付けるだけで、誰でも自分の要求をログから消せるため
resource "google_logging_project_exclusion" "login_callback" {
  count       = var.mattermost_login == null ? 0 : 1
  name        = "vg-login-callback"
  description = "Mattermost のログインの戻り先の要求のログ（URL に code と state が入る）"
  filter      = "logName=\"projects/${var.project_id}/logs/run.googleapis.com%2Frequests\" AND resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.web_name}\" AND httpRequest.requestUrl=~\"^https://[^/?]+/auth/callback([?]|$)\""
  depends_on  = [google_project_service.apis]
  # 無いと、IAP に戻すときに service より先に除外が消え、残っている版への戻りの URL がログに残る
  lifecycle {
    create_before_destroy = true
  }
}

data "google_iam_policy" "audit_view" {
  binding {
    role    = "roles/logging.viewAccessor"
    members = [var.ops_group]
  }
}

# _member・_binding にしないのは、ログビューは Policy Analyzer の分析の対象外で、Terraform の外の付与（条件付き・別のロール）を apply で外すしかないため
resource "google_logging_log_view_iam_policy" "audit_view" {
  parent      = "projects/${var.project_id}"
  location    = local.region
  bucket      = google_logging_project_bucket_config.audit.bucket_id
  name        = "_AllLogs"
  policy_data = data.google_iam_policy.audit_view.policy_data
  depends_on  = [google_project_service.apis]
}

# iamcredentials.googleapis.com で設定しないのは、単独では有効にできず、IAM API の DATA_READ で GenerateAccessToken などが記録されるため
resource "google_project_iam_audit_config" "iam" {
  project = var.project_id
  service = "iam.googleapis.com"
  audit_log_config {
    log_type = "DATA_READ"
  }
  depends_on = [google_project_service.apis]
}

# ADMIN_READ（GetSecret・ListSecrets など）を有効にしないのは、値に届かないメタデータの読み取りで、運用チームの日々の操作が混ざって量が増えるため。
# 上の iam と for_each にまとめないのは、state の移動（moved）が要り、移し損ねると借用の記録の設定が destroy されるため
resource "google_project_iam_audit_config" "secretmanager" {
  project = var.project_id
  service = "secretmanager.googleapis.com"
  audit_log_config {
    log_type = "DATA_READ"
  }
  depends_on = [google_project_service.apis]
}

# バケットを絞らないのは、監査の設定がプロジェクトとサービスの単位でしか書けないため（https://docs.cloud.google.com/logging/docs/audit/configure-data-access ）。
# DATA_READ を有効にしないのは、撮影と画面の画像の読み取りで量が増え、設定を誰が変えたかを追うのには要らないため
resource "google_project_iam_audit_config" "storage" {
  project = var.project_id
  service = "storage.googleapis.com"
  audit_log_config {
    log_type = "DATA_WRITE"
  }
  depends_on = [google_project_service.apis]
}
