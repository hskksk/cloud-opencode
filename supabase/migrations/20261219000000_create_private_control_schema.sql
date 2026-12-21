-- Private control-plane schema for the serverless agent session API.
--
-- Migration role: postgres / supabase_admin (never used by the Control Plane).
-- Application roles are created here and split in the RLS migration:
--   * control_plane_app        - public API, orchestrator, event ingest, relay, callbacks
--   * control_plane_worker     - operation workers and Reaper
--   * control_plane_dispatcher - outbox dispatcher (queue publish only)
--
-- The `control` schema is intentionally NOT part of the Supabase Data API
-- exposed schemas (`[api].schemas` only lists public / graphql_public).
--
-- Physical deletion order (documented for lifecycle cleanup):
--   outbox_events -> operations -> turn_reconciliations / turn_events
--   -> turns -> runtimes -> volumes -> managed_sessions
-- managed_sessions.active_turn_id / current_runtime_id must be cleared BEFORE
-- turns / runtimes are deleted. All foreign keys are ON DELETE RESTRICT so an
-- accidental out-of-order delete fails instead of leaving orphaned resources.
--
-- Composite FKs on managed_sessions.active_turn_id and current_runtime_id point
-- to (turns.id, turns.session_id) and (runtimes.id, runtimes.session_id), which
-- makes it impossible for a session to point at a resource of another session.
-- The circular FK is added after turns / runtimes are created below.

create schema if not exists control;

comment on schema control is
  'Private Control Plane schema. Not exposed through the Supabase Data API; owner-scoped RLS for application roles.';

-- Group roles (NOLOGIN). Deployment creates login users and grants membership
-- in these roles, or uses SET ROLE from a dedicated connection user.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'control_plane_app') then
    execute 'create role control_plane_app nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls';
  end if;
  if not exists (select 1 from pg_roles where rolname = 'control_plane_worker') then
    execute 'create role control_plane_worker nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls';
  end if;
  if not exists (select 1 from pg_roles where rolname = 'control_plane_dispatcher') then
    execute 'create role control_plane_dispatcher nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls';
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- owners
-- ---------------------------------------------------------------------------

create table control.owners (
  id text primary key,
  name text not null,
  status text not null default 'active',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint owners_id_not_blank check (btrim(id) <> ''),
  constraint owners_name_not_blank check (btrim(name) <> ''),
  constraint owners_status_check check (status in ('active', 'disabled'))
);

comment on table control.owners is
  'API key owner. Managed by bootstrap / operations tooling, not by public API clients.';

-- ---------------------------------------------------------------------------
-- api_keys
-- ---------------------------------------------------------------------------

create table control.api_keys (
  id text primary key,
  owner_id text not null references control.owners (id) on delete restrict on update restrict,
  key_prefix text not null,
  key_hash text not null,
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint api_keys_key_prefix_key unique (key_prefix),
  constraint api_keys_key_hash_key unique (key_hash),
  constraint api_keys_id_not_blank check (btrim(id) <> ''),
  constraint api_keys_key_prefix_not_blank check (btrim(key_prefix) <> ''),
  constraint api_keys_key_hash_not_blank check (btrim(key_hash) <> '')
);

comment on column control.api_keys.key_prefix is
  'Non-secret lookup prefix used with SET LOCAL control.api_key_prefix before owner authentication.';
comment on column control.api_keys.key_hash is
  'HMAC-SHA-256(pepper, secret) stored as hex/base64 text. Plaintext keys are never stored.';

create index api_keys_owner_id_idx on control.api_keys (owner_id);

-- ---------------------------------------------------------------------------
-- managed_sessions
-- ---------------------------------------------------------------------------

create table control.managed_sessions (
  id text primary key,
  owner_id text not null references control.owners (id) on delete restrict on update restrict,
  title text,
  repository_url text,
  repository_ref text,
  network_allowed_domains text[] not null default '{}'::text[],
  agent text,
  model_provider text,
  model_id text,
  model_variant text,
  opencode_session_id text,
  opencode_session_state text not null default 'uninitialized',
  opencode_durable_cursor jsonb,
  active_turn_id text,
  current_runtime_id text,
  version integer not null default 0,
  metadata jsonb not null default '{}'::jsonb,
  last_activity_at timestamptz,
  deleting_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Target for composite FKs from child tables so (session_id, owner_id) can
  -- never disagree with the parent session.
  constraint managed_sessions_id_owner_id_key unique (id, owner_id),
  constraint managed_sessions_id_not_blank check (btrim(id) <> ''),
  constraint managed_sessions_opencode_session_state_check
    check (opencode_session_state in ('uninitialized', 'creating', 'ready', 'recovery_required')),
  constraint managed_sessions_version_check check (version >= 0),
  constraint managed_sessions_metadata_object_check check (jsonb_typeof(metadata) = 'object'),
  constraint managed_sessions_repository_ref_requires_url_check
    check (repository_ref is null or repository_url is not null)
);

comment on column control.managed_sessions.version is
  'Optimistic concurrency / CAS counter for the Session row.';
comment on column control.managed_sessions.opencode_durable_cursor is
  'Latest confirmed OpenCode durable log position for this session. Only advanced on normal terminal or quarantine drain.';
comment on column control.managed_sessions.active_turn_id is
  'Composite FK (active_turn_id, id) -> turns(id, session_id) added after turns is created. Nullable; must be cleared before deleting the Turn.';
comment on column control.managed_sessions.current_runtime_id is
  'Composite FK (current_runtime_id, id) -> runtimes(id, session_id) added after runtimes is created. Nullable; must be cleared before deleting the Runtime.';

create index managed_sessions_owner_created_id_idx
  on control.managed_sessions (owner_id, created_at, id);
create index managed_sessions_active_turn_id_idx
  on control.managed_sessions (active_turn_id)
  where active_turn_id is not null;
create index managed_sessions_current_runtime_id_idx
  on control.managed_sessions (current_runtime_id)
  where current_runtime_id is not null;
create index managed_sessions_deleting_at_idx
  on control.managed_sessions (deleting_at)
  where deleting_at is not null;

-- ---------------------------------------------------------------------------
-- volumes
-- ---------------------------------------------------------------------------

create table control.volumes (
  id text primary key,
  session_id text not null,
  owner_id text not null references control.owners (id) on delete restrict on update restrict,
  provider text not null,
  provider_ref text,
  region text not null default 'hnd1',
  max_size_gib integer,
  state text not null default 'provisioning',
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint volumes_session_id_key unique (session_id),
  constraint volumes_provider_ref_key unique (provider, provider_ref),
  constraint volumes_id_not_blank check (btrim(id) <> ''),
  constraint volumes_provider_not_blank check (btrim(provider) <> ''),
  constraint volumes_region_not_blank check (btrim(region) <> ''),
  constraint volumes_max_size_gib_check check (max_size_gib is null or max_size_gib > 0),
  constraint volumes_state_check
    check (state in ('provisioning', 'ready', 'error', 'deleting', 'deleted')),
  constraint volumes_session_owner_fkey
    foreign key (session_id, owner_id)
    references control.managed_sessions (id, owner_id)
    on delete restrict on update restrict
);

create index volumes_state_idx
  on control.volumes (state)
  where state in ('provisioning', 'error', 'deleting');

-- ---------------------------------------------------------------------------
-- runtimes
-- ---------------------------------------------------------------------------

create table control.runtimes (
  id text primary key,
  session_id text not null,
  owner_id text not null references control.owners (id) on delete restrict on update restrict,
  generation integer not null,
  provider text not null,
  sandbox_name text,
  sandbox_session_id text,
  state text not null default 'starting',
  agent_endpoint text,
  agent_started_at timestamptz,
  heartbeat_at timestamptz,
  idle_deadline timestamptz,
  lease_owner text,
  lease_expires_at timestamptz,
  opencode_version text,
  last_error text,
  ended_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint runtimes_id_session_id_key unique (id, session_id),
  constraint runtimes_session_generation_key unique (session_id, generation),
  constraint runtimes_id_not_blank check (btrim(id) <> ''),
  constraint runtimes_generation_check check (generation >= 1),
  constraint runtimes_provider_not_blank check (btrim(provider) <> ''),
  constraint runtimes_state_check
    check (state in ('starting', 'ready', 'busy', 'stopping', 'stopped', 'error')),
  constraint runtimes_session_owner_fkey
    foreign key (session_id, owner_id)
    references control.managed_sessions (id, owner_id)
    on delete restrict on update restrict
);

-- A session has at most one live (non-stopped) Runtime. A new generation is
-- only created after the previous Runtime has reached `stopped` and its Drive
-- mount has been confirmed gone.
create unique index runtimes_one_live_per_session_idx
  on control.runtimes (session_id)
  where state <> 'stopped';
create index runtimes_provider_sandbox_name_idx
  on control.runtimes (provider, sandbox_name);
create index runtimes_active_lease_idx
  on control.runtimes (lease_expires_at)
  where lease_owner is not null;

-- ---------------------------------------------------------------------------
-- turns
-- ---------------------------------------------------------------------------

create table control.turns (
  id text primary key,
  session_id text not null,
  owner_id text not null references control.owners (id) on delete restrict on update restrict,
  runtime_id text,
  runtime_generation integer,
  status text not null default 'pending',
  dispatch_state text not null default 'queued',
  input_text text not null,
  agent text,
  model_provider text,
  model_id text,
  model_variant text,
  opencode_user_message_id text not null,
  opencode_assistant_message_ids text[] not null default '{}'::text[],
  opencode_start_cursor jsonb,
  opencode_end_cursor jsonb,
  last_agent_seq integer not null default -1,
  last_seq integer not null default -1,
  lease_owner text,
  lease_expires_at timestamptz,
  reconcile_deadline timestamptz,
  failure_reason text,
  failure_detail jsonb,
  started_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint turns_id_session_id_key unique (id, session_id),
  constraint turns_id_not_blank check (btrim(id) <> ''),
  constraint turns_status_check
    check (status in ('pending', 'running', 'aborting', 'completed', 'failed', 'aborted')),
  constraint turns_dispatch_state_check
    check (dispatch_state in ('queued', 'dispatching', 'accepted', 'reconciling')),
  constraint turns_input_text_length_check
    check (char_length(input_text) between 1 and 32000),
  constraint turns_opencode_user_message_id_not_blank
    check (btrim(opencode_user_message_id) <> ''),
  constraint turns_last_seq_check check (last_seq >= -1),
  constraint turns_last_agent_seq_check check (last_agent_seq >= -1),
  constraint turns_runtime_generation_check
    check (runtime_generation is null or runtime_generation >= 1),
  constraint turns_failure_reason_check check (
    failure_reason is null
    or failure_reason in (
      'runtime_start_failed',
      'runtime_crashed',
      'runtime_lifetime_exceeded',
      'llm_error',
      'turn_timeout',
      'journal_sync_failed',
      'repository_clone_failed',
      'internal_error'
    )
  ),
  constraint turns_terminal_ended_at_check
    check ((status in ('completed', 'failed', 'aborted')) = (ended_at is not null)),
  constraint turns_session_owner_fkey
    foreign key (session_id, owner_id)
    references control.managed_sessions (id, owner_id)
    on delete restrict on update restrict,
  constraint turns_runtime_session_fkey
    foreign key (runtime_id, session_id)
    references control.runtimes (id, session_id)
    on delete restrict on update restrict
);

comment on column control.turns.last_seq is
  'Highest public journal seq. Starts at -1 before turn.accepted (seq 0) is written in the same acceptance transaction.';
comment on column control.turns.last_agent_seq is
  'Highest accepted agentSeq, starting at -1. CP-generated events have turn_events.agent_seq = NULL.';
comment on column control.turns.failure_detail is
  'Structured failure detail (jsonb), e.g. {"code":"prompt_dispatch_unknown"}. Must not contain secrets.';

-- pending / running / aborting Turn is limited to one per Session. The
-- acceptance transaction also locks the Session row and updates active_turn_id.
create unique index turns_one_active_per_session_idx
  on control.turns (session_id)
  where status in ('pending', 'running', 'aborting');
create index turns_session_created_id_idx
  on control.turns (session_id, created_at, id);
create index turns_active_lease_idx
  on control.turns (lease_expires_at)
  where lease_owner is not null and status in ('pending', 'running', 'aborting');
create index turns_reconcile_deadline_idx
  on control.turns (reconcile_deadline)
  where reconcile_deadline is not null and status in ('pending', 'running', 'aborting');

-- ---------------------------------------------------------------------------
-- turn_events (public journal)
-- ---------------------------------------------------------------------------

create table control.turn_events (
  turn_id text not null,
  session_id text not null,
  owner_id text not null references control.owners (id) on delete restrict on update restrict,
  seq integer not null,
  event_id text not null,
  agent_seq integer,
  type text not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  constraint turn_events_pkey primary key (turn_id, seq),
  constraint turn_events_event_id_key unique (event_id),
  constraint turn_events_turn_agent_seq_key unique (turn_id, agent_seq),
  constraint turn_events_seq_check check (seq >= 0),
  constraint turn_events_agent_seq_check check (agent_seq is null or agent_seq >= 0),
  constraint turn_events_event_id_not_blank check (btrim(event_id) <> ''),
  constraint turn_events_type_check check (
    type in (
      'turn.accepted',
      'runtime.starting',
      'runtime.ready',
      'turn.started',
      'opencode.event',
      'turn.completed',
      'turn.failed',
      'turn.aborted'
    )
  ),
  constraint turn_events_payload_object_check check (jsonb_typeof(payload) = 'object'),
  constraint turn_events_turn_session_fkey
    foreign key (turn_id, session_id)
    references control.turns (id, session_id)
    on delete restrict on update restrict,
  constraint turn_events_session_owner_fkey
    foreign key (session_id, owner_id)
    references control.managed_sessions (id, owner_id)
    on delete restrict on update restrict
);

comment on column control.turn_events.agent_seq is
  'NULL for CP-generated events; NOT NULL for agent-generated events. Unique per Turn when present.';
comment on column control.turn_events.expires_at is
  'NULL while the Turn is active. Terminal transaction sets ended_at + 24 hours for all events of the Turn.';

create index turn_events_expires_at_idx
  on control.turn_events (expires_at)
  where expires_at is not null;

-- ---------------------------------------------------------------------------
-- turn_reconciliations (internal quarantine drain; not public journal)
-- ---------------------------------------------------------------------------

create table control.turn_reconciliations (
  turn_id text primary key,
  session_id text not null,
  owner_id text not null references control.owners (id) on delete restrict on update restrict,
  reason text not null,
  state text not null default 'pending',
  start_cursor jsonb,
  end_cursor jsonb,
  reconciled_agent_seq integer,
  details jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint turn_reconciliations_id_not_blank check (btrim(turn_id) <> ''),
  constraint turn_reconciliations_reason_not_blank check (btrim(reason) <> ''),
  constraint turn_reconciliations_state_check
    check (state in ('pending', 'draining', 'complete', 'error')),
  constraint turn_reconciliations_reconciled_agent_seq_check
    check (reconciled_agent_seq is null or reconciled_agent_seq >= 0),
  constraint turn_reconciliations_turn_session_fkey
    foreign key (turn_id, session_id)
    references control.turns (id, session_id)
    on delete restrict on update restrict,
  constraint turn_reconciliations_session_owner_fkey
    foreign key (session_id, owner_id)
    references control.managed_sessions (id, owner_id)
    on delete restrict on update restrict
);

create index turn_reconciliations_state_updated_idx
  on control.turn_reconciliations (state, updated_at);

-- ---------------------------------------------------------------------------
-- idempotency_keys
-- ---------------------------------------------------------------------------

create table control.idempotency_keys (
  owner_id text not null references control.owners (id) on delete restrict on update restrict,
  method text not null,
  path text not null,
  key text not null,
  request_hash text not null,
  state text not null default 'in_progress',
  resource_type text,
  resource_id text,
  response_status integer,
  response_body jsonb,
  locked_until timestamptz,
  expires_at timestamptz not null default (now() + interval '48 hours'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint idempotency_keys_pkey primary key (owner_id, method, path, key),
  constraint idempotency_keys_state_check
    check (state in ('in_progress', 'completed', 'failed')),
  constraint idempotency_keys_response_status_check
    check (response_status is null or response_status between 100 and 599),
  constraint idempotency_keys_nonempty_check
    check (btrim(method) <> '' and btrim(path) <> '' and btrim(key) <> '' and btrim(request_hash) <> '')
);

comment on column control.idempotency_keys.path is
  'Normalized request path (without query string) included in the unique key.';
comment on column control.idempotency_keys.expires_at is
  'Default 48 hours from creation; Reaper / TTL GC deletes in bounded batches via expires_at index.';

create index idempotency_keys_expires_at_idx
  on control.idempotency_keys (expires_at);

-- ---------------------------------------------------------------------------
-- operations
-- ---------------------------------------------------------------------------

create table control.operations (
  id text primary key,
  type text not null,
  owner_id text not null references control.owners (id) on delete restrict on update restrict,
  session_id text,
  turn_id text,
  runtime_generation integer,
  state text not null default 'queued',
  attempts integer not null default 0,
  max_attempts integer not null default 5,
  available_at timestamptz not null default now(),
  lease_owner text,
  lease_expires_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint operations_id_not_blank check (btrim(id) <> ''),
  constraint operations_type_not_blank check (btrim(type) <> ''),
  constraint operations_state_check
    check (state in ('queued', 'running', 'succeeded', 'failed', 'needs_attention', 'cancelled')),
  constraint operations_attempts_check check (attempts >= 0 and max_attempts >= 1),
  constraint operations_runtime_generation_check
    check (runtime_generation is null or runtime_generation >= 1),
  constraint operations_turn_requires_session_check
    check (turn_id is null or session_id is not null),
  constraint operations_session_owner_fkey
    foreign key (session_id, owner_id)
    references control.managed_sessions (id, owner_id)
    on delete restrict on update restrict,
  constraint operations_turn_session_fkey
    foreign key (turn_id, session_id)
    references control.turns (id, session_id)
    on delete restrict on update restrict
);

comment on column control.operations.available_at is
  'Not-before time for initial/delayed work and retry schedule. Queue retry backoff adds lease headroom.';
comment on column control.operations.lease_expires_at is
  'Worker lease deadline. Expired running operations are recovered by worker/Reaper claim policy.';

create index operations_type_target_idx
  on control.operations (type, session_id, turn_id);
create index operations_claimable_idx
  on control.operations (available_at, id)
  where state = 'queued';
create index operations_running_lease_idx
  on control.operations (lease_expires_at)
  where state = 'running';
create index operations_session_id_idx
  on control.operations (session_id)
  where session_id is not null;

-- ---------------------------------------------------------------------------
-- outbox_events (transactional outbox; no secrets / conversation content)
-- ---------------------------------------------------------------------------

create table control.outbox_events (
  id text primary key,
  operation_id text not null,
  topic text not null,
  payload jsonb not null default '{}'::jsonb,
  published_at timestamptz,
  publish_attempts integer not null default 0,
  last_error text,
  created_at timestamptz not null default now(),
  constraint outbox_events_operation_id_key unique (operation_id),
  constraint outbox_events_id_not_blank check (btrim(id) <> ''),
  constraint outbox_events_topic_not_blank check (btrim(topic) <> ''),
  constraint outbox_events_publish_attempts_check check (publish_attempts >= 0),
  constraint outbox_events_payload_object_check check (jsonb_typeof(payload) = 'object'),
  constraint outbox_events_operation_id_fkey
    foreign key (operation_id)
    references control.operations (id)
    on delete restrict on update restrict
);

comment on table control.outbox_events is
  'Outbox rows mirror operations for Queue publishing. Payload is limited to operationId, target IDs, runtime generation and trace ID (no prompt, conversation, or credentials).';

create index outbox_events_unpublished_created_idx
  on control.outbox_events (created_at)
  where published_at is null;

-- ---------------------------------------------------------------------------
-- Circular composite FKs on managed_sessions
-- ---------------------------------------------------------------------------
-- A Session may only point at its own Turn / Runtime. Insert order:
--   1. insert managed_sessions with active_turn_id / current_runtime_id NULL
--   2. insert turns / runtimes (they reference managed_sessions)
--   3. UPDATE managed_sessions SET active_turn_id / current_runtime_id = ...
-- Deletion order must clear these columns first, then delete turns/runtimes.

alter table control.managed_sessions
  add constraint managed_sessions_active_turn_session_fkey
  foreign key (active_turn_id, id)
  references control.turns (id, session_id)
  on delete restrict on update restrict;

alter table control.managed_sessions
  add constraint managed_sessions_current_runtime_session_fkey
  foreign key (current_runtime_id, id)
  references control.runtimes (id, session_id)
  on delete restrict on update restrict;
