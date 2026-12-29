variable "vercel_team_id" {
  description = "ID of the Vercel team that owns the production projects."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^team_[a-zA-Z0-9]+$", var.vercel_team_id))
    error_message = "Use the Vercel team ID (team_…), as shown in the team's settings."
  }
}

variable "control_plane_project_id" {
  description = "ID of the existing Vercel control-plane project."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^prj_[a-zA-Z0-9]+$", var.control_plane_project_id))
    error_message = "Use the Vercel project ID (prj_…), as shown in the project's settings."
  }
}

variable "control_plane_config" {
  description = "Non-secret Production settings and their existing Vercel environment variable IDs."
  type = map(object({
    value     = string
    import_id = optional(string)
  }))
  default  = {}
  nullable = false

  validation {
    condition = length(setsubtract(keys(var.control_plane_config), [
      "SUPABASE_URL",
      "SANDBOX_IMAGE",
      "SANDBOX_REGION",
      "SANDBOX_TIMEOUT_MS",
      "OPENCODE_VERSION",
      "OPENCODE_DEFAULT_MODEL",
      "OPENCODE_ALLOWED_MODELS",
      "GITHUB_ALLOWED_REPOSITORIES",
      "RATE_LIMIT_PER_MINUTE",
      "RATE_LIMIT_WRITE_PER_MINUTE",
      "LOG_LEVEL",
      "JOURNAL_TTL_HOURS",
      "IDEMPOTENCY_TTL_HOURS",
      "SCOPED_SANDBOX_IDLE_DELETE_MS",
      "TURN_TIMEOUT_MS",
      "PROMPT_RECONCILE_TIMEOUT_MS",
      "RELAY_CLOSE_MARGIN_MS",
      "MAX_CONCURRENT_RUNTIMES_PER_OWNER",
    ])) == 0
    error_message = "Only the documented control-plane non-secret environment variables are allowed."
  }

  validation {
    condition = alltrue([
      for item in values(var.control_plane_config) : item.value != null && (
        item.import_id == null || can(regex("^[A-Za-z0-9_-]+$", item.import_id))
      )
    ])
    error_message = "Each setting needs a value and an import_id matching one Vercel environment variable ID if it already exists."
  }
}

variable "control_plane_secrets" {
  description = "Production secret names, existing environment variable IDs and rotation versions."
  type = map(object({
    import_id = optional(string)
    version   = optional(number, 1)
  }))
  default  = {}
  nullable = false

  validation {
    condition = length(setsubtract(keys(var.control_plane_secrets), [
      "DATABASE_URL",
      "SUPABASE_SECRET_KEY",
      "API_KEY_PEPPER",
      "API_KEY_PEPPER_PREVIOUS",
      "CURSOR_SIGNING_SECRET",
      "RUNTIME_TOKEN_SECRET",
      "OPENCODE_GO_API_KEY",
      "GITHUB_TOKEN",
      "REAPER_CRON_SECRET",
    ])) == 0
    error_message = "Only the documented control-plane secret environment variables are allowed."
  }

  validation {
    condition = alltrue([
      for item in values(var.control_plane_secrets) : item.version >= 1 && floor(item.version) == item.version && (
        item.import_id == null || can(regex("^[A-Za-z0-9_-]+$", item.import_id))
      )
    ])
    error_message = "Secret versions must be positive integers and import_id must be a Vercel environment variable ID if it already exists."
  }
}

variable "control_plane_secret_values" {
  description = "Current values of managed Production secrets. Supply only via TF_VAR_control_plane_secret_values."
  type        = map(string)
  default     = {}
  nullable    = false
  ephemeral   = true
  sensitive   = true

  validation {
    condition = (
      toset(keys(var.control_plane_secret_values)) == toset(keys(var.control_plane_secrets)) &&
      alltrue([for value in values(var.control_plane_secret_values) : try(trimspace(value) != "", false)])
    )
    error_message = "Supply a non-empty ephemeral value for each managed control-plane secret and omit unmanaged keys."
  }
}

variable "console_project_id" {
  description = "ID of the existing Vercel console project."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^prj_[a-zA-Z0-9]+$", var.console_project_id))
    error_message = "Use the Vercel project ID (prj_…), as shown in the project's settings."
  }
}

variable "console_config" {
  description = "Non-secret Production settings and their existing Vercel environment variable IDs."
  type = map(object({
    value     = string
    import_id = optional(string)
  }))
  default  = {}
  nullable = false

  validation {
    condition = length(setsubtract(keys(var.console_config), [
      "AUTH_URL",
      "AUTH_GITHUB_ID",
      "CONSOLE_GITHUB_USER_IDS",
      "CONSOLE_CONTROL_PLANE_URL",
    ])) == 0
    error_message = "Only the documented console non-secret environment variables are allowed."
  }

  validation {
    condition = alltrue([
      for item in values(var.console_config) : item.value != null && (
        item.import_id == null || can(regex("^[A-Za-z0-9_-]+$", item.import_id))
      )
    ])
    error_message = "Each setting needs a value and an import_id matching one Vercel environment variable ID if it already exists."
  }
}

variable "console_secrets" {
  description = "Production secret names, existing environment variable IDs and rotation versions."
  type = map(object({
    import_id = optional(string)
    version   = optional(number, 1)
  }))
  default  = {}
  nullable = false

  validation {
    condition = length(setsubtract(keys(var.console_secrets), [
      "AUTH_SECRET",
      "AUTH_GITHUB_SECRET",
      "CONSOLE_CONTROL_PLANE_API_KEY",
    ])) == 0
    error_message = "Only the documented console secret environment variables are allowed."
  }

  validation {
    condition = alltrue([
      for item in values(var.console_secrets) : item.version >= 1 && floor(item.version) == item.version && (
        item.import_id == null || can(regex("^[A-Za-z0-9_-]+$", item.import_id))
      )
    ])
    error_message = "Secret versions must be positive integers and import_id must be a Vercel environment variable ID if it already exists."
  }
}

variable "console_secret_values" {
  description = "Current values of managed Production secrets. Supply only via TF_VAR_console_secret_values."
  type        = map(string)
  default     = {}
  nullable    = false
  ephemeral   = true
  sensitive   = true

  validation {
    condition = (
      toset(keys(var.console_secret_values)) == toset(keys(var.console_secrets)) &&
      alltrue([for value in values(var.console_secret_values) : try(trimspace(value) != "", false)])
    )
    error_message = "Supply a non-empty ephemeral value for each managed console secret and omit unmanaged keys."
  }
}
