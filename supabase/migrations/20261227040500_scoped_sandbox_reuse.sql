begin;
alter table control.turns
  add column resume_from_sandbox_session_id text,
  add constraint turns_scoped_resume_intent_check check (
    resume_from_sandbox_session_id is null or (
      execution_mode = 'scoped' and create_requested_at is not null
    )
  );

alter table control.runtimes
  add column sandbox_needs_recreate boolean not null default false,
  add column sandbox_delete_requested_at timestamptz;

alter table control.managed_sessions
  drop constraint managed_sessions_cleanup_step_check,
  add constraint managed_sessions_cleanup_step_check check (
    cleanup_step is null or cleanup_step in ('drain', 'shutdown', 'stop', 'verify', 'idle_delete', 'blocked')
  );
-- Allow the worker to distinguish a deleted Session from a retained Sandbox
-- with stale runtime tags. The setting is limited to one exact Session ID.
create policy managed_sessions_scoped_orphan_lookup on control.managed_sessions
  for select to control_plane_worker
  using (coalesce(current_setting('control.owner_id', true), '') = ''
    and nullif(current_setting('control.worker_id', true), '') is not null
    and id = nullif(current_setting('control.scoped_orphan_session_id', true), ''));

commit;
