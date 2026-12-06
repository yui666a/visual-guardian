locals {
  # 変数にしないのは、同じ値を持つ scripts/deploy.sh・build-base.sh と食い違わないようにするため
  region = "asia-northeast1"

  sites_dir = "${path.module}/../config/sites"
  # set ではなく id をキーにした map で組むのは、2 つのファイルが同じ id を書いたときに黙って 1 件にまとめず、エラーにするため
  sites = {
    for f in fileset(local.sites_dir, "*.yaml") : yamldecode(file("${local.sites_dir}/${f}")).id => f
    if f != "example.yaml"
  }
  site_ids = toset(keys(local.sites))

  project_number = var.create_project ? google_project.vg[0].number : data.google_project.vg[0].number

  apis = toset([
    "run.googleapis.com",
    "workflows.googleapis.com",
    "workflowexecutions.googleapis.com",
    "cloudscheduler.googleapis.com",
    "firestore.googleapis.com",
    "secretmanager.googleapis.com",
    "artifactregistry.googleapis.com",
    "iap.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "logging.googleapis.com",
    "monitoring.googleapis.com",
    "billingbudgets.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "storage.googleapis.com",
    # 計画 4 章の一覧に無いが足すのは、google_project が plan と apply のたびに請求先の情報を Cloud Billing API で読み、
    # vg-tf-admin の認証情報ではこのプロジェクトの API として使われるため
    "cloudbilling.googleapis.com",
  ])

  registry = "${local.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.vg.repository_id}"
}

resource "google_project" "vg" {
  count           = var.create_project ? 1 : 0
  project_id      = var.project_id
  name            = var.project_id
  billing_account = var.billing_account
  folder_id       = var.folder_id
  org_id          = var.org_id
}

data "google_project" "vg" {
  count      = var.create_project ? 0 : 1
  project_id = var.project_id
}

resource "google_project_service" "apis" {
  for_each           = local.apis
  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
  depends_on         = [google_project.vg]
}

resource "google_artifact_registry_repository" "vg" {
  repository_id = "vg"
  location      = local.region
  format        = "DOCKER"

  cleanup_policies {
    id     = "delete-old"
    action = "DELETE"
    condition {
      older_than = "2592000s"
    }
  }
  cleanup_policies {
    id     = "keep-recent"
    action = "KEEP"
    most_recent_versions {
      keep_count = 10
    }
  }
  # 撮影ジョブのイメージは FROM でダイジェストを指すので、ベースイメージは古くても消さない
  cleanup_policies {
    id     = "keep-base"
    action = "KEEP"
    condition {
      package_name_prefixes = ["vg-capture-base"]
    }
  }

  depends_on = [google_project_service.apis]
}

resource "google_storage_bucket" "capture" {
  name                        = "${var.project_id}-capture"
  location                    = local.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  soft_delete_policy {
    retention_duration_seconds = 0
  }
  lifecycle_rule {
    action {
      type = "Delete"
    }
    condition {
      age = 7
    }
  }
  depends_on = [google_project_service.apis]
}

resource "google_storage_bucket" "artifacts" {
  name                        = "${var.project_id}-artifacts"
  location                    = local.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  soft_delete_policy {
    retention_duration_seconds = 0
  }
  lifecycle_rule {
    action {
      type = "Delete"
    }
    condition {
      age            = 90
      matches_prefix = ["public/"]
    }
  }
  lifecycle_rule {
    action {
      type = "Delete"
    }
    condition {
      age            = 30
      matches_prefix = ["confidential/"]
    }
  }
  depends_on = [google_project_service.apis]
}

resource "google_storage_bucket" "baselines" {
  name                        = "${var.project_id}-baselines"
  location                    = local.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  soft_delete_policy {
    retention_duration_seconds = 0
  }
  depends_on = [google_project_service.apis]
}

# lifecycle を付けないのは、使用中の世代（sites/active が指すもの）まで日数で消えるため。古い世代は scripts/deploy.sh が消す
resource "google_storage_bucket" "config" {
  name                        = "${var.project_id}-config"
  location                    = local.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  soft_delete_policy {
    retention_duration_seconds = 0
  }
  depends_on = [google_project_service.apis]
}

resource "google_storage_bucket" "tfstate" {
  name                        = "${var.project_id}-tfstate"
  location                    = local.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  soft_delete_policy {
    retention_duration_seconds = 0
  }
  versioning {
    enabled = true
  }
  depends_on = [google_project_service.apis]
}

resource "google_storage_managed_folder" "capture_in" {
  for_each      = local.site_ids
  bucket        = google_storage_bucket.capture.name
  name          = "${each.key}/in/"
  force_destroy = true
}

resource "google_storage_managed_folder" "capture_out" {
  for_each      = local.site_ids
  bucket        = google_storage_bucket.capture.name
  name          = "${each.key}/out/"
  force_destroy = true
}

resource "google_workflows_workflow" "vg_run" {
  name            = "vg-run"
  region          = local.region
  service_account = google_service_account.launcher.id
  source_contents = file("${path.module}/workflows/vg-run.yaml")
  depends_on      = [google_project_service.apis]
}

locals {
  schedules = {
    "vg-daily"       = { schedule = "0 3 * * *", argument = { kind = "daily", env = "prod" } }
    "vg-check-daily" = { schedule = "0 5,17 * * *", argument = { kind = "check-daily", env = "prod" } }
  }
}

resource "google_cloud_scheduler_job" "schedules" {
  for_each = local.schedules
  name     = each.key
  region   = local.region
  schedule = each.value.schedule
  # 指定しないと UTC で動く
  time_zone = "Asia/Tokyo"
  # スタブの vg-run は siteId を必須にしていて Scheduler の引数（kind・env）では動かないので、本物に置き換えるまで（vg-daily は P2、vg-check-daily は P4）止めておく
  paused = true

  http_target {
    http_method = "POST"
    uri         = "https://workflowexecutions.googleapis.com/v1/${google_workflows_workflow.vg_run.id}/executions"
    body        = base64encode(jsonencode({ argument = jsonencode(each.value.argument) }))
    oauth_token {
      service_account_email = google_service_account.scheduler.email
      scope                 = "https://www.googleapis.com/auth/cloud-platform"
    }
  }

  depends_on = [google_project_service.apis]
}
