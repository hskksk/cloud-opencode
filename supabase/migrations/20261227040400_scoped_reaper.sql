begin;
create table control.reaper_scan (
  id integer primary key check (id = 1),
  provider_cursor text,
  updated_at timestamptz not null default now(),
  last_success_at timestamptz
);
insert into control.reaper_scan (id) values (1);
alter table control.reaper_scan enable row level security;
alter table control.reaper_scan force row level security;
grant select on control.reaper_scan to control_plane_worker;
grant update (provider_cursor, updated_at, last_success_at) on control.reaper_scan to control_plane_worker;
create policy reaper_scan_worker_select on control.reaper_scan for select to control_plane_worker
  using (coalesce(current_setting('control.owner_id', true), '') = ''
    and nullif(current_setting('control.worker_id', true), '') is not null);
create policy reaper_scan_worker_update on control.reaper_scan for update to control_plane_worker
  using (coalesce(current_setting('control.owner_id', true), '') = ''
    and nullif(current_setting('control.worker_id', true), '') is not null);
create policy managed_sessions_scoped_reaper_select on control.managed_sessions for select to control_plane_worker
  using (coalesce(current_setting('control.owner_id', true), '') = ''
    and nullif(current_setting('control.worker_id', true), '') is not null
    and next_probe_at <= nullif(current_setting('control.scoped_reaper_at', true), '')::timestamptz);
alter table control.outbox_events add column delivery_generation integer not null default 0 check (delivery_generation >= 0);
grant update (delivery_generation) on control.outbox_events to control_plane_worker;
commit;
