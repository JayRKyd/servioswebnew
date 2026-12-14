-- Servios sends providers' bank payouts itself (client decision, 14 Dec).
--
-- Stripe's own "14 day rolling" schedule on a provider's account does not
-- delay money that Servios transfers in, so the 7 / 14-day clearing period
-- was not being applied. Provider accounts move to manual payouts and a
-- daily check sends each payment to the bank once its clearing date has
-- passed. These columns record that; payout_runs records every check so an
-- admin can see that it ran and what it did.

alter table public.payments
  add column if not exists payout_due_on date,          -- the day this payment may go to the bank
  add column if not exists bank_payout_id text,         -- Stripe payout (po_…) on the provider's account
  add column if not exists bank_paid_at timestamptz,    -- when Servios sent it to the bank
  add column if not exists bank_paid_amount integer,    -- pence sent
  add column if not exists bank_payout_status text,     -- sent | paid | failed | waiting_funds | paid_before_switch
  add column if not exists bank_payout_error text;

create index if not exists payments_bank_payout_id_idx on public.payments (bank_payout_id) where bank_payout_id is not null;

create table if not exists public.payout_runs (
  id uuid primary key default gen_random_uuid(),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  trigger text not null default 'cron',                 -- cron | manual
  triggered_by uuid,
  ok boolean,
  sent_count integer not null default 0,
  sent_amount integer not null default 0,
  waiting_count integer not null default 0,
  failed_count integer not null default 0,
  summary jsonb,
  error text
);

alter table public.payout_runs enable row level security;

do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'payout_runs' and policyname = 'admin_read_all') then
    create policy admin_read_all on public.payout_runs for select using (public.is_admin());
  end if;
end
$$;

-- A provider needs a connected bank before sending a quote, the same rule as
-- accepting a booking request (client decision, 14 Dec: card/bank only).
-- quote_responses.provider_id is the provider's user id.
create or replace function public.guard_quote_response_bank()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_bank text;
begin
  if coalesce(auth.role(), '') = 'service_role' or auth.uid() is null then
    return new;
  end if;
  select stripe_account_status into v_bank from public.provider_profiles where user_id = new.provider_id;
  if coalesce(v_bank, 'not_connected') <> 'active' then
    raise exception 'Connect your bank account before sending quotes';
  end if;
  return new;
end
$$;

create or replace trigger quote_responses_guard_bank
  before insert on public.quote_responses
  for each row execute function public.guard_quote_response_bank();
