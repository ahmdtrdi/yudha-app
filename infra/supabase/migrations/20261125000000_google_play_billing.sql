begin;

create table if not exists public.google_play_accounts (
  account_hash text primary key,
  user_id uuid unique not null references public.profiles(id) on delete cascade
);
alter table public.google_play_accounts enable row level security;
revoke all on public.google_play_accounts from public, anon, authenticated;
grant select,insert,update,delete on public.google_play_accounts to service_role;

create table if not exists public.google_play_receipts (
  purchase_token text primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  product_id text not null,
  coins_per_unit integer not null default 0,
  credited_units integer not null default 0,
  unrecovered_coins integer not null default 0,
  verified_at timestamptz not null,
  next_check_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists play_receipt_due_idx on public.google_play_receipts(next_check_at)
  where next_check_at is not null;
alter table public.google_play_receipts enable row level security;
revoke all on public.google_play_receipts from public, anon, authenticated;
grant select, insert, update, delete on public.google_play_receipts to service_role;

alter table public.coin_transactions drop constraint if exists coin_transactions_reason_check;
alter table public.coin_transactions add constraint coin_transactions_reason_check check (reason in (
  'match_reward','solo_reward','store_purchase','hired_pass_reward','beta_credit','daily_mission','admin',
  'energy_purchase','interview_session','pro_monthly_grant','ad_reward','google_play_purchase','google_play_refund'
));

-- Only the server supplies these fields, after fetching the receipt from Google.
create or replace function public.apply_google_play_purchase(
  p_user_id uuid, p_token text, p_product text, p_verified_at timestamptz,
  p_units integer, p_state text, p_start timestamptz, p_end timestamptz
) returns void language plpgsql security definer set search_path = public as $$
declare
  receipt public.google_play_receipts%rowtype;
  receipt_key text := 'play:' || encode(extensions.digest(p_token,'sha256'),'hex');
  unit_value integer := 0;
  change integer;
  recovered integer;
  balance integer;
  sub boolean := p_product = 'yudha_pro_monthly';
begin
  perform pg_advisory_xact_lock(hashtextextended(p_token, 0));
  select coins into strict balance from public.profiles where id = p_user_id for update;
  select * into receipt from public.google_play_receipts where purchase_token = p_token for update;
  if found then
    if receipt.user_id <> p_user_id or receipt.product_id <> p_product then raise exception 'Receipt mismatch'; end if;
    if receipt.verified_at >= p_verified_at then return; end if;
    unit_value := receipt.coins_per_unit;
  elsif not sub then
    select (pack->>'coins')::int into strict unit_value
      from jsonb_array_elements(public.active_economy_policy() #> '{yCoin,paidPackages}') pack
      where replace(pack->>'id','pack-','ycoin_') = p_product;
    if unit_value <= 0 then raise exception 'Invalid coin package'; end if;
  end if;

  if not sub then
    if p_units is null or p_units < 0 then raise exception 'Invalid purchase quantity'; end if;
    change := (p_units - coalesce(receipt.credited_units,0)) * unit_value;
    recovered := greatest(change, -balance);
    if recovered <> 0 then
      update public.profiles set coins = coins + recovered, updated_at = now() where id = p_user_id returning coins into balance;
      insert into public.coin_transactions(user_id,delta,reason,reference_id,idempotency_key,balance_after)
        values (p_user_id,recovered,case when recovered > 0 then 'google_play_purchase' else 'google_play_refund' end,
          receipt_key,receipt_key || ':' || p_units,balance);
    end if;
  elsif p_state = 'active' then
    if p_start is null or p_end is null or p_end <= p_start then raise exception 'Invalid subscription period'; end if;
    insert into public.pro_entitlement_periods(user_id,plan_id,source,status,starts_at,ends_at,idempotency_key,request_hash)
      values(p_user_id,'pro-monthly','payment','active',p_start,p_end,receipt_key,receipt_key)
      on conflict(user_id,idempotency_key) do update set ends_at = excluded.ends_at, status = 'active';
  else
    update public.pro_entitlement_periods set status = 'revoked'
      where user_id = p_user_id and idempotency_key = receipt_key;
  end if;
  insert into public.google_play_receipts(purchase_token,user_id,product_id,coins_per_unit,credited_units,unrecovered_coins,verified_at,next_check_at)
    values(p_token,p_user_id,p_product,unit_value,p_units,coalesce(recovered-change,0),p_verified_at,now() + interval '1 minute')
    on conflict(purchase_token) do update set credited_units = excluded.credited_units,
      unrecovered_coins = google_play_receipts.unrecovered_coins + excluded.unrecovered_coins,
      verified_at = excluded.verified_at, next_check_at = excluded.next_check_at;
end;
$$;

create or replace function public.claim_google_play_pro_skin(p_user_id uuid, p_skin text)
returns void language plpgsql security definer set search_path = public as $$
declare period public.pro_entitlement_periods%rowtype;
begin
  perform 1 from public.profiles where id = p_user_id for update;
  select * into strict period from public.pro_entitlement_periods
    where user_id = p_user_id and status = 'active' and source = 'payment'
      and starts_at <= now() and ends_at > now() order by ends_at desc limit 1 for update;
  if period.selected_skin_id = p_skin then return; end if;
  if period.selected_skin_id is not null or not ((public.active_economy_policy() #> '{pro,exclusiveSkinIds}') ? p_skin)
     or exists (select 1 from public.user_inventory where user_id = p_user_id and item_id = p_skin)
     then raise exception 'PRO_SKIN_NOT_ELIGIBLE'; end if;
  insert into public.user_inventory(user_id,item_id,source,source_ref) values(p_user_id,p_skin,'pro',period.id::text);
  update public.pro_entitlement_periods set selected_skin_id = p_skin where id = period.id;
end;
$$;

revoke all on function public.apply_google_play_purchase(uuid,text,text,timestamptz,integer,text,timestamptz,timestamptz),
  public.claim_google_play_pro_skin(uuid,text) from public,anon,authenticated;
grant execute on function public.apply_google_play_purchase(uuid,text,text,timestamptz,integer,text,timestamptz,timestamptz),
  public.claim_google_play_pro_skin(uuid,text) to service_role;

-- Provisional internal-test cap. The free Solo cap is 30 per WIB business day.
update public.economy_policy_versions set policy = jsonb_set(policy, '{yCoin,playProSoloDailyCap}', '60')
  where is_active and policy #> '{yCoin,playProSoloDailyCap}' is null;

create or replace function public.submit_solo_answer(
  p_user_id uuid,
  p_session_id uuid,
  p_idempotency_key text,
  p_session_question_id uuid,
  p_selected_option_index integer default null,
  p_client_active_response_time_ms integer default null,
  p_background_duration_ms integer default null,
  p_answered_at timestamptz default clock_timestamp()
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session public.solo_sessions%rowtype;
  v_sq public.solo_session_questions%rowtype;
  v_question public.questions%rowtype;
  v_revision public.question_revisions%rowtype;
  v_answer public.solo_answers%rowtype;
  v_attempt_id uuid;
  v_hash text;
  v_record public.api_idempotency_records%rowtype;
  v_timed_out boolean;
  v_is_correct boolean;
  v_hinted boolean;
  v_answered integer;
  v_correct integer;
  v_hp integer;
  v_trigger text;
  v_requested_reward integer := 0;
  v_reward integer := 0;
  v_earned_today integer := 0;
  v_daily_cap integer;
  v_balance integer;
  v_server_elapsed_ms integer;
  v_effective_ms integer;
  v_timing_invalidity text;
  v_response jsonb;
begin
  if p_idempotency_key is null or char_length(p_idempotency_key) not between 1 and 160 then
    raise exception using errcode = 'P0001', message = 'VALIDATION_FAILED: idempotencyKey';
  end if;
  if p_client_active_response_time_ms is not null and p_client_active_response_time_ms < 0 then
    raise exception using errcode = 'P0001', message = 'VALIDATION_FAILED: clientActiveResponseTimeMs';
  end if;
  if p_background_duration_ms is not null and p_background_duration_ms < 0 then
    raise exception using errcode = 'P0001', message = 'VALIDATION_FAILED: backgroundDurationMs';
  end if;
  v_hash := encode(extensions.digest(jsonb_build_object(
    'sessionId', p_session_id,
    'sessionQuestionId', p_session_question_id,
    'selectedOptionIndex', p_selected_option_index,
    'clientActiveResponseTimeMs', p_client_active_response_time_ms,
    'backgroundDurationMs', p_background_duration_ms
  )::text, 'sha256'), 'hex');
  perform pg_advisory_xact_lock(hashtextextended(
    p_user_id::text || ':solo.answer:' || p_idempotency_key, 0
  ));
  select * into v_record from public.api_idempotency_records
  where user_id = p_user_id and operation = 'solo.answer'
    and idempotency_key = p_idempotency_key;
  if found then
    if v_record.request_hash <> v_hash then
      raise exception using errcode = 'P0001', message = 'IDEMPOTENCY_KEY_REUSED';
    end if;
    -- Old cached responses may predate canonical ingestion. Repair only the
    -- evidence/link; retain the original gameplay result on idempotent replay.
    select * into strict v_answer from public.solo_answers
    where user_id = p_user_id and session_id = p_session_id
      and session_question_id = p_session_question_id;
    v_attempt_id := public.ingest_solo_answer_learning_evidence(v_answer.id);
    return v_record.response || jsonb_build_object(
      'attemptId', v_attempt_id,
      'answerResult', (v_record.response -> 'answerResult') || jsonb_build_object('attemptId', v_attempt_id)
    );
  end if;

  select * into v_session from public.solo_sessions
  where id = p_session_id and user_id = p_user_id for update;
  if not found then raise exception using errcode = 'P0001', message = 'NOT_FOUND: solo session'; end if;
  select * into v_sq from public.solo_session_questions
  where id = p_session_question_id and session_id = p_session_id for update;
  if not found then raise exception using errcode = 'P0001', message = 'NOT_FOUND: solo question'; end if;

  if v_sq.resolved_at is not null then
    select * into v_answer from public.solo_answers
    where session_question_id = v_sq.id;
    if not found then raise exception using errcode = 'P0001', message = 'CONFLICT: solo question resolution is incomplete'; end if;
    v_answer.canonical_attempt_id := public.ingest_solo_answer_learning_evidence(v_answer.id);
    v_response := public.solo_session_payload(p_user_id, p_session_id) || jsonb_build_object(
      'attemptId', v_answer.canonical_attempt_id,
      'answerResult', jsonb_build_object(
        'sessionQuestionId', v_sq.id,
        'attemptId', v_answer.canonical_attempt_id,
        'isCorrect', v_answer.is_correct,
        'timedOut', v_answer.timed_out,
        'correctOptionIndex', v_answer.correct_option_index_snapshot,
        'explanation', v_answer.explanation_snapshot
      )
    );
    insert into public.api_idempotency_records(
      user_id, operation, idempotency_key, request_hash, response
    ) values (p_user_id, 'solo.answer', p_idempotency_key, v_hash, v_response);
    return v_response;
  end if;

  if v_session.status <> 'active' then
    raise exception using errcode = 'P0001', message = 'CONFLICT: solo session finished';
  end if;
  if v_sq.opened_at is null or (v_session.effective_mechanic_mode <> 'focus' and v_sq.deadline_at is null) or v_sq.question_revision_id is null then
    raise exception using errcode = 'P0001', message = 'CONFLICT: solo question is not open';
  end if;
  select * into v_question from public.questions where id = v_sq.question_id;
  select * into v_revision from public.question_revisions where id = v_sq.question_revision_id;
  if not found then raise exception using errcode = 'P0001', message = 'NOT_FOUND: question revision'; end if;

  if v_session.effective_mechanic_mode = 'focus' or v_session.mechanic_mode = 'focus' then
    v_timed_out := false;
  else
    v_timed_out := (v_sq.deadline_at is not null and p_answered_at >= v_sq.deadline_at);
  end if;
  if not v_timed_out and (p_selected_option_index is null
      or p_selected_option_index < 0
      or p_selected_option_index >= jsonb_array_length(v_revision.options)) then
    raise exception using errcode = 'P0001', message = 'VALIDATION_FAILED: selectedOptionIndex';
  end if;
  v_is_correct := not v_timed_out
    and p_selected_option_index = v_revision.correct_option_index;
  v_hinted := v_sq.hint_requested_at is not null;
  v_server_elapsed_ms := greatest(0, floor(extract(epoch from (
    case when v_sq.deadline_at is not null then least(p_answered_at, v_sq.deadline_at) else p_answered_at end - v_sq.opened_at
  )) * 1000)::integer);

  if p_client_active_response_time_ms is null then
    v_timing_invalidity := 'client_active_time_missing';
    v_effective_ms := null;
  elsif p_client_active_response_time_ms > v_server_elapsed_ms + 2000 then
    v_timing_invalidity := 'client_active_time_exceeds_server_elapsed';
    v_effective_ms := null;
  elsif p_background_duration_ms is not null
      and p_client_active_response_time_ms + p_background_duration_ms > v_server_elapsed_ms + 2000 then
    v_timing_invalidity := 'client_timing_components_exceed_server_elapsed';
    v_effective_ms := null;
  else
    v_effective_ms := p_client_active_response_time_ms;
  end if;

  insert into public.solo_answers(
    session_id, session_question_id, user_id, question_id,
    selected_option_index, is_correct, timed_out, used_hint,
    response_time_ms, client_active_response_time_ms,
    background_duration_ms, effective_response_time_ms,
    correct_option_index_snapshot, explanation_snapshot, answered_at
  ) values (
    p_session_id, v_sq.id, p_user_id, v_question.id,
    case when v_timed_out then null else p_selected_option_index end,
    v_is_correct, v_timed_out, v_hinted, v_server_elapsed_ms,
    p_client_active_response_time_ms, p_background_duration_ms, v_effective_ms,
    v_revision.correct_option_index, v_revision.explanation, p_answered_at
  ) returning * into v_answer;
  update public.solo_session_questions
  set resolved_at = p_answered_at where id = v_sq.id;

  select count(*), count(*) filter (where is_correct)
  into v_answered, v_correct
  from public.solo_answers where session_id = p_session_id;
  v_hp := ceil(100.0 * (v_session.question_count - v_correct)
    / v_session.question_count)::integer;
  update public.solo_sessions
  set answered_count = v_answered,
      correct_count = v_correct,
      tower_hp = v_hp,
      updated_at = p_answered_at
  where id = p_session_id;

  if v_answered = v_session.question_count then
    v_trigger := case
      when v_correct = v_session.question_count then 'tower_destroyed'
      else 'questions_completed'
    end;
    v_requested_reward := case when v_trigger = 'tower_destroyed' then 10 else 3 end;
    select coalesce(sum(delta), 0) into v_earned_today
    from public.coin_transactions
    where user_id = p_user_id and reason = 'solo_reward'
      and public.wib_business_date(created_at) = public.wib_business_date(p_answered_at);
    -- The commercial cap applies only to verified paid periods; pilot benefits stay separate.
    v_daily_cap := 30;
    if exists (select 1 from public.pro_entitlement_periods where user_id = p_user_id
        and source = 'payment' and status = 'active' and starts_at <= p_answered_at and ends_at > p_answered_at) then
      v_daily_cap := greatest(30, (public.active_economy_policy() #>> '{yCoin,playProSoloDailyCap}')::integer);
    end if;
    v_reward := greatest(0, least(v_requested_reward, v_daily_cap - v_earned_today));
    if v_reward > 0 then
      update public.profiles
      set coins = coins + v_reward, updated_at = p_answered_at
      where id = p_user_id returning coins into v_balance;

      insert into public.coin_transactions(
        user_id, delta, reason, reference_id, idempotency_key, balance_after
      ) values (
        p_user_id, v_reward, 'solo_reward', p_session_id::text,
        'solo:' || p_session_id::text, v_balance
      ) on conflict (user_id, idempotency_key) do nothing;
    else
      select coins into v_balance from public.profiles where id = p_user_id;
    end if;
    update public.solo_sessions
    set status = 'completed',
        completion_reason = 'policy_completed',
        policy_stop_trigger = v_trigger,
        reward_coins = v_reward,
        finished_at = p_answered_at,
        updated_at = p_answered_at
    where id = p_session_id;
  end if;

  v_attempt_id := public.ingest_solo_answer_learning_evidence(v_answer.id);
  v_answer.canonical_attempt_id := v_attempt_id;
  v_response := public.solo_session_payload(p_user_id, p_session_id) || jsonb_build_object(
    'attemptId', v_answer.canonical_attempt_id,
    'answerResult', jsonb_build_object(
      'sessionQuestionId', v_sq.id,
      'attemptId', v_answer.canonical_attempt_id,
      'isCorrect', v_is_correct,
      'timedOut', v_timed_out,
      'correctOptionIndex', v_revision.correct_option_index,
      'explanation', v_revision.explanation
    )
  );
  insert into public.api_idempotency_records(
    user_id, operation, idempotency_key, request_hash, response
  ) values (p_user_id, 'solo.answer', p_idempotency_key, v_hash, v_response);
  return v_response;
end;
$$;

notify pgrst, 'reload schema';
commit;
