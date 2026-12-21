# プロジェクトの owner で作れる 1 プロジェクトの予算にしても vg-tf-admin に請求先アカウントの costsManager を求めるのは、spec §7 と計画 4.1・4.2 の前提を変えないため
resource "google_billing_budget" "vg" {
  billing_account = var.billing_account
  display_name    = "vg"

  budget_filter {
    projects = ["projects/${local.project_number}"]
  }

  amount {
    specified_amount {
      currency_code = var.budget.currency
      units         = tostring(var.budget.units)
    }
  }

  threshold_rules {
    threshold_percent = 0.5
  }
  threshold_rules {
    threshold_percent = 0.9
  }
  threshold_rules {
    threshold_percent = 1.0
  }

  # disable_default_iam_recipients を付けないのは、請求先アカウントの管理者と利用者（billing.admin・billing.user）への既定の通知も残すため
  all_updates_rule {
    monitoring_notification_channels = local.alert_channels
  }

  depends_on = [google_project_service.apis]
}
