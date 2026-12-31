data "supabase_pooler" "control_plane" {
  for_each = { for key, item in var.control_plane_secrets : key => item if key == "DATABASE_URL" }

  project_ref = var.supabase_project_ref

  lifecycle {
    postcondition {
      condition     = can(regex(local.transaction_pooler_pattern, self.url["transaction"]))
      error_message = "Supabase must return a transaction pooler URL with a password placeholder."
    }
  }
}

# supabase_apikeys and supabase_apikey store API key values in state in provider 1.13.0.
ephemeral "terracurl_request" "supabase_realtime_key" {
  for_each = { for key, item in var.control_plane_secrets : key => item if key == "SUPABASE_SECRET_KEY" }

  name               = "Read the existing Supabase Realtime secret key"
  method             = "GET"
  url                = "https://api.supabase.com/v1/projects/${var.supabase_project_ref}/api-keys/${each.value.supabase_key_id}"
  request_parameters = { reveal = "true" }
  headers            = { Authorization = "Bearer ${var.supabase_access_token}" }
  response_codes     = ["200"]
  response_sensitive = true
  skip_renew         = true
  skip_close         = true

  lifecycle {
    postcondition {
      condition = try(
        jsondecode(self.sensitive_response).type == "secret" &&
        lower(jsondecode(self.sensitive_response).id) == lower(each.value.supabase_key_id) &&
        startswith(jsondecode(self.sensitive_response).api_key, "sb_secret_"),
        false,
      )
      error_message = "Supabase did not return the selected secret API key. Check the key UUID and token permissions."
    }
  }
}

locals {
  transaction_pooler_pattern = "^postgres(?:ql)?://[^:/@]+:\\[YOUR-PASSWORD\\]@([a-z0-9.-]+:6543)(?:/postgres)(?:\\?.*)?$"

  control_plane_secret_values = merge(
    var.control_plane_secret_values,
    {
      for key, pooler in data.supabase_pooler.control_plane : key => format(
        "postgresql://%s.%s:%s@%s/postgres?sslmode=require",
        var.control_plane_database_username,
        var.supabase_project_ref,
        replace(urlencode(var.control_plane_database_password), "+", "%20"),
        regex(local.transaction_pooler_pattern, pooler.url["transaction"])[0],
      )
    },
    {
      for key, request in ephemeral.terracurl_request.supabase_realtime_key : key => jsondecode(request.sensitive_response).api_key
    },
  )
}
