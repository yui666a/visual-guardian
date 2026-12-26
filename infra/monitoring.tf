resource "google_monitoring_notification_channel" "email" {
  for_each     = toset(var.alert_emails)
  display_name = "vg: ${each.key}"
  type         = "email"
  labels = {
    email_address = each.key
  }
  depends_on = [google_project_service.apis]
}

locals {
  # 外側の括弧を使う側に任せないのは、Logging のクエリは OR が AND より強く結びつき、2 つの送り元を OR でつなぐときに括弧が無いとどの行にも一致しないため
  src_ops = "(resource.type=\"cloud_run_job\" AND resource.labels.job_name=\"vg-ops\")"
  src_web = "(resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.web_name}\")"

  # vg-ingest と撮影ジョブを送り元に入れないのは、信頼しない出力を扱う主体が同じ event を出して、ポリシーごとの 1 日 20 件の通知を使い切れないようにするため（取り込みの失敗は finalize が shard_failed で出す）。
  # for 式で組み立てないのは、scripts/test/infra.test.ts がソースの文字列で event と送り元の対応を照合するため
  log_alerts = {
    "run_failed"              = "jsonPayload.event=\"run_failed\" AND ${local.src_ops}"
    "shard_failed"            = "jsonPayload.event=\"shard_failed\" AND ${local.src_ops}"
    "lock_check_failed"       = "jsonPayload.event=\"lock_check_failed\" AND ${local.src_ops}"
    "daily_overdue"           = "jsonPayload.event=\"daily_overdue\" AND ${local.src_ops}"
    "sitemap_failed_repeated" = "jsonPayload.event=\"sitemap_failed_repeated\" AND ${local.src_ops}"
    "login_failed_repeated"   = "jsonPayload.event=\"login_failed_repeated\" AND ${local.src_ops}"
    # 旧名の mattermost_post_failed も受けるのは、この Terraform を入れても、イメージが新しくなるまで（--infra-only、apply の途中、コードだけを前の版に戻したとき）は旧名で出るため
    "notify_post_failed"         = "(jsonPayload.event=\"notify_post_failed\" OR jsonPayload.event=\"mattermost_post_failed\") AND (${local.src_ops} OR ${local.src_web})"
    "dm_unresolved"              = "jsonPayload.event=\"dm_unresolved\" AND (${local.src_ops} OR ${local.src_web})"
    "baseline_unreadable"        = "jsonPayload.event=\"baseline_unreadable\" AND ${local.src_ops}"
    "run_unreadable"             = "jsonPayload.event=\"run_unreadable\" AND ${local.src_ops}"
    "orphan_capture"             = "jsonPayload.event=\"orphan_capture\" AND ${local.src_ops}"
    "finished_post_failed"       = "jsonPayload.event=\"finished_post_failed\" AND ${local.src_ops}"
    "baseline_orphans_exhausted" = "jsonPayload.event=\"baseline_orphans_exhausted\" AND ${local.src_web}"
    "web_error"                  = "jsonPayload.event=\"web_error\" AND ${local.src_web}"
    "decision_failed"            = "jsonPayload.event=\"decision_failed\" AND ${local.src_web}"
    "site_needs_deployer"        = "jsonPayload.event=\"site_needs_deployer\" AND ${local.src_web}"
    "iap_keys_fetch_failed"      = "jsonPayload.event=\"iap_keys_fetch_failed\" AND ${local.src_web}"
    "iap_rejected"               = "jsonPayload.event=\"iap_rejected\" AND ${local.src_web}"
    # severity だけで受けないのは、失敗した実行の終わりのログの severity が公式に書かれていないため
    "Workflows の失敗" = "resource.type=\"workflows.googleapis.com/Workflow\" AND resource.labels.workflow_id=\"vg-run\" AND (severity>=ERROR OR jsonPayload.state=\"FAILED\")"
  }

  # 上と分けるのは、Mattermost のログインを使わない環境に、鳴ることの無いアラートの費用をかけないため
  login_alerts = var.mattermost_login == null ? {} : {
    "web_login_failed" = "jsonPayload.event=\"web_login_failed\" AND ${local.src_web}"
  }

  alert_channels = [for c in google_monitoring_notification_channel.email : c.id]
}

# 作り直させないのは、消してから作るまでのあいだ、投稿の失敗がどのアラートにも届かないため
moved {
  from = google_monitoring_alert_policy.log_match["mattermost_post_failed"]
  to   = google_monitoring_alert_policy.log_match["notify_post_failed"]
}

# 1 つにまとめないのは、ログ一致のポリシーは通知が 1 日 20 件・新しいアラートが毎分 2 件までとポリシーごとに数えられ、騒がしい event が他の event の通知を使い切るため。
# label_extractors を使わないのは、ラベルの組ごとに別のアラートになって毎分 2 件の上限で同時の失敗を落とし、抽出した外からの値がメールに入るため
resource "google_monitoring_alert_policy" "log_match" {
  for_each     = merge(local.log_alerts, local.login_alerts)
  display_name = "vg: ${each.key}"
  combiner     = "OR"

  conditions {
    display_name = each.key
    condition_matched_log {
      filter = each.value
    }
  }

  notification_channels = local.alert_channels

  alert_strategy {
    notification_rate_limit {
      period = "300s"
    }
    auto_close = "1800s"
    # ログ一致では OPENED しか取れないが省かないのは、API が返す値との差が plan に出うるため
    notification_prompts = ["OPENED"]
  }

  documentation {
    mime_type = "text/markdown"
    content   = <<-EOT
      vg のアラート「${each.key}」です。docs/runbook.md の「アラートの表」の「vg: ${each.key}」の行を見てください。

      メールに出た 1 件だけが起きたとは限りません。同じ時刻の行を、次のクエリで Cloud Logging から全て探してください。

      ```
      ${each.value}
      ```
    EOT
  }

  depends_on = [google_project_service.apis]
}

resource "google_logging_metric" "check_daily_alive" {
  name = "vg_check_daily_alive"
  # vg-ops 以外を数えないのは、撮影ジョブと vg-ingest が偽の生存のログを出して途絶を隠せないようにするため
  filter = "jsonPayload.event=\"check_daily_alive\" AND ${local.src_ops}"
  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
  }
  depends_on = [google_project_service.apis]
}

# check_daily_paused に連動させないのは、片方のデプロイ担当の書き忘れで vg-check-daily とこのポリシーが同じ apply で止まり、完了確認が止まったことをどのアラートも知らせなくなるため
resource "google_monitoring_alert_policy" "check_daily_absent" {
  display_name = "vg: check_daily_alive の途絶"
  combiner     = "OR"

  conditions {
    display_name = "check_daily_alive が 13 時間無い"
    condition_absent {
      filter   = "metric.type=\"logging.googleapis.com/user/${google_logging_metric.check_daily_alive.name}\" AND resource.type=\"cloud_run_job\""
      duration = "46800s"
      aggregations {
        alignment_period   = "600s"
        per_series_aligner = "ALIGN_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.alert_channels

  # auto_close を書かないのは、止めている間に短い間隔で閉じて開き直し、メールが繰り返し届きうるため（既定は 7 日）
  alert_strategy {
    # 省かないのは、省いたときの既定が公式に書かれておらず、閉じたときにも通知すると 1 件の途絶でメールが 2 通になるため
    notification_prompts = ["OPENED"]
  }

  documentation {
    mime_type = "text/markdown"
    content   = <<-EOT
      毎朝の完了確認（vg-check-daily）の生存のログが 13 時間ありません。docs/runbook.md の「アラートの表」の「vg: check_daily_alive の途絶」の行を見てください。

      vg-check-daily を動かす前に check-daily を手で起動した後と、意図して止めた後に 1 通届くのは想定どおりです。
    EOT
  }

  depends_on = [google_project_service.apis]
}
