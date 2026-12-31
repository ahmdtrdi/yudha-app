-- Read-only postcheck for 20261231110000_yudha_max_interview_tickets_and_cron_locks.sql
-- Expected: every check returns ok = true.

select
  'policy_has_max_and_interview_config' as check_name,
  exists (
    select 1
    from public.economy_policy_versions
    where is_active
      and policy #>> '{max,planId}' = 'max-monthly'
      and (policy #>> '{max,includedInterviewSessions}')::integer = 3
      and (policy #>> '{interview,ticketPriceIdr}')::integer = 15000
  ) as ok
union all
select
  'cron_job_locks_rls_and_service_only',
  exists (
    select 1 from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'cron_job_locks' and c.relrowsecurity
  )
  and not has_table_privilege('anon', 'public.cron_job_locks', 'SELECT')
  and not has_table_privilege('authenticated', 'public.cron_job_locks', 'SELECT')
union all
select
  'interview_ticket_ledger_rls_enabled',
  exists (
    select 1 from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'interview_ticket_transactions' and c.relrowsecurity
  )
  and not has_table_privilege('anon', 'public.interview_ticket_transactions', 'SELECT')
  and not has_table_privilege('authenticated', 'public.interview_ticket_transactions', 'INSERT')
union all
select
  'phase2_rpcs_restricted_to_service_role',
  not exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'get_interview_quota_state',
        'grant_interview_tickets',
        'revoke_interview_tickets',
        'acquire_cron_lock',
        'release_cron_lock'
      )
      and (
        has_function_privilege('anon', p.oid, 'EXECUTE')
        or has_function_privilege('authenticated', p.oid, 'EXECUTE')
      )
  );
