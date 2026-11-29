-- 033: two-step sign-in, enforced by the database; helper functions closed to
-- callers who are not signed in.
--
-- An admin or a lender must have proved a second step (a code from an
-- authenticator app) in the session they are using. So must anyone else who
-- has chosen to set one up. A session that has only given a password reads
-- nothing and writes nothing, whichever way it reaches the database: the
-- site's pages, its API, or the database's own REST address.

create or replace function public.two_step_ok()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select case
    when auth.uid() is null then true                                 -- not signed in: the other policies decide
    when coalesce(auth.jwt() ->> 'aal', '') = 'aal2' then true        -- the second step was given in this session
    when exists (select 1 from public.profiles where id = auth.uid() and role in ('admin', 'lender')) then false
    when exists (select 1 from auth.mfa_factors where user_id = auth.uid() and status = 'verified') then false
    else true
  end
$$;
revoke all on function public.two_step_ok() from public, anon;
grant execute on function public.two_step_ok() to authenticated, service_role;

-- Every table a signed-in user can reach carries the rule. It narrows the
-- existing policies; it never grants anything. A NEW table must be given the
-- same policy in the migration that creates it.
do $$
declare
  t record;
begin
  for t in
    select c.relname
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and c.relname <> 'profiles'
  loop
    execute format('drop policy if exists "Two-step sign-in" on public.%I', t.relname);
    execute format(
      'create policy "Two-step sign-in" on public.%I as restrictive for all to authenticated '
      || 'using ((select public.two_step_ok())) with check ((select public.two_step_ok()))', t.relname);
  end loop;
end $$;

-- profiles stays readable, because the site reads the signed-in person's role
-- from it to decide that the second step is needed. It cannot be changed
-- without the second step.
drop policy if exists "Two-step sign-in (insert)" on public.profiles;
create policy "Two-step sign-in (insert)" on public.profiles as restrictive for insert to authenticated
  with check ((select public.two_step_ok()));
drop policy if exists "Two-step sign-in (update)" on public.profiles;
create policy "Two-step sign-in (update)" on public.profiles as restrictive for update to authenticated
  using ((select public.two_step_ok())) with check ((select public.two_step_ok()));
drop policy if exists "Two-step sign-in (delete)" on public.profiles;
create policy "Two-step sign-in (delete)" on public.profiles as restrictive for delete to authenticated
  using ((select public.two_step_ok()));

-- Stored files (documents, lien waivers, photos).
drop policy if exists "Two-step sign-in" on storage.objects;
create policy "Two-step sign-in" on storage.objects as restrictive for all to authenticated
  using ((select public.two_step_ok())) with check ((select public.two_step_ok()));

-- These five answer "may the caller see this?" for the access policies. Only
-- a signed-in caller has any use for them.
revoke execute on function public.can_see_borrower(uuid) from public, anon;
revoke execute on function public.can_see_lender(uuid) from public, anon;
revoke execute on function public.is_project_party(uuid) from public, anon;
revoke execute on function public.is_project_party_path(text) from public, anon;
revoke execute on function public.shares_project_with(uuid) from public, anon;
grant execute on function public.can_see_borrower(uuid) to authenticated, service_role;
grant execute on function public.can_see_lender(uuid) to authenticated, service_role;
grant execute on function public.is_project_party(uuid) to authenticated, service_role;
grant execute on function public.is_project_party_path(text) to authenticated, service_role;
grant execute on function public.shares_project_with(uuid) to authenticated, service_role;

-- Ends every session of one account. Used when an admin resets a person's
-- two-step sign-in, so a session opened before the reset does not carry on.
create or replace function public.end_sessions(p_user uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Only the server ends sessions';
  end if;
  delete from auth.sessions where user_id = p_user;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
revoke all on function public.end_sessions(uuid) from public, anon, authenticated;
grant execute on function public.end_sessions(uuid) to service_role;
