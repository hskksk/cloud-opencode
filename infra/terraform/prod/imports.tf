import {
  to = vercel_project.control_plane
  id = "${var.vercel_team_id}/${var.control_plane_project_id}"
}

import {
  to = vercel_vcr_repository.sandbox
  id = "${var.vercel_team_id}/${var.control_plane_project_id}/${local.sandbox_repository_name}"
}

import {
  for_each = { for key, item in var.control_plane_config : key => item.import_id if item.import_id != null }
  to       = vercel_project_environment_variable.control_plane_deployment_config[each.key]
  id       = "${var.vercel_team_id}/${var.control_plane_project_id}/${each.value}"
}

import {
  for_each = { for key, item in var.control_plane_secrets : key => item.import_id if item.import_id != null }
  to       = vercel_project_environment_variable.control_plane_secret[each.key]
  id       = "write-only:${var.vercel_team_id}/${var.control_plane_project_id}/${each.value}"
}

import {
  to = vercel_project.console
  id = "${var.vercel_team_id}/${var.console_project_id}"
}

import {
  for_each = { for key, item in var.console_config : key => item.import_id if item.import_id != null }
  to       = vercel_project_environment_variable.console_config[each.key]
  id       = "${var.vercel_team_id}/${var.console_project_id}/${each.value}"
}

import {
  for_each = { for key, item in var.console_secrets : key => item.import_id if item.import_id != null }
  to       = vercel_project_environment_variable.console_secret[each.key]
  id       = "write-only:${var.vercel_team_id}/${var.console_project_id}/${each.value}"
}

import {
  to = supabase_project.prod
  id = var.supabase_project_ref
}

import {
  to = supabase_settings.prod
  id = var.supabase_project_ref
}
