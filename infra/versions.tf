terraform {
  required_version = "~> 1.16"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "8.12.0"
    }
  }

  # bucket は環境ごとに違うので、terraform init -backend-config=bucket=<p>-tfstate で渡す（docs/runbook.md）
  backend "gcs" {
    prefix = "infra"
  }
}

provider "google" {
  project = var.project_id
  region  = local.region
}
