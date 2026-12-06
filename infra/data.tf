resource "google_firestore_database" "default" {
  name        = "(default)"
  location_id = local.region
  type        = "FIRESTORE_NATIVE"
  depends_on  = [google_project_service.apis]
}

locals {
  indexes = {
    runs_kind_sites_started   = { collection = "runs", fields = [["kind", "ASCENDING"], ["siteIds", "CONTAINS"], ["startedAt", "DESCENDING"]] }
    runs_kind_sites_completed = { collection = "runs", fields = [["kind", "ASCENDING"], ["siteIds", "CONTAINS"], ["completedAt", "DESCENDING"]] }
    runs_kind_sites_env       = { collection = "runs", fields = [["kind", "ASCENDING"], ["siteIds", "CONTAINS"], ["env", "ASCENDING"], ["startedAt", "DESCENDING"]] }
    runs_state_completed      = { collection = "runs", fields = [["state", "ASCENDING"], ["completedAt", "ASCENDING"]] }
    runs_kind_started         = { collection = "runs", fields = [["kind", "ASCENDING"], ["startedAt", "ASCENDING"]] }
    runs_kind_completed       = { collection = "runs", fields = [["kind", "ASCENDING"], ["completedAt", "ASCENDING"]] }
    approvals_run_at          = { collection = "approvals", fields = [["runId", "ASCENDING"], ["at", "DESCENDING"]] }
    deployments_site_recorded = { collection = "deployments", fields = [["siteId", "ASCENDING"], ["recordedAt", "DESCENDING"]] }
  }
}

resource "google_firestore_index" "composite" {
  for_each   = local.indexes
  database   = google_firestore_database.default.name
  collection = each.value.collection

  dynamic "fields" {
    for_each = each.value.fields
    content {
      field_path   = fields.value[0]
      order        = fields.value[1] == "CONTAINS" ? null : fields.value[1]
      array_config = fields.value[1] == "CONTAINS" ? "CONTAINS" : null
    }
  }
}
