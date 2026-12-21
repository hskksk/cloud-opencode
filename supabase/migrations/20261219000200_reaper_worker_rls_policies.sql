-- Reaper cross-owner visibility for `control_plane_worker`.
--
-- The Reaper extracts bounded batches of stalled rows across owners inside
-- `withWorkerScope` (`control.owner_id = ''`, `control.worker_id` set) and sets
-- transaction-local thresholds via GUCs:
--   control.reaper_at
--   control.reaper_heartbeat_cutoff
--   control.reaper_stalled_cutoff
--   control.reaper_reconcile_cutoff
--   control.reaper_turn_cutoff
--   control.reaper_tombstone_cutoff
--
-- Fail-closed: each policy requires `control.owner_id` to be empty and all six
-- reaper GUCs to be non-empty. When the GUCs are missing (or an owner scope is
-- active), no cross-owner stalled row is visible to the worker.
--
-- Dependency direction is acyclic so RLS subqueries never recurse:
--   managed_sessions -> turns -> runtimes
--   volumes / operations -> managed_sessions -> turns -> runtimes
-- `runtimes` never references another table; `turns` only references runtimes;
-- `managed_sessions` only references turns/runtimes (and the child policies
-- narrow those subqueries to stalled rows). See supabase/README.md.

-- ---------------------------------------------------------------------------
-- Stalled deleting sessions (recoverStalledDeletes / gcTombstones)
-- and sessions owning stalled active turns or stalled runtimes.
-- ---------------------------------------------------------------------------

create policy managed_sessions_worker_reaper_select
  on control.managed_sessions
  for select to control_plane_worker
  using (
    coalesce((select current_setting('control.owner_id', true)), '') = ''
    and nullif(current_setting('control.reaper_at', true), '') is not null
    and nullif(current_setting('control.reaper_heartbeat_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_stalled_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_reconcile_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_turn_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_tombstone_cutoff', true), '') is not null
    and (
      (
        deleting_at is not null
        and (
          deleting_at <= (
            select nullif(current_setting('control.reaper_stalled_cutoff', true), '')::timestamptz
          )
          or deleting_at <= (
            select nullif(current_setting('control.reaper_tombstone_cutoff', true), '')::timestamptz
          )
        )
      )
      or exists (
        select 1
        from control.turns as t
        where t.session_id = managed_sessions.id
          and t.owner_id = managed_sessions.owner_id
          and t.status in ('pending', 'running', 'aborting')
      )
      or exists (
        select 1
        from control.runtimes as r
        where r.session_id = managed_sessions.id
          and r.owner_id = managed_sessions.owner_id
      )
    )
  );

-- Volumes are visible only for deleting sessions that are old enough for the
-- stalled-delete recovery or tombstone GC thresholds.
create policy volumes_worker_reaper_select
  on control.volumes
  for select to control_plane_worker
  using (
    coalesce((select current_setting('control.owner_id', true)), '') = ''
    and nullif(current_setting('control.reaper_at', true), '') is not null
    and nullif(current_setting('control.reaper_heartbeat_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_stalled_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_reconcile_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_turn_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_tombstone_cutoff', true), '') is not null
    and exists (
      select 1
      from control.managed_sessions as s
      where s.id = volumes.session_id
        and s.owner_id = volumes.owner_id
        and s.deleting_at is not null
        and (
          s.deleting_at <= (
            select nullif(current_setting('control.reaper_stalled_cutoff', true), '')::timestamptz
          )
          or s.deleting_at <= (
            select nullif(current_setting('control.reaper_tombstone_cutoff', true), '')::timestamptz
          )
        )
    )
  );

-- ---------------------------------------------------------------------------
-- Stalled / unusable runtimes (recoverStalledRuntimes and active turns whose
-- runtime is dead or heartbeat-stale). Must NOT reference managed_sessions or
-- turns; both directions would recurse with turns_worker_reaper_select.
-- ---------------------------------------------------------------------------

create policy runtimes_worker_reaper_select
  on control.runtimes
  for select to control_plane_worker
  using (
    coalesce((select current_setting('control.owner_id', true)), '') = ''
    and nullif(current_setting('control.reaper_at', true), '') is not null
    and nullif(current_setting('control.reaper_heartbeat_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_stalled_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_reconcile_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_turn_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_tombstone_cutoff', true), '') is not null
    and (
      state in ('stopping', 'error', 'stopped', 'busy')
      or (
        state = 'ready'
        and (
          (
            idle_deadline is not null
            and idle_deadline <= (
              select nullif(current_setting('control.reaper_at', true), '')::timestamptz
            )
          )
          or coalesce(heartbeat_at, updated_at) <= (
            select nullif(current_setting('control.reaper_heartbeat_cutoff', true), '')::timestamptz
          )
        )
      )
      or (
        state = 'starting'
        and (
          coalesce(heartbeat_at, updated_at) <= (
            select nullif(current_setting('control.reaper_heartbeat_cutoff', true), '')::timestamptz
          )
          or updated_at <= (
            select nullif(current_setting('control.reaper_heartbeat_cutoff', true), '')::timestamptz
          )
        )
      )
    )
  );

-- ---------------------------------------------------------------------------
-- Stalled active turns (reconcile deadline / fallback reconcile / turn timeout /
-- dead or heartbeat-stale runtime). Must NOT reference managed_sessions; when
-- turns.runtime_id is NULL and only managed_sessions.current_runtime_id points
-- at a stalled runtime the turn stays hidden (safe under-visibility; the
-- Reaper never acts on a row it cannot see).
-- ---------------------------------------------------------------------------

create policy turns_worker_reaper_select
  on control.turns
  for select to control_plane_worker
  using (
    coalesce((select current_setting('control.owner_id', true)), '') = ''
    and nullif(current_setting('control.reaper_at', true), '') is not null
    and nullif(current_setting('control.reaper_heartbeat_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_stalled_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_reconcile_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_turn_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_tombstone_cutoff', true), '') is not null
    and status in ('pending', 'running', 'aborting')
    and (
      (
        reconcile_deadline is not null
        and reconcile_deadline <= (
          select nullif(current_setting('control.reaper_at', true), '')::timestamptz
        )
      )
      or (
        reconcile_deadline is null
        and (
          status = 'aborting'
          or (status = 'pending' and dispatch_state = 'reconciling')
        )
        and updated_at <= (
          select nullif(current_setting('control.reaper_reconcile_cutoff', true), '')::timestamptz
        )
      )
      or coalesce(started_at, created_at) <= (
        select nullif(current_setting('control.reaper_turn_cutoff', true), '')::timestamptz
      )
      or exists (
        select 1
        from control.runtimes as r
        where r.id = turns.runtime_id
          and r.owner_id = turns.owner_id
          and (
            (
              r.state in ('ready', 'busy', 'starting')
              and coalesce(r.heartbeat_at, r.updated_at) <= (
                select nullif(current_setting('control.reaper_heartbeat_cutoff', true), '')::timestamptz
              )
            )
            or r.state in ('stopping', 'error', 'stopped')
          )
      )
    )
  );

-- ---------------------------------------------------------------------------
-- Operations of stalled deleting sessions. Needed so the Reaper NOT EXISTS
-- checks for session.delete (queued/running/succeeded) and for any queued or
-- running operation on a tombstone candidate evaluate accurately. Ordinary
-- operations of healthy or non-deleting sessions are never exposed without an
-- owner scope.
-- ---------------------------------------------------------------------------

create policy operations_worker_reaper_select
  on control.operations
  for select to control_plane_worker
  using (
    coalesce((select current_setting('control.owner_id', true)), '') = ''
    and nullif(current_setting('control.reaper_at', true), '') is not null
    and nullif(current_setting('control.reaper_heartbeat_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_stalled_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_reconcile_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_turn_cutoff', true), '') is not null
    and nullif(current_setting('control.reaper_tombstone_cutoff', true), '') is not null
    and session_id is not null
    and (
      state in ('queued', 'running')
      or (type = 'session.delete' and state = 'succeeded')
    )
    and exists (
      select 1
      from control.managed_sessions as s
      where s.id = operations.session_id
        and s.owner_id = operations.owner_id
        and s.deleting_at is not null
        and (
          s.deleting_at <= (
            select nullif(current_setting('control.reaper_stalled_cutoff', true), '')::timestamptz
          )
          or s.deleting_at <= (
            select nullif(current_setting('control.reaper_tombstone_cutoff', true), '')::timestamptz
          )
        )
    )
  );
