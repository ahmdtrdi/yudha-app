-- Disable the 1,000-coin / 1,000-energy beta welcome reward campaign and
-- stop firing the profile-insert trigger for new accounts.
--
-- Preserves starts_at, existing beta_welcome_rewards grant history, user
-- balances, and outstanding popup acknowledgments (per beta rollout runbook).
begin;

update public.beta_welcome_campaigns
set enabled = false
where id = 'beta-welcome-v1';

drop trigger if exists profile_beta_welcome on public.profiles;

commit;
