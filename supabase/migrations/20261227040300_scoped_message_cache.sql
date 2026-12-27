begin;
alter table control.managed_sessions
  add column history_generation integer,
  add column history_expires_at timestamptz,
  add constraint managed_sessions_history_pointer_check check (
    (history_generation is null) = (history_expires_at is null)
    and (history_generation is null or history_generation > 0)
  );

create table control.message_cache (
  session_id text not null,
  owner_id text not null,
  generation integer not null check (generation > 0),
  message_id text not null,
  created_ms bigint not null,
  body jsonb not null,
  expires_at timestamptz not null,
  primary key (session_id, generation, message_id),
  foreign key (session_id, owner_id) references control.managed_sessions (id, owner_id) on delete restrict
);
create index message_cache_page_idx on control.message_cache (session_id, generation, created_ms, message_id);
create index message_cache_expiry_idx on control.message_cache (expires_at);
alter table control.message_cache enable row level security;
alter table control.message_cache force row level security;
grant select, delete on control.message_cache to control_plane_app;
grant select, insert, update, delete on control.message_cache to control_plane_worker;
create policy message_cache_app_read on control.message_cache for select to control_plane_app
  using (owner_id = (select current_setting('control.owner_id', true)));
create policy message_cache_app_delete on control.message_cache for delete to control_plane_app
  using (owner_id = (select current_setting('control.owner_id', true)));
create policy message_cache_worker_owner on control.message_cache for all to control_plane_worker
  using (owner_id = (select current_setting('control.owner_id', true)))
  with check (owner_id = (select current_setting('control.owner_id', true)));
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'control_plane_cache_gc') then
    create role control_plane_cache_gc nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
  end if;
end
$$;
grant control_plane_cache_gc to control_plane_worker;
grant usage on schema control to control_plane_cache_gc;
grant select (session_id, generation, message_id, expires_at), delete on control.message_cache to control_plane_cache_gc;
create policy message_cache_gc_read on control.message_cache for select to control_plane_cache_gc
  using (expires_at <= statement_timestamp());
create policy message_cache_gc_delete on control.message_cache for delete to control_plane_cache_gc
  using (expires_at <= statement_timestamp());
commit;
