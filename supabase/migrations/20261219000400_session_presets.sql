create table control.environments (
  owner_id text not null references control.owners (id) on delete cascade,
  id uuid not null,
  name text not null check (char_length(name) between 1 and 100),
  settings jsonb not null check (jsonb_typeof(settings) = 'object'),
  primary key (owner_id, id)
);

create table control.registered_repositories (
  owner_id text not null references control.owners (id) on delete cascade,
  id uuid not null,
  name text not null check (char_length(name) between 1 and 100),
  url text not null,
  ref text,
  primary key (owner_id, id)
);

alter table control.managed_sessions
  add column environment_snapshot jsonb
    check (environment_snapshot is null or jsonb_typeof(environment_snapshot) = 'object'),
  add column repository_preset jsonb
    check (repository_preset is null or jsonb_typeof(repository_preset) = 'object');

alter table control.environments enable row level security;
alter table control.environments force row level security;
alter table control.registered_repositories enable row level security;
alter table control.registered_repositories force row level security;
revoke all on control.environments, control.registered_repositories
  from public, anon, authenticated, service_role;
grant select, insert, update, delete on control.environments, control.registered_repositories
  to control_plane_app;

create policy environments_owner on control.environments
  for all to control_plane_app
  using (owner_id = nullif(current_setting('control.owner_id', true), ''))
  with check (owner_id = nullif(current_setting('control.owner_id', true), ''));
create policy registered_repositories_owner on control.registered_repositories
  for all to control_plane_app
  using (owner_id = nullif(current_setting('control.owner_id', true), ''))
  with check (owner_id = nullif(current_setting('control.owner_id', true), ''));
