locals {
  generatable_control_plane_keys = ["CURSOR_SIGNING_SECRET", "RUNTIME_TOKEN_SECRET"]
  generated_control_plane_keys = toset([
    for key, item in var.control_plane_secrets : key if item.generate
  ])

  control_plane_secret_values = merge(
    var.control_plane_secret_values,
    local.supabase_control_plane_secret_values,
    { for key, password in ephemeral.random_password.control_plane_key : key => password.result },
  )
}

ephemeral "random_password" "control_plane_key" {
  for_each = local.generated_control_plane_keys

  length  = 48
  special = false
}
