locals {
  signing_key_versions = {
    CURSOR_SIGNING_SECRET = 1
    RUNTIME_TOKEN_SECRET  = 1
  }

  control_plane_secret_values = merge(
    var.control_plane_secret_values,
    local.supabase_control_plane_secret_values,
  )
}

ephemeral "random_password" "control_plane_key" {
  for_each = local.signing_key_versions

  length  = 48
  special = false
}

resource "vercel_project_environment_variable" "control_plane_generated_secret" {
  for_each = local.signing_key_versions

  project_id       = vercel_project.control_plane.id
  key              = each.key
  target           = ["production"]
  sensitive        = true
  value_wo         = ephemeral.random_password.control_plane_key[each.key].result
  value_wo_version = each.value

  lifecycle {
    prevent_destroy = true
  }
}

moved {
  from = vercel_project_environment_variable.control_plane_secret["CURSOR_SIGNING_SECRET"]
  to   = vercel_project_environment_variable.control_plane_generated_secret["CURSOR_SIGNING_SECRET"]
}

moved {
  from = vercel_project_environment_variable.control_plane_secret["RUNTIME_TOKEN_SECRET"]
  to   = vercel_project_environment_variable.control_plane_generated_secret["RUNTIME_TOKEN_SECRET"]
}
