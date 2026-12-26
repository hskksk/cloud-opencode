output "control_plane_project_id" {
  description = "ID of the Production Vercel control-plane project."
  value       = vercel_project.control_plane.id
}
