begin;

create extension if not exists pgtap with schema extensions;

-- Test-local privilege so assertions can run after SET ROLE (rolled back).
grant usage on schema extensions to control_plane_app, control_plane_worker, control_plane_dispatcher;

select extensions.plan(26);

-- Setup as migration/admin role (postgres has BYPASSRLS locally).
insert into control.owners (id, name) values
  ('own_a', 'Owner A'),
  ('own_b', 'Owner B');

insert into control.managed_sessions (id, owner_id) values
  ('ses_a', 'own_a'),
  ('ses_b', 'own_b');

insert into control.turns (
  deadline_at,
  id, session_id, owner_id, status, dispatch_state, input_text,
  opencode_user_message_id, ended_at, last_seq
) values
  (now(), 'trn_a', 'ses_a', 'own_a', 'completed', 'accepted', 'hello', 'msg_a', now(), 0),
  (now(), 'trn_b', 'ses_b', 'own_b', 'completed', 'accepted', 'hello', 'msg_b', now(), 0);

insert into control.operations (
  id, type, owner_id, session_id, state, attempts, max_attempts,
  available_at, lease_owner, lease_expires_at
) values
  ('op_due_a', 'turn.dispatch', 'own_a', 'ses_a', 'queued', 0, 5, now() - interval '5 minutes', null, null),
  ('op_due_b', 'turn.dispatch', 'own_b', 'ses_b', 'queued', 0, 5, now() - interval '1 minute', null, null),
  ('op_future_a', 'turn.dispatch', 'own_a', 'ses_a', 'queued', 0, 5, now() + interval '1 hour', null, null),
  ('op_future_b', 'turn.dispatch', 'own_b', 'ses_b', 'queued', 0, 5, now() + interval '1 hour', null, null),
  ('op_other_running_a', 'turn.dispatch', 'own_a', 'ses_a', 'running', 1, 5, now() - interval '5 minutes', 'w_other', now() + interval '1 hour'),
  ('op_expired_running_b', 'turn.dispatch', 'own_b', 'ses_b', 'running', 1, 5, now() - interval '5 minutes', 'w_old', now() - interval '5 minutes'),
  ('op_succeeded_a', 'turn.dispatch', 'own_a', 'ses_a', 'succeeded', 1, 5, now() - interval '5 minutes', 'w_other', now());

insert into control.outbox_events (id, operation_id, topic, payload, published_at) values
  ('out_due_a', 'op_due_a', 'turn.dispatch', '{"operationId":"op_due_a"}', null),
  ('out_due_b', 'op_due_b', 'turn.dispatch', '{"operationId":"op_due_b"}', null),
  ('out_future_a', 'op_future_a', 'turn.dispatch', '{"operationId":"op_future_a"}', null),
  ('out_future_b', 'op_future_b', 'turn.dispatch', '{"operationId":"op_future_b"}', null),
  ('out_other_running_a', 'op_other_running_a', 'turn.dispatch', '{"operationId":"op_other_running_a"}', null),
  ('out_expired_b', 'op_expired_running_b', 'turn.dispatch', '{"operationId":"op_expired_running_b"}', null),
  ('out_published_a', 'op_succeeded_a', 'turn.dispatch', '{"operationId":"op_succeeded_a"}', now());

insert into control.turn_events (
  turn_id, session_id, owner_id, seq, event_id, agent_seq, type, payload, expires_at
) values
  ('trn_a', 'ses_a', 'own_a', 0, 'ev_gc_a', null, 'turn.accepted', '{"secret":"a"}', now() - interval '2 hours'),
  ('trn_a', 'ses_a', 'own_a', 1, 'ev_future_a', null, 'turn.started', '{}', now() + interval '1 hour'),
  ('trn_a', 'ses_a', 'own_a', 2, 'ev_null_a', null, 'turn.completed', '{}', null),
  ('trn_b', 'ses_b', 'own_b', 0, 'ev_gc_b', null, 'turn.accepted', '{"secret":"b"}', now() - interval '1 hour');

insert into control.idempotency_keys (
  owner_id, method, path, key, request_hash, response_body, expires_at
) values
  ('own_a', 'POST', '/v1/sessions', 'exp_a', 'hash_a', '{"secret":"a"}', now() - interval '2 hours'),
  ('own_b', 'POST', '/v1/sessions', 'exp_b', 'hash_b', '{"secret":"b"}', now() - interval '1 hour'),
  ('own_a', 'POST', '/v1/sessions', 'live_a', 'hash_c', '{"ok":true}', now() + interval '1 hour');

-- ---------------------------------------------------------------------------
-- Worker claim / recovery
-- ---------------------------------------------------------------------------

set local role control_plane_worker;
set local control.worker_id = 'w1';
set local control.owner_id = '';

-- 1. Worker sees only claimable queued due or lease-expired running operations.
select extensions.results_eq(
  $$
    select id::text from control.operations order by id
  $$,
  $$
    values ('op_due_a'::text), ('op_due_b'::text), ('op_expired_running_b'::text)
  $$,
  'worker sees queued due work and expired leases, not future/other running/succeeded work'
);

-- 2. Claiming an operation requires lease_owner to match control.worker_id.
select extensions.results_eq(
  $$
    update control.operations
    set state = 'running',
        attempts = attempts + 1,
        lease_owner = 'w1',
        lease_expires_at = now() + interval '60 seconds',
        updated_at = now()
    where id = 'op_due_a'
    returning id::text
  $$,
  $$
    values ('op_due_a'::text)
  $$,
  'worker can claim a due operation and read its owner_id after claim'
);

-- 3. Future queued operations cannot be claimed yet.
select extensions.results_eq(
  $$
    with updated as (
      update control.operations
      set state = 'running',
          lease_owner = 'w1',
          lease_expires_at = now() + interval '60 seconds',
          updated_at = now()
      where id = 'op_future_a'
      returning 1
    )
    select count(*)::int from updated
  $$,
  $$
    values (0::int)
  $$,
  'worker cannot claim a future queued operation'
);

-- 4. Another worker's unexpired running operation is not visible.
select extensions.is(
  (
    select count(*)::int
    from control.operations
    where id = 'op_other_running_a'
  ),
  0,
  'worker cannot see another worker active running operation'
);

-- 5. Worker cannot rewrite immutable operation ownership columns.
select extensions.throws_ok(
  $$
    update control.operations set owner_id = 'own_b' where id = 'op_due_a'
  $$,
  '42501',
  'permission denied for table operations',
  'worker cannot change operations.owner_id'
);

-- 6. Worker can recover an expired running operation into needs_attention.
select extensions.results_eq(
  $$
    update control.operations
    set state = 'needs_attention',
        lease_owner = 'w1',
        lease_expires_at = null,
        last_error = 'lease expired',
        updated_at = now()
    where id = 'op_expired_running_b'
    returning id::text
  $$,
  $$
    values ('op_expired_running_b'::text)
  $$,
  'worker can recover an expired running lease'
);

-- 7. After claim, setting owner_id allows owner-scoped domain updates.
set local control.owner_id = 'own_a';

select extensions.results_eq(
  $$
    update control.managed_sessions
    set title = 'worker updated', updated_at = now()
    where id = 'ses_a'
    returning id::text
  $$,
  $$
    values ('ses_a'::text)
  $$,
  'worker updates domain rows after setting control.owner_id'
);

-- 8. Owner-scoped worker cannot see another owner's non-claimable outbox.
select extensions.is(
  (
    select count(*)::int
    from control.outbox_events
    where id = 'out_future_b'
  ),
  0,
  'worker with owner A scope cannot see owner B non-claimable outbox'
);

-- ---------------------------------------------------------------------------
-- Dispatcher
-- ---------------------------------------------------------------------------

set local control.owner_id = '';
reset role;
set local role control_plane_dispatcher;
set local control.publish_outbox_id = '';

-- 9. Dispatcher sees unpublished outbox rows only.
select extensions.results_eq(
  $$
    select id::text from control.outbox_events order by id
  $$,
  $$
    values
      ('out_due_a'::text),
      ('out_due_b'::text),
      ('out_expired_b'::text),
      ('out_future_a'::text),
      ('out_future_b'::text),
      ('out_other_running_a'::text)
  $$,
  'dispatcher sees only unpublished outbox rows'
);

-- 10. Dispatcher reads only operation id / available_at for unpublished outbox.
select extensions.results_eq(
  $$
    select id::text from control.operations order by id
  $$,
  $$
    values
      ('op_due_a'::text),
      ('op_due_b'::text),
      ('op_expired_running_b'::text),
      ('op_future_a'::text),
      ('op_future_b'::text),
      ('op_other_running_a'::text)
  $$,
  'dispatcher sees only operations that still have unpublished outbox rows'
);

-- 11. Dispatcher cannot read other operation columns.
select extensions.throws_ok(
  $$
    select type from control.operations limit 1
  $$,
  '42501',
  'permission denied for table operations',
  'dispatcher cannot read operations.type'
);

-- 12. Publishing requires the target row GUC (prevents reading other published rows).
select extensions.throws_ok(
  $$
    update control.outbox_events
    set publish_attempts = publish_attempts + 1
    where id = 'out_due_a'
  $$,
  '42501',
  'new row violates row-level security policy for table "outbox_events"',
  'dispatcher update requires control.publish_outbox_id'
);

-- 13. Dispatcher records publish success for the targeted outbox row.
set local control.publish_outbox_id = 'out_due_a';

select extensions.results_eq(
  $$
    update control.outbox_events
    set published_at = now(),
        publish_attempts = publish_attempts + 1,
        last_error = null
    where id = 'out_due_a'
    returning id::text
  $$,
  $$
    values ('out_due_a'::text)
  $$,
  'dispatcher can mark the targeted outbox row published'
);

-- 14. After clearing the target GUC, the just-published row is hidden.
set local control.publish_outbox_id = '';

select extensions.results_eq(
  $$
    select id::text from control.outbox_events order by id
  $$,
  $$
    values
      ('out_due_b'::text),
      ('out_expired_b'::text),
      ('out_future_a'::text),
      ('out_future_b'::text),
      ('out_other_running_a'::text)
  $$,
  'published outbox rows are not readable by dispatcher after publish'
);

-- 15. Dispatcher cannot modify outbox payload/topic.
set local control.publish_outbox_id = 'out_due_b';

select extensions.throws_ok(
  $$
    update control.outbox_events set topic = 'hacked' where id = 'out_due_b'
  $$,
  '42501',
  'permission denied for table outbox_events',
  'dispatcher cannot modify outbox topic/payload'
);

-- 16. Dispatcher cannot insert outbox rows.
select extensions.throws_ok(
  $$
    insert into control.outbox_events (id, operation_id, topic, payload)
    values ('out_bad', 'op_due_b', 'turn.dispatch', '{}')
  $$,
  '42501',
  'permission denied for table outbox_events',
  'dispatcher cannot insert outbox rows'
);

-- 17. Dispatcher cannot delete outbox rows.
select extensions.throws_ok(
  $$
    delete from control.outbox_events where id = 'out_due_b'
  $$,
  '42501',
  'permission denied for table outbox_events',
  'dispatcher cannot delete outbox rows'
);

-- 18. Dispatcher cannot update operations.
select extensions.throws_ok(
  $$
    update control.operations set state = 'queued' where id = 'op_due_b'
  $$,
  '42501',
  'permission denied for table operations',
  'dispatcher cannot update operations'
);

-- ---------------------------------------------------------------------------
-- TTL GC as worker (expired rows only)
-- ---------------------------------------------------------------------------

reset role;
set local role control_plane_worker;
set local control.worker_id = 'w1';
set local control.owner_id = '';
set local control.publish_outbox_id = '';

-- 19. Worker cross-owner visibility is limited to expired turn_events.
select extensions.results_eq(
  $$
    select event_id::text from control.turn_events order by event_id
  $$,
  $$
    values ('ev_gc_a'::text), ('ev_gc_b'::text)
  $$,
  'worker sees only expired turn_events for TTL GC'
);

-- 20. Worker cross-owner visibility is limited to expired idempotency keys.
select extensions.results_eq(
  $$
    select key::text from control.idempotency_keys order by key
  $$,
  $$
    values ('exp_a'::text), ('exp_b'::text)
  $$,
  'worker sees only expired idempotency key metadata for TTL GC'
);

-- 21. Worker cannot read idempotency response_body.
select extensions.throws_ok(
  $$
    select response_body from control.idempotency_keys limit 1
  $$,
  '42501',
  'permission denied for table idempotency_keys',
  'worker cannot read expired idempotency response_body'
);

-- 22. Bounded batch delete of turn_events removes exactly the oldest expired row.
select extensions.results_eq(
  $$
    with doomed as (
      select turn_id, seq
      from control.turn_events
      where expires_at is not null and expires_at <= now()
      order by expires_at, turn_id, seq
      limit 1
    )
    delete from control.turn_events as te
    using doomed
    where te.turn_id = doomed.turn_id
      and te.seq = doomed.seq
    returning te.event_id::text
  $$,
  $$
    values ('ev_gc_a'::text)
  $$,
  'worker batch deletes one expired turn_event'
);

-- 23. Bounded batch delete of idempotency keys removes exactly the oldest expired row.
select extensions.results_eq(
  $$
    with doomed as (
      select owner_id, method, path, key
      from control.idempotency_keys
      where expires_at <= now()
      order by expires_at, owner_id, method, path, key
      limit 1
    )
    delete from control.idempotency_keys as k
    using doomed
    where k.owner_id = doomed.owner_id
      and k.method = doomed.method
      and k.path = doomed.path
      and k.key = doomed.key
    returning k.key::text
  $$,
  $$
    values ('exp_a'::text)
  $$,
  'worker batch deletes one expired idempotency key'
);

-- 24. Worker cannot delete non-expired turn_events.
select extensions.results_eq(
  $$
    with deleted as (
      delete from control.turn_events
      where event_id = 'ev_null_a'
      returning 1
    )
    select count(*)::int from deleted
  $$,
  $$
    values (0::int)
  $$,
  'worker cannot delete active/non-expired turn_events'
);

-- 25. Worker cannot delete non-expired idempotency keys.
select extensions.results_eq(
  $$
    with deleted as (
      delete from control.idempotency_keys
      where key = 'live_a'
      returning 1
    )
    select count(*)::int from deleted
  $$,
  $$
    values (0::int)
  $$,
  'worker cannot delete non-expired idempotency keys'
);

-- 26. Remaining rows confirm GC only removed expired rows.
reset role;

select extensions.is(
  (
    select jsonb_build_object(
      'turn_events', (select count(*) from control.turn_events),
      'idempotency_keys', (select count(*) from control.idempotency_keys)
    )
  ),
  '{"turn_events": 3, "idempotency_keys": 2}'::jsonb,
  'GC leaves active/future events and unexpired idempotency keys untouched'
);

select * from extensions.finish();
rollback;
