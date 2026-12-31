import {
  to = vercel_project.control_plane
  id = "${var.vercel_team_id}/${var.control_plane_project_id}"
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
