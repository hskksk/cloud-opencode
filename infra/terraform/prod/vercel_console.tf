resource "vercel_project" "console" {
  team_id        = var.vercel_team_id
  name           = "cloud-opencode-console"
  root_directory = "apps/console"
  framework      = "nextjs"

  git_repository = {
    type              = "github"
    repo              = "hskksk/cloud-opencode"
    production_branch = "main"
  }

  manage_deployment_protection = false
  manage_passport              = false
  manage_trusted_sources       = false

  lifecycle {
    prevent_destroy = true
    # Preserve existing build overrides and dashboard-owned project settings.
    ignore_changes = [
      auto_assign_custom_domains,
      build_command,
      dev_command,
      git_fork_protection,
      ignore_command,
      install_command,
      oidc_token_config,
      options_allowlist,
      output_directory,
      preview_deployment_suffix,
      skew_protection,
    ]

    postcondition {
      condition     = self.id == var.console_project_id
      error_message = "The Vercel project in state must match console_project_id."
    }
  }
}

resource "vercel_project_environment_variable" "console_config" {
  for_each = var.console_config

  project_id = vercel_project.console.id
  key        = each.key
  target     = ["production"]
  sensitive  = false
  value      = each.value.value

  lifecycle {
    postcondition {
      condition     = each.value.import_id == null || self.id == each.value.import_id
      error_message = "The Vercel environment variable in state must match its import ID."
    }
  }
}

resource "vercel_project_environment_variable" "console_secret" {
  for_each = var.console_secrets

  project_id       = vercel_project.console.id
  key              = each.key
  target           = ["production"]
  sensitive        = true
  value_wo         = var.console_secret_values[each.key]
  value_wo_version = each.value.version

  lifecycle {
    postcondition {
      condition     = each.value.import_id == null || self.id == each.value.import_id
      error_message = "The Vercel environment variable in state must match its import ID."
    }
  }
}
