-- 027: paying a payee after the rest of its draw has been released.
--
-- A payee whose wallet was not ready is put on hold and the draw is released
-- without them. Once the wallet is ready the lender signs for that payee and
-- they are paid on their own. That payment has to be added to the draw's
-- settled amount and the loan's drawn amount, and carries its own fee line.

-- A payee paid after their draw was released is marked, and marked again once
-- their fee line and notices have gone out, so a run that is cut short can be
-- finished later.
alter table public.draw_payments
  add column if not exists late boolean not null default false,
  add column if not exists late_announced_at timestamptz;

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
     set status = 'released', late = true, release_txn_hash = p_txn_hash, released_at = now(), updated_at = now()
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
  add column if not exists payment_id uuid references public.draw_payments(id) on delete cascade;
alter table public.fee_accruals drop constraint if exists fee_accruals_draw_request_id_key;
create unique index if not exists fee_accruals_draw_uniq
  on public.fee_accruals (draw_request_id) where payment_id is null;
create unique index if not exists fee_accruals_payment_uniq
  on public.fee_accruals (payment_id) where payment_id is not null;

-- Stripe invoicing (used only once Stripe is set up): the lender's customer
-- record there, and the page where an invoice can be paid online.
alter table public.lenders      add column if not exists stripe_customer_id text;
alter table public.fee_invoices add column if not exists stripe_hosted_url  text;

-- ── Closing a draw looks at its payees at the moment of closing ─────────────
-- For a dollar-token draw the amount is no longer taken on trust from the
-- caller. The draw closes only if no payee is signed for and unpaid, and it
-- closes for exactly what has been paid. A run that read the list a moment
-- earlier can therefore never close a draw past a payee still being paid.
create or replace function public.mark_draw_funded(p_draw_id uuid, p_amount numeric, p_changes jsonb default '{}'::jsonb)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_project uuid;
  v_method  text;
  v_amount  numeric := p_amount;
  v_token   boolean;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Only the server records a funded draw';
  end if;
  select settlement_method into v_method from draw_requests
   where id = p_draw_id and status = 'approved' for update;
  if not found then
    return false;                       -- not approved any more: someone else funded it, or it changed
  end if;
  v_token := v_method in ('token_escrow', 'two_signature');
  if v_token then
    if exists (select 1 from draw_payments where draw_request_id = p_draw_id
                and status in ('pending', 'awaiting_signature', 'locked', 'releasing', 'failed')) then
      raise exception 'payments_in_flight';
    end if;
    select coalesce(sum(amount), 0) into v_amount from draw_payments
     where draw_request_id = p_draw_id and status = 'released';
    if v_amount <= 0 then
      raise exception 'nothing_released';
    end if;
  end if;
  if v_amount is null or v_amount <= 0 then
    raise exception 'The funded amount must be positive';
  end if;
  update draw_requests set
    status               = 'funded',
    funded_at            = coalesce((p_changes->>'funded_at')::timestamptz, now()),
    reviewed_at          = coalesce((p_changes->>'reviewed_at')::timestamptz, reviewed_at),
    verification_receipt = coalesce(p_changes->'verification_receipt', verification_receipt),
    escrow_finish_hash   = coalesce(p_changes->>'escrow_finish_hash', escrow_finish_hash),
    settlement_state     = coalesce(p_changes->>'settlement_state', settlement_state),
    settlement_amount    = case when v_token then v_amount
                                else coalesce((p_changes->>'settlement_amount')::numeric, settlement_amount) end
  where id = p_draw_id
  returning project_id into v_project;
  update projects set amount_drawn = coalesce(amount_drawn, 0) + v_amount, updated_at = now()
  where id = v_project;
  return true;
end;
$$;
revoke all on function public.mark_draw_funded(uuid, numeric, jsonb) from public, anon, authenticated;
grant execute on function public.mark_draw_funded(uuid, numeric, jsonb) to service_role;

-- A payee recorded as paid after the draw was closed, by a run that had
-- started before it closed: count them now. Brings the draw's settled amount
-- and the loan's drawn amount up to what has actually been paid, marks those
-- payees late, and returns the amount added (0 when nothing was missing).
create or replace function public.reconcile_late_releases(p_draw_id uuid)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_project uuid;
  v_settled numeric;
  v_funded  timestamptz;
  v_sum     numeric;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Only the server reconciles a draw';
  end if;
  select project_id, coalesce(settlement_amount, 0), funded_at into v_project, v_settled, v_funded
    from draw_requests
   where id = p_draw_id and status = 'funded' and settlement_method in ('token_escrow', 'two_signature')
     for update;
  if not found then
    return 0;
  end if;
  update draw_payments set late = true
   where draw_request_id = p_draw_id and status = 'released' and not late and released_at > v_funded;
  select coalesce(sum(amount), 0) into v_sum from draw_payments
   where draw_request_id = p_draw_id and status = 'released';
  if v_sum > v_settled then
    update draw_requests set settlement_amount = v_sum where id = p_draw_id;
    update projects set amount_drawn = coalesce(amount_drawn, 0) + (v_sum - v_settled), updated_at = now()
     where id = v_project;
    return v_sum - v_settled;
  end if;
  return 0;
end;
$$;
revoke all on function public.reconcile_late_releases(uuid) from public, anon, authenticated;
grant execute on function public.reconcile_late_releases(uuid) to service_role;
