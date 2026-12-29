begin;

-- Old writers must be stopped before deploying this schema.
do $$
begin
  if exists (
    select 1 from control.turns
    where execution_mode = 'legacy' and status in ('pending', 'running', 'aborting')
  ) or exists (
    select 1 from control.operations
    where type in ('runtime.start', 'runtime.stop', 'turn.interrupt', 'turn.reconcile')
      and state in ('queued', 'running')
  ) then
    raise exception 'Retire legacy Turns and queued Runtime operations before removing legacy fields';
  end if;
end
$$;

drop policy turns_worker_reaper_select on control.turns;
drop policy runtimes_worker_reaper_select on control.runtimes;

alter policy managed_sessions_worker_reaper_select on control.managed_sessions
  using (
    coalesce((select current_setting('control.owner_id', true)), '') = ''
    and nullif(current_setting('control.worker_id', true), '') is not null
    and nullif(current_setting('control.reaper_stalled_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_tombstone_cutoff', true), '') is not null
    and (
      deleting_at <= nullif(current_setting('control.reaper_stalled_cutoff', true), '')::timestamptz
      or deleting_at <= nullif(current_setting('control.reaper_tombstone_cutoff', true), '')::timestamptz
    )
  );

alter policy volumes_worker_reaper_select on control.volumes
  using (
    coalesce((select current_setting('control.owner_id', true)), '') = ''
    and nullif(current_setting('control.worker_id', true), '') is not null
    and nullif(current_setting('control.reaper_stalled_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_tombstone_cutoff', true), '') is not null
    and exists (
      select 1 from control.managed_sessions s
      where s.id = volumes.session_id and s.owner_id = volumes.owner_id
      and (
        s.deleting_at <= nullif(current_setting('control.reaper_stalled_cutoff', true), '')::timestamptz
        or s.deleting_at <= nullif(current_setting('control.reaper_tombstone_cutoff', true), '')::timestamptz
      )
    )
  );

alter policy operations_worker_reaper_select on control.operations
  using (
    coalesce((select current_setting('control.owner_id', true)), '') = ''
    and nullif(current_setting('control.worker_id', true), '') is not null
    and nullif(current_setting('control.reaper_stalled_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_tombstone_cutoff', true), '') is not null
    and (state in ('queued', 'running') or (type = 'session.delete' and state = 'succeeded'))
    and exists (
      select 1 from control.managed_sessions s
      where s.id = operations.session_id and s.owner_id = operations.owner_id
      and (
        s.deleting_at <= nullif(current_setting('control.reaper_stalled_cutoff', true), '')::timestamptz
        or s.deleting_at <= nullif(current_setting('control.reaper_tombstone_cutoff', true), '')::timestamptz
      )
    )
  );

create policy runtimes_worker_tombstone_select on control.runtimes
  for select to control_plane_worker
  using (
    coalesce((select current_setting('control.owner_id', true)), '') = ''
    and nullif(current_setting('control.worker_id', true), '') is not null
    and nullif(current_setting('control.reaper_stalled_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_tombstone_cutoff', true), '') is not null
    and state <> 'stopped'
    and exists (
      select 1 from control.managed_sessions s
      where s.id = runtimes.session_id and s.owner_id = runtimes.owner_id
      and s.deleting_at <= nullif(current_setting('control.reaper_tombstone_cutoff', true), '')::timestamptz
    )
  );

drop index control.runtimes_active_lease_idx;

alter table control.runtimes
  drop column agent_endpoint,
  drop column agent_started_at,
  drop column heartbeat_at,
  drop column idle_deadline,
  drop column lease_owner,
  drop column lease_expires_at,
  drop column last_error;

alter table control.turns
  alter column execution_mode set default 'scoped',
  drop constraint turns_execution_mode_check,
  add constraint turns_execution_mode_check check (
    (execution_mode = 'legacy' and status in ('completed', 'failed', 'aborted'))
    or (
      execution_mode = 'scoped' and deadline_at is not null
      and ((runtime_id is null) = (runtime_generation is null))
    )
  );

commit;
