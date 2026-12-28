begin;

create extension if not exists pgtap with schema extensions;

-- Test-local privilege so assertions can run after SET ROLE (rolled back).
grant usage on schema extensions to control_plane_app, control_plane_worker, control_plane_dispatcher;

select extensions.plan(21);

-- Setup as migration/admin role (postgres has BYPASSRLS locally).
insert into control.owners (id, name) values
  ('own_a', 'Owner A'),
  ('own_b', 'Owner B');

insert into control.managed_sessions (id, owner_id, deleting_at) values
  -- healthy / future / recent rows that the Reaper must not see cross-owner
  ('ses_healthy', 'own_a', null),
  ('ses_future', 'own_b', null),
  ('ses_done', 'own_a', null),
  ('ses_delete_recent', 'own_a', now() - interval '1 minute'),
  -- stalled turns
  ('ses_trn_deadline', 'own_a', null),
  ('ses_trn_timeout', 'own_b', null),
  ('ses_trn_abort_fallback', 'own_a', null),
  ('ses_trn_runtime_dead', 'own_b', null),
  ('ses_trn_hb', 'own_a', null),
  ('ses_trn_null_rt', 'own_b', null),
  -- stalled runtimes
  ('ses_rt_heartbeat', 'own_a', null),
  ('ses_rt_idle', 'own_b', null),
  ('ses_rt_starting', 'own_a', null),
  ('ses_rt_stopping', 'own_b', null),
  ('ses_rt_error', 'own_a', null),
  ('ses_rt_busy', 'own_b', null),
  ('ses_rt_stopped', 'own_a', null),
  -- stalled deletes / tombstones
  ('ses_delete_stalled', 'own_a', now() - interval '20 minutes'),
  ('ses_delete_candidate', 'own_b', now() - interval '20 minutes'),
  ('ses_delete_tombstone', 'own_a', now() - interval '25 hours'),
  ('ses_delete_tombstone_blocked', 'own_b', now() - interval '25 hours');

insert into control.volumes (id, session_id, owner_id, provider, state) values
  ('vol_healthy', 'ses_healthy', 'own_a', 'vercel_drive', 'ready'),
  ('vol_future', 'ses_future', 'own_b', 'vercel_drive', 'ready'),
  ('vol_done', 'ses_done', 'own_a', 'vercel_drive', 'ready'),
  ('vol_delete_recent', 'ses_delete_recent', 'own_a', 'vercel_drive', 'ready'),
  ('vol_delete_stalled', 'ses_delete_stalled', 'own_a', 'vercel_drive', 'ready'),
  ('vol_delete_candidate', 'ses_delete_candidate', 'own_b', 'vercel_drive', 'deleting'),
  ('vol_delete_tombstone', 'ses_delete_tombstone', 'own_a', 'vercel_drive', 'deleted'),
  ('vol_delete_tombstone_blocked', 'ses_delete_tombstone_blocked', 'own_b', 'vercel_drive', 'deleted');

insert into control.runtimes (
  id, session_id, owner_id, generation, provider, state,
  heartbeat_at, idle_deadline, created_at, updated_at
) values
  ('rtm_healthy', 'ses_healthy', 'own_a', 1, 'vercel_sandbox', 'ready',
    now() - interval '1 minute', now() + interval '1 hour', now() - interval '1 hour', now() - interval '1 minute'),
  ('rtm_future', 'ses_future', 'own_b', 1, 'vercel_sandbox', 'starting',
    null, null, now() - interval '1 minute', now() - interval '1 minute'),
  ('rtm_done', 'ses_done', 'own_a', 1, 'vercel_sandbox', 'ready',
    now() - interval '1 minute', now() + interval '1 hour', now() - interval '1 hour', now() - interval '1 minute'),
  ('rtm_trn_deadline', 'ses_trn_deadline', 'own_a', 1, 'vercel_sandbox', 'ready',
    now() - interval '1 minute', now() + interval '1 hour', now() - interval '1 hour', now() - interval '1 minute'),
  ('rtm_trn_timeout', 'ses_trn_timeout', 'own_b', 1, 'vercel_sandbox', 'ready',
    now() - interval '1 minute', now() + interval '1 hour', now() - interval '1 hour', now() - interval '1 minute'),
  ('rtm_trn_abort', 'ses_trn_abort_fallback', 'own_a', 1, 'vercel_sandbox', 'ready',
    now() - interval '1 minute', now() + interval '1 hour', now() - interval '1 hour', now() - interval '1 minute'),
  ('rtm_trn_runtime_dead', 'ses_trn_runtime_dead', 'own_b', 1, 'vercel_sandbox', 'error',
    now() - interval '1 minute', null, now() - interval '1 hour', now() - interval '1 minute'),
  ('rtm_trn_hb', 'ses_trn_hb', 'own_a', 1, 'vercel_sandbox', 'ready',
    now() - interval '20 minutes', now() + interval '1 hour', now() - interval '1 hour', now() - interval '20 minutes'),
  ('rtm_null_rt', 'ses_trn_null_rt', 'own_b', 1, 'vercel_sandbox', 'ready',
    now() - interval '20 minutes', now() + interval '1 hour', now() - interval '1 hour', now() - interval '20 minutes'),
  ('rtm_rt_heartbeat', 'ses_rt_heartbeat', 'own_a', 1, 'vercel_sandbox', 'ready',
    now() - interval '20 minutes', null, now() - interval '1 hour', now() - interval '20 minutes'),
  ('rtm_rt_idle', 'ses_rt_idle', 'own_b', 1, 'vercel_sandbox', 'ready',
    now() - interval '1 minute', now() - interval '1 minute', now() - interval '1 hour', now() - interval '1 minute'),
  ('rtm_rt_starting', 'ses_rt_starting', 'own_a', 1, 'vercel_sandbox', 'starting',
    null, null, now() - interval '1 hour', now() - interval '1 hour'),
  ('rtm_rt_stopping', 'ses_rt_stopping', 'own_b', 1, 'vercel_sandbox', 'stopping',
    now() - interval '1 minute', null, now() - interval '2 hours', now() - interval '1 hour'),
  ('rtm_rt_error', 'ses_rt_error', 'own_a', 1, 'vercel_sandbox', 'error',
    now() - interval '1 minute', null, now() - interval '1 hour', now() - interval '1 minute'),
  ('rtm_rt_busy', 'ses_rt_busy', 'own_b', 1, 'vercel_sandbox', 'busy',
    now() - interval '1 minute', null, now() - interval '1 hour', now() - interval '1 minute'),
  ('rtm_rt_stopped', 'ses_rt_stopped', 'own_a', 1, 'vercel_sandbox', 'stopped',
    now() - interval '1 minute', null, now() - interval '1 hour', now() - interval '1 minute');

insert into control.turns (
  id, session_id, owner_id, runtime_id, runtime_generation,
  status, dispatch_state, input_text, opencode_user_message_id,
  reconcile_deadline, started_at, ended_at, created_at, updated_at
) values
  ('trn_healthy', 'ses_healthy', 'own_a', 'rtm_healthy', 1,
    'running', 'accepted', 'hello', 'msg_healthy',
    null, now() - interval '1 minute', null, now() - interval '1 minute', now() - interval '1 minute'),
  ('trn_future', 'ses_future', 'own_b', null, null,
    'pending', 'queued', 'hello', 'msg_future',
    null, null, null, now() - interval '1 minute', now() - interval '1 minute'),
  ('trn_done', 'ses_done', 'own_a', 'rtm_done', 1,
    'completed', 'accepted', 'hello', 'msg_done',
    null, now() - interval '2 hours', now() - interval '1 hour', now() - interval '2 hours', now() - interval '1 hour'),
  ('trn_deadline', 'ses_trn_deadline', 'own_a', 'rtm_trn_deadline', 1,
    'running', 'accepted', 'hello', 'msg_deadline',
    now() - interval '1 minute', now() - interval '1 minute', null, now() - interval '2 minutes', now() - interval '1 minute'),
  ('trn_timeout', 'ses_trn_timeout', 'own_b', 'rtm_trn_timeout', 1,
    'running', 'accepted', 'hello', 'msg_timeout',
    null, now() - interval '2 hours', null, now() - interval '2 hours', now() - interval '2 hours'),
  ('trn_abort_fallback', 'ses_trn_abort_fallback', 'own_a', 'rtm_trn_abort', 1,
    'aborting', 'accepted', 'hello', 'msg_abort_fallback',
    null, now() - interval '10 minutes', null, now() - interval '10 minutes', now() - interval '10 minutes'),
  ('trn_runtime_dead', 'ses_trn_runtime_dead', 'own_b', 'rtm_trn_runtime_dead', 1,
    'running', 'accepted', 'hello', 'msg_runtime_dead',
    null, now() - interval '1 minute', null, now() - interval '1 minute', now() - interval '1 minute'),
  ('trn_runtime_hb', 'ses_trn_hb', 'own_a', 'rtm_trn_hb', 1,
    'running', 'accepted', 'hello', 'msg_runtime_hb',
    null, now() - interval '1 minute', null, now() - interval '1 minute', now() - interval '1 minute'),
  ('trn_null_rt', 'ses_trn_null_rt', 'own_b', null, null,
    'running', 'accepted', 'hello', 'msg_null_rt',
    null, now() - interval '1 minute', null, now() - interval '1 minute', now() - interval '1 minute');

update control.managed_sessions as s
set active_turn_id = v.active_turn_id,
    current_runtime_id = v.current_runtime_id
from (values
  ('ses_healthy', 'trn_healthy', 'rtm_healthy'),
  ('ses_future', 'trn_future', 'rtm_future'),
  ('ses_done', null, 'rtm_done'),
  ('ses_trn_deadline', 'trn_deadline', 'rtm_trn_deadline'),
  ('ses_trn_timeout', 'trn_timeout', 'rtm_trn_timeout'),
  ('ses_trn_abort_fallback', 'trn_abort_fallback', 'rtm_trn_abort'),
  ('ses_trn_runtime_dead', 'trn_runtime_dead', 'rtm_trn_runtime_dead'),
  ('ses_trn_hb', 'trn_runtime_hb', 'rtm_trn_hb'),
  ('ses_trn_null_rt', 'trn_null_rt', 'rtm_null_rt'),
  ('ses_rt_heartbeat', null, 'rtm_rt_heartbeat'),
  ('ses_rt_idle', null, 'rtm_rt_idle'),
  ('ses_rt_starting', null, 'rtm_rt_starting'),
  ('ses_rt_stopping', null, 'rtm_rt_stopping'),
  ('ses_rt_error', null, 'rtm_rt_error'),
  ('ses_rt_busy', null, 'rtm_rt_busy'),
  ('ses_rt_stopped', null, 'rtm_rt_stopped')
) as v(session_id, active_turn_id, current_runtime_id)
where s.id = v.session_id;

insert into control.operations (
  id, type, owner_id, session_id, state, attempts, max_attempts, available_at
) values
  ('op_delete_stalled', 'session.delete', 'own_a', 'ses_delete_stalled', 'succeeded', 1, 5, now() - interval '20 minutes'),
  ('op_tombstone_block', 'turn.dispatch', 'own_b', 'ses_delete_tombstone_blocked', 'queued', 0, 5, now() + interval '1 hour'),
  ('op_delete_recent', 'session.delete', 'own_a', 'ses_delete_recent', 'queued', 0, 5, now() + interval '1 hour'),
  ('op_healthy_old_delete', 'session.delete', 'own_a', 'ses_healthy', 'succeeded', 1, 5, now() - interval '1 hour'),
  ('op_healthy_future', 'turn.dispatch', 'own_b', 'ses_future', 'queued', 0, 5, now() + interval '1 hour');

-- ---------------------------------------------------------------------------
-- Reaper worker scope: fail-closed before setting the reaper GUCs
-- ---------------------------------------------------------------------------

set local role control_plane_worker;
set local control.worker_id = 'w_reaper_test';
set local control.owner_id = '';

-- 1. Without reaper GUCs no cross-owner stalled row is visible (fail-closed).
select extensions.is(
  (
    select jsonb_build_object(
      'managed_sessions', (select count(*) from control.managed_sessions),
      'volumes', (select count(*) from control.volumes),
      'runtimes', (select count(*) from control.runtimes),
      'turns', (select count(*) from control.turns),
      'operations', (select count(*) from control.operations)
    )
  ),
  '{"managed_sessions": 0, "volumes": 0, "runtimes": 0, "turns": 0, "operations": 0}'::jsonb,
  'worker without reaper GUCs cannot see any stalled rows'
);

-- Set the same transaction-local thresholds the Reaper uses.
select set_config('control.reaper_at', now()::text, true);
select set_config('control.reaper_heartbeat_cutoff', (now() - interval '10 minutes')::text, true);
select set_config('control.reaper_stalled_cutoff', (now() - interval '15 minutes')::text, true);
select set_config('control.reaper_reconcile_cutoff', (now() - interval '5 minutes')::text, true);
select set_config('control.reaper_turn_cutoff', (now() - interval '30 minutes')::text, true);
select set_config('control.reaper_tombstone_cutoff', (now() - interval '24 hours')::text, true);

-- 2. Worker sees only sessions that own stalled rows or are stalled deletes.
select extensions.results_eq(
  $$ select id::text from control.managed_sessions order by id $$,
  $$
    values
      ('ses_delete_candidate'::text),
      ('ses_delete_stalled'::text),
      ('ses_delete_tombstone'::text),
      ('ses_delete_tombstone_blocked'::text),
      ('ses_rt_busy'::text),
      ('ses_rt_error'::text),
      ('ses_rt_heartbeat'::text),
      ('ses_rt_idle'::text),
      ('ses_rt_starting'::text),
      ('ses_rt_stopped'::text),
      ('ses_rt_stopping'::text),
      ('ses_trn_abort_fallback'::text),
      ('ses_trn_deadline'::text),
      ('ses_trn_hb'::text),
      ('ses_trn_null_rt'::text),
      ('ses_trn_runtime_dead'::text),
      ('ses_trn_timeout'::text)
  $$,
  'worker sees stalled sessions and sessions owning stalled turns/runtimes only'
);

-- 3. Worker sees only stalled active turns.
select extensions.results_eq(
  $$ select id::text from control.turns order by id $$,
  $$
    values
      ('trn_abort_fallback'::text),
      ('trn_deadline'::text),
      ('trn_runtime_dead'::text),
      ('trn_runtime_hb'::text),
      ('trn_timeout'::text)
  $$,
  'worker sees only stalled active turns (reconcile/turn timeout/dead runtime)'
);

-- 4. Worker sees only stalled/unusable runtimes.
select extensions.results_eq(
  $$ select id::text from control.runtimes order by id $$,
  $$
    values
      ('rtm_null_rt'::text),
      ('rtm_rt_busy'::text),
      ('rtm_rt_error'::text),
      ('rtm_rt_heartbeat'::text),
      ('rtm_rt_idle'::text),
      ('rtm_rt_starting'::text),
      ('rtm_rt_stopped'::text),
      ('rtm_rt_stopping'::text),
      ('rtm_trn_hb'::text),
      ('rtm_trn_runtime_dead'::text)
  $$,
  'worker sees only stopping/error/stopped/busy/heartbeat-stale/idle-expired runtimes'
);

-- 5. Worker sees volumes only for stalled deleting sessions.
select extensions.results_eq(
  $$ select id::text from control.volumes order by id $$,
  $$
    values
      ('vol_delete_candidate'::text),
      ('vol_delete_stalled'::text),
      ('vol_delete_tombstone'::text),
      ('vol_delete_tombstone_blocked'::text)
  $$,
  'worker sees volumes only for stalled deleting sessions'
);

-- 6. Worker sees only deleting-session operations needed by NOT EXISTS checks.
select extensions.results_eq(
  $$ select id::text from control.operations order by id $$,
  $$
    values
      ('op_delete_stalled'::text),
      ('op_tombstone_block'::text)
  $$,
  'worker sees deleting-session operations only, not general operations'
);

-- 7. Healthy / future / recent-delete sessions stay hidden.
select extensions.is(
  (
    select count(*)::int
    from control.managed_sessions
    where id in ('ses_healthy', 'ses_future', 'ses_done', 'ses_delete_recent')
  ),
  0,
  'worker cannot see healthy, future, or recent deleting sessions'
);

-- 8. Healthy / future / terminal turns stay hidden.
select extensions.is(
  (
    select count(*)::int
    from control.turns
    where id in ('trn_healthy', 'trn_future', 'trn_done')
  ),
  0,
  'worker cannot see healthy, future, or terminal turns'
);

-- 9. Healthy / future runtimes stay hidden.
select extensions.is(
  (
    select count(*)::int
    from control.runtimes
    where id in (
      'rtm_healthy', 'rtm_future', 'rtm_done',
      'rtm_trn_deadline', 'rtm_trn_timeout', 'rtm_trn_abort'
    )
  ),
  0,
  'worker cannot see healthy or future runtimes'
);

-- 10. Safe under-visibility: a turn with runtime_id NULL is hidden even when
-- only managed_sessions.current_runtime_id points at a stalled runtime.
select extensions.is(
  (select count(*)::int from control.turns where id = 'trn_null_rt'),
  0,
  'turn with NULL runtime_id stays hidden to avoid managed_sessions recursion'
);

-- ---------------------------------------------------------------------------
-- Reaper queries as executed on control_plane_worker
-- ---------------------------------------------------------------------------

-- 11. Stalled turns query (reconcile deadline / fallback / timeout / runtime).
select extensions.results_eq(
  $$
    select t.id::text
    from control.turns as t
    join control.managed_sessions as s
      on s.id = t.session_id and s.owner_id = t.owner_id
    left join control.runtimes as r
      on r.id = coalesce(t.runtime_id, s.current_runtime_id)
     and r.owner_id = t.owner_id
    where t.status in ('pending', 'running', 'aborting')
      and s.deleting_at is null
      and (
        (t.reconcile_deadline is not null
          and t.reconcile_deadline <= current_setting('control.reaper_at', true)::timestamptz)
        or (
          t.reconcile_deadline is null
          and (t.status = 'aborting' or (t.status = 'pending' and t.dispatch_state = 'reconciling'))
          and t.updated_at <= current_setting('control.reaper_reconcile_cutoff', true)::timestamptz
        )
        or coalesce(t.started_at, t.created_at)
           <= current_setting('control.reaper_turn_cutoff', true)::timestamptz
        or (
          r.id is not null
          and (
            (
              r.state in ('ready', 'busy', 'starting')
              and coalesce(r.heartbeat_at, r.updated_at)
                  <= current_setting('control.reaper_heartbeat_cutoff', true)::timestamptz
            )
            or r.state in ('stopping', 'error', 'stopped')
          )
        )
      )
    order by t.id
  $$,
  $$
    values
      ('trn_abort_fallback'::text),
      ('trn_deadline'::text),
      ('trn_runtime_dead'::text),
      ('trn_runtime_hb'::text),
      ('trn_timeout'::text)
  $$,
  'Reaper stalled-turn query returns the expected worker-visible turns'
);

-- 12. Stalled runtimes query (heartbeat/idle/state, no active turn).
select extensions.results_eq(
  $$
    select r.id::text
    from control.runtimes as r
    join control.managed_sessions as s
      on s.id = r.session_id and s.owner_id = r.owner_id
    where s.deleting_at is null
      and r.state <> 'stopped'
      and not exists (
        select 1
        from control.turns as t
        where t.session_id = r.session_id
          and t.owner_id = r.owner_id
          and t.status in ('pending', 'running', 'aborting')
      )
      and (
        r.state in ('error', 'busy')
        or (
          r.state = 'ready'
          and (
            (r.idle_deadline is not null
              and r.idle_deadline <= current_setting('control.reaper_at', true)::timestamptz)
            or coalesce(r.heartbeat_at, r.updated_at)
               <= current_setting('control.reaper_heartbeat_cutoff', true)::timestamptz
          )
        )
        or (
          r.state = 'starting'
          and r.updated_at <= current_setting('control.reaper_heartbeat_cutoff', true)::timestamptz
        )
        or (
          r.state = 'stopping'
          and r.updated_at <= current_setting('control.reaper_stalled_cutoff', true)::timestamptz
        )
      )
    order by r.id
  $$,
  $$
    values
      ('rtm_null_rt'::text),
      ('rtm_rt_busy'::text),
      ('rtm_rt_error'::text),
      ('rtm_rt_heartbeat'::text),
      ('rtm_rt_idle'::text),
      ('rtm_rt_starting'::text),
      ('rtm_rt_stopping'::text)
  $$,
  'Reaper stalled-runtime query returns the expected worker-visible runtimes'
);

-- 13. Stalled deletes query (volume live + no session.delete operation).
select extensions.results_eq(
  $$
    select s.id::text
    from control.managed_sessions as s
    join control.volumes as v
      on v.session_id = s.id and v.owner_id = s.owner_id
    where s.deleting_at is not null
      and s.deleting_at <= current_setting('control.reaper_stalled_cutoff', true)::timestamptz
      and v.state <> 'deleted'
      and not exists (
        select 1
        from control.operations as o
        where o.session_id = s.id
          and o.owner_id = s.owner_id
          and o.type = 'session.delete'
          and o.state in ('queued', 'running', 'succeeded')
      )
    order by s.id
  $$,
  $$
    values ('ses_delete_candidate'::text)
  $$,
  'Reaper stalled-delete query excludes sessions with visible session.delete operations'
);

-- 14. Tombstone GC query (volume deleted, no live runtime, no queued/running operation).
select extensions.results_eq(
  $$
    select s.id::text
    from control.managed_sessions as s
    where s.deleting_at is not null
      and s.deleting_at <= current_setting('control.reaper_tombstone_cutoff', true)::timestamptz
      and coalesce(
        (select v.state from control.volumes as v
         where v.session_id = s.id and v.owner_id = s.owner_id),
        'deleted'
      ) = 'deleted'
      and not exists (
        select 1
        from control.runtimes as r
        where r.session_id = s.id
          and r.owner_id = s.owner_id
          and r.state <> 'stopped'
      )
      and not exists (
        select 1
        from control.operations as o
        where o.session_id = s.id
          and o.owner_id = s.owner_id
          and o.state in ('queued', 'running')
      )
    order by s.id
  $$,
  $$
    values ('ses_delete_tombstone'::text)
  $$,
  'Reaper tombstone query excludes deleting sessions with visible queued/running operations'
);

-- 15. Clearing any required reaper threshold makes all cross-owner rows hidden again.
select set_config('control.reaper_turn_cutoff', '', true);

select extensions.is(
  (
    select jsonb_build_object(
      'managed_sessions', (select count(*) from control.managed_sessions),
      'volumes', (select count(*) from control.volumes),
      'runtimes', (select count(*) from control.runtimes),
      'turns', (select count(*) from control.turns),
      'operations', (select count(*) from control.operations)
    )
  ),
  '{"managed_sessions": 0, "volumes": 0, "runtimes": 0, "turns": 0, "operations": 0}'::jsonb,
  'missing reaper cutoff GUC fails closed even when other GUCs are set'
);

select set_config('control.reaper_turn_cutoff', (now() - interval '30 minutes')::text, true);

-- 16. Worker with an owner scope stays owner-isolated (reaper policies require owner_id empty).
set local control.owner_id = 'own_a';

select extensions.is(
  (
    select jsonb_build_object(
      'foreign_sessions', (select count(*) from control.managed_sessions where owner_id <> 'own_a'),
      'foreign_volumes', (select count(*) from control.volumes where owner_id <> 'own_a'),
      'foreign_runtimes', (select count(*) from control.runtimes where owner_id <> 'own_a'),
      'foreign_turns', (select count(*) from control.turns where owner_id <> 'own_a'),
      'foreign_operations', (select count(*) from control.operations where owner_id <> 'own_a'),
      'own_stalled_session', (select count(*) from control.managed_sessions where id = 'ses_trn_deadline')
    )
  ),
  '{
    "foreign_sessions": 0,
    "foreign_volumes": 0,
    "foreign_runtimes": 0,
    "foreign_turns": 0,
    "foreign_operations": 0,
    "own_stalled_session": 1
  }'::jsonb,
  'owner-scoped worker cannot use reaper policies to see another owner'
);

-- ---------------------------------------------------------------------------
-- control_plane_app owner isolation is unchanged
-- ---------------------------------------------------------------------------

reset role;
set local role control_plane_app;
set local control.owner_id = 'own_a';

-- 17. App role owner A sees only owner A rows (stalled or not).
select extensions.is(
  (
    select jsonb_build_object(
      'foreign_owners', (select count(*) from control.owners where id <> 'own_a'),
      'foreign_sessions', (select count(*) from control.managed_sessions where owner_id <> 'own_a'),
      'foreign_volumes', (select count(*) from control.volumes where owner_id <> 'own_a'),
      'foreign_runtimes', (select count(*) from control.runtimes where owner_id <> 'own_a'),
      'foreign_turns', (select count(*) from control.turns where owner_id <> 'own_a'),
      'foreign_operations', (select count(*) from control.operations where owner_id <> 'own_a'),
      'own_stalled_session', (select count(*) from control.managed_sessions where id = 'ses_trn_deadline')
    )
  ),
  '{
    "foreign_owners": 0,
    "foreign_sessions": 0,
    "foreign_volumes": 0,
    "foreign_runtimes": 0,
    "foreign_turns": 0,
    "foreign_operations": 0,
    "own_stalled_session": 1
  }'::jsonb,
  'control_plane_app owner A still cannot see any owner B row'
);

-- 18. App role without owner scope sees no domain rows.
set local control.owner_id = '';

select extensions.is(
  (
    select jsonb_build_object(
      'managed_sessions', (select count(*) from control.managed_sessions),
      'volumes', (select count(*) from control.volumes),
      'runtimes', (select count(*) from control.runtimes),
      'turns', (select count(*) from control.turns),
      'operations', (select count(*) from control.operations)
    )
  ),
  '{"managed_sessions": 0, "volumes": 0, "runtimes": 0, "turns": 0, "operations": 0}'::jsonb,
  'control_plane_app without owner scope still sees no domain rows'
);

reset role;
update control.managed_sessions set next_probe_at = now() - interval '1 minute' where id = 'ses_healthy';
update control.managed_sessions set next_probe_at = now() + interval '1 minute' where id = 'ses_future';
set local role control_plane_worker;
set local control.worker_id = 'scoped-reaper';
set local control.owner_id = '';
set local control.reaper_at = '';
set local control.scoped_reaper_at = '';
select extensions.is(
  (select count(*)::integer from control.managed_sessions where id in ('ses_healthy', 'ses_future')),
  0, 'scoped reaper visibility requires a transaction-local deadline'
);
select set_config('control.scoped_reaper_at', now()::text, true);
select extensions.is(
  (select array_agg(id order by id) from control.managed_sessions where id in ('ses_healthy', 'ses_future')),
  array['ses_healthy'], 'scoped reaper sees only due sessions'
);
set local control.owner_id = 'own_b';
select extensions.is(
  (select array_agg(id order by id) from control.managed_sessions where id in ('ses_healthy', 'ses_future')),
  array['ses_future'], 'owner scope disables scoped reaper cross-owner reads'
);

select * from extensions.finish();
rollback;
