variable "project_id" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "project_id は GCP のプロジェクト ID の書式にしてください。"
  }
}

variable "create_project" {
  description = "false なら、組織管理者が作ったプロジェクトを data で参照する"
  type        = bool
  default     = true
  nullable    = false
}

variable "billing_account" {
  description = "予算（infra/budget.tf）を作る請求先アカウント。create_project = false でも書く"
  type        = string
  default     = null
  validation {
    condition     = can(regex("^[0-9A-Z]{6}-[0-9A-Z]{6}-[0-9A-Z]{6}$", var.billing_account))
    error_message = "billing_account を XXXXXX-XXXXXX-XXXXXX の形で指定してください（create_project = false でも予算を作るために要ります）。"
  }
}

variable "folder_id" {
  type    = string
  default = null
}

variable "org_id" {
  type    = string
  default = null
}

variable "capture_digest" {
  description = "vg-capture のイメージのダイジェスト。scripts/deploy.sh が渡す"
  type        = string
  validation {
    condition     = can(regex("^sha256:[0-9a-f]{64}$", var.capture_digest))
    error_message = "capture_digest は sha256:<64 桁の 16 進> にしてください。"
  }
}

variable "web_digest" {
  description = "vg-web のイメージのダイジェスト。scripts/deploy.sh が渡す"
  type        = string
  validation {
    condition     = can(regex("^sha256:[0-9a-f]{64}$", var.web_digest))
    error_message = "web_digest は sha256:<64 桁の 16 進> にしてください。"
  }
}

variable "mattermost_url" {
  type = string
  validation {
    condition     = startswith(var.mattermost_url, "https://")
    error_message = "mattermost_url は https:// で始めてください。"
  }
}

variable "mattermost_channel_id" {
  type = string
  validation {
    condition     = length(var.mattermost_channel_id) > 0
    error_message = "mattermost_channel_id を指定してください。"
  }
}

variable "mattermost_token_version" {
  description = "mattermost-bot-token の版の番号。latest にしないのは、トークンの更新を Terraform の差分として残すため"
  type        = string
  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.mattermost_token_version))
    error_message = "mattermost_token_version は版の番号（数字）にしてください。"
  }
}

variable "notify_webhook_url_version" {
  description = "notify-webhook-url の版の番号。書くと、通知を Mattermost ではなく webhook に送る。latest にしないのは、投稿先の変更を Terraform の差分として残すため"
  type        = string
  default     = null
  validation {
    condition     = var.notify_webhook_url_version == null || can(regex("^[1-9][0-9]*$", var.notify_webhook_url_version))
    error_message = "notify_webhook_url_version は版の番号（数字）にしてください。Mattermost に送るなら書かないでください。"
  }
}

variable "ops_group" {
  description = "運用チームのグループ（group:<メール>）"
  type        = string
  validation {
    condition     = startswith(var.ops_group, "group:")
    error_message = "ops_group は group: で始めてください。"
  }
}

variable "users_group" {
  description = "画面を使う利用者のグループ（group:<メール>）。招待でしか入れない組織のグループにする"
  type        = string
  validation {
    # 先頭だけを見ないのは、group: だけの値や空白の混じった値が plan を通り、apply の IAP の付与で止まるため
    condition     = can(regex("^group:[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\\.[A-Za-z]+$", var.users_group))
    error_message = "users_group は group:<グループのメール> の形にしてください。"
  }
}

variable "deployers" {
  description = "vg-tf-admin を借りられるデプロイ担当（user:<メール>）"
  type        = list(string)
  validation {
    # group: を許すと、owner の SA を借りられる人がグループの全員に広がるため
    condition     = length(var.deployers) > 0 && alltrue([for m in var.deployers : startswith(m, "user:")])
    error_message = "deployers は 1 人以上にし、要素は user: で始めてください。"
  }
}

variable "mattermost_login" {
  description = "書くと、画面のログインを Google（IAP）から Mattermost に替える。null なら IAP。client_id は OAuth 2.0 のアプリ、team_id は入れる人のチーム（招待制にする）の ID。版は mattermost-login-client-secret と web-session-key のもの（docs/runbook.md 4 章「画面のログインを Mattermost にする」）"
  # 方法の名前の変数と分けないのは、「Mattermost を選んだが設定が無い」と、IAP だけが外れた状態を書けなくするため
  type = object({
    client_id             = string
    team_id               = string
    client_secret_version = string
    session_key_version   = string
  })
  default = null
  validation {
    condition     = var.mattermost_login == null || alltrue([for v in [var.mattermost_login.client_id, var.mattermost_login.team_id] : can(regex("^[a-z0-9]{26}$", v))])
    error_message = "mattermost_login の client_id と team_id は、Mattermost の ID（26 文字の英小文字と数字）にしてください。"
  }
  validation {
    condition     = var.mattermost_login == null || alltrue([for v in [var.mattermost_login.client_secret_version, var.mattermost_login.session_key_version] : can(regex("^[1-9][0-9]*$", v))])
    error_message = "mattermost_login の client_secret_version と session_key_version は、版の番号（数字）にしてください。"
  }
  validation {
    # アプリも起動のときに同じことを確かめるが、そこで止まると、IAP が外れたまま誰も入れなくなるため、plan で止める
    condition     = var.mattermost_login == null || (can(regex("^https://[A-Za-z0-9.-]+(:([0-9]{1,4}|[1-5][0-9]{4}))?(/[!-~]*)?$", var.mattermost_url)) && !can(regex("[?#]", var.mattermost_url)))
    error_message = "Mattermost でログインするには、mattermost_url を https:// で始まり、ASCII だけで、?・#・空白・ユーザー情報の無い URL にしてください（ポートは 59999 まで。日本語のドメインは xn-- の形で書く）。"
  }
}

variable "daily_paused" {
  description = "false で Scheduler の vg-daily（毎日の見守り）を動かす。最初の撮影で基準画像を作ってから外す（計画 P3）"
  type        = bool
  # null を渡せるようにしないのは、tfvars の null が既定の true ではなく未設定として provider に渡り、vg-daily が動きうるため
  nullable = false
  default  = true
}

variable "check_daily_paused" {
  description = "false で Scheduler の vg-check-daily（毎朝の完了確認）を動かす。vg-daily が一度集計まで終えた後に外す（計画 P4）"
  type        = bool
  # null を渡せるようにしないのは、tfvars の null が既定の true ではなく未設定として provider に渡り、vg-check-daily が動きうるため
  nullable = false
  default  = true
}

variable "alert_emails" {
  description = "アラートと予算の通知を受け取るメール（個人のアドレスか受け取り専用のグループ。ops_group は使わない）"
  type        = list(string)
  nullable    = false
  validation {
    # 5 件までにするのは、予算の通知に付けられる email のチャンネルが 5 つまでのため。
    # \s などの略記を使わないのは、Terraform（RE2）と JavaScript で範囲が違い、テストで弾く全角空白を Terraform が通すため
    condition     = length(var.alert_emails) >= 1 && length(var.alert_emails) <= 5 && alltrue([for e in var.alert_emails : can(regex("^[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\\.[A-Za-z]+$", e))])
    error_message = "alert_emails はメールのアドレスを 1〜5 件で指定してください。"
  }
}

variable "budget" {
  description = "月の予算。currency は請求先アカウントの通貨と同じにする（違うと作成が拒まれる）"
  type = object({
    currency = string
    units    = number
  })
  nullable = false
  default  = { currency = "USD", units = 50 }
  validation {
    condition     = can(regex("^[A-Z]{3}$", var.budget.currency)) && var.budget.units >= 1 && floor(var.budget.units) == var.budget.units
    error_message = "budget は { currency = \"USD\" などの 3 文字, units = 1 以上の整数 } にしてください。"
  }
}

variable "ci" {
  description = "運用する組織の複製の PR で、サイト設定を Cloud Build で確かめる。connection は gcloud builds connections create github で作った接続の名前、remote_uri は複製の clone の URL（https://github.com/<オーナー>/<名前>.git）。null なら作らない（docs/runbook.md 6 章）"
  type = object({
    connection = string
    remote_uri = string
  })
  default = null
  validation {
    condition     = var.ci == null || (length(var.ci.connection) > 0 && can(regex("^https://github\\.com/[^/]+/[^/]+\\.git$", var.ci.remote_uri)))
    error_message = "ci は { connection = \"<接続の名前>\", remote_uri = \"https://github.com/<オーナー>/<名前>.git\" } にしてください。"
  }
}

variable "web_domain" {
  description = "vg-web の独自ドメイン（vg.example.com など）。マッピングは Terraform の外で作って import する（docs/runbook.md 4 章「vg-web に独自ドメインを付ける」）。null なら通知のリンクは run.app の URL"
  type        = string
  default     = null
  validation {
    # 64 文字までにするのは、Cloud Run のドメインマッピングの上限のため
    condition     = var.web_domain == null || (length(var.web_domain) <= 64 && can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$", var.web_domain)))
    error_message = "web_domain はスキームを付けない英小文字のホスト名（64 文字まで）にしてください。"
  }
}

variable "capture_slots" {
  description = "前もって作る枠（撮影ジョブ・サービスアカウント・フォルダ・Basic 認証のシークレットの組）の数。サイト 1 つが枠を 1 つ使う。減らすと番号の大きい枠から消える"
  type        = number
  nullable    = false
  default     = 10
  validation {
    # 50 までにするのは、枠 1 つがプロジェクトのポリシーに条件付きの付与を 2 つ足し、1 つのポリシーに 100 個までが推奨のため（https://docs.cloud.google.com/iam/docs/conditions-overview ）
    condition     = var.capture_slots >= 1 && var.capture_slots <= 50 && floor(var.capture_slots) == var.capture_slots
    error_message = "capture_slots は 1〜50 の整数で書いてください。"
  }
}

variable "static_egress_slots" {
  description = "撮影ジョブの外への通信を Cloud NAT の固定の IP から出す枠の名前と、その枠で撮ってよい origin（docs/runbook.md 4 章「撮影ジョブの出口の IP を固定する」）。空なら何も作らない"
  type        = map(set(string))
  nullable    = false
  default     = {}
  validation {
    # 無い枠を無視しないのは、書き間違えた枠のサイトが共用の IP から出続けることに気づけないため
    condition     = length(setsubtract(keys(var.static_egress_slots), local.slots)) == 0
    error_message = "static_egress_slots には、作ってある枠の名前（s01 から capture_slots の数まで）だけを書いてください。"
  }
  validation {
    # 書き方の違いを読み替えないのは、撮影ジョブが URL の origin と文字どおりに比べるため
    condition     = alltrue([for origins in values(var.static_egress_slots) : length(origins) > 0 && alltrue([for o in origins : can(regex("^https?://[a-z0-9.-]+(:[0-9]+)?$", o)) && !can(regex("^(https://.*:443|http://.*:80)$", o))])])
    error_message = "static_egress_slots の枠ごとに、撮ってよい origin を 1 つ以上、https:// からドメインまで（末尾の / と既定のポートなし、英小文字）で書いてください。"
  }
}
