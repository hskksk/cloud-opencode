# Supabase local schema (T03)

Private Control Plane schema for the serverless agent session API.
Design: [data-model.md](../docs/design/data-model.md) §6, §7.

## Files

- `config.toml` — local Supabase config. `control` is **not** in `[api].schemas`
  and must never be added there.
- `migrations/20261219000000_create_private_control_schema.sql` — roles,
  private `control` schema, all tables, CHECK / FK / UNIQUE constraints, indexes.
- `migrations/20261219000100_control_rls_and_roles.sql` — least-privilege
  grants, ENABLE + FORCE RLS, owner/auth/worker/dispatcher policies.
- `migrations/20261219000200_reaper_worker_rls_policies.sql` — minimal
  fail-closed `control_plane_worker` SELECT policies for Reaper stalled-row
  scans (5 policies: `managed_sessions`, `volumes`, `runtimes`, `turns`,
  `operations`).
- `migrations/20261224000000_revoke_rls_auto_enable_execute.sql` — revokes
  `EXECUTE` on Supabase's `public.rls_auto_enable()` from `public`, `anon`,
  `authenticated`, and `service_role` when the dashboard-created function
  exists (keeps the `ensure_rls` event trigger working; fixes security
  advisor findings 0028/0029).
- `tests/*.test.sql` — pgTAP integration tests (100 assertions).
- `seed.sql` — intentionally empty.

## Roles

All three application roles are `NOLOGIN NOINHERIT NOBYPASSRLS` group roles.
Create separate LOGIN users for the runtime (for example `control_plane_app_login`)
and `GRANT` the matching group role; never connect the Control Plane as
`postgres`, `supabase_admin`, or a table owner.

| Role | Purpose | Capabilities |
| --- | --- | --- |
| `control_plane_app` | Public API, orchestrator, Event Ingest, Relay, internal callbacks | Owner-scoped CRUD on domain tables; pre-auth lookup of one `api_keys` row / one `runtimes` row |
| `control_plane_worker` | Operation worker, Reaper, TTL GC | Claim/recover `operations` across owners; after setting `owner_id`, owner-scoped domain updates; TTL GC on expired `turn_events` / `idempotency_keys` only; bounded Reaper stalled-row reads only while `owner_id` is empty and all `control.reaper_*` GUCs are set |
| `control_plane_dispatcher` | Outbox dispatcher | Read unpublished `outbox_events`, record publish fields, read `(id, available_at)` of operations with unpublished outbox rows |

`anon`, `authenticated`, `service_role`, and `PUBLIC` have no privileges on
schema `control`. No `SECURITY DEFINER` functions are created.

## Transaction-local settings (GUC)

Always use `SET LOCAL` / `set_config(..., true)` inside a transaction; never
persist these on roles.

| GUC | Set when | Policy effect |
| --- | --- | --- |
| `control.api_key_prefix` | Before API key authentication | `api_keys` SELECT for the matching `key_prefix` only while owner is not set |
| `control.runtime_id` | Before Runtime callback authentication | `runtimes` SELECT for the path `runtimeId` only while owner is not set |
| `control.owner_id` | After API key / Runtime auth succeeds, or after worker claims an operation | Owner scope for every owner table; also read-only `owners.id` |
| `control.worker_id` | Before worker claim / recovery | Must equal `operations.lease_owner` on claim/recover; keeps the worker's own leased rows visible after UPDATE |
| `control.publish_outbox_id` | Immediately before updating one outbox row | Marks the exact unpublished target row visible for the dispatcher UPDATE new-row check |
| `control.reaper_at` | Reaper candidate scan (`runOnce({now})`) | Reaper "now" for idle deadline / reconcile deadline comparisons |
| `control.reaper_heartbeat_cutoff` | Reaper candidate scan | Heartbeat-stale ready/busy/starting runtime and active turn cutoff |
| `control.reaper_stalled_cutoff` | Reaper candidate scan | Stalled `stopping` runtime and stalled deleting session/volume/operation cutoff (includes jitter) |
| `control.reaper_reconcile_cutoff` | Reaper candidate scan | Fallback reconcile timeout for `aborting` / pending `reconciling` turns without `reconcile_deadline` |
| `control.reaper_turn_cutoff` | Reaper candidate scan | Active turn timeout cutoff |
| `control.reaper_tombstone_cutoff` | Reaper candidate scan | Tombstone GC cutoff for deleting sessions |

The six `control.reaper_*` GUCs are required together by the Reaper SELECT
policies; if any is unset/empty (or `control.owner_id` is non-empty) the
cross-owner stalled rows are hidden (fail-closed). Values passing through the
policies are the same thresholds written into Reaper SQL (including jitter and
the injected `now`).

The pre-auth policies only apply while `control.owner_id` is unset or empty.
Setting `control.owner_id` to `''` clears the owner scope (non-empty IDs never
match `''`).

### API key authentication (app role)

```sql
BEGIN;
SELECT set_config('control.api_key_prefix', $1, true);
SELECT id, owner_id, key_hash, expires_at, revoked_at
FROM control.api_keys
WHERE key_prefix = $1;
-- application verifies HMAC, revoked_at, expires_at
SELECT set_config('control.owner_id', $owner_id, true);
-- ... owner-scoped queries ...
COMMIT;
```

### Runtime callback authentication (app role)

```sql
BEGIN;
SELECT set_config('control.runtime_id', $runtime_id, true);
SELECT id, session_id, owner_id, generation
FROM control.runtimes
WHERE id = $runtime_id;
-- application verifies Runtime token (derived from session + generation)
SELECT set_config('control.owner_id', $owner_id, true);
-- ... owner-scoped callback update ...
COMMIT;
```

### Worker claim / recovery (worker role)

```sql
BEGIN;
SELECT set_config('control.worker_id', $worker_id, true);

-- Claim due work (worker_id MUST be used as lease_owner).
WITH claimed AS (
  SELECT id
  FROM control.operations
  WHERE state = 'queued' AND available_at <= now()
  ORDER BY available_at, id
  FOR UPDATE SKIP LOCKED
  LIMIT 1
)
UPDATE control.operations AS op
SET state = 'running',
    attempts = op.attempts + 1,
    lease_owner = $worker_id,
    lease_expires_at = now() + make_interval(secs => $lease_seconds),
    updated_at = now()
FROM claimed
WHERE op.id = claimed.id
  AND op.state = 'queued'
RETURNING op.id, op.owner_id;

-- Recovery of an expired lease (Reaper). lease_owner must be the worker_id.
-- UPDATE ... SET state = 'needs_attention', lease_owner = $worker_id,
--               lease_expires_at = NULL, last_error = $error, updated_at = now()
-- WHERE state = 'running' AND lease_expires_at <= now() ...

SELECT set_config('control.owner_id', $claimed_owner_id, true);
-- ... owner-scoped updates on managed_sessions / runtimes / turns / etc. ...
COMMIT;
```

`control.worker_id` is required because PostgreSQL checks the new row of an
`UPDATE` against SELECT policies as well. Without it the worker cannot see a
claimed `running` row without setting `owner_id` first. The worker's
`owner_id` cannot be changed (column-level UPDATE grant excludes it).

### Reaper stalled-row scan (worker role)

```sql
BEGIN;
SELECT set_config('control.worker_id', $worker_id, true);
SELECT set_config('control.owner_id', '', true);
SELECT
  set_config('control.reaper_at', $now, true),
  set_config('control.reaper_heartbeat_cutoff', $heartbeat_cutoff, true),
  set_config('control.reaper_stalled_cutoff', $stalled_cutoff, true),
  set_config('control.reaper_reconcile_cutoff', $reconcile_cutoff, true),
  set_config('control.reaper_turn_cutoff', $turn_cutoff, true),
  set_config('control.reaper_tombstone_cutoff', $tombstone_cutoff, true);
-- bounded stalled turn / runtime / deleting-session / tombstone queries ...
COMMIT;
```

Policy dependency direction is acyclic (`managed_sessions -> turns -> runtimes`;
`volumes` and `operations` reference `managed_sessions`). `runtimes` never
references another table and `turns` never references `managed_sessions`, so
RLS subqueries cannot recurse. Cross-owner visibility is limited to stalled
conditions: stalled deleting sessions, their volumes/operations, stalled
runtimes (`stopping`/`error`/`stopped`/`busy`, heartbeat-stale starting,
heartbeat-stale or idle-expired ready), and stalled active turns
(reconcile/turn timeout or unusable runtime). A turn whose `runtime_id` is NULL
while only `managed_sessions.current_runtime_id` points at a stalled runtime is
intentionally hidden; Reaper re-checks purge/stop preconditions in owner scope.

### Dispatcher (dispatcher role)

```sql
-- Read unpublished outbox rows due for publishing.
SELECT oe.id, oe.operation_id, oe.topic, oe.payload, oe.publish_attempts
FROM control.outbox_events AS oe
JOIN control.operations AS op ON op.id = oe.operation_id
WHERE oe.published_at IS NULL
  AND op.available_at <= now()
ORDER BY oe.created_at, oe.id
LIMIT $1;

-- Record publish result for one row.
BEGIN;
SELECT set_config('control.publish_outbox_id', $outbox_id, true);
UPDATE control.outbox_events
SET published_at = CASE WHEN $success THEN now() ELSE published_at END,
    publish_attempts = publish_attempts + 1,
    last_error = $error
WHERE id = $outbox_id
  AND published_at IS NULL;
COMMIT;
```

Only `published_at`, `publish_attempts`, `last_error` are updatable by the
dispatcher; `payload`, `topic`, `operation_id` are not. Published rows are not
readable after `control.publish_outbox_id` is cleared. The dispatcher can read
only `(id, available_at)` from `operations` for operations that still have an
unpublished outbox row.

## TTL / GC SQL

Turn terminal transaction (owner-scoped app/worker role) must stamp every event
of the Turn with `ended_at + 24 hours`; active Turn events keep `NULL`:

```sql
UPDATE control.turn_events
SET expires_at = $ended_at + interval '24 hours'
WHERE turn_id = $turn_id
  AND expires_at IS NULL;
```

`idempotency_keys.expires_at` defaults to `now() + interval '48 hours'`.

Bounded TTL GC as `control_plane_worker` (cross-owner visibility is limited to
rows past `expires_at`; active / future rows are never visible):

```sql
-- Delete up to $limit expired journal events (uses turn_events_expires_at_idx).
WITH doomed AS (
  SELECT turn_id, seq
  FROM control.turn_events
  WHERE expires_at IS NOT NULL AND expires_at <= now()
  ORDER BY expires_at, turn_id, seq
  LIMIT $limit
)
DELETE FROM control.turn_events AS te
USING doomed
WHERE te.turn_id = doomed.turn_id
  AND te.seq = doomed.seq;

-- Delete up to $limit expired idempotency keys (uses idempotency_keys_expires_at_idx).
WITH doomed AS (
  SELECT owner_id, method, path, key
  FROM control.idempotency_keys
  WHERE expires_at <= now()
  ORDER BY expires_at, owner_id, method, path, key
  LIMIT $limit
)
DELETE FROM control.idempotency_keys AS k
USING doomed
WHERE k.owner_id = doomed.owner_id
  AND k.method = doomed.method
  AND k.path = doomed.path
  AND k.key = doomed.key;
```

Retention of terminal Turns / past Runtimes / reconciliations (30 days) and
terminal failed operations / published outbox (7–30 days) is not hard-coded in
policies; T04/Reaper should select bounded batches using the relevant
`created_at` / `updated_at` indexes after alerting. Drive / OpenCode history is
never auto-expired by DB TTL.

## T04 notes (important)

- **Types**: `opencode_*_cursor` / `start_cursor` / `end_cursor` and
  `failure_detail` / `details` / `payload` / `metadata` / `response_body` are
  `jsonb`. `network_allowed_domains` and `opencode_assistant_message_ids` are
  `text[]`. `last_seq` and `last_agent_seq` default to `-1` and allow `-1`
  (before first event); `turn.accepted` is seq `0`.
- **Empty strings vs unset GUC**: policy comparisons now read
  `(select current_setting(..., true))` directly. Missing GUC => NULL (no
  match); empty string `''` never matches non-empty IDs. Clear owner with
  `set_config('control.owner_id', '', true)`.
- **Postgres UPDATE policy gotcha**: because RLS SELECT policies are also
  checked against the new row on UPDATE, worker claims must set
  `lease_owner = control.worker_id`, and dispatcher updates must set
  `control.publish_outbox_id` to the target row id. Both are covered by tests.
- **Insert order**: create `managed_sessions` with `active_turn_id` /
  `current_runtime_id` NULL → insert `turns` / `runtimes` → update Session
  pointers. Composite FKs
  `(active_turn_id, id) -> turns(id, session_id)` and
  `(current_runtime_id, id) -> runtimes(id, session_id)` prevent cross-session
  references. All FKs are `ON DELETE RESTRICT`.
- **Physical delete order**: `outbox_events` → `operations` →
  `turn_reconciliations` / `turn_events` → `turns` → `runtimes` → `volumes` →
  `managed_sessions`; clear Session `active_turn_id` / `current_runtime_id`
  first.
- **One active Turn**: partial unique index `turns_one_active_per_session_idx`
  on `(session_id) WHERE status IN ('pending','running','aborting')`.
- **One live Runtime**: partial unique index `runtimes_one_live_per_session_idx`
  on `(session_id) WHERE state <> 'stopped'`.
- **Events**: `(turn_id, seq)` PK, `event_id` UNIQUE, `(turn_id, agent_seq)`
  UNIQUE (NULLs are distinct for CP-generated events; agent events have
  non-NULL `agent_seq`). `type` CHECK covers the public event set
  (`stream.continue` is never stored).
- **Terminal consistency**: terminal status (`completed/failed/aborted`) requires
  `ended_at IS NOT NULL`. `operations.turn_id` requires `session_id`.
- **Outbox** has no `owner_id`; ownership is derived from `operations` via RLS.
  Keep outbox payload limited to operationId, target IDs, generation, trace ID.
- **Tests**: `supabase db reset` then `supabase test db`. Tests use
  `SET LOCAL ROLE` with test-local `GRANT USAGE ON SCHEMA extensions` and a
  transaction rollback. `control_plane_*` roles have no extension schema
  privilege at runtime.
- **Advisors**: `--type security` is clean (0 findings). Performance shows only
  INFO unused/unindexed FK advisories on a fresh DB and `multiple_permissive_policies`
  WARNs that are inherent to the owner + pre-auth/claim/auth policy split.
