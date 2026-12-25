# ログインの方法の切り替えを、偽の provider の plan の値で確かめる（GCP の認証は要らない）。
# ソースの照合（scripts/test/infra.test.ts）だけに任せないのは、validation の式の誤りで正しい設定まで拒む状態に、validate でも気づけないため。
# ほかの変数を確かめないのは、切り替えの誤りだけが、ログインの無い画面か、誰も入れない画面になるため

mock_provider "google" {
  mock_data "google_iam_policy" {
    defaults = { policy_data = "{\"bindings\":[]}" }
  }
}

override_data {
  target = data.google_project.vg[0]
  values = { number = "123456789012" }
}

# 手元の infra/terraform.tfvars があっても、ここの値が勝つ
variables {
  project_id                 = "vg-example-123456"
  create_project             = false
  billing_account            = "000000-000000-000000"
  capture_digest             = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
  web_digest                 = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
  mattermost_url             = "https://mattermost.example.com"
  mattermost_channel_id      = "abcdefghijklmnopqrstuvwxyz"
  mattermost_token_version   = "1"
  notify_webhook_url_version = null
  ops_group                  = "group:vg-ops@example.com"
  users_group                = "group:vg-users@example.com"
  deployers                  = ["user:deployer-a@example.com"]
  alert_emails               = ["ops-alerts@example.com"]
  capture_slots              = 1
  static_egress_slots        = {}
  ci                         = null
  web_domain                 = null
  mattermost_login = {
    client_id             = "cccccccccccccccccccccccccc"
    team_id               = "tttttttttttttttttttttttttt"
    client_secret_version = "1"
    session_key_version   = "2"
  }
}

run "without_mattermost_login_iap_stays" {
  command = plan
  variables {
    mattermost_login = null
  }

  assert {
    condition     = google_cloud_run_v2_service.web.iap_enabled && !google_cloud_run_v2_service.web.invoker_iam_disabled
    error_message = "既定では、IAP を付け、invoker の検査を切らない"
  }
  assert {
    condition     = google_cloud_run_v2_service_iam_member.web_invoker_iap.member == "serviceAccount:service-123456789012@gcp-sa-iap.iam.gserviceaccount.com"
    error_message = "invoker は IAP のサービスエージェントだけ"
  }
  assert {
    condition     = [for e in google_cloud_run_v2_service.web.template[0].containers[0].env : e.name if e.name == "VG_IAP_AUDIENCE" || startswith(e.name, "VG_LOGIN_")] == ["VG_IAP_AUDIENCE"]
    error_message = "アプリには IAP の設定だけを渡す"
  }
  assert {
    condition     = length(google_secret_manager_secret_iam_member.web_login) + length(google_logging_project_exclusion.login_callback) == 0 && !contains(keys(google_monitoring_alert_policy.log_match), "web_login_failed") && !strcontains(google_logging_project_sink.audit.filter, "web_log")
    error_message = "Mattermost のログインのためのものを作らない"
  }
}

run "mattermost_login_replaces_iap" {
  command = plan

  assert {
    condition     = !google_cloud_run_v2_service.web.iap_enabled && google_cloud_run_v2_service.web.invoker_iam_disabled
    error_message = "IAP を外し、invoker の検査を切る"
  }
  assert {
    condition = { for e in google_cloud_run_v2_service.web.template[0].containers[0].env : e.name => e.value if e.name == "VG_IAP_AUDIENCE" || (startswith(e.name, "VG_LOGIN_") && length(e.value_source) == 0) } == {
      VG_LOGIN_MATTERMOST_URL = "https://mattermost.example.com"
      VG_LOGIN_CLIENT_ID      = "cccccccccccccccccccccccccc"
      VG_LOGIN_TEAM_ID        = "tttttttttttttttttttttttttt"
      VG_LOGIN_ORIGIN         = "https://vg-web-123456789012.asia-northeast1.run.app"
    }
    error_message = "アプリには Mattermost のログインの設定だけを渡す"
  }
  assert {
    condition = { for e in google_cloud_run_v2_service.web.template[0].containers[0].env : e.name => "${e.value_source[0].secret_key_ref[0].secret}:${e.value_source[0].secret_key_ref[0].version}" if startswith(e.name, "VG_LOGIN_") && length(e.value_source) > 0 } == {
      VG_LOGIN_CLIENT_SECRET = "mattermost-login-client-secret:1"
      VG_LOGIN_SESSION_KEY   = "web-session-key:2"
    }
    error_message = "シークレットは参照で渡し、版を取り違えない"
  }
  assert {
    condition     = keys(google_secret_manager_secret_iam_member.web_login) == ["mattermost-login-client-secret", "web-session-key"] && length(google_logging_project_exclusion.login_callback) == 1
    error_message = "シークレットの付与と、callback のログの除外を作る"
  }
  assert {
    condition     = contains(keys(google_monitoring_alert_policy.log_match), "web_login_failed") && strcontains(google_logging_project_sink.audit.filter, "(jsonPayload.event=\"approval\" OR jsonPayload.event=\"deployment\" OR jsonPayload.event=\"site_config_changed\" OR jsonPayload.event=\"web_login\" OR jsonPayload.event=\"web_login_rejected\" OR jsonPayload.event=\"web_logout\") AND")
    error_message = "アラートと監査ログに、ログインの event を足す"
  }
}

run "web_domain_becomes_login_origin" {
  command = plan
  variables {
    web_domain = "vg.example.com"
  }
  assert {
    condition     = one([for e in google_cloud_run_v2_service.web.template[0].containers[0].env : e.value if e.name == "VG_LOGIN_ORIGIN"]) == "https://vg.example.com"
    error_message = "独自ドメインがあれば、それを正規の origin にする"
  }
}

run "url_with_subpath_and_port_is_accepted" {
  command = plan
  variables {
    mattermost_url = "https://mattermost.example.com:18065/chat/"
  }
}

run "url_with_query_is_rejected" {
  command = plan
  variables {
    mattermost_url = "https://mattermost.example.com/chat?x=1"
  }
  expect_failures = [var.mattermost_login]
}

run "url_with_credentials_is_rejected" {
  command = plan
  variables {
    mattermost_url = "https://user:pass@mattermost.example.com"
  }
  expect_failures = [var.mattermost_login]
}

run "malformed_id_is_rejected" {
  command = plan
  variables {
    mattermost_login = { client_id = "cccccccccccccccccccccccccc", team_id = "team-name", client_secret_version = "1", session_key_version = "2" }
  }
  expect_failures = [var.mattermost_login]
}

run "missing_value_is_rejected" {
  command = plan
  variables {
    mattermost_login = { client_id = "cccccccccccccccccccccccccc", team_id = "tttttttttttttttttttttttttt", client_secret_version = "1", session_key_version = null }
  }
  expect_failures = [var.mattermost_login]
}
