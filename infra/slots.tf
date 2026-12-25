# 枠の本番の Basic 認証のシークレット（docs/superpowers/specs/2026-12-24-site-config-from-ui-design.md の 1・6 節）。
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
    # 送り先（vg-origin）は値と一緒に画面が書くので、apply で消さない
    ignore_changes = [annotations]
  }

  depends_on = [google_project_service.apis]
}
