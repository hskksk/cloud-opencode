-- Run in an explicit transaction after stopping old writers and checking each
-- Drive and old Sandbox against the provider. The runbook defines the
-- transaction-local scoped_volume_evidence input table.
set local lock_timeout = '5s';

lock table control.managed_sessions, control.volumes, control.runtimes,
  control.turns, control.turn_events, control.turn_reconciliations,
  control.operations, control.outbox_events in share row exclusive mode;

do $$
begin
  if exists (select 1 from control.turns where status in ('pending', 'running', 'aborting'))
    or exists (select 1 from control.managed_sessions where active_turn_id is not null or current_runtime_id is not null or cleanup_step is not null)
    or exists (select 1 from control.runtimes where state <> 'stopped')
    or exists (select 1 from control.operations where state in ('queued', 'running', 'needs_attention'))
    or exists (select 1 from control.outbox_events where published_at is null)
    or exists (select 1 from control.turn_reconciliations where state <> 'complete')
    or exists (select 1 from control.volumes where state in ('provisioning', 'deleting', 'error')
       or (provision_requested_at is not null and provision_result is null))
  then
    raise exception 'Scoped cutover requires drained Turns, Runtimes, operations, reconciliation and volumes';
  end if;

  if exists (
    select 1
    from control.turns t
    left join control.runtimes r on r.id = t.runtime_id and r.session_id = t.session_id
    where (t.runtime_id is null) <> (t.runtime_generation is null)
      or (t.runtime_id is not null and r.generation is distinct from t.runtime_generation)
  ) then
    raise exception 'Turn Runtime history is inconsistent';
  end if;

  if exists (
    select 1
    from control.volumes v
    left join pg_temp.scoped_volume_evidence e on e.volume_id = v.id and e.session_id = v.session_id
    left join control.operations op on op.id = e.provision_operation_id
    where e.volume_id is null
      or e.provider_ref is distinct from v.provider_ref
      or e.region <> v.region
      or (v.state = 'ready' and (
        e.provider_state <> 'released' or e.provider_ref is null
        or op.id is null or op.type <> 'volume.provision' or op.state <> 'succeeded'
        or op.session_id is distinct from v.session_id or op.owner_id <> v.owner_id
      ))
      or (v.state = 'deleted' and e.provider_state <> 'deleted')
  ) then
    raise exception 'Scoped cutover requires matching live evidence for every Drive';
  end if;
end
$$;

create unique index if not exists turn_events_public_terminal_idx on control.turn_events (turn_id)
where type in ('turn.completed', 'turn.failed', 'turn.aborted');

update control.volumes v
set provision_operation_id = op.id,
    provision_requested_at = op.created_at,
    provision_result = 'created'
from pg_temp.scoped_volume_evidence e
join control.operations op on op.id = e.provision_operation_id
where v.id = e.volume_id
  and v.state = 'ready'
  and v.provision_requested_at is null;

update control.managed_sessions s
set next_generation = greatest(s.next_generation, coalesce((
      select max(r.generation) + 1
      from control.runtimes r where r.session_id = s.id
    ), 1)),
    db_dirty = s.db_dirty or s.opencode_session_id is not null;
