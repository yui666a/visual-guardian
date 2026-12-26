locals {
  capture_image = "${local.registry}/vg-capture@${var.capture_digest}"
  web_image     = "${local.registry}/vg-web@${var.web_digest}"

  # イメージは ENTRYPOINT を持たず CMD だけなので、command を書かないと、起動時の args の上書きが CMD ごと置き換わる
  capture_command = ["node", "packages/capture/src/main.ts"]

  web_name = "vg-web"

  slots_env = join(",", sort(local.slots))

  common_env = {
    VG_IMAGE_DIGEST          = var.capture_digest
    TZ                       = "Asia/Tokyo"
    VG_NOTIFY_KIND           = var.notify_webhook_url_version == null ? "mattermost" : "webhook"
    VG_MATTERMOST_URL        = var.mattermost_url
    VG_MATTERMOST_CHANNEL_ID = var.mattermost_channel_id
  }

  # 使わない通知先の認証情報は渡さない
  notify_secret = (
    var.notify_webhook_url_version == null
    ? { env = "VG_MATTERMOST_TOKEN", secret = "mattermost-bot-token", version = var.mattermost_token_version }
    : { env = "VG_NOTIFY_WEBHOOK_URL", secret = "notify-webhook-url", version = var.notify_webhook_url_version }
  )

  # run.app の URL は 2 系統あり、作る前に決まる方を使う。サービスの uri を渡さないのは、サービス自身の環境変数に入れると循環するため
  web_origin = var.web_domain == null ? "https://${local.web_name}-${local.project_number}.${local.region}.run.app" : "https://${var.web_domain}"

  login_env = var.mattermost_login == null ? {} : {
    VG_LOGIN_MATTERMOST_URL = var.mattermost_url
    VG_LOGIN_CLIENT_ID      = var.mattermost_login.client_id
    VG_LOGIN_TEAM_ID        = var.mattermost_login.team_id
    VG_LOGIN_ORIGIN         = local.web_origin
  }
  login_secrets = var.mattermost_login == null ? {} : {
    VG_LOGIN_CLIENT_SECRET = { secret = "mattermost-login-client-secret", version = var.mattermost_login.client_secret_version }
    VG_LOGIN_SESSION_KEY   = { secret = "web-session-key", version = var.mattermost_login.session_key_version }
  }

  jobs = merge(
    {
      "vg-ops" = { sa = google_service_account.ops.email, parallelism = 1, tasks = 1, timeout = "10800s", token = true, egress = false, memory = "2Gi" }
      # Cloud Run は parallelism が task_count を超える定義を受け付けない。起動のたびに ingestShards の件数で上書きするので、定義の値は使わない
      "vg-ingest" = { sa = google_service_account.ops.email, parallelism = 5, tasks = 5, timeout = "5400s", token = false, egress = false, memory = "2Gi" }
    },
    { for s in local.slots : "vg-cap-${s}" => { sa = google_service_account.cap[s].email, parallelism = 1, tasks = 1, timeout = "10800s", token = false, egress = contains(keys(var.static_egress_slots), s), memory = "4Gi" } },
  )
}

resource "google_cloud_run_v2_job" "jobs" {
  for_each = local.jobs
  name     = each.key
  location = local.region
  # vg-cap-<枠> は枠を減らすと消すので守らない。vg-ops と vg-ingest は消す理由が無い
  deletion_protection = startswith(each.key, "vg-cap-") ? false : true

  template {
    parallelism = each.value.parallelism
    task_count  = each.value.tasks

    template {
      service_account       = each.value.sa
      timeout               = each.value.timeout
      max_retries           = 0
      execution_environment = "EXECUTION_ENVIRONMENT_GEN2"

      dynamic "vpc_access" {
        for_each = each.value.egress ? [1] : []
        content {
          egress = "ALL_TRAFFIC"
          network_interfaces {
            network    = google_compute_network.egress[0].id
            subnetwork = google_compute_subnetwork.egress[0].id
          }
        }
      }

      containers {
        image   = local.capture_image
        command = local.capture_command

        resources {
          # vg-ops・vg-ingest を撮影ジョブと同じ 4Gi にしないのは、ブラウザを動かさず 2Gi に収まるため（計画 P2 の完了条件）。撮影ジョブは、動画やスライドショーの多いページで Chromium が 2Gi を超える。1 vCPU で付けられるのは 4GiB まで
          limits = { cpu = "1", memory = each.value.memory }
        }

        dynamic "env" {
          for_each = local.common_env
          content {
            name  = env.key
            value = env.value
          }
        }

        dynamic "env" {
          for_each = each.value.egress ? [1] : []
          content {
            name  = "VG_STATIC_EGRESS"
            value = "1"
          }
        }

        dynamic "env" {
          for_each = each.value.egress ? [1] : []
          content {
            name  = "VG_STATIC_EGRESS_ORIGINS"
            value = join(",", sort(var.static_egress_slots[trimprefix(each.key, "vg-cap-")]))
          }
        }

        dynamic "env" {
          for_each = each.key == "vg-ops" ? [1] : []
          content {
            name  = "VG_CAPTURE_SLOTS"
            value = local.slots_env
          }
        }

        # 独自ドメインが無いときに run.app の URL を手で組み立てないのは、run.app の URL は 2 系統あり、IAP はどちらでも効くので、API が返す主の URL に任せるため。Mattermost のログインでは片方だけが正規だが、もう一方を開いても画面が正規の URL へ送る
        dynamic "env" {
          for_each = each.key == "vg-ops" ? [1] : []
          content {
            name  = "VG_WEB_URL"
            value = var.web_domain == null ? google_cloud_run_v2_service.web.uri : "https://${var.web_domain}"
          }
        }

        # 値を環境変数に直接書かないのは、Job の定義と監査ログに認証情報を残さないため
        dynamic "env" {
          for_each = each.value.token ? [1] : []
          content {
            name = local.notify_secret.env
            value_source {
              secret_key_ref {
                secret  = local.notify_secret.secret
                version = local.notify_secret.version
              }
            }
          }
        }
      }
    }
  }

  # Cloud Run は作成のときに参照するシークレットへの権限を確かめる。付与は名前で指すので、依存を書かないと並行して作られる。
  # sink に依存させないと、承認・デプロイ記録を出す新しい版が sink より先に動き、その行が監査ログのバケットに入らない。
  # NAT に依存させないと、NAT ができる前にジョブが切り替わり、外へ出られない実行ができる。
  # アラートに依存させないと、新しい event 名を出す版が先に動き、その投稿の失敗がアラートに届かない。
  # マッピングに依存させないと、import を忘れてマッピングの作成が失敗しても、通知のリンクだけが開けない独自ドメインに切り替わる
  depends_on = [google_secret_manager_secret_iam_member.token_ops, google_secret_manager_secret_iam_member.webhook_ops, google_project_service.apis, google_logging_project_sink.audit, google_monitoring_alert_policy.log_match, google_cloud_run_domain_mapping.web, google_compute_router_nat.egress]
}

resource "google_cloud_run_v2_service" "web" {
  name     = local.web_name
  location = local.region
  ingress  = "INGRESS_TRAFFIC_ALL"
  # ロードバランサーを置かずに IAP を直接つなぐ。
  # Mattermost のログインのときに allUsers を invoker にせず検査を切るのは、組織のドメイン制限が allUsers への付与を拒むため（https://docs.cloud.google.com/run/docs/authenticating/public ）
  iap_enabled          = var.mattermost_login == null
  invoker_iam_disabled = var.mattermost_login != null

  template {
    service_account = google_service_account.web.email

    # ログインの前の要求にも課金されるため。IAP に戻しても 3 のまま残る（provider が、消した欄に前の値を引き継ぐ）
    dynamic "scaling" {
      for_each = var.mattermost_login == null ? [] : [1]
      content {
        max_instance_count = 3
      }
    }

    containers {
      image = local.web_image

      dynamic "env" {
        for_each = { for k, v in local.common_env : k => v if k != "VG_IMAGE_DIGEST" }
        content {
          name  = env.key
          value = env.value
        }
      }

      # 画面がリリース前チェックの「前」の組の条件（イメージの一致）を確かめるため。VG_IMAGE_DIGEST の名前で渡さないのは、vg-web 自身のイメージと読み違えないため
      env {
        name  = "VG_CAPTURE_IMAGE_DIGEST"
        value = var.capture_digest
      }

      env {
        name  = "VG_CAPTURE_SLOTS"
        value = local.slots_env
      }

      # 画面の自動の割り当てから外すため。固定の IP の許可を、関係の無いサイトのページに広げない
      dynamic "env" {
        for_each = length(var.static_egress_slots) == 0 ? [] : [1]
        content {
          name  = "VG_STATIC_EGRESS_SLOTS"
          value = join(",", keys(var.static_egress_slots))
        }
      }

      # プロジェクト ID で書かないのは、IAP が aud をプロジェクト番号で入れ、ID では検証が一致しないため（https://docs.cloud.google.com/iap/docs/signed-headers-howto ）
      dynamic "env" {
        for_each = var.mattermost_login == null ? [1] : []
        content {
          name  = "VG_IAP_AUDIENCE"
          value = "/projects/${local.project_number}/locations/${local.region}/services/${local.web_name}"
        }
      }

      dynamic "env" {
        for_each = local.login_env
        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = local.login_secrets
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = env.value.secret
              version = env.value.version
            }
          }
        }
      }

      env {
        name = local.notify_secret.env
        value_source {
          secret_key_ref {
            secret  = local.notify_secret.secret
            version = local.notify_secret.version
          }
        }
      }
    }
  }

  # sink に依存させないと、承認・デプロイ記録を出す新しい版が sink より先に動き、その行が監査ログのバケットに入らない。
  # アラートに依存させないと、新しい event 名を出す版が先に動き、その投稿の失敗がアラートに届かない。
  # ログの除外に依存させないと、ログインの版が先に動き、code と state の入った URL がログに残る
  depends_on = [google_secret_manager_secret_iam_member.token_web, google_secret_manager_secret_iam_member.webhook_web, google_secret_manager_secret_iam_member.web_login, google_logging_project_exclusion.login_callback, google_project_service.apis, google_logging_project_sink.audit, google_monitoring_alert_policy.log_match]
}

# Terraform で作らないのは、作れるのがドメインの確認済みの所有者だけで、vg-tf-admin を所有者にすると、借りられる人がそのドメインの
# 任意のマッピングを作り、ほかのプロジェクトのマッピングも上書きできるため。所有者が手で作ったものを import する（docs/runbook.md 4 章）
resource "google_cloud_run_domain_mapping" "web" {
  count    = var.web_domain == null ? 0 : 1
  location = local.region
  name     = var.web_domain
  # Terraform から消さないのは、作り直すと証明書の発行（最大 24 時間）のあいだ独自ドメインで開けず、作り直す権限も Terraform に無いため
  deletion_policy = "PREVENT"

  metadata {
    namespace = var.project_id
  }

  spec {
    route_name = google_cloud_run_v2_service.web.name
  }

  # 差を見ないのは、API が certificateMode を返さず、import した state の空の値と provider の既定の AUTOMATIC の差が置き換えになるため
  lifecycle {
    ignore_changes = [spec[0].certificate_mode]
  }
}
