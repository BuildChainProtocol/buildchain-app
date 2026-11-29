-- 032: billing that runs itself.
--
-- The daily billing job builds and sends each month's fee invoices, reminds
-- lenders about unpaid ones and emails the owner a monthly summary. It needs
-- to remember two things: which reminders an invoice has had, and which
-- months it has already summarized.

alter table public.fee_invoices
  add column if not exists reminders_sent   integer not null default 0,
  add column if not exists last_reminder_at timestamptz;

-- One row per month whose invoicing is finished and summarized to the owner.
create table if not exists public.billing_runs (
  month       date primary key,                 -- first day of the month invoiced
  finished_at timestamptz not null default now(),
  summary     jsonb not null default '{}'::jsonb
);

alter table public.billing_runs enable row level security;
drop policy if exists "Admins read billing runs" on public.billing_runs;
create policy "Admins read billing runs" on public.billing_runs
  for select using (exists (select 1 from public.profiles where id = auth.uid() and role = 'admin'));
revoke all on public.billing_runs from anon, authenticated;
grant select on public.billing_runs to authenticated;
grant all on public.billing_runs to service_role;


-- ── The fee is taken on the ledger, with the draw ────────────────────────────
-- When a lender funds a dollar-token draw they also sign one payment of the
-- protocol fee to BuildChain's wallet. It is a row in draw_payments like a
-- payee's, signed, held and released the same way, but it is not a payee: it
-- is never counted in what the draw paid out or in the loan's drawn amount.
alter table public.draw_payments
  add column if not exists kind text not null default 'payee' check (kind in ('payee', 'protocol_fee'));

-- "The first draw is free" is given to one draw per lender, decided when that
-- draw is signed (so the lender is not asked to sign a fee for it).
alter table public.lenders
  add column if not exists first_free_draw_id uuid references public.draw_requests(id) on delete set null;

-- What was taken on the ledger for a fee line. A line with this set is paid
-- and is never put on an invoice.
alter table public.fee_accruals
  add column if not exists collected_amount   numeric,
  add column if not exists collected_at       timestamptz,
  add column if not exists collected_txn_hash text;

create or replace function public.record_payment_release(p_payment_id uuid, p_txn_hash text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_draw    uuid;
  v_amount  numeric;
  v_status  text;
  v_project uuid;
  v_kind    text;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Only the server records a release';
  end if;
  select draw_request_id, kind into v_draw, v_kind from draw_payments where id = p_payment_id;
  if v_draw is null then
    return false;
  end if;
  -- The draw first, so this and the step that closes the draw never interleave.
  select status, project_id into v_status, v_project from draw_requests where id = v_draw for update;
  update draw_payments
     set status = 'released', late = (v_status = 'funded' and v_kind = 'payee'),
         release_txn_hash = p_txn_hash, released_at = now(), updated_at = now()
   where id = p_payment_id and status = 'releasing'
  returning amount into v_amount;
  if v_amount is null then
    return false;                         -- not held by this run, or already recorded
  end if;
  if v_status = 'funded' and v_kind = 'payee' then
    update draw_requests set settlement_amount = coalesce(settlement_amount, 0) + v_amount where id = v_draw;
    update projects set amount_drawn = coalesce(amount_drawn, 0) + v_amount, updated_at = now() where id = v_project;
  end if;
  return true;
end;
$$;
revoke all on function public.record_payment_release(uuid, text) from public, anon, authenticated;
grant execute on function public.record_payment_release(uuid, text) to service_role;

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
  v_kind text;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Only the server records a release';
  end if;
  select kind into v_kind from draw_payments where id = p_payment_id;
  update draw_payments
     set status = 'released', late = (v_kind = 'payee'), release_txn_hash = p_txn_hash, released_at = now(), updated_at = now()
   where id = p_payment_id and status = 'releasing'
  returning draw_request_id, amount into v_draw, v_amount;
  if v_draw is null then
    return false;                         -- not held by this run, or already recorded
  end if;
  if v_kind <> 'payee' then
    return true;                          -- the fee: recorded, and not part of what the draw paid out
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
    -- Anything signed for and unpaid, the fee included, keeps the draw open.
    if exists (select 1 from draw_payments where draw_request_id = p_draw_id
                and status in ('pending', 'awaiting_signature', 'locked', 'releasing', 'failed')) then
      raise exception 'payments_in_flight';
    end if;
    -- What the draw paid out: its payees. The fee is not part of it.
    select coalesce(sum(amount), 0) into v_amount from draw_payments
     where draw_request_id = p_draw_id and status = 'released' and kind = 'payee';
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
   where draw_request_id = p_draw_id and status = 'released' and not late and released_at > v_funded and kind = 'payee';
  select coalesce(sum(amount), 0) into v_sum from draw_payments
   where draw_request_id = p_draw_id and status = 'released' and kind = 'payee';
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
