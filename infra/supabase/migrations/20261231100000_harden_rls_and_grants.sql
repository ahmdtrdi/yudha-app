-- Harden Supabase RLS policies, table privileges, and RPC execute grants for
-- production server-authoritative operation.
--
-- Mobile and backend-game clients never write directly to public tables via
-- PostgREST; all gameplay, profile, economy, practice, and interview mutations
-- are executed through apps/backend-api and apps/backend-game using service_role.
begin;

-- 1. Ensure Row Level Security is enabled on every table in public.
do $$
declare
  tbl record;
begin
  for tbl in
    select schemaname, tablename
    from pg_tables
    where schemaname = 'public'
  loop
    execute format(
      'alter table %I.%I enable row level security',
      tbl.schemaname,
      tbl.tablename
    );
  end loop;
end
$$;

-- 2. Lock down public.profiles: never expose full profile rows (coins, energy,
--    full_name, etc.) to anon or to other authenticated users. Leaderboard
--    queries are served through backend-api via service_role.
drop policy if exists "Leaderboard profiles are readable by anon users" on public.profiles;
drop policy if exists "Profiles are readable by authenticated users" on public.profiles;
drop policy if exists "Users can read their own profile" on public.profiles;

create policy "Users can read their own profile"
  on public.profiles
  for select
  to authenticated
  using (auth.uid() = id);

-- 3. Replace overly permissive FOR ALL policies on interview and practice tables
--    with read-only FOR SELECT policies so clients cannot forge sessions,
--    answers, or AI evaluation turns directly via PostgREST.
drop policy if exists "Users can access their own interview sessions" on public.interview_sessions;
drop policy if exists "Users can read their own interview sessions" on public.interview_sessions;
create policy "Users can read their own interview sessions"
  on public.interview_sessions
  for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "Users can access turns belonging to their active sessions" on public.interview_turns;
drop policy if exists "Users can read their own interview turns" on public.interview_turns;
create policy "Users can read their own interview turns"
  on public.interview_turns
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.interview_sessions s
      where s.id = interview_turns.session_id
        and s.user_id = auth.uid()
    )
  );

drop policy if exists "Users can manage their own practice sessions" on public.practice_sessions;
drop policy if exists "Users can manage their own practice answers" on public.practice_answers;

-- 4. Revoke broad client privileges (INSERT/UPDATE/DELETE/TRUNCATE/TRIGGER)
--    granted in the initial schema dump and grant least-privilege SELECT only
--    where explicit RLS read policies exist.
revoke all on table
  public.profiles,
  public.questions,
  public.public_questions,
  public.match_results,
  public.match_logs,
  public.match_question_pool,
  public.interview_sessions,
  public.interview_turns,
  public.interview_company_profiles,
  public.interview_company_contexts,
  public.practice_sessions,
  public.practice_session_questions,
  public.practice_answers,
  public.store_items,
  public.store_purchases,
  public.coin_transactions,
  public.user_inventory,
  public.hired_pass_seasons,
  public.hired_pass_missions,
  public.hired_pass_rewards,
  public.hired_pass_activity_events,
  public.user_hired_pass_progress,
  public.user_hired_pass_mission_progress,
  public.user_hired_pass_reward_claims
from public, anon, authenticated;

-- Authenticated read-only access (strictly scoped by RLS policies above).
grant select on table
  public.profiles,
  public.match_results,
  public.match_logs,
  public.match_question_pool,
  public.interview_sessions,
  public.interview_turns,
  public.interview_company_profiles,
  public.interview_company_contexts,
  public.practice_sessions,
  public.practice_session_questions,
  public.practice_answers,
  public.store_items,
  public.store_purchases,
  public.coin_transactions,
  public.user_inventory,
  public.hired_pass_seasons,
  public.hired_pass_missions,
  public.hired_pass_rewards,
  public.user_hired_pass_progress,
  public.user_hired_pass_mission_progress,
  public.user_hired_pass_reward_claims
to authenticated;

-- Public catalog reads for unauthenticated browsing (scoped to is_active = true).
grant select on table
  public.store_items,
  public.hired_pass_seasons,
  public.hired_pass_missions,
  public.hired_pass_rewards
to anon;

-- Ensure public_questions view respects caller permissions and is server-only
-- (questions table holds answer keys and must stay service_role-only).
alter view public.public_questions set (security_invoker = true);

-- 5. Revoke anon/authenticated EXECUTE on privileged SECURITY DEFINER / trigger
--    functions that were granted broadly in remote_schema.sql.
do $$
declare
  fn record;
begin
  for fn in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'finalize_match_result',
        'get_practice_analytics',
        'handle_new_user',
        'record_interview_hired_pass_completion',
        'record_practice_hired_pass_completion',
        'rls_auto_enable',
        'set_updated_at'
      )
  loop
    execute format('revoke all on function %s from public, anon, authenticated', fn.sig);
    execute format('grant execute on function %s to service_role', fn.sig);
  end loop;
end
$$;

-- 6. Prevent future tables/functions/sequences in public from automatically
--    receiving broad grants for anon/authenticated.
alter default privileges for role postgres in schema public
  revoke all on tables from anon, authenticated;
alter default privileges for role postgres in schema public
  revoke all on functions from anon, authenticated;
alter default privileges for role postgres in schema public
  revoke all on sequences from anon, authenticated;

notify pgrst, 'reload schema';
commit;
