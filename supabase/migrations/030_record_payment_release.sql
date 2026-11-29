-- 030: recording a payee as paid knows whether their draw has already closed.
--
-- A release run pays a payee and then writes that down. If the draw was
-- closed by another run in between, the payee has to be added to the draw's
-- settled amount and the loan's drawn amount, and marked as paid late. That
-- was two steps (write "released", then reconcile), and it compared two
-- clocks to decide who was late. A run cut off between the steps left a
-- payee paid and uncounted.
--
-- This does it in one step, under the draw's lock, by the database's own
-- clock: paid, and if the draw is already closed, counted and marked late.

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
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Only the server records a release';
  end if;
  select draw_request_id into v_draw from draw_payments where id = p_payment_id;
  if v_draw is null then
    return false;
  end if;
  -- The draw first, so this and the step that closes the draw never interleave.
  select status, project_id into v_status, v_project from draw_requests where id = v_draw for update;
  update draw_payments
     set status = 'released', late = (v_status = 'funded'),
         release_txn_hash = p_txn_hash, released_at = now(), updated_at = now()
   where id = p_payment_id and status = 'releasing'
  returning amount into v_amount;
  if v_amount is null then
    return false;                         -- not held by this run, or already recorded
  end if;
  if v_status = 'funded' then
    update draw_requests set settlement_amount = coalesce(settlement_amount, 0) + v_amount where id = v_draw;
    update projects set amount_drawn = coalesce(amount_drawn, 0) + v_amount, updated_at = now() where id = v_project;
  end if;
  return true;
end;
$$;
revoke all on function public.record_payment_release(uuid, text) from public, anon, authenticated;
grant execute on function public.record_payment_release(uuid, text) to service_role;
