-- Least-privilege grants and RLS for the private `control` schema.
--
-- Roles (all NOLOGIN group roles, NOBYPASSRLS):
--   control_plane_app        - public API / orchestrator / ingest / relay / callbacks
--   control_plane_worker     - operation workers / Reaper
--   control_plane_dispatcher - outbox dispatcher (read unpublished outbox + record publish only)
--
-- Transaction-local settings (never persisted on roles, wiped at commit/rollback):
--   control.api_key_prefix  pre-auth: single API key row lookup by non-secret prefix
--   control.runtime_id      pre-auth: single Runtime callback row lookup by path runtimeId
--   control.owner_id        authenticated owner scope for every domain query
--   control.worker_id       worker identity: must equal operations.lease_owner when claiming/recovering
--   control.publish_outbox_id  dispatcher target: outbox row id currently being published
--
-- Authentication flow (Control Plane):
--   1. API key: SET LOCAL control.api_key_prefix = '<prefix>'; SELECT api_keys ...
--      verify HMAC / revoked_at / expires_at; then SET LOCAL control.owner_id = owner_id.
--   2. Runtime callback: SET LOCAL control.runtime_id = '<runtimeId>'; SELECT runtimes ...
--      verify runtime token + runtime_generation + session; then SET LOCAL control.owner_id.
--   The prefix / runtimeId policy only applies while owner_id is NOT set.
--
-- Worker flow:
--   1. SET LOCAL control.worker_id = '<unique worker id>';
--      select/update claimable operations with control_plane_worker (operation claim
--      policies); lease_owner MUST equal control.worker_id. This lets Postgres verify
--      the new claimed row against the worker's own SELECT policy without exposing
--      other workers' running operations.
--   2. SET LOCAL control.owner_id = <claimed owner_id>.
--   3. Update domain tables under the owner policy; outbox rows are accessible
--      only through an operation owned by the current owner.
--
-- Dispatcher flow:
--   SELECT unpublished outbox rows; for each row SET LOCAL control.publish_outbox_id =
--   <outbox id>, then UPDATE published_at / publish_attempts / last_error. The GUC
--   makes only that target row visible to the UPDATE new-row SELECT check; all other
--   published rows remain hidden.
--
-- No SECURITY DEFINER functions are used. No grant is given to anon,
-- authenticated, service_role, PUBLIC, or authenticator. The `control` schema
-- must never be added to the Data API exposed schemas.

-- ---------------------------------------------------------------------------
-- Privilege lockdown
-- ---------------------------------------------------------------------------

revoke all on schema control from public;
revoke all on schema control from anon, authenticated, service_role;

revoke all on all tables in schema control from public, anon, authenticated, service_role;
revoke all on all sequences in schema control from public, anon, authenticated, service_role;
revoke all on all functions in schema control from public, anon, authenticated, service_role;

alter default privileges in schema control
  revoke all on tables from public, anon, authenticated, service_role;
alter default privileges in schema control
  revoke all on sequences from public, anon, authenticated, service_role;
alter default privileges in schema control
  revoke all on functions from public, anon, authenticated, service_role;

grant usage on schema control to control_plane_app, control_plane_worker, control_plane_dispatcher;

-- Allow the migration / test role (postgres) to SET ROLE into the application
-- roles for SQL tests and operational checks. Runtime connections must still
-- use the application roles, never postgres or a table owner.
grant control_plane_app, control_plane_worker, control_plane_dispatcher to postgres;

-- App role: owner-scoped CRUD on domain tables. Owners are read-only.
grant select, insert, update, delete on
  control.api_keys,
  control.managed_sessions,
  control.volumes,
  control.runtimes,
  control.turns,
  control.turn_events,
  control.turn_reconciliations,
  control.idempotency_keys,
  control.operations,
  control.outbox_events
to control_plane_app;

grant select on control.owners to control_plane_app;

-- Worker role: owner-scoped CRUD on domain tables, plus narrow cross-owner
-- claim policies. UPDATE on operations / outbox is column-limited so a worker
-- cannot rewrite owner, targets, or payload. Idempotency keys are delete-only
-- (expired) for the worker; response bodies are not readable cross-owner.
grant select, insert, update, delete on
  control.managed_sessions,
  control.volumes,
  control.runtimes,
  control.turns,
  control.turn_events,
  control.turn_reconciliations
to control_plane_worker;

grant select, insert, delete on control.operations to control_plane_worker;
grant update (
  state,
  attempts,
  available_at,
  lease_owner,
  lease_expires_at,
  last_error,
  updated_at
) on control.operations to control_plane_worker;

grant select, insert, delete on control.outbox_events to control_plane_worker;
grant update (
  published_at,
  publish_attempts,
  last_error
) on control.outbox_events to control_plane_worker;

-- DELETE + bounded scan for TTL GC of expired idempotency keys. Only the key
-- metadata columns needed for batch selection are readable; response_body and
-- request_hash are never readable by the worker role.
grant select (owner_id, method, path, key, expires_at)
  on control.idempotency_keys to control_plane_worker;
grant delete on control.idempotency_keys to control_plane_worker;

-- Dispatcher role: unpublished outbox read + publish bookkeeping only.
grant select on control.outbox_events to control_plane_dispatcher;
grant update (
  published_at,
  publish_attempts,
  last_error
) on control.outbox_events to control_plane_dispatcher;

-- Dispatcher needs only operation availability metadata to skip future work.
grant select (id, available_at) on control.operations to control_plane_dispatcher;

-- ---------------------------------------------------------------------------
-- Enable + force RLS on every table (table owner is not exempt either)
-- ---------------------------------------------------------------------------

alter table control.owners enable row level security;
alter table control.owners force row level security;

alter table control.api_keys enable row level security;
alter table control.api_keys force row level security;

alter table control.managed_sessions enable row level security;
alter table control.managed_sessions force row level security;

alter table control.volumes enable row level security;
alter table control.volumes force row level security;

alter table control.runtimes enable row level security;
alter table control.runtimes force row level security;

alter table control.turns enable row level security;
alter table control.turns force row level security;

alter table control.turn_events enable row level security;
alter table control.turn_events force row level security;

alter table control.turn_reconciliations enable row level security;
alter table control.turn_reconciliations force row level security;

alter table control.idempotency_keys enable row level security;
alter table control.idempotency_keys force row level security;

alter table control.operations enable row level security;
alter table control.operations force row level security;

alter table control.outbox_events enable row level security;
alter table control.outbox_events force row level security;

-- ---------------------------------------------------------------------------
-- Owner policies (USING + WITH CHECK always include owner predicate)
-- ---------------------------------------------------------------------------

create policy owners_select_own
  on control.owners
  for select to control_plane_app
  using (id = (select current_setting('control.owner_id', true)));

create policy api_keys_owner_all
  on control.api_keys
  for all to control_plane_app
  using (owner_id = (select current_setting('control.owner_id', true)))
  with check (owner_id = (select current_setting('control.owner_id', true)));

-- Pre-authentication API key lookup: one row by non-secret prefix, only while
-- owner_id is not set. Application verifies HMAC, revoked_at and expires_at.
create policy api_keys_auth_prefix_select
  on control.api_keys
  for select to control_plane_app
  using (
    key_prefix = (select current_setting('control.api_key_prefix', true))
    and coalesce((select current_setting('control.owner_id', true)), '') = ''
  );

create policy managed_sessions_owner_all
  on control.managed_sessions
  for all to control_plane_app, control_plane_worker
  using (owner_id = (select current_setting('control.owner_id', true)))
  with check (owner_id = (select current_setting('control.owner_id', true)));

create policy volumes_owner_all
  on control.volumes
  for all to control_plane_app, control_plane_worker
  using (owner_id = (select current_setting('control.owner_id', true)))
  with check (owner_id = (select current_setting('control.owner_id', true)));

create policy runtimes_owner_all
  on control.runtimes
  for all to control_plane_app, control_plane_worker
  using (owner_id = (select current_setting('control.owner_id', true)))
  with check (owner_id = (select current_setting('control.owner_id', true)));

-- Pre-authentication Runtime callback lookup: one row by path runtimeId, only
-- while owner_id is not set. Application verifies Runtime token + generation.
create policy runtimes_auth_runtime_select
  on control.runtimes
  for select to control_plane_app
  using (
    id = (select current_setting('control.runtime_id', true))
    and coalesce((select current_setting('control.owner_id', true)), '') = ''
  );

create policy turns_owner_all
  on control.turns
  for all to control_plane_app, control_plane_worker
  using (owner_id = (select current_setting('control.owner_id', true)))
  with check (owner_id = (select current_setting('control.owner_id', true)));

create policy turn_events_owner_all
  on control.turn_events
  for all to control_plane_app, control_plane_worker
  using (owner_id = (select current_setting('control.owner_id', true)))
  with check (owner_id = (select current_setting('control.owner_id', true)));

create policy turn_reconciliations_owner_all
  on control.turn_reconciliations
  for all to control_plane_app, control_plane_worker
  using (owner_id = (select current_setting('control.owner_id', true)))
  with check (owner_id = (select current_setting('control.owner_id', true)));

create policy idempotency_keys_owner_all
  on control.idempotency_keys
  for all to control_plane_app
  using (owner_id = (select current_setting('control.owner_id', true)))
  with check (owner_id = (select current_setting('control.owner_id', true)));

create policy operations_owner_all
  on control.operations
  for all to control_plane_app, control_plane_worker
  using (owner_id = (select current_setting('control.owner_id', true)))
  with check (owner_id = (select current_setting('control.owner_id', true)));

-- outbox_events has no owner_id column; ownership is derived from its
-- operation row. The subquery is evaluated with the caller's RLS on operations
-- (owner policy after owner_id is set), so no SECURITY DEFINER is required.
create policy outbox_events_owner_all
  on control.outbox_events
  for all to control_plane_app, control_plane_worker
  using (
    exists (
      select 1
      from control.operations as op
      where op.id = outbox_events.operation_id
        and op.owner_id = (select current_setting('control.owner_id', true))
    )
  )
  with check (
    exists (
      select 1
      from control.operations as op
      where op.id = outbox_events.operation_id
        and op.owner_id = (select current_setting('control.owner_id', true))
    )
  );

-- ---------------------------------------------------------------------------
-- Worker cross-owner claim policies (operations)
-- ---------------------------------------------------------------------------

-- Claimable queued work: available_at <= now(). Also keeps rows leased by this
-- worker visible (needed after UPDATE, because Postgres checks the new row
-- against SELECT policies as well) without exposing other workers' rows.
create policy operations_worker_claim_select
  on control.operations
  for select to control_plane_worker
  using (
    (state = 'queued' and available_at <= now())
    or (
      lease_owner = (select current_setting('control.worker_id', true))
      and state in ('queued', 'running', 'failed', 'needs_attention')
    )
  );

create policy operations_worker_claim_update
  on control.operations
  for update to control_plane_worker
  using (state = 'queued' and available_at <= now())
  with check (
    state = 'running'
    and lease_owner = (select current_setting('control.worker_id', true))
    and lease_expires_at is not null
  );

-- Stale running work: lease expired. Reaper can requeue / needs_attention.
create policy operations_worker_recover_select
  on control.operations
  for select to control_plane_worker
  using (
    (
      state = 'running'
      and lease_expires_at is not null
      and lease_expires_at <= now()
    )
    or (
      lease_owner = (select current_setting('control.worker_id', true))
      and state in ('queued', 'running', 'failed', 'needs_attention')
    )
  );

create policy operations_worker_recover_update
  on control.operations
  for update to control_plane_worker
  using (
    state = 'running'
    and lease_expires_at is not null
    and lease_expires_at <= now()
  )
  with check (
    state in ('queued', 'running', 'failed', 'needs_attention')
    and lease_owner = (select current_setting('control.worker_id', true))
  );

-- ---------------------------------------------------------------------------
-- Dispatcher policies (unpublished outbox only)
-- ---------------------------------------------------------------------------

create policy outbox_events_dispatcher_select
  on control.outbox_events
  for select to control_plane_dispatcher
  using (
    published_at is null
    or id = (select current_setting('control.publish_outbox_id', true))
  );

-- Dispatcher may record publish success/failure for the target row only.
-- Column grants above stop it from touching payload, topic or operation_id.
-- Postgres also checks the new row against the SELECT policy, hence the
-- publish_outbox_id GUC marks exactly the row being published.
create policy outbox_events_dispatcher_update
  on control.outbox_events
  for update to control_plane_dispatcher
  using (published_at is null)
  with check (id = (select current_setting('control.publish_outbox_id', true)));

-- Dispatcher can read only (id, available_at) of operations that still have an
-- unpublished outbox row, so it can defer future available_at work.
create policy operations_dispatcher_select
  on control.operations
  for select to control_plane_dispatcher
  using (
    exists (
      select 1
      from control.outbox_events as oe
      where oe.operation_id = operations.id
        and oe.published_at is null
    )
  );

-- ---------------------------------------------------------------------------
-- Worker outbox claim policies (linked to claimable operation metadata)
-- ---------------------------------------------------------------------------

create policy outbox_events_worker_claim_select
  on control.outbox_events
  for select to control_plane_worker
  using (
    exists (
      select 1
      from control.operations as op
      where op.id = outbox_events.operation_id
        and (
          (op.state = 'queued' and op.available_at <= now())
          or (
            op.state = 'running'
            and op.lease_expires_at is not null
            and op.lease_expires_at <= now()
          )
        )
    )
  );

-- Reaper may reset published_at to NULL for stale queued work so it can be
-- republished with the same operationId idempotency key.
create policy outbox_events_worker_claim_update
  on control.outbox_events
  for update to control_plane_worker
  using (
    exists (
      select 1
      from control.operations as op
      where op.id = outbox_events.operation_id
        and (
          (op.state = 'queued' and op.available_at <= now())
          or (
            op.state = 'running'
            and op.lease_expires_at is not null
            and op.lease_expires_at <= now()
          )
        )
    )
  )
  with check (
    exists (
      select 1
      from control.operations as op
      where op.id = outbox_events.operation_id
        and (
          (op.state = 'queued' and op.available_at <= now())
          or (
            op.state = 'running'
            and op.lease_expires_at is not null
            and op.lease_expires_at <= now()
          )
        )
    )
  );

-- ---------------------------------------------------------------------------
-- TTL GC policies for worker (expired rows only, never active/all-owner reads)
-- ---------------------------------------------------------------------------
-- Cross-owner worker visibility is strictly limited to rows past expires_at so
-- Reaper can select bounded batches and delete them. Active events / keys and
-- unexpired idempotency responses are invisible unless owner_id is set and an
-- owner policy grants access.

create policy turn_events_worker_expired_select
  on control.turn_events
  for select to control_plane_worker
  using (expires_at is not null and expires_at <= now());

create policy turn_events_worker_expired_delete
  on control.turn_events
  for delete to control_plane_worker
  using (expires_at is not null and expires_at <= now());

create policy idempotency_keys_worker_expired_select
  on control.idempotency_keys
  for select to control_plane_worker
  using (expires_at <= now());

create policy idempotency_keys_worker_expired_delete
  on control.idempotency_keys
  for delete to control_plane_worker
  using (expires_at <= now());
