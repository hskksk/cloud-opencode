resource "vercel_project" "control_plane" {
  team_id                                           = var.vercel_team_id
  name                                              = "cloud-opencode-control-plane"
  root_directory                                    = "apps/control-plane"
  framework                                         = null
  automatically_expose_system_environment_variables = true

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
      condition     = self.id == var.control_plane_project_id
      error_message = "The Vercel project in state must match control_plane_project_id."
    }
  }
}

locals {
  sandbox_repository_name = "cloud-opencode-runtime"
  sandbox_image           = "${vercel_vcr_repository.sandbox.url}:latest"
}

resource "vercel_vcr_repository" "sandbox" {
  team_id    = var.vercel_team_id
  project_id = vercel_project.control_plane.id
  name       = local.sandbox_repository_name
  public     = false

  lifecycle {
    prevent_destroy = true
  }
}

resource "vercel_project_environment_variable" "sandbox_image" {
  project_id = vercel_project.control_plane.id
  key        = "SANDBOX_IMAGE"
  target     = ["production"]
  sensitive  = false
  value      = local.sandbox_image

  lifecycle {
    prevent_destroy = true
  }
}

resource "vercel_project_environment_variable" "control_plane_deployment_config" {
  for_each = var.control_plane_config

  project_id = vercel_project.control_plane.id
  key        = each.key
  target     = ["production"]
  sensitive  = false
  value      = each.value.value

  lifecycle {
    prevent_destroy = true

    postcondition {
      condition     = each.value.import_id == null || self.id == each.value.import_id
      error_message = "The Vercel environment variable in state must match its import ID."
    }
  }
}

resource "vercel_project_environment_variable" "control_plane_secret" {
  for_each = var.control_plane_secrets

  project_id       = vercel_project.control_plane.id
  key              = each.key
  target           = ["production"]
  sensitive        = true
  value_wo         = local.control_plane_secret_values[each.key]
  value_wo_version = each.value.version

  lifecycle {
    postcondition {
      condition     = each.value.import_id == null || self.id == each.value.import_id
      error_message = "The Vercel environment variable in state must match its import ID."
    }
  }
}

# Preserve deployments that already imported these keys from the initial stack.
# Other instances of the old resource are detached from state without deleting them.
removed {
  from = vercel_project_environment_variable.control_plane_config

  lifecycle {
    destroy = false
  }
}

moved {
  from = vercel_project_environment_variable.control_plane_config["SANDBOX_IMAGE"]
  to   = vercel_project_environment_variable.control_plane_deployment_config["SANDBOX_IMAGE"]
}

moved {
  from = vercel_project_environment_variable.control_plane_deployment_config["SANDBOX_IMAGE"]
  to   = vercel_project_environment_variable.sandbox_image
}

moved {
  from = vercel_project_environment_variable.control_plane_config["SANDBOX_REGION"]
  to   = vercel_project_environment_variable.control_plane_deployment_config["SANDBOX_REGION"]
}

moved {
  from = vercel_project_environment_variable.control_plane_config["GITHUB_ALLOWED_REPOSITORIES"]
  to   = vercel_project_environment_variable.control_plane_deployment_config["GITHUB_ALLOWED_REPOSITORIES"]
}

# Detach settings already imported under the deployment config address.
moved {
  from = vercel_project_environment_variable.control_plane_deployment_config["SUPABASE_URL"]
  to   = vercel_project_environment_variable.retired_control_plane_settings["SUPABASE_URL"]
}

moved {
  from = vercel_project_environment_variable.control_plane_deployment_config["OPENCODE_DEFAULT_MODEL"]
  to   = vercel_project_environment_variable.retired_control_plane_settings["OPENCODE_DEFAULT_MODEL"]
}

moved {
  from = vercel_project_environment_variable.control_plane_deployment_config["OPENCODE_ALLOWED_MODELS"]
  to   = vercel_project_environment_variable.retired_control_plane_settings["OPENCODE_ALLOWED_MODELS"]
}

removed {
  from = vercel_project_environment_variable.retired_control_plane_settings

  lifecycle {
    destroy = false
  }
}
