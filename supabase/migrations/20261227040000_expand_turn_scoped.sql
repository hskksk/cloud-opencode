begin;

alter table control.managed_sessions
  add column next_generation integer not null default 1 check (next_generation > 0),
  add column cleanup_step text,
  add column cleanup_since timestamptz,
  add column cleanup_error text,
  add column db_dirty boolean not null default false,
  add column recover_turn_id text,
  add column next_probe_at timestamptz,
  add constraint managed_sessions_cleanup_step_check check (
    cleanup_step is null or cleanup_step in ('drain', 'shutdown', 'stop', 'verify', 'blocked')
  ),
  add constraint managed_sessions_cleanup_error_check check (
    cleanup_step is distinct from 'blocked' or cleanup_error is not null
  ),
  add constraint managed_sessions_recovery_dirty_check check (recover_turn_id is null or db_dirty),
  add constraint managed_sessions_recovery_turn_fkey
    foreign key (recover_turn_id, id) references control.turns (id, session_id)
    on delete restrict on update restrict;

update control.managed_sessions as session
set next_generation = runtime.next_generation
from (
  select session_id, max(generation) + 1 as next_generation
  from control.runtimes
  group by session_id
) as runtime
where runtime.session_id = session.id;

create index managed_sessions_next_probe_idx
  on control.managed_sessions (next_probe_at, id) where next_probe_at is not null;

alter table control.volumes
  add column provision_operation_id text,
  add column provision_requested_at timestamptz,
  add column provision_result text,
  add constraint volumes_provision_request_check check (
    (provision_operation_id is null and provision_requested_at is null and provision_result is null)
    or (
      provision_operation_id is not null and provision_requested_at is not null
      and provider_ref is not null
      and (provision_result is null or provision_result in ('created', 'not_created'))
    )
  );

alter table control.runtimes
  add constraint runtimes_id_session_generation_key unique (id, session_id, generation);

alter table control.turns
  add column execution_mode text not null default 'legacy',
  add column deadline_at timestamptz,
  add column create_requested_at timestamptz,
  add column bootstrap_requested_at timestamptz,
  add column finish_cause text,
  add column result_status text,
  add column result_reason text,
  add column result_cursor jsonb,
  add column interrupt_requested_at timestamptz,
  add column flush_confirmed_at timestamptz,
  add column stop_requested_at timestamptz,
  add column stop_ack_at timestamptz,
  add constraint turns_execution_mode_check check (
    execution_mode = 'legacy' or (
      execution_mode = 'scoped' and deadline_at is not null
      and ((runtime_id is null) = (runtime_generation is null))
    )
  ),
  add constraint turns_runtime_session_generation_fkey
    foreign key (runtime_id, session_id, runtime_generation)
    references control.runtimes (id, session_id, generation) on delete restrict on update restrict,
  add constraint turns_finish_cause_check check (
    finish_cause is null or finish_cause in ('execution', 'abort', 'delete', 'timeout', 'lost', 'startup', 'journal')
  ),
  add constraint turns_result_check check (
    (result_status is null or result_status in ('completed', 'failed', 'aborted'))
    and ((result_status is not distinct from 'failed') = (result_reason is not null))
    and (result_reason is null or result_reason in (
      'runtime_start_failed', 'runtime_crashed', 'runtime_lifetime_exceeded', 'llm_error',
      'turn_timeout', 'journal_sync_failed', 'repository_clone_failed', 'internal_error'
    ))
  );

create unique index turns_scoped_runtime_idx
  on control.turns (runtime_id) where execution_mode = 'scoped' and runtime_id is not null;

alter table control.operations
  add column dedupe_key text,
  add column failure_count integer not null default 0 check (failure_count >= 0);

create unique index operations_active_dedupe_idx
  on control.operations (owner_id, dedupe_key)
  where dedupe_key is not null and state in ('queued', 'running');

grant update (failure_count) on control.operations to control_plane_worker;

commit;
