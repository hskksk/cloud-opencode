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
    value     = optional(string)
    import_id = optional(string)
  }))
  default  = {}
  nullable = false

  validation {
    condition = length(setsubtract(keys(var.control_plane_config), [
      "SANDBOX_IMAGE",
      "SANDBOX_REGION",
      "GITHUB_ALLOWED_REPOSITORIES",
    ])) == 0
    error_message = "Only the documented control-plane non-secret environment variables are allowed."
  }

  validation {
    condition = alltrue([
      for item in values(var.control_plane_config) : item.import_id == null || can(regex("^[A-Za-z0-9_-]+$", item.import_id))
    ])
    error_message = "Each import_id must be a Vercel environment variable ID."
  }

  validation {
    condition = alltrue([
      for key, item in var.control_plane_config : key == "SANDBOX_IMAGE" ? item.value == null : item.value != null
    ])
    error_message = "Omit SANDBOX_IMAGE.value to use the managed VCR repository. Supply value for the other settings."
  }
}

variable "sandbox_image_digest" {
  description = "Digest of an existing Sandbox runtime image to pin. Uses the latest tag when omitted."
  type        = string
  default     = null

  validation {
    condition     = var.sandbox_image_digest == null || can(regex("^sha256:[a-f0-9]{64}$", var.sandbox_image_digest))
    error_message = "Use a sha256 digest from the Runtime image workflow, without the repository URL or @ prefix."
  }
}

variable "control_plane_secrets" {
  description = "Production secret names, existing environment variable IDs, rotation versions and optional server-side key generation."
  type = map(object({
    import_id       = optional(string)
    version         = optional(number, 1)
    supabase_key_id = optional(string)
    generate        = optional(bool, false)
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

  validation {
    condition = alltrue([
      for key, item in var.control_plane_secrets : !item.generate || (
        contains(local.generatable_control_plane_keys, key) && (item.import_id == null || item.version > 1)
      )
    ])
    error_message = "Only CURSOR_SIGNING_SECRET and RUNTIME_TOKEN_SECRET can be generated. For an existing key, set a rotation version greater than 1 and higher than the deployed version."
  }

  validation {
    condition = alltrue([
      for key, item in var.control_plane_secrets : key == "SUPABASE_SECRET_KEY" ? (
        var.supabase_project_ref != null &&
        can(regex("^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$", item.supabase_key_id))
      ) : item.supabase_key_id == null
    ])
    error_message = "SUPABASE_SECRET_KEY requires supabase_project_ref and the UUID of an existing Supabase secret API key."
  }
}

variable "control_plane_secret_values" {
  description = "Existing Production secrets that need an external value. Supply via TF_VAR_control_plane_secret_values."
  type        = map(string)
  default     = {}
  nullable    = false
  ephemeral   = true
  sensitive   = true

  validation {
    condition = (
      toset(keys(var.control_plane_secret_values)) == setsubtract(
        keys(var.control_plane_secrets),
        setunion(["DATABASE_URL", "SUPABASE_SECRET_KEY"], local.generated_control_plane_keys),
      ) &&
      alltrue([for value in values(var.control_plane_secret_values) : try(trimspace(value) != "", false)])
    )
    error_message = "Supply a non-empty ephemeral value for each managed secret that Terraform does not derive or generate."
  }
}

variable "control_plane_database_username" {
  description = "Existing Control Plane login role for the Supabase transaction pooler."
  type        = string
  default     = null

  validation {
    condition = !contains(keys(var.control_plane_secrets), "DATABASE_URL") || (
      var.supabase_project_ref != null && can(regex("^[a-z_][a-z0-9_]{0,62}$", var.control_plane_database_username))
    )
    error_message = "DATABASE_URL requires supabase_project_ref and the existing Control Plane database login username."
  }
}

variable "control_plane_database_password" {
  description = "Existing Control Plane database login password. Supply via TF_VAR_control_plane_database_password."
  type        = string
  default     = null
  ephemeral   = true
  sensitive   = true

  validation {
    condition     = !contains(keys(var.control_plane_secrets), "DATABASE_URL") || try(length(var.control_plane_database_password) > 0, false)
    error_message = "Supply the existing Control Plane database login password to manage DATABASE_URL."
  }
}

variable "supabase_access_token" {
  description = "Supabase Management API token. Supply via TF_VAR_supabase_access_token when fetching a Realtime API key."
  type        = string
  default     = null
  ephemeral   = true
  sensitive   = true

  validation {
    condition     = !contains(keys(var.control_plane_secrets), "SUPABASE_SECRET_KEY") || try(trimspace(var.supabase_access_token) != "", false)
    error_message = "Supply TF_VAR_supabase_access_token with permission to read the existing Supabase secret API key."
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

variable "supabase_project_ref" {
  description = "Reference ID of the existing Supabase production project."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^[a-z]{20}$", var.supabase_project_ref))
    error_message = "Use the 20-letter Supabase project ref from Project Settings."
  }
}

variable "supabase_organization_slug" {
  description = "Organization slug of the existing Supabase production project."
  type        = string
  nullable    = false
}

variable "supabase_project_name" {
  description = "Display name of the existing Supabase production project."
  type        = string
  nullable    = false
}

variable "supabase_region" {
  description = "Current region of the existing Supabase production project."
  type        = string
  nullable    = false
}

variable "supabase_api" {
  description = "Production PostgREST settings from the existing Supabase project. db_pool is the PostgREST pool size, not Supavisor."
  type = object({
    schemas           = list(string)
    extra_search_path = list(string)
    max_rows          = number
    db_pool           = optional(number)
  })
  nullable = false

  validation {
    condition = try(alltrue([
      for schema in concat(var.supabase_api.schemas, var.supabase_api.extra_search_path) :
      can(regex("^[a-z_][a-z0-9_]*$", schema)) && schema != "control"
    ]), false)
    error_message = "Use simple lowercase schema names. The private control schema must be absent from the Data API schemas and search path."
  }

  validation {
    condition = try(
      var.supabase_api.max_rows >= 0 && floor(var.supabase_api.max_rows) == var.supabase_api.max_rows && (
        var.supabase_api.db_pool == null ? true : var.supabase_api.db_pool >= 1 && floor(var.supabase_api.db_pool) == var.supabase_api.db_pool
      ),
      false,
    )
    error_message = "max_rows must be a non-negative integer and db_pool, if configured, a positive integer."
  }
}

variable "supabase_database_password" {
  description = "Current Supabase database password. Supply only via TF_VAR_supabase_database_password."
  type        = string
  nullable    = false
  ephemeral   = true
  sensitive   = true
}

variable "supabase_database_password_version" {
  description = "Increment when changing the Supabase database password."
  type        = number
  default     = 1
  nullable    = false

  validation {
    condition     = var.supabase_database_password_version >= 1 && floor(var.supabase_database_password_version) == var.supabase_database_password_version
    error_message = "The database password version must be a positive integer."
  }
}
