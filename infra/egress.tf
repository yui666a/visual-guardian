# 撮影ジョブの出口の IP の固定（spec 7 章、docs/runbook.md 4 章「撮影ジョブの出口の IP を固定する」）。static_egress_slots が空なら何も作らない。
# この VPC にほかのリソース・受信を許すファイアウォールの規則・ピアリングを足さないのは、撮影ジョブの Node の要求には
# ブラウザの Local Network Access が効かず、届く内部の宛先がそのまま攻撃の対象になるため（spec 5.3）。
# create_before_destroy を外せないのは、外すと、やめるときに撮影ジョブを VPC から離すより先に NAT とサブネットを消し、
# 使用中のサブネットの削除が失敗して、外へ出られないジョブが残るため。名前が固定なので、作り直しになる変更は同名の作成で失敗する。
# そういう変更は、runbook の手順で一度やめてから行う
locals {
  egress_count = length(var.static_egress_slots) == 0 ? 0 : 1
}

resource "google_project_service" "compute" {
  count              = local.egress_count
  project            = var.project_id
  service            = "compute.googleapis.com"
  disable_on_destroy = false
  depends_on         = [google_project.vg]
}

resource "google_compute_network" "egress" {
  count                   = local.egress_count
  name                    = "vg-egress"
  auto_create_subnetworks = false
  depends_on              = [google_project_service.compute]

  lifecycle {
    create_before_destroy = true
  }
}

resource "google_compute_subnetwork" "egress" {
  count   = local.egress_count
  name    = "vg-egress"
  region  = local.region
  network = google_compute_network.egress[0].id
  # /27 以下にできないのは、Direct VPC egress の最小が /26 のため（https://docs.cloud.google.com/run/docs/configuring/vpc-direct-vpc ）。
  # クラス E（240.0.0.0/4）にしないのは、Local Network Access がこの範囲を公開のアドレスと見なすため
  ip_cidr_range            = "10.0.0.0/26"
  private_ip_google_access = true

  lifecycle {
    create_before_destroy = true
  }
}

resource "google_compute_address" "egress" {
  count      = local.egress_count
  name       = "vg-egress"
  region     = local.region
  depends_on = [google_project_service.compute]

  lifecycle {
    # 変数の書き忘れで解放すると同じ IP は戻らず、撮るサイトの側の許可が、次に割り当てられた他人に効くため
    prevent_destroy = true
  }
}

resource "google_compute_router" "egress" {
  count   = local.egress_count
  name    = "vg-egress"
  region  = local.region
  network = google_compute_network.egress[0].id

  lifecycle {
    create_before_destroy = true
  }
}

resource "google_compute_router_nat" "egress" {
  count                              = local.egress_count
  name                               = "vg-egress"
  router                             = google_compute_router.egress[0].name
  region                             = local.region
  nat_ip_allocate_option             = "MANUAL_ONLY"
  nat_ips                            = [google_compute_address.egress[0].self_link]
  source_subnetwork_ip_ranges_to_nat = "LIST_OF_SUBNETWORKS"
  # 固定の割り当て（既定の 64、または固定の 1024）にしないのは、Connection: close を返して接続を使い回さないサイトを撮ると、
  # 同じ宛先への新しい接続が短時間に大量に張られ、閉じた後も TIME_WAIT のあいだポートをふさぐため、割り当てを超えた接続を NAT が落とすから。
  # 動的な割り当ては endpoint independent mapping と併用できないので、false にする
  enable_dynamic_port_allocation      = true
  enable_endpoint_independent_mapping = false
  # 最小は、動的に増える前の割り当て。1 つの IP の 64,512 ポートで 63 インスタンスまで割り当てられ、/26 のアドレスを使い切っても足りる
  min_ports_per_vm          = 1024
  max_ports_per_vm          = 65536
  tcp_time_wait_timeout_sec = 30

  subnetwork {
    name                    = google_compute_subnetwork.egress[0].id
    source_ip_ranges_to_nat = ["ALL_IP_RANGES"]
  }

  log_config {
    enable = true
    filter = "ERRORS_ONLY"
  }

  lifecycle {
    create_before_destroy = true
  }
}

output "static_egress_ip" {
  description = "撮影ジョブの出口の固定の IP。static_egress_slots が空なら null"
  value       = one(google_compute_address.egress[*].address)
}
