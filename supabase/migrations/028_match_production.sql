-- 028: a database built from these migrations now matches the live one.
--
-- Found 2026-11-28 by building a database from nothing and comparing it with
-- production. In the project's early months several fixes were made directly
-- in the live database's SQL editor and never written down as migrations:
--   * the access rules (row-level security policies) were replaced,
--   * table permissions were tightened,
--   * four escrow columns were added to draw_requests,
--   * the inspections table kept its first shape (migration 011 never ran).
-- So a rebuild from this folder gave a different database: some rules broken
-- (a lender could not read their own profile), some looser than production.
--
-- This migration closes that gap. On the live database it changes nothing:
-- every step is "if not already so", and the access rules are replaced only
-- where the old, superseded rules are still present.

-- ── 1. draw_requests: the pilot escrow's record ──────────────────────────────
alter table public.draw_requests
  add column if not exists escrow_sequence     integer,
  add column if not exists escrow_txn_hash     text,
  add column if not exists escrow_finish_hash  text,
  add column if not exists escrow_finish_after timestamptz;

-- ── 2. inspections: production's shape ───────────────────────────────────────
alter table public.inspections
  add column if not exists inspector_company         text,
  add column if not exists inspection_date           date,
  add column if not exists outcome                   text not null default 'pending',
  add column if not exists percent_complete_verified numeric,
  add column if not exists report_path               text,
  add column if not exists photos_path               text,
  add column if not exists on_chain_tx_hash          text,
  add column if not exists source                    text default 'manual',
  add column if not exists updated_at                timestamptz default now();
alter table public.inspections alter column inspector_email drop not null;

do $$
begin
  if not exists (select 1 from public.inspections where project_id is null) then
    alter table public.inspections alter column project_id set not null;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.inspections'::regclass and conname = 'inspections_outcome_check') then
    alter table public.inspections add constraint inspections_outcome_check
      check (outcome = any (array['pending', 'pass', 'pass_with_observations', 'fail']));
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.inspections'::regclass and conname = 'inspections_source_check') then
    alter table public.inspections add constraint inspections_source_check
      check (source = any (array['manual', 'building_block']));
  end if;
  -- In production, deleting a draw does not silently delete its inspections.
  if exists (select 1 from pg_constraint where conrelid = 'public.inspections'::regclass
              and conname = 'inspections_draw_request_id_fkey' and confdeltype = 'c') then
    alter table public.inspections drop constraint inspections_draw_request_id_fkey;
    alter table public.inspections add constraint inspections_draw_request_id_fkey
      foreign key (draw_request_id) references public.draw_requests(id);
  end if;
end $$;

-- ── 3. Table permissions: signed-in users read, add and change; never delete ─
-- (Row-level security then decides which rows. Nobody who is not signed in
-- has any table permission. The newer tables set their own, stricter ones.)
do $$
declare t text;
begin
  foreach t in array array['activity_log', 'borrowers', 'budget_line_items', 'documents', 'draw_line_items',
                           'draw_requests', 'inspections', 'lenders', 'lien_waivers', 'notifications',
                           'profiles', 'projects'] loop
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update on public.%I to authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;

-- ── 4. Access rules ──────────────────────────────────────────────────────────
-- Only where the first, superseded rules are still present (never true on the
-- live database): drop every rule on the public tables and create exactly
-- production's set.
do $$
declare
  r record;
  admin    constant text := $q$exists (select 1 from public.profiles where profiles.id = auth.uid() and profiles.role = 'admin')$q$;
  lender   constant text := $q$exists (select 1 from public.projects p join public.lenders l on l.id = p.lender_id where p.id = %s and l.profile_id = auth.uid())$q$;
  borrower constant text := $q$exists (select 1 from public.projects p join public.borrowers b on b.id = p.borrower_id where p.id = %s and b.profile_id = auth.uid())$q$;
  dl_lender   constant text := $q$exists (select 1 from public.draw_requests dr join public.projects p on p.id = dr.project_id join public.lenders l on l.id = p.lender_id where dr.id = draw_line_items.draw_request_id and l.profile_id = auth.uid())$q$;
  dl_borrower constant text := $q$exists (select 1 from public.draw_requests dr join public.projects p on p.id = dr.project_id join public.borrowers b on b.id = p.borrower_id where dr.id = draw_line_items.draw_request_id and b.profile_id = auth.uid())$q$;
  t text;
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'profiles' and policyname = 'Users can view own profile') then
    return;
  end if;

  for r in select policyname, tablename from pg_policies where schemaname = 'public' loop
    execute format('drop policy %I on public.%I', r.policyname, r.tablename);
  end loop;

  -- A person reads and edits their own profile, and nobody else's.
  create policy own_profile_select on public.profiles for select using (auth.uid() = id);
  create policy own_profile_insert on public.profiles for insert with check (auth.uid() = id);
  create policy own_profile_update on public.profiles for update using (auth.uid() = id);

  -- Admins manage; a party sees only what is theirs.
  foreach t in array array['borrowers', 'lenders', 'projects', 'inspections', 'fee_accruals', 'fee_invoices', 'settlement_requests'] loop
    execute format('create policy %I on public.%I for all using (%s)',
      case t when 'borrowers' then 'Admins can manage borrowers' when 'lenders' then 'Admins can manage lenders'
             when 'projects' then 'Admins can manage projects' when 'inspections' then 'Admins can manage inspections'
             when 'fee_accruals' then 'Admins manage fee accruals' when 'fee_invoices' then 'Admins manage fee invoices'
             else 'Admins manage settlement requests' end, t, admin);
  end loop;
  create policy "Borrowers visible to their parties" on public.borrowers for select using (public.can_see_borrower(id));
  create policy "Lenders visible to their parties"   on public.lenders   for select using (public.can_see_lender(id));
  execute format($p$create policy "Role-based project access" on public.projects for select using (%s
    or exists (select 1 from public.lenders l where l.id = projects.lender_id and l.profile_id = auth.uid())
    or exists (select 1 from public.borrowers b where b.id = projects.borrower_id and b.profile_id = auth.uid()))$p$, admin);

  -- Draws.
  execute format('create policy "Role-based draw access" on public.draw_requests for select using (%s or %s or %s)',
    admin, format(lender, 'draw_requests.project_id'), format(borrower, 'draw_requests.project_id'));
  execute format('create policy "Admins and lenders can update draws" on public.draw_requests for update using (%s or %s)',
    admin, format(lender, 'draw_requests.project_id'));
  execute format('create policy "Borrowers can create draws for their projects" on public.draw_requests for insert with check (%s)',
    format(borrower, 'draw_requests.project_id'));
  create policy "Borrowers can update draft draws" on public.draw_requests for update
    using (status = 'draft' and submitted_by = auth.uid());
  create policy "Project parties read draw payments" on public.draw_payments for select using (public.is_project_party(project_id));

  execute format('create policy "Role-based draw line item access" on public.draw_line_items for select using (%s or %s or %s)', admin, dl_lender, dl_borrower);
  execute format('create policy "Borrowers and admins can manage draw line items" on public.draw_line_items for all using (%s or %s)', admin, dl_borrower);

  -- Schedule of values, lien waivers, documents, activity: admin, the project's lender, the project's borrower.
  execute format('create policy "Role-based SOV access" on public.budget_line_items for select using (%s or %s or %s)',
    admin, format(lender, 'budget_line_items.project_id'), format(borrower, 'budget_line_items.project_id'));
  execute format('create policy "Admins and borrowers can manage SOV" on public.budget_line_items for all using (%s or %s)',
    admin, format(borrower, 'budget_line_items.project_id'));
  execute format('create policy "Role-based lien waiver access" on public.lien_waivers for select using (%s or %s or %s)',
    admin, format(lender, 'lien_waivers.project_id'), format(borrower, 'lien_waivers.project_id'));
  execute format('create policy "Admins and borrowers can manage lien waivers" on public.lien_waivers for all using (%s or %s)',
    admin, format(borrower, 'lien_waivers.project_id'));
  execute format('create policy "Role-based document access" on public.documents for select using (%s or %s or %s)',
    admin, format(lender, 'documents.project_id'), format(borrower, 'documents.project_id'));
  create policy "Project parties can add documents" on public.documents for insert with check (public.is_project_party(project_id));
  execute format('create policy "Uploaders and admins can update documents" on public.documents for update using (uploaded_by = auth.uid() or %s)', admin);
  execute format('create policy "Role-based activity access" on public.activity_log for select using (%s or %s or %s)',
    admin, format(lender, 'activity_log.project_id'), format(borrower, 'activity_log.project_id'));
  execute format($p$create policy "Log your own activity on your projects" on public.activity_log for insert with check (
    auth.uid() is not null and (user_id is null or user_id = auth.uid())
    and ((project_id is not null and public.is_project_party(project_id)) or %s))$p$, admin);

  -- Notifications.
  create policy "Users can view own notifications" on public.notifications for select using (user_id = auth.uid());
  create policy "Users can mark own notifications read" on public.notifications for update using (user_id = auth.uid());
  create policy "Notify yourself or someone on a shared project" on public.notifications for insert with check (public.shares_project_with(user_id));

  -- Fees and funding requests: a lender reads their own.
  create policy "Lenders read their own fee accruals" on public.fee_accruals for select
    using (exists (select 1 from public.lenders l where l.id = fee_accruals.lender_id and l.profile_id = auth.uid()));
  create policy "Lenders read their own issued invoices" on public.fee_invoices for select
    using (status <> 'draft' and exists (select 1 from public.lenders l where l.id = fee_invoices.lender_id and l.profile_id = auth.uid()));
  execute format($p$create policy "Lenders read their projects' settlement requests" on public.settlement_requests for select using (%s)$p$,
    format(lender, 'settlement_requests.project_id'));
end $$;
