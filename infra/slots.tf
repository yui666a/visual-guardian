# 枠のうち、vg-web が画面から書くもの（docs/superpowers/specs/2026-12-24-site-config-from-ui-design.md の 6・8 節）。
# 撮影ジョブ・サービスアカウント・フォルダは run.tf・iam.tf・main.tf にある

# 版を Terraform で作らないのは、パスワードを state に残さないため
resource "google_secret_manager_secret" "slot_basic" {
  for_each  = local.slots
  secret_id = "vg-${each.key}-prod-basic"

  # 手で作るほかのシークレット（docs/runbook.md 3・6 章）と同じ場所。作った後は変えられない
  replication {
    user_managed {
      replicas {
        location = local.region
      }
    }
  }

  lifecycle {
    # 送り先（vg-origin）は値と一緒に画面かデプロイ担当が書くので、apply で消さない
    ignore_changes = [annotations]
  }

  depends_on = [google_project_service.apis]
}

# 値を読む secretmanager.versions.access を含めない。annotation だけに絞れないので、secrets.update で期限を付けて消すことはできる
# （受け入れる。入れ物は apply で、値は入れ直しで戻る）。送り先は撮影ジョブが版の中身でも確かめる（packages/capture/src/secrets.ts）
resource "google_project_iam_custom_role" "web_site_secret_writer" {
  role_id = "vgWebSiteSecretWriter"
  title   = "vg: 枠の Basic 認証のシークレットの書き込み"
  permissions = [
    "secretmanager.secrets.get",
    "secretmanager.secrets.update",
    "secretmanager.versions.add",
    "secretmanager.versions.disable",
    "secretmanager.versions.list",
  ]
  depends_on = [google_project_service.apis]
}

# プロジェクトに付けないのは、ロールと STG のシークレットや通知の認証情報まで書き換えられるようにしないため
resource "google_secret_manager_secret_iam_member" "web_slot_basic" {
  for_each  = local.slots
  secret_id = google_secret_manager_secret.slot_basic[each.key].secret_id
  member    = google_service_account.web.member
  role      = google_project_iam_custom_role.web_site_secret_writer.id
}

# 設定の新しい世代を置き、sites/active を切り替えるため。上書きには objects.delete も要るので、objectCreator では足りない
resource "google_storage_bucket_iam_member" "web_config" {
  bucket = google_storage_bucket.config.name
  member = google_service_account.web.member
  role   = "roles/storage.objectUser"
  condition {
    title      = "sites/ の下だけ"
    expression = "resource.name.startsWith(\"projects/_/buckets/${google_storage_bucket.config.name}/objects/sites/\")"
  }
}
