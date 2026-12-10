-- A provider needs a connected bank account before accepting a paid job
-- (client decision, 10 Dec). With a bank connected the provider is paid
-- through Stripe the moment the customer confirms, so nothing depends on the
-- Servios Stripe balance and nobody waits for a manual bank transfer.
--
-- The page already stops this; the trigger makes it hold for every client.
-- Bookings accepted before this ran are not affected: it only checks the
-- moment a pending request becomes accepted.
--
-- This re-declares guard_booking_lifecycle() from 20261103_payment_gates.sql
-- with one added block ("Accepting a paid job").

create or replace function public.guard_booking_lifecycle()
returns trigger
language plpgsql
as $$
declare
  v_paid boolean;
  v_bank text;
begin
  if coalesce(auth.role(), '') = 'service_role' or auth.uid() is null then
    return new;
  end if;

  -- Server-owned columns
  if new.payment_status is distinct from old.payment_status
     or new.total_amount is distinct from old.total_amount
     or new.base_amount is distinct from old.base_amount
     or new.platform_fee is distinct from old.platform_fee
     or new.commission_rate is distinct from old.commission_rate then
    raise exception 'Payment details can only be changed by Servios';
  end if;

  v_paid := coalesce(new.total_amount, 0) <= 0
            or coalesce(new.payment_status, 'unpaid') in ('authorized', 'paid', 'partially_refunded');

  -- Accepting a paid job needs a connected bank account
  if new.status = 'accepted' and old.status = 'pending' and coalesce(new.total_amount, 0) > 0 then
    select stripe_account_status into v_bank from public.provider_profiles where id = new.provider_id;
    if coalesce(v_bank, 'not_connected') <> 'active' then
      raise exception 'Connect your bank account before accepting paid jobs';
    end if;
  end if;

  -- Starting / completing work needs the customer's card authorised
  if new.status in ('in_progress', 'completed')
     and old.status not in ('in_progress', 'completed')
     and not v_paid then
    raise exception 'The customer needs to authorise payment before work can start';
  end if;

  -- Customer confirmation: provider must have completed, payment must exist
  if new.customer_confirmed_at is not null and old.customer_confirmed_at is null then
    if old.status <> 'completed' then
      raise exception 'The provider has to mark the job complete before it can be confirmed';
    end if;
    if not v_paid then
      raise exception 'Payment must be authorised before the job can be confirmed';
    end if;
    new.status := 'completed';
  end if;

  return new;
end
$$;
