resource "supabase_project" "prod" {
  organization_id              = var.supabase_organization_slug
  name                         = var.supabase_project_name
  region                       = var.supabase_region
  database_password_wo         = var.supabase_database_password
  database_password_wo_version = var.supabase_database_password_version

  lifecycle {
    prevent_destroy = true

    postcondition {
      condition     = self.id == var.supabase_project_ref
      error_message = "The Supabase project in state must match supabase_project_ref."
    }
  }
}

resource "supabase_settings" "prod" {
  project_ref     = supabase_project.prod.id
  ssl_enforcement = true

  api = jsonencode(merge({
    db_schema            = join(",", var.supabase_api.schemas)
    db_extra_search_path = join(",", var.supabase_api.extra_search_path)
    max_rows             = var.supabase_api.max_rows
  }, var.supabase_api.db_pool == null ? {} : { db_pool = var.supabase_api.db_pool }))

  lifecycle {
    prevent_destroy = true
  }
}
