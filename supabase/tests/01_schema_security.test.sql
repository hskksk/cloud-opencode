begin;

create extension if not exists pgtap with schema extensions;

select extensions.plan(11);

-- 1. All private control tables exist.
select extensions.is(
  (
    select array_agg(tablename::text order by tablename::text)
    from pg_tables
    where schemaname = 'control'
  ),
  array[
    'api_keys',
    'idempotency_keys',
    'managed_sessions',
    'message_cache',
    'operations',
    'outbox_events',
    'owners',
    'reaper_scan',
    'runtimes',
    'turn_events',
    'turn_reconciliations',
    'turns',
    'volumes'
  ]::text[],
  'all control tables exist'
);

-- 2. RLS is enabled and forced on every control table.
select extensions.is(
  (
    select count(*)::int
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'control'
      and c.relkind = 'r'
      and c.relrowsecurity
      and c.relforcerowsecurity
  ),
  13,
  'RLS enabled and FORCED on all 13 control tables'
);

-- 3. Supabase Data API roles have no schema/table privileges on control.
select extensions.is(
  (
    select count(*)::int
    from (values ('anon'), ('authenticated'), ('service_role')) as r(role_name)
    cross join (
      select c.oid
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'control'
        and c.relkind = 'r'
    ) as t
    where has_schema_privilege(r.role_name, 'control', 'USAGE')
       or has_table_privilege(r.role_name, t.oid, 'SELECT')
       or has_table_privilege(r.role_name, t.oid, 'INSERT')
       or has_table_privilege(r.role_name, t.oid, 'UPDATE')
       or has_table_privilege(r.role_name, t.oid, 'DELETE')
  ),
  0,
  'anon/authenticated/service_role cannot use control schema or tables'
);

-- 4. Application roles cannot log in, bypass RLS, or create objects.
select extensions.is(
  (
    select count(*)::int
    from pg_roles
    where rolname in ('control_plane_app', 'control_plane_worker', 'control_plane_dispatcher')
      and not rolcanlogin
      and not rolinherit
      and not rolsuper
      and not rolcreatedb
      and not rolcreaterole
      and not rolreplication
      and not rolbypassrls
  ),
  3,
  'control_plane roles are NOLOGIN NOINHERIT NOBYPASSRLS non-superusers'
);

-- 5. No SECURITY DEFINER (or any utility) functions live in control.
select extensions.is(
  (
    select count(*)::int
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'control'
      and p.prosecdef
  ),
  0,
  'no SECURITY DEFINER functions in control schema'
);

-- 6. Dispatcher is limited to outbox read + publish columns + operation metadata.
select extensions.is(
  (
    select count(*)::int
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'control'
      and c.relkind = 'r'
      and c.relname not in ('outbox_events', 'operations')
      and (
        has_table_privilege('control_plane_dispatcher', c.oid, 'SELECT')
        or has_table_privilege('control_plane_dispatcher', c.oid, 'INSERT')
        or has_table_privilege('control_plane_dispatcher', c.oid, 'UPDATE')
        or has_table_privilege('control_plane_dispatcher', c.oid, 'DELETE')
      )
  ),
  0,
  'dispatcher has no privileges on domain tables'
);

select extensions.ok(
  not has_table_privilege('control_plane_dispatcher', 'control.outbox_events', 'INSERT')
  and not has_table_privilege('control_plane_dispatcher', 'control.outbox_events', 'DELETE')
  and not has_table_privilege('control_plane_dispatcher', 'control.outbox_events', 'TRUNCATE')
  and not has_table_privilege('control_plane_dispatcher', 'control.operations', 'UPDATE')
  and not has_table_privilege('control_plane_dispatcher', 'control.owners', 'SELECT')
  and not has_table_privilege('control_plane_worker', 'control.api_keys', 'SELECT')
  and not has_table_privilege('control_plane_worker', 'control.owners', 'SELECT')
  and not has_table_privilege('control_plane_app', 'control.turns', 'TRUNCATE')
  and not has_table_privilege('control_plane_app', 'control.turns', 'REFERENCES')
  and not has_table_privilege('control_plane_app', 'control.owners', 'INSERT'),
  'role table privileges are minimal'
);

-- 7. Required indexes for constraints, keyset pagination, leases and TTL GC.
select extensions.is(
  (
    select count(*)::int
    from (
      values
        ('api_keys_owner_id_idx'),
        ('managed_sessions_owner_created_id_idx'),
        ('managed_sessions_active_turn_id_idx'),
        ('managed_sessions_current_runtime_id_idx'),
        ('managed_sessions_deleting_at_idx'),
        ('volumes_state_idx'),
        ('runtimes_one_live_per_session_idx'),
        ('runtimes_provider_sandbox_name_idx'),
        ('runtimes_active_lease_idx'),
        ('turns_one_active_per_session_idx'),
        ('turns_session_created_id_idx'),
        ('turns_active_lease_idx'),
        ('turns_reconcile_deadline_idx'),
        ('turn_events_expires_at_idx'),
        ('turn_reconciliations_state_updated_idx'),
        ('idempotency_keys_expires_at_idx'),
        ('operations_type_target_idx'),
        ('operations_claimable_idx'),
        ('operations_running_lease_idx'),
        ('operations_session_id_idx'),
        ('outbox_events_unpublished_created_idx')
    ) as expected(indexname)
    left join pg_indexes i
      on i.schemaname = 'control'
     and i.indexname = expected.indexname
    where i.indexname is null
  ),
  0,
  'all required control indexes exist'
);

-- 8. Baseline role-to-policy mapping exists for every table.
select extensions.ok(
  (select count(*)::int from pg_policies where schemaname = 'control') >= 25,
  'RLS policies are installed for owner/auth/worker/dispatcher paths'
);

-- 9. Supabase's default rls_auto_enable() (if present) is not callable by API roles.
select extensions.ok(
  coalesce(
    (
      select not bool_or(has_function_privilege(r.role_name, p.oid, 'EXECUTE'))
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      cross join (values ('anon'), ('authenticated'), ('service_role')) as r(role_name)
      where n.nspname = 'public'
        and p.proname = 'rls_auto_enable'
        and p.pronargs = 0
    ),
    true
  ),
  'Supabase rls_auto_enable() is not executable by API roles'
);

select extensions.ok(
  has_column_privilege('control_plane_cache_gc', 'control.message_cache', 'expires_at', 'SELECT')
  and not has_column_privilege('control_plane_cache_gc', 'control.message_cache', 'body', 'SELECT'),
  'history GC can select expiry metadata without access to message bodies'
);

select * from extensions.finish();
rollback;
