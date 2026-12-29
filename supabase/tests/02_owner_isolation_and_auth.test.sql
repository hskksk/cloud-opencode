begin;

create extension if not exists pgtap with schema extensions;

-- Test-local privilege so assertions can run after SET ROLE (rolled back).
grant usage on schema extensions to control_plane_app, control_plane_worker, control_plane_dispatcher;

select extensions.plan(18);

-- Setup as migration/admin role (postgres has BYPASSRLS locally).
insert into control.owners (id, name) values
  ('own_a', 'Owner A'),
  ('own_b', 'Owner B');

insert into control.api_keys (id, owner_id, key_prefix, key_hash) values
  ('key_a', 'own_a', 'pfx_a', 'hash_a'),
  ('key_b', 'own_b', 'pfx_b', 'hash_b');

insert into control.managed_sessions (id, owner_id) values
  ('ses_a', 'own_a'),
  ('ses_b', 'own_b');

insert into control.volumes (id, session_id, owner_id, provider, state) values
  ('vol_a', 'ses_a', 'own_a', 'vercel_drive', 'ready'),
  ('vol_b', 'ses_b', 'own_b', 'vercel_drive', 'ready');

insert into control.runtimes (id, session_id, owner_id, generation, provider, state) values
  ('rtm_a', 'ses_a', 'own_a', 1, 'vercel_sandbox', 'ready'),
  ('rtm_b', 'ses_b', 'own_b', 1, 'vercel_sandbox', 'ready');

insert into control.turns (
  deadline_at,
  id, session_id, owner_id, runtime_id, runtime_generation,
  status, dispatch_state, input_text, opencode_user_message_id, ended_at, last_seq
) values
  (now(), 'trn_a', 'ses_a', 'own_a', 'rtm_a', 1, 'completed', 'accepted', 'hello', 'msg_a', now(), 0),
  (now(), 'trn_b', 'ses_b', 'own_b', 'rtm_b', 1, 'completed', 'accepted', 'hello', 'msg_b', now(), 0);

insert into control.turn_events (
  turn_id, session_id, owner_id, seq, event_id, agent_seq, type, payload, expires_at
) values
  ('trn_a', 'ses_a', 'own_a', 0, 'evt_a0', null, 'turn.accepted', '{}', now() + interval '24 hours'),
  ('trn_b', 'ses_b', 'own_b', 0, 'evt_b0', null, 'turn.accepted', '{}', now() + interval '24 hours');

insert into control.turn_reconciliations (turn_id, session_id, owner_id, reason, state) values
  ('trn_a', 'ses_a', 'own_a', 'prompt_timeout', 'complete'),
  ('trn_b', 'ses_b', 'own_b', 'prompt_timeout', 'complete');

insert into control.idempotency_keys (owner_id, method, path, key, request_hash) values
  ('own_a', 'POST', '/v1/sessions', 'idem_a', 'hash_a'),
  ('own_b', 'POST', '/v1/sessions', 'idem_b', 'hash_b');

insert into control.operations (id, type, owner_id, session_id) values
  ('op_a', 'turn.dispatch', 'own_a', 'ses_a'),
  ('op_b', 'turn.dispatch', 'own_b', 'ses_b');

insert into control.outbox_events (id, operation_id, topic, payload) values
  ('out_a', 'op_a', 'turn.dispatch', '{"operationId":"op_a"}'),
  ('out_b', 'op_b', 'turn.dispatch', '{"operationId":"op_b"}');

-- 1. Owner A sees only its own rows in every table.
set local role control_plane_app;
set local control.owner_id = 'own_a';

select extensions.is(
  (
    select jsonb_build_object(
      'owners', (select count(*) from control.owners),
      'api_keys', (select count(*) from control.api_keys),
      'managed_sessions', (select count(*) from control.managed_sessions),
      'volumes', (select count(*) from control.volumes),
      'runtimes', (select count(*) from control.runtimes),
      'turns', (select count(*) from control.turns),
      'turn_events', (select count(*) from control.turn_events),
      'turn_reconciliations', (select count(*) from control.turn_reconciliations),
      'idempotency_keys', (select count(*) from control.idempotency_keys),
      'operations', (select count(*) from control.operations),
      'outbox_events', (select count(*) from control.outbox_events)
    )
  ),
  '{
    "owners": 1,
    "api_keys": 1,
    "managed_sessions": 1,
    "volumes": 1,
    "runtimes": 1,
    "turns": 1,
    "turn_events": 1,
    "turn_reconciliations": 1,
    "idempotency_keys": 1,
    "operations": 1,
    "outbox_events": 1
  }'::jsonb,
  'owner A sees only its own rows across all control tables'
);

-- 2. Other owner's resource is hidden even by explicit id.
select extensions.is(
  (select count(*)::int from control.managed_sessions where id = 'ses_b'),
  0,
  'owner A cannot see owner B session by id'
);

-- 3. Owner predicate is enforced on INSERT WITH CHECK.
select extensions.throws_ok(
  $$
    insert into control.managed_sessions (id, owner_id)
    values ('ses_a_spoof', 'own_b')
  $$,
  '42501',
  'new row violates row-level security policy for table "managed_sessions"',
  'owner A cannot insert a session for owner B'
);

-- 4. Owner predicate is enforced on UPDATE USING.
select extensions.results_eq(
  $$
    with updated as (
      update control.managed_sessions
      set title = 'hijacked'
      where id = 'ses_b'
      returning 1
    )
    select count(*)::int from updated
  $$,
  $$
    values (0::int)
  $$,
  'owner A cannot update owner B session'
);

-- 5. Owner A can update its own session.
select extensions.results_eq(
  $$
    with updated as (
      update control.managed_sessions
      set title = 'mine'
      where id = 'ses_a'
      returning 1
    )
    select count(*)::int from updated
  $$,
  $$
    values (1::int)
  $$,
  'owner A can update its own session'
);

-- 6. outbox_events ownership derives from the operation row (no owner_id column).
select extensions.throws_ok(
  $$
    insert into control.outbox_events (id, operation_id, topic, payload)
    values ('out_spoof', 'op_b', 'turn.dispatch', '{"operationId":"op_b"}')
  $$,
  '42501',
  'new row violates row-level security policy for table "outbox_events"',
  'owner A cannot create outbox for owner B operation'
);

-- 7. Missing owner scope yields zero rows everywhere.
set local control.owner_id = '';

select extensions.is(
  (
    select jsonb_build_object(
      'owners', (select count(*) from control.owners),
      'api_keys', (select count(*) from control.api_keys),
      'managed_sessions', (select count(*) from control.managed_sessions),
      'volumes', (select count(*) from control.volumes),
      'runtimes', (select count(*) from control.runtimes),
      'turns', (select count(*) from control.turns),
      'turn_events', (select count(*) from control.turn_events),
      'turn_reconciliations', (select count(*) from control.turn_reconciliations),
      'idempotency_keys', (select count(*) from control.idempotency_keys),
      'operations', (select count(*) from control.operations),
      'outbox_events', (select count(*) from control.outbox_events)
    )
  ),
  '{
    "owners": 0,
    "api_keys": 0,
    "managed_sessions": 0,
    "volumes": 0,
    "runtimes": 0,
    "turns": 0,
    "turn_events": 0,
    "turn_reconciliations": 0,
    "idempotency_keys": 0,
    "operations": 0,
    "outbox_events": 0
  }'::jsonb,
  'no owner scope means no rows are visible'
);

-- 8. Pre-auth API key lookup selects only the row matching key_prefix.
set local control.api_key_prefix = 'pfx_a';

select extensions.results_eq(
  $$
    select id::text from control.api_keys order by id
  $$,
  $$
    values ('key_a'::text)
  $$,
  'pre-auth api_key_prefix exposes only the matching API key row'
);

-- 9. Pre-auth API key lookup cannot update the row (owner scope still required).
select extensions.results_eq(
  $$
    with updated as (
      update control.api_keys
      set last_used_at = now()
      where id = 'key_a'
      returning 1
    )
    select count(*)::int from updated
  $$,
  $$
    values (0::int)
  $$,
  'pre-auth prefix alone cannot update api_keys'
);

-- 10. Setting owner B while prefix pfx_a remains set cannot expose owner A key.
set local control.owner_id = 'own_b';

select extensions.results_eq(
  $$
    select id::text from control.api_keys order by id
  $$,
  $$
    values ('key_b'::text)
  $$,
  'owner B with stale prefix pfx_a still sees only its own key'
);

-- 11. Authenticated owner can update its own API key metadata.
set local control.owner_id = 'own_a';

select extensions.results_eq(
  $$
    with updated as (
      update control.api_keys
      set last_used_at = now()
      where id = 'key_a'
      returning 1
    )
    select count(*)::int from updated
  $$,
  $$
    values (1::int)
  $$,
  'owner A can update its own api_keys row'
);

-- 12. Pre-auth Runtime callback lookup selects only the path runtimeId row.
set local control.owner_id = '';
set local control.runtime_id = 'rtm_a';

select extensions.results_eq(
  $$
    select id::text from control.runtimes order by id
  $$,
  $$
    values ('rtm_a'::text)
  $$,
  'pre-auth runtime_id exposes only the matching Runtime row'
);

-- 13. Pre-auth Runtime lookup cannot update heartbeat until owner is established.
select extensions.results_eq(
  $$
    with updated as (
      update control.runtimes
      set updated_at = now()
      where id = 'rtm_a'
      returning 1
    )
    select count(*)::int from updated
  $$,
  $$
    values (0::int)
  $$,
  'pre-auth runtime_id alone cannot update runtimes'
);

-- 14. Setting owner B while runtime_id rtm_a remains set cannot expose owner A runtime.
set local control.owner_id = 'own_b';

select extensions.results_eq(
  $$
    select id::text from control.runtimes order by id
  $$,
  $$
    values ('rtm_b'::text)
  $$,
  'owner B with stale runtime_id rtm_a still sees only its own Runtime'
);

-- 15. After owner authentication, Runtime callback can update its own row.
set local control.owner_id = 'own_a';

select extensions.results_eq(
  $$
    with updated as (
      update control.runtimes
      set updated_at = now()
      where id = 'rtm_a'
      returning 1
    )
    select count(*)::int from updated
  $$,
  $$
    values (1::int)
  $$,
  'owner A can update its own Runtime after authentication'
);

-- 16. Owner A cannot update owner B outbox.
select extensions.results_eq(
  $$
    with updated as (
      update control.outbox_events
      set published_at = now()
      where id = 'out_b'
      returning 1
    )
    select count(*)::int from updated
  $$,
  $$
    values (0::int)
  $$,
  'owner A cannot update owner B outbox'
);

-- 17. Owner A cannot delete owner B session.
select extensions.results_eq(
  $$
    with deleted as (
      delete from control.managed_sessions
      where id = 'ses_b'
      returning 1
    )
    select count(*)::int from deleted
  $$,
  $$
    values (0::int)
  $$,
  'owner A cannot delete owner B session'
);

-- 18. Owner A can insert its own session.
select extensions.lives_ok(
  $$
    insert into control.managed_sessions (id, owner_id)
    values ('ses_a2', 'own_a')
  $$,
  'owner A can insert its own session'
);

reset role;

select * from extensions.finish();
rollback;
