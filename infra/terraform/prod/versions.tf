terraform {
  required_version = "= 1.17.3"

  cloud {}

  required_providers {
    terracurl = {
      source  = "devops-rob/terracurl"
      version = "2.11.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "3.9.1"
    }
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
