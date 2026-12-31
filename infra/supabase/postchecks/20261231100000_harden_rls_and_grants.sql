-- Read-only postcheck for:
--   20261231090000_disable_beta_welcome_rewards.sql
--   20261231100000_harden_rls_and_grants.sql
-- Expected: every check returns ok = true.

select
  'beta_welcome_campaign_disabled' as check_name,
  not exists (
    select 1
    from public.beta_welcome_campaigns
    where id = 'beta-welcome-v1'
      and enabled = true
  ) as ok
union all
select
  'beta_welcome_trigger_dropped',
  not exists (
    select 1
    from pg_trigger
    where tgname = 'profile_beta_welcome'
      and not tgisinternal
  )
union all
select
  'all_public_tables_have_rls',
  not exists (
    select 1
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind = 'r'
      and not c.relrowsecurity
  )
union all
select
  'profiles_not_readable_by_anon',
  not has_table_privilege('anon', 'public.profiles', 'SELECT')
union all
select
  'questions_not_readable_by_clients',
  not has_table_privilege('anon', 'public.questions', 'SELECT')
  and not has_table_privilege('authenticated', 'public.questions', 'SELECT')
union all
select
  'no_client_write_policies_on_interview_or_practice',
  not exists (
    select 1
    from pg_policies
    where schemaname = 'public'
      and tablename in ('interview_sessions', 'interview_turns', 'practice_sessions', 'practice_answers')
      and cmd <> 'SELECT'
  )
union all
select
  'privileged_rpcs_revoked_from_clients',
  not exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('finalize_match_result', 'get_practice_analytics')
      and (
        has_function_privilege('anon', p.oid, 'EXECUTE')
        or has_function_privilege('authenticated', p.oid, 'EXECUTE')
      )
  );
