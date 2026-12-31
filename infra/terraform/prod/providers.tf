provider "vercel" {
  team = var.vercel_team_id
}

provider "supabase" {
  access_token = var.supabase_access_token
}
