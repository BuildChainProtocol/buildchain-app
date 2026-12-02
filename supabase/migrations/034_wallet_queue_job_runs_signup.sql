-- 034: BuildChain's ledger wallet takes turns; scheduled jobs leave a record;
-- a self-made account never starts as a lender.

-- ── 1. One transaction at a time from a ledger wallet ────────────────────────
-- Every transaction from a wallet carries the wallet's next number. Two server
-- runs that read the number in the same moment both use it, and the ledger
-- takes only one. A run now holds the wallet's turn while it reads the number,
-- signs and submits, and leaves the next number behind for the run after it.
create table if not exists public.wallet_turns (
  wallet        text primary key,
  holder        uuid,
  held_until    timestamptz,
  next_sequence bigint,           -- the number after the last one submitted
  sequence_at   timestamptz       -- when that was written; trusted only briefly
);
alter table public.wallet_turns enable row level security;
drop policy if exists "Two-step sign-in" on public.wallet_turns;
create policy "Two-step sign-in" on public.wallet_turns as restrictive for all to authenticated
  using ((select public.two_step_ok())) with check ((select public.two_step_ok()));
revoke all on public.wallet_turns from public, anon, authenticated;
grant all on public.wallet_turns to service_role;

-- Takes the turn if nobody holds it (or the holder's time ran out, which is
-- what happens when a run dies). Answers whether it was taken and, if the
-- number left behind is fresh, that number.
create or replace function public.take_wallet_turn(p_wallet text, p_holder uuid, p_seconds integer)
returns table (taken boolean, next_seq bigint)
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.wallet_turns%rowtype;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Only the server takes a wallet turn';
  end if;
  insert into public.wallet_turns (wallet) values (p_wallet) on conflict (wallet) do nothing;
  update public.wallet_turns w
     set holder = p_holder,
         held_until = now() + make_interval(secs => least(greatest(coalesce(p_seconds, 15), 1), 60))
   where w.wallet = p_wallet and (w.holder is null or w.held_until < now())
  returning w.* into r;
  if not found then
    return query select false, null::bigint;
    return;
  end if;
  return query select true,
    case when r.sequence_at is not null and r.sequence_at > now() - interval '30 seconds' then r.next_sequence end;
end;
$$;
revoke all on function public.take_wallet_turn(text, uuid, integer) from public, anon, authenticated;
grant execute on function public.take_wallet_turn(text, uuid, integer) to service_role;

-- Gives the turn back. p_next is the number after the one just submitted;
-- p_clear forgets the number left behind (it turned out wrong); with neither,
-- the number left behind is kept as it was.
create or replace function public.give_wallet_turn(p_wallet text, p_holder uuid, p_next bigint, p_clear boolean)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Only the server gives a wallet turn back';
  end if;
  update public.wallet_turns
     set holder = null, held_until = null,
         next_sequence = case when coalesce(p_clear, false) then null when p_next is not null then p_next else next_sequence end,
         sequence_at   = case when coalesce(p_clear, false) then null when p_next is not null then now() else sequence_at end
   where wallet = p_wallet and holder = p_holder;
  return found;
end;
$$;
revoke all on function public.give_wallet_turn(text, uuid, bigint, boolean) from public, anon, authenticated;
grant execute on function public.give_wallet_turn(text, uuid, bigint, boolean) to service_role;

-- ── 2. Scheduled jobs leave a record ─────────────────────────────────────────
-- Until now a job that never ran looked the same as a job with nothing to
-- report. Each job writes when it last ran; a call from the scheduler that
-- did not carry the right secret is written down too, and the owner is told.
create table if not exists public.job_runs (
  job              text primary key,          -- 'daily' | 'billing'
  ran_at           timestamptz,
  ok               boolean,
  summary          jsonb not null default '{}'::jsonb,
  refused_at       timestamptz,               -- the scheduler called without the right secret
  refused_alert_at timestamptz
);
alter table public.job_runs enable row level security;
drop policy if exists "Admins read job runs" on public.job_runs;
create policy "Admins read job runs" on public.job_runs
  for select using (exists (select 1 from public.profiles where id = auth.uid() and role = 'admin'));
drop policy if exists "Two-step sign-in" on public.job_runs;
create policy "Two-step sign-in" on public.job_runs as restrictive for all to authenticated
  using ((select public.two_step_ok())) with check ((select public.two_step_ok()));
revoke all on public.job_runs from public, anon, authenticated;
grant select on public.job_runs to authenticated;
grant all on public.job_runs to service_role;

-- ── 3. A self-made account never starts as a lender ──────────────────────────
-- The role in sign-up data is whatever the caller typed. It is now used only
-- for an account an admin invited; any other new account starts as a builder
-- with no record linked, and sees nothing until an admin links it. (The
-- invitation route sets the invited person's role itself, with the server's
-- key, so nothing an admin does changes.)
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text;
begin
  v_role := 'borrower';
  if new.invited_at is not null and new.raw_user_meta_data->>'role' in ('borrower', 'lender') then
    v_role := new.raw_user_meta_data->>'role';
  end if;

  insert into public.profiles (id, email, role, full_name, company_name)
  values (
    new.id,
    new.email,
    v_role,
    coalesce(new.raw_user_meta_data->>'full_name', ''),
    coalesce(new.raw_user_meta_data->>'company_name', '')
  )
  on conflict (id) do nothing;

  if new.invited_at is not null then
    if v_role = 'lender' then
      update public.lenders set profile_id = new.id
      where email = new.email and profile_id is null;
    end if;
    if v_role = 'borrower' then
      update public.borrowers set profile_id = new.id
      where email = new.email and profile_id is null;
    end if;
  end if;

  return new;
end;
$$;
revoke all on function public.handle_new_user() from public, anon, authenticated;
