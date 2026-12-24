-- Supabase's dashboard "Enable automatic RLS" feature creates
-- public.rls_auto_enable() (SECURITY DEFINER) for the ensure_rls event trigger.
-- It is not part of the local schema, so it may be absent in local / CI.
--
-- The function must not be callable through the Data API RPC endpoint
-- (/rest/v1/rpc/rls_auto_enable); revoke EXECUTE from API roles while keeping
-- the event trigger working (event triggers run the function as its owner).
do $$
begin
  if to_regprocedure('public.rls_auto_enable()') is not null then
    execute 'revoke all on function public.rls_auto_enable() from public, anon, authenticated, service_role';
  end if;
end
$$;
