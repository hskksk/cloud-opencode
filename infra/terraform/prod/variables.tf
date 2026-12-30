variable "vercel_team_id" {
  description = "ID of the Vercel team that owns the production projects."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^team_[a-zA-Z0-9]+$", var.vercel_team_id))
    error_message = "Use the Vercel team ID (team_…), as shown in the team's settings."
  }
}
