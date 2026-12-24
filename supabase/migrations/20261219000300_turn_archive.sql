create table control.turn_archives (
  turn_id text primary key,
  session_id text not null,
  owner_id text not null,
  data jsonb not null check (jsonb_typeof(data) = 'object'),
  foreign key (turn_id, session_id) references control.turns (id, session_id) on delete cascade,
  foreign key (session_id, owner_id) references control.managed_sessions (id, owner_id)
);
create index turn_archives_session_owner_idx on control.turn_archives (session_id, owner_id);
alter table control.turn_archives enable row level security;
alter table control.turn_archives force row level security;
revoke all on control.turn_archives from public, anon, authenticated, service_role;
grant select, insert on control.turn_archives to control_plane_app;
create policy turn_archives_owner_read on control.turn_archives
  for select to control_plane_app
  using (owner_id = nullif(current_setting('control.owner_id', true), ''));
create policy turn_archives_owner_insert on control.turn_archives
  for insert to control_plane_app
  with check (owner_id = nullif(current_setting('control.owner_id', true), ''));
