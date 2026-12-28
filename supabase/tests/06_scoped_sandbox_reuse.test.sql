begin;

create extension if not exists pgtap with schema extensions;

-- Test-local privilege so assertions can run after SET ROLE (rolled back).
grant usage on schema extensions to control_plane_worker;

select extensions.plan(3);

insert into control.owners (id, name) values ('own_scoped_1', 'Scoped 1'), ('own_scoped_2', 'Scoped 2');
insert into control.managed_sessions (id, owner_id) values
  ('ses_scoped_1', 'own_scoped_1'), ('ses_scoped_2', 'own_scoped_2');

set local role control_plane_worker;
set local control.worker_id = 'wrk_scoped';

select extensions.is(
  (select count(*) from control.managed_sessions), 0::bigint,
  'scoped orphan lookup is hidden without an exact Session ID'
);

set local control.scoped_orphan_session_id = 'ses_scoped_1';
select extensions.results_eq(
  'select id from control.managed_sessions order by id',
  'values (''ses_scoped_1''::text)',
  'orphan lookup reveals only the selected Session'
);

set local control.owner_id = 'own_scoped_2';
select extensions.results_eq(
  'select id from control.managed_sessions order by id',
  'values (''ses_scoped_2''::text)',
  'the orphan lookup cannot bypass an active owner scope'
);

reset role;
select * from extensions.finish();
rollback;
