resource "google_service_account" "ops" {
  account_id   = "vg-ops"
  display_name = "vg-ops（準備・取り込み・集計・後始末）"
  depends_on   = [google_project_service.apis]
}

resource "google_service_account" "cap" {
  for_each     = local.slots
  account_id   = "vg-cap-${each.key}"
  display_name = "vg-cap-${each.key}（枠 ${each.key} の撮影）"
  depends_on   = [google_project_service.apis]
}

resource "google_service_account" "launcher" {
  account_id   = "vg-launcher"
  display_name = "vg-launcher（Workflows vg-run）"
  depends_on   = [google_project_service.apis]
}

resource "google_service_account" "scheduler" {
  account_id   = "vg-scheduler"
  display_name = "vg-scheduler（Scheduler からの起動）"
  depends_on   = [google_project_service.apis]
}

resource "google_service_account" "web" {
  account_id   = "vg-web"
  display_name = "vg-web（画面）"
  depends_on   = [google_project_service.apis]
}

resource "google_service_account" "tf_admin" {
  account_id   = "vg-tf-admin"
  display_name = "vg-tf-admin（terraform apply と scripts/deploy.sh）"
  depends_on   = [google_project_service.apis]
}

# --- カスタムロール ---

resource "google_project_iam_custom_role" "exec_canceller" {
  role_id     = "vgExecCanceller"
  title       = "vg: 撮影ジョブの実行の取り消し"
  permissions = ["run.executions.get", "run.executions.list", "run.executions.cancel"]
  depends_on  = [google_project_service.apis]
}

resource "google_project_iam_custom_role" "job_watcher" {
  role_id     = "vgJobWatcher"
  title       = "vg: 撮影ジョブの実行の状態の確認"
  permissions = ["run.executions.get", "run.operations.get"]
  depends_on  = [google_project_service.apis]
}

# 値を読む secretmanager.versions.access は含めない（運用チームはシークレットを作れるが読めない）。
# secretmanager.secrets.update を含めないのは、パスワードの使い道を確かめた印（annotation vg-pin）を書けるのを、デプロイ担当だけにするため
resource "google_project_iam_custom_role" "secret_editor" {
  role_id = "vgSecretEditor"
  title   = "vg: シークレットの作成と版の追加"
  permissions = [
    "secretmanager.secrets.create",
    "secretmanager.secrets.get",
    "secretmanager.secrets.list",
    "secretmanager.versions.add",
    "secretmanager.versions.list",
    "secretmanager.versions.get",
  ]
  depends_on = [google_project_service.apis]
}

# --- プロジェクト単位の付与 ---

locals {
  project_roles = merge(
    {
      "ops/datastore.user"          = { member = google_service_account.ops.member, role = "roles/datastore.user" }
      "ops/workflows.viewer"        = { member = google_service_account.ops.member, role = "roles/workflows.viewer" }
      "launcher/jobWatcher"         = { member = google_service_account.launcher.member, role = google_project_iam_custom_role.job_watcher.id }
      "launcher/datastore.user"     = { member = google_service_account.launcher.member, role = "roles/datastore.user" }
      "launcher/logging.logWriter"  = { member = google_service_account.launcher.member, role = "roles/logging.logWriter" }
      "scheduler/workflows.invoker" = { member = google_service_account.scheduler.member, role = "roles/workflows.invoker" }
      "web/datastore.user"          = { member = google_service_account.web.member, role = "roles/datastore.user" }
      "web/workflows.invoker"       = { member = google_service_account.web.member, role = "roles/workflows.invoker" }
      "tf_admin/owner"              = { member = google_service_account.tf_admin.member, role = "roles/owner" }
      "ops_group/secretEditor"      = { member = var.ops_group, role = google_project_iam_custom_role.secret_editor.id }
    },
    # 基本ロール（編集者・オーナー）と run.developer を付けないのは、run.jobs.runWithOverrides で環境変数を差し込み Secret を読めるため
    { for r in [
      "roles/run.viewer",
      "roles/workflows.invoker",
      "roles/workflows.viewer",
      "roles/datastore.viewer",
      "roles/storage.objectViewer",
      "roles/logging.viewer",
      "roles/monitoring.editor",
      "roles/cloudscheduler.viewer",
      "roles/serviceusage.serviceUsageConsumer",
    ] : "ops_group/${r}" => { member = var.ops_group, role = r } },
  )
}

resource "google_project_iam_member" "project" {
  for_each = local.project_roles
  project  = var.project_id
  member   = each.value.member
  role     = each.value.role
}

# シークレットごとに付けないのは、シークレットを Terraform の外で手で作るため
resource "google_project_iam_member" "cap_secrets" {
  for_each = {
    for pair in setproduct(local.slots, ["roles/secretmanager.secretAccessor", "roles/secretmanager.viewer"]) :
    "${pair[0]}/${pair[1]}" => { slot = pair[0], role = pair[1] }
  }
  project = var.project_id
  member  = google_service_account.cap[each.value.slot].member
  role    = each.value.role
  condition {
    title = "vg-${each.value.slot} のシークレットだけ"
    # 条件の resource.name はプロジェクト番号で書く（プロジェクト ID では一致しない）
    expression = "resource.name.startsWith(\"projects/${local.project_number}/secrets/vg-${each.value.slot}-\")"
  }
}

# Compute Engine の既定の SA の editor を付けたままにしないのは、どのリソースもこの SA を使わないのに、logging.logEntries.create・
# storage.objects.create・run.jobs.update などを持ち、SA を指定せずに作った実行がこの権限で動くため（runbook 2 章の Policy Analyzer の確認）。
# ほかのプロジェクトの IAM の付与に依存させるのは、この削除はロックを取らずにポリシーを書き換え、同じ apply の付与と競合しうるため
resource "google_project_iam_member_remove" "compute_default_editor" {
  project    = var.project_id
  role       = "roles/editor"
  member     = "serviceAccount:${local.project_number}-compute@developer.gserviceaccount.com"
  depends_on = [google_project_service.apis, google_project_iam_member.project, google_project_iam_member.cap_secrets, google_project_iam_audit_config.iam, google_project_iam_audit_config.secretmanager, google_project_iam_audit_config.storage, google_project_iam_member_remove.cloudbuild_legacy, google_project_service.compute]
}

# --- シークレット単位の付与（mattermost-bot-token と notify-webhook-url は runbook の手順で手で作る） ---

resource "google_secret_manager_secret_iam_member" "token_ops" {
  secret_id = "mattermost-bot-token"
  member    = google_service_account.ops.member
  role      = "roles/secretmanager.secretAccessor"
}

resource "google_secret_manager_secret_iam_member" "token_web" {
  secret_id = "mattermost-bot-token"
  member    = google_service_account.web.member
  role      = "roles/secretmanager.secretAccessor"
}

# mattermost-bot-token への付与と 1 つにして付け替えないのは、apply が途中で失敗した後に取りやめると、残った古い付与の削除と同じ付与の作成が競合し、
# 付与が消えたまま終わりうるため。create_before_destroy が無いと、Mattermost に戻すときに Job と service より先に付与が消え、前の版の新しいインスタンスが起動できない
resource "google_secret_manager_secret_iam_member" "webhook_ops" {
  count     = var.notify_webhook_url_version == null ? 0 : 1
  secret_id = "notify-webhook-url"
  member    = google_service_account.ops.member
  role      = "roles/secretmanager.secretAccessor"
  lifecycle {
    create_before_destroy = true
  }
}

resource "google_secret_manager_secret_iam_member" "webhook_web" {
  count     = var.notify_webhook_url_version == null ? 0 : 1
  secret_id = "notify-webhook-url"
  member    = google_service_account.web.member
  role      = "roles/secretmanager.secretAccessor"
  lifecycle {
    create_before_destroy = true
  }
}

# Mattermost のログインのシークレット（runbook の手順で手で作り、切り替えの前に同じ付与を手で付けておく）。
# create_before_destroy が無いと、IAP に戻すときに service より先に付与が消え、前の版の新しいインスタンスが起動できない
resource "google_secret_manager_secret_iam_member" "web_login" {
  for_each  = toset([for s in local.login_secrets : s.secret])
  secret_id = each.key
  member    = google_service_account.web.member
  role      = "roles/secretmanager.secretAccessor"
  lifecycle {
    create_before_destroy = true
  }
}

# --- バケット単位の付与 ---

locals {
  bucket_roles = {
    "ops/capture"   = { bucket = google_storage_bucket.capture.name, member = google_service_account.ops.member, role = "roles/storage.objectAdmin" }
    "ops/artifacts" = { bucket = google_storage_bucket.artifacts.name, member = google_service_account.ops.member, role = "roles/storage.objectAdmin" }
    "ops/baselines" = { bucket = google_storage_bucket.baselines.name, member = google_service_account.ops.member, role = "roles/storage.objectAdmin" }
    "ops/config"    = { bucket = google_storage_bucket.config.name, member = google_service_account.ops.member, role = "roles/storage.objectViewer" }
    "web/artifacts" = { bucket = google_storage_bucket.artifacts.name, member = google_service_account.web.member, role = "roles/storage.objectViewer" }
    "web/baselines" = { bucket = google_storage_bucket.baselines.name, member = google_service_account.web.member, role = "roles/storage.objectAdmin" }
  }
}

resource "google_storage_bucket_iam_member" "buckets" {
  for_each = local.bucket_roles
  bucket   = each.value.bucket
  member   = each.value.member
  role     = each.value.role
}

# 値を読む versions.access と、シークレットを作る・消す・付与を変える権限は含めない。secrets.update は annotation だけに絞れず、
# 期限を付けて消すこともできるが、入れ物は apply で、値は画面からの入れ直しで戻るので受け入れる
resource "google_project_iam_custom_role" "web_site_secret_writer" {
  role_id = "vgWebSiteSecretWriter"
  title   = "vg: 枠の本番の Basic 認証の値と送り先の書き込み"
  permissions = [
    "secretmanager.secrets.get",
    "secretmanager.secrets.update",
    "secretmanager.versions.add",
    "secretmanager.versions.list",
    "secretmanager.versions.disable",
  ]
  depends_on = [google_project_service.apis]
}

# プロジェクトの単位や名前の条件で付けないのは、ロールと本番以外の Basic 認証のシークレットに書かせないため
resource "google_secret_manager_secret_iam_member" "web_slot_basic" {
  for_each  = google_secret_manager_secret.slot_basic
  secret_id = each.value.id
  role      = google_project_iam_custom_role.web_site_secret_writer.id
  member    = google_service_account.web.member
}

# 画面は、設定の世代を置いて切り替える。sites/ の全体に objectUser を付けないのは、置いた世代を書き換えも消しもさせず、
# 変更の跡と戻す先を残すため（上書きには objects.delete が要る）
resource "google_storage_bucket_iam_member" "web_config" {
  for_each = {
    "read"   = { role = "roles/storage.objectViewer", expression = "resource.name.startsWith(\"projects/_/buckets/${google_storage_bucket.config.name}/objects/sites/\")" }
    "create" = { role = "roles/storage.objectCreator", expression = "resource.name.startsWith(\"projects/_/buckets/${google_storage_bucket.config.name}/objects/sites/\")" }
  }
  bucket = google_storage_bucket.config.name
  member = google_service_account.web.member
  role   = each.value.role
  condition {
    title      = "vg-web の sites/ の ${each.key}"
    expression = each.value.expression
  }
}

# 上と分けるのは、読み取りまで待たせると、apply のあいだ画面が設定を読めなくなるため
resource "google_storage_bucket_iam_member" "web_config_switch" {
  bucket = google_storage_bucket.config.name
  member = google_service_account.web.member
  role   = "roles/storage.objectUser"
  condition {
    title      = "vg-web の sites/ の switch"
    expression = "resource.name == \"projects/_/buckets/${google_storage_bucket.config.name}/objects/sites/active\""
  }
  # パスワードの使い道を確かめない版の撮影ジョブが起動できるうちに、設定を切り替えられるようにしない
  depends_on = [google_cloud_run_v2_job.jobs, google_workflows_workflow.vg_run]
}

# 撮影ジョブは自分の枠のフォルダだけ。in/ に作成を付けないのは、侵害された撮影ジョブが予測できる runId の config.json を先に置けないようにするため。
# out/ に objectAdmin を付けないのは、上書き（objects.delete）をさせないため
data "google_iam_policy" "cap_in" {
  for_each = local.slots
  binding {
    role    = "roles/storage.objectViewer"
    members = [google_service_account.cap[each.key].member]
  }
}

data "google_iam_policy" "cap_out" {
  for_each = local.slots
  binding {
    role    = "roles/storage.objectViewer"
    members = [google_service_account.cap[each.key].member]
  }
  binding {
    role    = "roles/storage.objectCreator"
    members = [google_service_account.cap[each.key].member]
  }
}

# _member にしないのは、managed folder は Policy Analyzer の分析の対象外で、Terraform の外の付与（別の枠の in/ への objectCreator など）を apply で外すしかないため
resource "google_storage_managed_folder_iam_policy" "cap_in" {
  for_each       = local.slots
  bucket         = google_storage_bucket.capture.name
  managed_folder = google_storage_managed_folder.capture_in[each.key].name
  policy_data    = data.google_iam_policy.cap_in[each.key].policy_data
}

resource "google_storage_managed_folder_iam_policy" "cap_out" {
  for_each       = local.slots
  bucket         = google_storage_bucket.capture.name
  managed_folder = google_storage_managed_folder.capture_out[each.key].name
  policy_data    = data.google_iam_policy.cap_out[each.key].policy_data
}

# --- Job と service の付与 ---

# ほかの主体に付けないのは、上書き付きの起動で環境変数を差し込めば Secret を読めるため（起動の経路を Workflows の vg-run だけにする）
resource "google_cloud_run_v2_job_iam_member" "launcher" {
  for_each = local.jobs
  name     = google_cloud_run_v2_job.jobs[each.key].name
  location = local.region
  member   = google_service_account.launcher.member
  role     = "roles/run.jobsExecutorWithOverrides"
}

# vg-ops 自身には付けない（取り消すのは撮影ジョブと取り込みの実行だけ）
resource "google_cloud_run_v2_job_iam_member" "ops_canceller" {
  for_each = { for k, v in local.jobs : k => v if k != "vg-ops" }
  name     = google_cloud_run_v2_job.jobs[each.key].name
  location = local.region
  member   = google_service_account.ops.member
  role     = google_project_iam_custom_role.exec_canceller.id
}

# Mattermost のログインのときも、下の IAP のポリシーと合わせて残すのは、変数を戻すだけで Google で入れるようにするため（IAP を外しているあいだは、どちらも効かない）
resource "google_cloud_run_v2_service_iam_member" "web_invoker_iap" {
  name     = google_cloud_run_v2_service.web.name
  location = local.region
  member   = "serviceAccount:service-${local.project_number}@gcp-sa-iap.iam.gserviceaccount.com"
  role     = "roles/run.invoker"
}

data "google_iam_policy" "web_iap" {
  binding {
    role    = "roles/iap.httpsResourceAccessor"
    members = [var.users_group, var.ops_group]
  }
}

# _member・_binding にしないのは、IAP のポリシーは Policy Analyzer の分析の対象外で、Terraform の外の付与（条件付き・別のロール）を apply で外すしかないため
resource "google_iap_web_cloud_run_service_iam_policy" "web" {
  location               = local.region
  cloud_run_service_name = google_cloud_run_v2_service.web.name
  policy_data            = data.google_iam_policy.web_iap.policy_data
}

# --- デプロイ担当 ---

resource "google_service_account_iam_member" "deployers" {
  for_each           = toset(var.deployers)
  service_account_id = google_service_account.tf_admin.name
  member             = each.value
  role               = "roles/iam.serviceAccountTokenCreator"
}
