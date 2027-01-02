output "control_plane_project_id" {
  description = "ID of the Production Vercel control-plane project."
  value       = vercel_project.control_plane.id
}

output "sandbox_image" {
  description = "VCR image reference used for new Production sandboxes."
  value       = local.sandbox_image
}

output "console_project_id" {
  description = "ID of the Production Vercel console project."
  value       = vercel_project.console.id
}

output "supabase_project_ref" {
  description = "Reference ID of the Production Supabase project."
  value       = supabase_project.prod.id
}
