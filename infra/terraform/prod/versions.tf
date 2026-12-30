terraform {
  required_version = "= 1.11.4"

  cloud {}

  required_providers {
    vercel = {
      source  = "vercel/vercel"
      version = "5.34.0"
    }
    supabase = {
      source  = "supabase/supabase"
      version = "1.13.0"
    }
  }
}
