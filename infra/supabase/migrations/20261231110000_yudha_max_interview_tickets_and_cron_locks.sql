-- Phase 2 Monetization & Worker Prep:
-- 1. YUDHA Max entitlement allowances (3 included voice interviews per 30-day
--    period, no rollover) and standalone Interview Ticket ledger (Rp15,000,
--    no expiry, separate server-owned ledger).
-- 2. Interview session quota consumption order per PRD §0.6:
--    expiring Max allowance first -> purchased Interview Ticket -> pilot Y-Coin
--    fallback (configurable via economy policy interview.allowYCoinFallback).
-- 3. Distributed PostgreSQL lease locks for multi-instance NestJS cron workers
--    (compatible with PgBouncer transaction pooling).
begin;

-- ---------------------------------------------------------------------------
-- 1. Economy policy enrichment (YUDHA Max + Interview Tickets)
-- ---------------------------------------------------------------------------
update public.economy_policy_versions
set policy = jsonb_set(
  jsonb_set(
    policy,
    '{max}',
    coalesce(
      policy -> 'max',
      '{"planId":"max-monthly","durationDays":30,"priceIdr":69000,"includedInterviewSessions":3,"checkoutEnabled":false}'::jsonb
    ),
    true
  ),
  '{interview}',
  coalesce(
    policy -> 'interview',
    '{"ticketProductId":"interview-ticket-1","ticketPriceIdr":15000,"ticketCheckoutEnabled":false,"allowYCoinFallback":true}'::jsonb
  ),
  true
)
where is_active;

-- ---------------------------------------------------------------------------
-- 2. YUDHA Max allowance columns on pro_entitlement_periods
-- ---------------------------------------------------------------------------
alter table public.pro_entitlement_periods
  add column if not exists tier text not null default 'pro',
  add column if not exists included_interview_sessions integer not null default 0,
  add column if not exists used_interview_sessions integer not null default 0;

alter table public.pro_entitlement_periods
  drop constraint if exists pro_entitlement_periods_tier_check;
alter table public.pro_entitlement_periods
  add constraint pro_entitlement_periods_tier_check
  check (tier in ('pro', 'max'));

alter table public.pro_entitlement_periods
  drop constraint if exists pro_entitlement_periods_interview_quota_check;
alter table public.pro_entitlement_periods
  add constraint pro_entitlement_periods_interview_quota_check
  check (
    included_interview_sessions >= 0
    and used_interview_sessions >= 0
    and used_interview_sessions <= included_interview_sessions
  );

update public.pro_entitlement_periods
set tier = 'max'
where plan_id = 'max-monthly' and tier <> 'max';

-- ---------------------------------------------------------------------------
-- 3. Standalone Interview Ticket balance & ledger (separate from Y-Coin & Max)
-- ---------------------------------------------------------------------------
alter table public.profiles
  add column if not exists interview_ticket_balance integer not null default 0;
alter table public.profiles
  drop constraint if exists profiles_interview_ticket_balance_check;
alter table public.profiles
  add constraint profiles_interview_ticket_balance_check
  check (interview_ticket_balance >= 0);

create table if not exists public.interview_ticket_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  delta integer not null check (delta <> 0),
  reason text not null check (reason in (
    'purchase', 'interview_session', 'refund_revocation', 'admin', 'beta_grant'
  )),
  reference_id text,
  idempotency_key text not null,
  balance_after integer not null check (balance_after >= 0),
  created_at timestamptz not null default now(),
  unique (user_id, idempotency_key)
);

create index if not exists interview_ticket_transactions_user_idx
  on public.interview_ticket_transactions(user_id, created_at desc);

create table if not exists public.interview_allowance_consumptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  period_id uuid not null references public.pro_entitlement_periods(id) on delete cascade,
  session_id uuid not null unique references public.interview_sessions(id) on delete cascade,
  idempotency_key text not null,
  created_at timestamptz not null default now(),
  unique (user_id, idempotency_key)
);

create index if not exists interview_allowance_consumptions_period_idx
  on public.interview_allowance_consumptions(period_id, created_at desc);

-- Extend interview_session_charges to track funding source cleanly
alter table public.interview_session_charges
  add column if not exists funding_source text not null default 'y_coin',
  add column if not exists pro_entitlement_period_id uuid references public.pro_entitlement_periods(id) on delete set null,
  add column if not exists ticket_transaction_id uuid unique references public.interview_ticket_transactions(id);

alter table public.interview_session_charges
  alter column coin_transaction_id drop not null;

alter table public.interview_session_charges
  drop constraint if exists interview_session_charges_amount_check;
alter table public.interview_session_charges
  add constraint interview_session_charges_amount_check
  check (amount >= 0);

alter table public.interview_session_charges
  drop constraint if exists interview_session_charges_funding_source_check;
alter table public.interview_session_charges
  add constraint interview_session_charges_funding_source_check
  check (funding_source in ('max_allowance', 'interview_ticket', 'y_coin'));

alter table public.interview_session_charges
  drop constraint if exists interview_session_charges_funding_consistency_check;
alter table public.interview_session_charges
  add constraint interview_session_charges_funding_consistency_check
  check (
    (funding_source = 'y_coin' and amount > 0 and coin_transaction_id is not null)
    or (funding_source = 'interview_ticket' and amount = 0 and ticket_transaction_id is not null)
    or (funding_source = 'max_allowance' and amount = 0 and pro_entitlement_period_id is not null)
  );

alter table public.interview_ticket_transactions enable row level security;
alter table public.interview_allowance_consumptions enable row level security;

revoke all on public.interview_ticket_transactions, public.interview_allowance_consumptions
  from public, anon, authenticated;
grant select on public.interview_ticket_transactions, public.interview_allowance_consumptions
  to authenticated;
grant all on public.interview_ticket_transactions, public.interview_allowance_consumptions
  to service_role;

drop policy if exists "Users can read own interview ticket transactions" on public.interview_ticket_transactions;
create policy "Users can read own interview ticket transactions"
  on public.interview_ticket_transactions
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists "Users can read own interview allowance consumptions" on public.interview_allowance_consumptions;
create policy "Users can read own interview allowance consumptions"
  on public.interview_allowance_consumptions
  for select to authenticated using (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- 4. Interview Quota RPCs (Max allowance + Ticket ledger)
-- ---------------------------------------------------------------------------
create or replace function public.get_interview_quota_state(
  p_user_id uuid,
  p_at timestamptz default clock_timestamp()
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_policy jsonb := public.active_economy_policy();
  v_tickets integer := 0;
  v_max_period public.pro_entitlement_periods%rowtype;
  v_max_remaining integer := 0;
  v_fallback boolean := coalesce((v_policy #>> '{interview,allowYCoinFallback}')::boolean, true);
  v_ycoin_cost integer := coalesce((v_policy #>> '{yCoin,interviewCost}')::integer, 100);
begin
  select interview_ticket_balance into v_tickets
  from public.profiles
  where id = p_user_id;
  if not found then
    raise exception using errcode = 'P0001', message = 'NOT_FOUND: profile';
  end if;

  select * into v_max_period
  from public.pro_entitlement_periods
  where user_id = p_user_id
    and status = 'active'
    and tier = 'max'
    and starts_at <= p_at
    and ends_at > p_at
  order by ends_at asc
  limit 1;

  if found then
    v_max_remaining := greatest(
      0,
      v_max_period.included_interview_sessions - v_max_period.used_interview_sessions
    );
  end if;

  return jsonb_build_object(
    'max', jsonb_build_object(
      'active', v_max_period.id is not null,
      'periodId', v_max_period.id,
      'expiresAt', v_max_period.ends_at,
      'includedSessions', coalesce(v_max_period.included_interview_sessions, 0),
      'usedSessions', coalesce(v_max_period.used_interview_sessions, 0),
      'remainingSessions', v_max_remaining
    ),
    'tickets', jsonb_build_object(
      'balance', v_tickets,
      'priceIdr', coalesce((v_policy #>> '{interview,ticketPriceIdr}')::integer, 15000)
    ),
    'totalAvailableSessions', v_max_remaining + v_tickets,
    'yCoinFallbackEnabled', v_fallback,
    'yCoinCost', v_ycoin_cost
  );
end;
$$;

create or replace function public.grant_interview_tickets(
  p_user_id uuid,
  p_quantity integer,
  p_reason text,
  p_reference_id text,
  p_idempotency_key text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing public.interview_ticket_transactions%rowtype;
  v_balance integer;
  v_tx_id uuid;
begin
  if p_quantity is null or p_quantity <= 0 or p_quantity > 100 then
    raise exception using errcode = 'P0001', message = 'VALIDATION_FAILED: quantity';
  end if;
  if p_reason not in ('purchase', 'admin', 'beta_grant') then
    raise exception using errcode = 'P0001', message = 'VALIDATION_FAILED: reason';
  end if;
  if nullif(btrim(p_idempotency_key), '') is null or char_length(p_idempotency_key) > 160 then
    raise exception using errcode = 'P0001', message = 'VALIDATION_FAILED: idempotencyKey';
  end if;

  select * into v_existing
  from public.interview_ticket_transactions
  where user_id = p_user_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.delta <> p_quantity or v_existing.reason <> p_reason then
      raise exception using errcode = 'P0001', message = 'IDEMPOTENCY_KEY_REUSED';
    end if;
    select interview_ticket_balance into v_balance from public.profiles where id = p_user_id;
    return jsonb_build_object(
      'granted', true,
      'replayed', true,
      'transactionId', v_existing.id,
      'quantity', v_existing.delta,
      'balance', v_balance
    );
  end if;

  update public.profiles
  set interview_ticket_balance = interview_ticket_balance + p_quantity,
      updated_at = clock_timestamp()
  where id = p_user_id
  returning interview_ticket_balance into v_balance;
  if not found then
    raise exception using errcode = 'P0001', message = 'NOT_FOUND: profile';
  end if;

  insert into public.interview_ticket_transactions(
    user_id, delta, reason, reference_id, idempotency_key, balance_after
  ) values (
    p_user_id, p_quantity, p_reason, p_reference_id, p_idempotency_key, v_balance
  ) returning id into v_tx_id;

  return jsonb_build_object(
    'granted', true,
    'replayed', false,
    'transactionId', v_tx_id,
    'quantity', p_quantity,
    'balance', v_balance
  );
end;
$$;

create or replace function public.revoke_interview_tickets(
  p_user_id uuid,
  p_quantity integer,
  p_reference_id text,
  p_idempotency_key text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing public.interview_ticket_transactions%rowtype;
  v_current integer;
  v_revoke integer;
  v_unrecovered integer;
  v_balance integer;
  v_tx_id uuid;
begin
  if p_quantity is null or p_quantity <= 0 or p_quantity > 100 then
    raise exception using errcode = 'P0001', message = 'VALIDATION_FAILED: quantity';
  end if;
  if nullif(btrim(p_idempotency_key), '') is null or char_length(p_idempotency_key) > 160 then
    raise exception using errcode = 'P0001', message = 'VALIDATION_FAILED: idempotencyKey';
  end if;

  select * into v_existing
  from public.interview_ticket_transactions
  where user_id = p_user_id and idempotency_key = p_idempotency_key;
  if found then
    select interview_ticket_balance into v_balance from public.profiles where id = p_user_id;
    return jsonb_build_object(
      'revoked', abs(v_existing.delta),
      'unrecovered', greatest(0, p_quantity - abs(v_existing.delta)),
      'replayed', true,
      'balance', v_balance
    );
  end if;

  select interview_ticket_balance into v_current
  from public.profiles where id = p_user_id for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'NOT_FOUND: profile';
  end if;

  v_revoke := least(v_current, p_quantity);
  v_unrecovered := p_quantity - v_revoke;
  v_balance := v_current - v_revoke;

  if v_revoke > 0 then
    update public.profiles
    set interview_ticket_balance = v_balance,
        updated_at = clock_timestamp()
    where id = p_user_id;

    insert into public.interview_ticket_transactions(
      user_id, delta, reason, reference_id, idempotency_key, balance_after
    ) values (
      p_user_id, -v_revoke, 'refund_revocation', p_reference_id, p_idempotency_key, v_balance
    ) returning id into v_tx_id;
  end if;

  return jsonb_build_object(
    'revoked', v_revoke,
    'unrecovered', v_unrecovered,
    'replayed', false,
    'transactionId', v_tx_id,
    'balance', v_balance
  );
end;
$$;

-- Update get_economy_state to include pro.tier and interviewQuota
create or replace function public.get_economy_state(
  p_user_id uuid,
  p_at timestamptz default clock_timestamp()
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_policy jsonb := public.active_economy_policy();
  v_refill jsonb;
  v_coins integer;
  v_energy integer;
  v_date date := public.wib_business_date(p_at);
  v_pro public.pro_entitlement_periods%rowtype;
  v_energy_ads integer;
  v_coin_ads integer;
  v_interview_quota jsonb;
begin
  v_refill := public.apply_daily_energy_refill(p_user_id, p_at);
  select coins, energy_balance into v_coins, v_energy
  from public.profiles where id = p_user_id;

  select * into v_pro
  from public.pro_entitlement_periods
  where user_id = p_user_id
    and status = 'active'
    and starts_at <= p_at
    and ends_at > p_at
  order by case when tier = 'max' then 0 else 1 end, ends_at desc
  limit 1;

  select count(*) filter (where reward_type = 'energy'),
         count(*) filter (where reward_type = 'y_coin')
    into v_energy_ads, v_coin_ads
  from public.ad_reward_claims
  where user_id = p_user_id and business_date = v_date;

  v_interview_quota := public.get_interview_quota_state(p_user_id, p_at);

  return jsonb_build_object(
    'policyVersion', v_policy ->> 'version',
    'businessDate', v_date,
    'yCoins', v_coins,
    'energy', jsonb_build_object(
      'balance', v_energy,
      'cap', (v_policy #>> '{energy,freeCap}')::integer,
      'unlimited', v_pro.id is not null,
      'nextRefillAt', ((v_date + 1)::timestamp at time zone 'Asia/Jakarta')
    ),
    'pro', jsonb_build_object(
      'active', v_pro.id is not null,
      'tier', case when v_pro.id is not null then v_pro.tier else null end,
      'planId', v_pro.plan_id,
      'startsAt', v_pro.starts_at,
      'expiresAt', v_pro.ends_at,
      'selectedSkinId', v_pro.selected_skin_id
    ),
    'interviewQuota', v_interview_quota,
    'adRewards', jsonb_build_object(
      'enabled', false,
      'energy', jsonb_build_object(
        'amount', (v_policy #>> '{energy,adReward}')::integer,
        'claimedToday', v_energy_ads,
        'dailyLimit', (v_policy #>> '{energy,adDailyLimit}')::integer
      ),
      'yCoin', jsonb_build_object(
        'amount', (v_policy #>> '{yCoin,adReward}')::integer,
        'claimedToday', v_coin_ads,
        'dailyLimit', (v_policy #>> '{yCoin,adDailyLimit}')::integer
      )
    )
  );
end;
$$;

-- Update create_interview_session_with_charge per PRD §0.6:
--   1) Consume soonest-expiring active YUDHA Max allowance first
--   2) Else consume 1 standalone Interview Ticket
--   3) Else (only while interview.allowYCoinFallback is true) charge Y-Coins
create or replace function public.create_interview_session_with_charge(
  p_user_id uuid,
  p_idempotency_key text,
  p_company_id text,
  p_target_role text,
  p_mode text,
  p_language text,
  p_response_style text,
  p_context_snapshot jsonb,
  p_opening_question text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_policy jsonb := public.active_economy_policy();
  v_cost integer := coalesce((v_policy #>> '{yCoin,interviewCost}')::integer, 100);
  v_allow_ycoin boolean := coalesce((v_policy #>> '{interview,allowYCoinFallback}')::boolean, true);
  v_now timestamptz := clock_timestamp();
  v_hash text;
  v_existing public.interview_session_charges%rowtype;
  v_session_id uuid;
  v_turn_id uuid;
  v_coins integer;
  v_tickets integer;
  v_coin_tx uuid;
  v_ticket_tx uuid;
  v_max_period public.pro_entitlement_periods%rowtype;
  v_funding_source text;
  v_charged_coins integer := 0;
  v_quota jsonb;
begin
  v_hash := encode(extensions.digest(jsonb_build_object(
    'companyId', p_company_id,
    'targetRole', p_target_role,
    'mode', p_mode,
    'language', p_language,
    'responseStyle', p_response_style
  )::text, 'sha256'), 'hex');

  select * into v_existing
  from public.interview_session_charges
  where user_id = p_user_id and idempotency_key = p_idempotency_key;

  if found then
    if v_existing.request_hash <> v_hash then
      raise exception using errcode = 'P0001', message = 'IDEMPOTENCY_KEY_REUSED';
    end if;
    select coins into v_coins from public.profiles where id = p_user_id;
    select id into v_turn_id
    from public.interview_turns
    where session_id = v_existing.session_id and role = 'question'
    order by created_at limit 1;
    v_quota := public.get_interview_quota_state(p_user_id, v_now);
    return jsonb_build_object(
      'sessionId', v_existing.session_id,
      'openingQuestionId', v_turn_id,
      'fundingSource', v_existing.funding_source,
      'chargedYCoins', v_existing.amount,
      'yCoins', v_coins,
      'maxAllowanceRemaining', (v_quota #>> '{max,remainingSessions}')::integer,
      'interviewTicketsRemaining', (v_quota #>> '{tickets,balance}')::integer,
      'replayed', true
    );
  end if;

  select coins, interview_ticket_balance into v_coins, v_tickets
  from public.profiles
  where id = p_user_id
  for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'NOT_FOUND: profile';
  end if;

  -- Priority 1: Expiring active YUDHA Max included allowance
  select * into v_max_period
  from public.pro_entitlement_periods
  where user_id = p_user_id
    and status = 'active'
    and tier = 'max'
    and starts_at <= v_now
    and ends_at > v_now
    and used_interview_sessions < included_interview_sessions
  order by ends_at asc
  limit 1
  for update;

  if found then
    v_funding_source := 'max_allowance';
  elsif v_tickets > 0 then
    v_funding_source := 'interview_ticket';
  elsif v_allow_ycoin then
    if v_coins < v_cost then
      raise exception using errcode = 'P0001', message = 'INSUFFICIENT_Y_COIN';
    end if;
    v_funding_source := 'y_coin';
    v_charged_coins := v_cost;
  else
    raise exception using errcode = 'P0001', message = 'INSUFFICIENT_INTERVIEW_QUOTA';
  end if;

  insert into public.interview_sessions(
    user_id, company_id, target_role, mode, language, response_style, context_snapshot
  ) values (
    p_user_id, p_company_id, p_target_role, p_mode, p_language, p_response_style, p_context_snapshot
  ) returning id into v_session_id;

  insert into public.interview_turns(session_id, role, content)
  values (v_session_id, 'question', p_opening_question)
  returning id into v_turn_id;

  if v_funding_source = 'max_allowance' then
    update public.pro_entitlement_periods
    set used_interview_sessions = used_interview_sessions + 1
    where id = v_max_period.id;

    insert into public.interview_allowance_consumptions(
      user_id, period_id, session_id, idempotency_key
    ) values (
      p_user_id, v_max_period.id, v_session_id, p_idempotency_key
    );

    insert into public.interview_session_charges(
      user_id, session_id, amount, idempotency_key, request_hash,
      funding_source, pro_entitlement_period_id
    ) values (
      p_user_id, v_session_id, 0, p_idempotency_key, v_hash,
      'max_allowance', v_max_period.id
    );
  elsif v_funding_source = 'interview_ticket' then
    update public.profiles
    set interview_ticket_balance = interview_ticket_balance - 1,
        updated_at = v_now
    where id = p_user_id
    returning interview_ticket_balance into v_tickets;

    insert into public.interview_ticket_transactions(
      user_id, delta, reason, reference_id, idempotency_key, balance_after
    ) values (
      p_user_id, -1, 'interview_session', v_session_id::text,
      'interview-ticket:' || p_idempotency_key, v_tickets
    ) returning id into v_ticket_tx;

    insert into public.interview_session_charges(
      user_id, session_id, amount, idempotency_key, request_hash,
      funding_source, ticket_transaction_id
    ) values (
      p_user_id, v_session_id, 0, p_idempotency_key, v_hash,
      'interview_ticket', v_ticket_tx
    );
  else
    update public.profiles
    set coins = coins - v_cost,
        updated_at = v_now
    where id = p_user_id
    returning coins into v_coins;

    insert into public.coin_transactions(
      user_id, delta, reason, reference_id, idempotency_key, balance_after
    ) values (
      p_user_id, -v_cost, 'interview_session', v_session_id::text,
      'interview:' || p_idempotency_key, v_coins
    ) returning id into v_coin_tx;

    insert into public.interview_session_charges(
      user_id, session_id, amount, idempotency_key, request_hash,
      funding_source, coin_transaction_id
    ) values (
      p_user_id, v_session_id, v_cost, p_idempotency_key, v_hash,
      'y_coin', v_coin_tx
    );
  end if;

  v_quota := public.get_interview_quota_state(p_user_id, v_now);

  return jsonb_build_object(
    'sessionId', v_session_id,
    'openingQuestionId', v_turn_id,
    'fundingSource', v_funding_source,
    'chargedYCoins', v_charged_coins,
    'yCoins', v_coins,
    'maxAllowanceRemaining', (v_quota #>> '{max,remainingSessions}')::integer,
    'interviewTicketsRemaining', (v_quota #>> '{tickets,balance}')::integer,
    'replayed', false
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. Distributed Cron Lease Locks (safe under PgBouncer transaction pooling)
-- ---------------------------------------------------------------------------
create table if not exists public.cron_job_locks (
  job_name text primary key,
  owner_id text not null,
  locked_until timestamptz not null,
  acquired_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp()
);

alter table public.cron_job_locks enable row level security;
revoke all on public.cron_job_locks from public, anon, authenticated;
grant all on public.cron_job_locks to service_role;

create or replace function public.acquire_cron_lock(
  p_job_name text,
  p_owner_id text,
  p_lease_seconds integer default 55
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_until timestamptz := v_now + make_interval(secs => greatest(5, least(coalesce(p_lease_seconds, 55), 3600)));
  v_acquired text;
begin
  if nullif(btrim(p_job_name), '') is null or nullif(btrim(p_owner_id), '') is null then
    raise exception using errcode = 'P0001', message = 'VALIDATION_FAILED: cron lock parameters';
  end if;

  insert into public.cron_job_locks(job_name, owner_id, locked_until, acquired_at, updated_at)
  values (p_job_name, p_owner_id, v_until, v_now, v_now)
  on conflict (job_name) do update
    set owner_id = excluded.owner_id,
        locked_until = excluded.locked_until,
        acquired_at = case
          when public.cron_job_locks.owner_id = excluded.owner_id then public.cron_job_locks.acquired_at
          else excluded.acquired_at
        end,
        updated_at = excluded.updated_at
    where public.cron_job_locks.locked_until <= v_now
       or public.cron_job_locks.owner_id = excluded.owner_id
  returning job_name into v_acquired;

  return v_acquired is not null;
end;
$$;

create or replace function public.release_cron_lock(
  p_job_name text,
  p_owner_id text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deleted text;
begin
  delete from public.cron_job_locks
  where job_name = p_job_name
    and owner_id = p_owner_id
  returning job_name into v_deleted;

  return v_deleted is not null;
end;
$$;

-- Restrict execute permissions to service_role only
revoke all on function
  public.get_interview_quota_state(uuid, timestamptz),
  public.grant_interview_tickets(uuid, integer, text, text, text),
  public.revoke_interview_tickets(uuid, integer, text, text),
  public.acquire_cron_lock(text, text, integer),
  public.release_cron_lock(text, text)
from public, anon, authenticated;

grant execute on function
  public.get_interview_quota_state(uuid, timestamptz),
  public.grant_interview_tickets(uuid, integer, text, text, text),
  public.revoke_interview_tickets(uuid, integer, text, text),
  public.acquire_cron_lock(text, text, integer),
  public.release_cron_lock(text, text)
to service_role;

notify pgrst, 'reload schema';
commit;
