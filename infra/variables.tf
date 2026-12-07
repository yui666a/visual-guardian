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
  type    = string
  default = null
  validation {
    condition     = !var.create_project || can(regex("^[0-9A-Z]{6}-[0-9A-Z]{6}-[0-9A-Z]{6}$", var.billing_account))
    error_message = "create_project = true のときは billing_account を XXXXXX-XXXXXX-XXXXXX の形で指定してください。"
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

variable "iap_enabled" {
  type = bool
  # null を渡せるようにしないのは、tfvars の null が既定の true ではなく未設定として provider に渡り、IAP が外れうるため
  nullable = false
  default  = true
}

variable "daily_paused" {
  description = "false で Scheduler の vg-daily（毎日の見守り）を動かす。最初の撮影で基準画像を作ってから外す（計画 P2）"
  type        = bool
  # null を渡せるようにしないのは、tfvars の null が既定の true ではなく未設定として provider に渡り、vg-daily が動きうるため
  nullable = false
  default  = true
}
