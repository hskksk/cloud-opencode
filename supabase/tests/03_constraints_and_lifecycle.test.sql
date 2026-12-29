begin;

create extension if not exists pgtap with schema extensions;

select extensions.plan(34);

-- Setup as migration/admin role (postgres has BYPASSRLS locally).
insert into control.owners (id, name) values
  ('own_a', 'Owner A'),
  ('own_b', 'Owner B');

insert into control.managed_sessions (id, owner_id) values
  ('ses_a', 'own_a'),
  ('ses_b', 'own_b'),
  ('ses_c', 'own_a');

insert into control.volumes (id, session_id, owner_id, provider, provider_ref, state) values
  ('vol_a', 'ses_a', 'own_a', 'vercel_drive', 'drive_a', 'ready'),
  ('vol_b', 'ses_b', 'own_b', 'vercel_drive', 'drive_b', 'ready');

insert into control.runtimes (id, session_id, owner_id, generation, provider, state) values
  ('rtm_a1', 'ses_a', 'own_a', 1, 'vercel_sandbox', 'ready'),
  ('rtm_b1', 'ses_b', 'own_b', 1, 'vercel_sandbox', 'ready');

insert into control.turns (
  deadline_at,
  id, session_id, owner_id, status, dispatch_state, input_text, opencode_user_message_id
) values
  (now(), 'trn_1', 'ses_a', 'own_a', 'pending', 'queued', 'one', 'msg_1'),
  (now(), 'trn_b1', 'ses_b', 'own_b', 'pending', 'queued', 'b', 'msg_b1');

insert into control.idempotency_keys (owner_id, method, path, key, request_hash) values
  ('own_a', 'POST', '/v1/sessions', 'k1', 'hash1'),
  ('own_b', 'POST', '/v1/sessions', 'k2', 'hash2');

insert into control.operations (id, type, owner_id, session_id) values
  ('op_base', 'turn.dispatch', 'own_a', 'ses_a');

insert into control.outbox_events (id, operation_id, topic, payload) values
  ('out_1', 'op_base', 'turn.dispatch', '{"operationId":"op_base"}');

-- 1. One active Turn per Session (partial unique index).
select extensions.throws_ok(
  $$
    insert into control.turns (
      deadline_at,
      id, session_id, owner_id, status, dispatch_state, input_text, opencode_user_message_id
    ) values (now(), 'trn_dup1', 'ses_a', 'own_a', 'pending', 'queued', 'two', 'msg_2')
  $$,
  '23505',
  'duplicate key value violates unique constraint "turns_one_active_per_session_idx"',
  'second active Turn in the same Session is rejected'
);

-- 2. Terminalize first Turn (terminal ended_at is mandatory).
select extensions.lives_ok(
  $$
    update control.turns
    set status = 'completed', ended_at = now(), updated_at = now()
    where id = 'trn_1'
  $$,
  'terminal Turn with ended_at succeeds'
);

-- 3. Once terminal, another active Turn is accepted.
select extensions.lives_ok(
  $$
    insert into control.turns (
      deadline_at,
      id, session_id, owner_id, status, dispatch_state, input_text, opencode_user_message_id
    ) values (now(), 'trn_2', 'ses_a', 'own_a', 'pending', 'queued', 'two', 'msg_2')
  $$,
  'new active Turn succeeds after previous Turn is terminal'
);

-- 4. Terminal status without ended_at is rejected.
select extensions.throws_ok(
  $$
    update control.turns
    set status = 'completed'
    where id = 'trn_2'
  $$,
  '23514',
  'new row for relation "turns" violates check constraint "turns_terminal_ended_at_check"',
  'terminal Turn requires ended_at'
);

-- 5. Session active_turn_id cannot reference another Session's Turn.
select extensions.throws_ok(
  $$
    update control.managed_sessions
    set active_turn_id = 'trn_b1'
    where id = 'ses_a'
  $$,
  '23503',
  'insert or update on table "managed_sessions" violates foreign key constraint "managed_sessions_active_turn_session_fkey"',
  'active_turn_id rejects a Turn from another Session'
);

-- 6. Session active_turn_id can reference its own Turn.
select extensions.lives_ok(
  $$
    update control.managed_sessions
    set active_turn_id = 'trn_2', version = version + 1, updated_at = now()
    where id = 'ses_a'
  $$,
  'active_turn_id accepts its own Turn'
);

-- 7. Session current_runtime_id cannot reference another Session's Runtime.
select extensions.throws_ok(
  $$
    update control.managed_sessions
    set current_runtime_id = 'rtm_b1'
    where id = 'ses_a'
  $$,
  '23503',
  'insert or update on table "managed_sessions" violates foreign key constraint "managed_sessions_current_runtime_session_fkey"',
  'current_runtime_id rejects a Runtime from another Session'
);

-- 8. Session current_runtime_id can reference its own Runtime.
select extensions.lives_ok(
  $$
    update control.managed_sessions
    set current_runtime_id = 'rtm_a1', updated_at = now()
    where id = 'ses_a'
  $$,
  'current_runtime_id accepts its own Runtime'
);

-- 9. Terminalize trn_2 so it no longer occupies the active slot.
select extensions.lives_ok(
  $$
    update control.turns
    set status = 'completed', ended_at = now(), updated_at = now()
    where id = 'trn_2'
  $$,
  'trn_2 can be terminalized'
);

-- 10. Turn runtime composite FK rejects a Runtime from another Session.
select extensions.throws_ok(
  $$
    insert into control.turns (
      deadline_at,
      id, session_id, owner_id, runtime_id, runtime_generation,
      status, dispatch_state, input_text, opencode_user_message_id
    ) values (now(), 'trn_cross', 'ses_a', 'own_a', 'rtm_b1', 1, 'pending', 'queued', 'x', 'msg_x')
  $$,
  '23503',
  'insert or update on table "turns" violates foreign key constraint "turns_runtime_session_fkey"',
  'Turn runtime_id rejects a Runtime from another Session'
);

-- 11. Turn referenced by managed_sessions.active_turn_id cannot be deleted first.
select extensions.throws_ok(
  $$
    delete from control.turns where id = 'trn_2'
  $$,
  '23503',
  'update or delete on table "turns" violates foreign key constraint "managed_sessions_active_turn_session_fkey" on table "managed_sessions"',
  'deleting referenced active Turn is restricted'
);

-- 12. Runtime referenced by managed_sessions.current_runtime_id cannot be deleted first.
select extensions.throws_ok(
  $$
    delete from control.runtimes where id = 'rtm_a1'
  $$,
  '23503',
  'update or delete on table "runtimes" violates foreign key constraint "managed_sessions_current_runtime_session_fkey" on table "managed_sessions"',
  'deleting referenced current Runtime is restricted'
);

-- 13. Multiple CP-generated events (agent_seq NULL) are allowed.
select extensions.lives_ok(
  $$
    insert into control.turn_events (
      turn_id, session_id, owner_id, seq, event_id, agent_seq, type, payload
    ) values
      ('trn_1', 'ses_a', 'own_a', 0, 'ev_1_0', null, 'turn.accepted', '{}'),
      ('trn_1', 'ses_a', 'own_a', 1, 'ev_1_1', null, 'turn.started', '{}')
  $$,
  'CP events with NULL agent_seq do not collide on (turn_id, agent_seq)'
);

-- 14. Global event_id uniqueness.
select extensions.throws_ok(
  $$
    insert into control.turn_events (
      turn_id, session_id, owner_id, seq, event_id, agent_seq, type, payload
    ) values ('trn_b1', 'ses_b', 'own_b', 0, 'ev_1_0', null, 'turn.accepted', '{}')
  $$,
  '23505',
  'duplicate key value violates unique constraint "turn_events_event_id_key"',
  'duplicate event_id is rejected across Turns'
);

-- 15. First agent event with agent_seq 0 succeeds.
select extensions.lives_ok(
  $$
    insert into control.turn_events (
      turn_id, session_id, owner_id, seq, event_id, agent_seq, type, payload
    ) values ('trn_1', 'ses_a', 'own_a', 2, 'ev_1_a0', 0, 'opencode.event', '{"id":"evt"}')
  $$,
  'agent event with agent_seq 0 is accepted'
);

-- 16. Duplicate (turn_id, agent_seq) is rejected.
select extensions.throws_ok(
  $$
    insert into control.turn_events (
      turn_id, session_id, owner_id, seq, event_id, agent_seq, type, payload
    ) values ('trn_1', 'ses_a', 'own_a', 3, 'ev_1_a1', 0, 'opencode.event', '{"id":"evt"}')
  $$,
  '23505',
  'duplicate key value violates unique constraint "turn_events_turn_agent_seq_key"',
  'duplicate agent_seq for the same Turn is rejected'
);

-- 17. Turn event cannot mix turn_id of one Session with session_id of another.
select extensions.throws_ok(
  $$
    insert into control.turn_events (
      turn_id, session_id, owner_id, seq, event_id, agent_seq, type, payload
    ) values ('trn_1', 'ses_b', 'own_b', 4, 'ev_cross', null, 'turn.started', '{}')
  $$,
  '23503',
  'insert or update on table "turn_events" violates foreign key constraint "turn_events_turn_session_fkey"',
  'turn_events composite FK rejects cross-session turn/session pair'
);

-- 18. Idempotency primary key uniqueness.
select extensions.throws_ok(
  $$
    insert into control.idempotency_keys (owner_id, method, path, key, request_hash)
    values ('own_a', 'POST', '/v1/sessions', 'k1', 'different-hash')
  $$,
  '23505',
  'duplicate key value violates unique constraint "idempotency_keys_pkey"',
  'idempotency key is unique per (owner, method, path, key)'
);

-- 19. Idempotency default TTL is 48 hours.
select extensions.ok(
  (
    select expires_at between now() + interval '47 hours' and now() + interval '49 hours'
    from control.idempotency_keys
    where owner_id = 'own_b' and method = 'POST' and path = '/v1/sessions' and key = 'k2'
  ),
  'idempotency_keys.expires_at defaults to now() + 48 hours'
);

-- 20. Outbox is unique per operation.
select extensions.throws_ok(
  $$
    insert into control.outbox_events (id, operation_id, topic, payload)
    values ('out_2', 'op_base', 'turn.dispatch', '{"operationId":"op_base"}')
  $$,
  '23505',
  'duplicate key value violates unique constraint "outbox_events_operation_id_key"',
  'outbox_events.operation_id is unique'
);

-- 21. Outbox requires an existing operation.
select extensions.throws_ok(
  $$
    insert into control.outbox_events (id, operation_id, topic, payload)
    values ('out_bad', 'op_missing', 'turn.dispatch', '{"operationId":"op_missing"}')
  $$,
  '23503',
  'insert or update on table "outbox_events" violates foreign key constraint "outbox_events_operation_id_fkey"',
  'outbox_events rejects a missing operation'
);

-- 22. turn_id requires session_id on operations.
select extensions.throws_ok(
  $$
    insert into control.operations (id, type, owner_id, session_id, turn_id)
    values ('op_bad', 'turn.dispatch', 'own_a', null, 'trn_1')
  $$,
  '23514',
  'new row for relation "operations" violates check constraint "operations_turn_requires_session_check"',
  'operations.turn_id requires session_id'
);

-- 23. One Volume per Session.
select extensions.throws_ok(
  $$
    insert into control.volumes (id, session_id, owner_id, provider, provider_ref, state)
    values ('vol_dup_session', 'ses_a', 'own_a', 'vercel_drive', 'drive_c', 'ready')
  $$,
  '23505',
  'duplicate key value violates unique constraint "volumes_session_id_key"',
  'volumes.session_id is unique (1 Session = 1 Drive)'
);

-- 24. Provider + provider_ref is unique across Volumes.
select extensions.throws_ok(
  $$
    insert into control.volumes (id, session_id, owner_id, provider, provider_ref, state)
    values ('vol_dup_ref', 'ses_c', 'own_a', 'vercel_drive', 'drive_a', 'ready')
  $$,
  '23505',
  'duplicate key value violates unique constraint "volumes_provider_ref_key"',
  'volumes (provider, provider_ref) is unique'
);

-- 25. At most one live Runtime per Session.
select extensions.throws_ok(
  $$
    insert into control.runtimes (id, session_id, owner_id, generation, provider, state)
    values ('rtm_a2', 'ses_a', 'own_a', 2, 'vercel_sandbox', 'starting')
  $$,
  '23505',
  'duplicate key value violates unique constraint "runtimes_one_live_per_session_idx"',
  'second live Runtime generation in the same Session is rejected'
);

-- 26. Stopping the old Runtime frees the live generation slot.
select extensions.lives_ok(
  $$
    update control.runtimes
    set state = 'stopped', ended_at = now(), updated_at = now()
    where id = 'rtm_a1'
  $$,
  'Runtime can transition to stopped'
);

-- 27. New generation is allowed after old Runtime is stopped.
select extensions.lives_ok(
  $$
    insert into control.runtimes (id, session_id, owner_id, generation, provider, state)
    values ('rtm_a2', 'ses_a', 'own_a', 2, 'vercel_sandbox', 'starting')
  $$,
  'new Runtime generation succeeds after previous Runtime is stopped'
);

-- 28. Clear Session active/current references before physical delete.
select extensions.lives_ok(
  $$
    update control.managed_sessions
    set active_turn_id = null, current_runtime_id = null, updated_at = now()
    where id = 'ses_a'
  $$,
  'Session references can be cleared'
);

-- 29. Delete succeeds only after Session reference is cleared.
select extensions.lives_ok(
  $$
    delete from control.turns where id = 'trn_2'
  $$,
  'Turn delete succeeds after clearing active_turn_id'
);

select extensions.throws_ok(
  $$
    update control.managed_sessions
    set recover_turn_id = 'trn_b1', db_dirty = true
    where id = 'ses_a'
  $$,
  '23503',
  'insert or update on table "managed_sessions" violates foreign key constraint "managed_sessions_recovery_turn_fkey"',
  'recovery cannot reference a Turn from another Session'
);

select extensions.lives_ok(
  $$
    insert into control.turns (
      execution_mode,
      id, session_id, owner_id, runtime_id, runtime_generation,
      status, ended_at, input_text, opencode_user_message_id
    ) values
      ('legacy', 'trn_legacy_a', 'ses_a', 'own_a', 'rtm_a1', 1, 'completed', now(), 'a', 'legacy_a'),
      ('legacy', 'trn_legacy_b', 'ses_a', 'own_a', 'rtm_a1', 1, 'completed', now(), 'b', 'legacy_b')
  $$,
  'archived legacy Turns may share a Runtime without a scoped deadline'
);

select extensions.lives_ok(
  $$
    insert into control.turns (
      id, session_id, owner_id, runtime_id, runtime_generation, execution_mode,
      deadline_at, status, ended_at, input_text, opencode_user_message_id
    ) values (
      'trn_scoped_a', 'ses_a', 'own_a', 'rtm_a2', 2, 'scoped',
      now(), 'completed', now(), 'a', 'scoped_a'
    )
  $$,
  'a scoped Turn can reserve a Runtime with a matching generation'
);

select extensions.throws_ok(
  $$
    insert into control.turns (
      id, session_id, owner_id, runtime_id, runtime_generation, execution_mode,
      deadline_at, input_text, opencode_user_message_id
    ) values ('trn_scoped_b', 'ses_a', 'own_a', 'rtm_a2', 2, 'scoped', now(), 'b', 'scoped_b')
  $$,
  '23505',
  'duplicate key value violates unique constraint "turns_scoped_runtime_idx"',
  'another scoped Turn cannot reuse that Runtime'
);

select extensions.throws_ok(
  $$
    insert into control.turns (
      id, session_id, owner_id, execution_mode, status, input_text, opencode_user_message_id
    ) values ('trn_legacy_active', 'ses_a', 'own_a', 'legacy', 'pending', 'old path', 'legacy_c')
  $$,
  '23514',
  'new row for relation "turns" violates check constraint "turns_execution_mode_check"',
  'legacy execution cannot accept an active Turn'
);

select * from extensions.finish();
rollback;
