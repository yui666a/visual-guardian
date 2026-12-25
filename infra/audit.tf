resource "google_logging_project_bucket_config" "audit" {
  project        = var.project_id
  location       = local.region
  bucket_id      = "vg-audit"
  retention_days = 400
  locked         = true
  depends_on     = [google_project_service.apis]
}

locals {
  # vg-ingest・撮影ジョブを入れないのは、信頼しないページや撮影の出力を扱い、同じ event の行を stdout に出しうるため。
  # 名前をリソースの属性から取らないのは、vg-web と vg-ops を sink の後に新しい版にする依存（run.tf）と循環するため
  audit_app = "(jsonPayload.event=\"approval\" OR jsonPayload.event=\"deployment\" OR jsonPayload.event=\"site_config_changed\") AND ((resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.web_name}\") OR (resource.type=\"cloud_run_job\" AND resource.labels.job_name=\"vg-ops\"))"
  # vg-tf-admin に限らないのは、owner は別の SA の tokenCreator を自分に付けてから借りられるため。logName をプロジェクト番号で書かないのは、保存される logName はプロジェクト ID で、番号では一致しないため。
  # 廃止予定の IAM API の signJwt・signBlob を条件に入れないのは、IAM の監査ログのページがこの 2 つを監査ログを出さないメソッドに挙げているため（https://docs.cloud.google.com/iam/docs/audit-logging ）
  audit_data_access = "logName=\"projects/${var.project_id}/logs/cloudaudit.googleapis.com%2Fdata_access\" AND (protoPayload.serviceName=\"iamcredentials.googleapis.com\" OR protoPayload.serviceName=\"secretmanager.googleapis.com\")"
}

resource "google_logging_project_sink" "audit" {
  name        = "vg-audit"
  destination = "logging.googleapis.com/${google_logging_project_bucket_config.audit.id}"
  # Logging のクエリは OR が AND より強く結びつくので、括弧を外すと両方とも届かない
  filter     = "(${local.audit_app}) OR (${local.audit_data_access})"
  depends_on = [google_project_service.apis]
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
