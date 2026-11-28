-- 027: paying a payee after the rest of its draw has been released.
--
-- A payee whose wallet was not ready is put on hold and the draw is released
-- without them. Once the wallet is ready the lender signs for that payee and
-- they are paid on their own. That payment has to be added to the draw's
-- settled amount and the loan's drawn amount, and carries its own fee line.

-- Paid, recorded and counted in one step. Only the run that holds the payment
-- (status 'releasing') can record it, and only once.
create or replace function public.record_late_release(p_payment_id uuid, p_txn_hash text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_draw uuid;
  v_amount numeric;
  v_project uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Only the server records a release';
  end if;
  update draw_payments
     set status = 'released', release_txn_hash = p_txn_hash, released_at = now(), updated_at = now()
   where id = p_payment_id and status = 'releasing'
  returning draw_request_id, amount into v_draw, v_amount;
  if v_draw is null then
    return false;                         -- not held by this run, or already recorded
  end if;
  update draw_requests
     set settlement_amount = coalesce(settlement_amount, 0) + v_amount
   where id = v_draw and status = 'funded'
  returning project_id into v_project;
  if v_project is null then
    raise exception 'A late payment can only be recorded on a draw that has been released';
  end if;
  update projects set amount_drawn = coalesce(amount_drawn, 0) + v_amount, updated_at = now()
   where id = v_project;
  return true;
end;
$$;
revoke all on function public.record_late_release(uuid, text) from public, anon, authenticated;
grant execute on function public.record_late_release(uuid, text) to service_role;

-- A draw has one fee line for its release, and one more for each payee paid
-- later. (Until now: exactly one line per draw.)
alter table public.fee_accruals
  add column if not exists payment_id uuid references public.draw_payments(id) on delete set null;
alter table public.fee_accruals drop constraint if exists fee_accruals_draw_request_id_key;
create unique index if not exists fee_accruals_draw_uniq
  on public.fee_accruals (draw_request_id) where payment_id is null;
create unique index if not exists fee_accruals_payment_uniq
  on public.fee_accruals (payment_id) where payment_id is not null;

-- Stripe invoicing (used only once Stripe is set up): the lender's customer
-- record there, and the page where an invoice can be paid online.
alter table public.lenders      add column if not exists stripe_customer_id text;
alter table public.fee_invoices add column if not exists stripe_hosted_url  text;
