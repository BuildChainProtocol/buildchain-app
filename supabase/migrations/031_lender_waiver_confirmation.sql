-- 031: the lender's own confirmation of the lien waivers, on its own column.
--
-- draw_requests.lien_waiver is set by two different people: the contractor's
-- side (Building Block sets it when it submits a draw) and the lender, when
-- they confirm. Only the lender's confirmation is a release condition, and
-- the server could not tell the two apart. So when recording the lender's
-- confirmation on the ledger failed, nothing but the lender pressing
-- "Confirm again" could retry it, and "Check again" said, wrongly, that the
-- lender had not confirmed.
--
-- This column is written only when the lender confirms. "Check again" and
-- the daily check now retry a confirmation whose ledger record is missing.
alter table public.draw_requests add column if not exists lien_waiver_confirmed_at timestamptz;

-- Draws whose confirmation is already on the ledger were confirmed by the lender.
update public.draw_requests
   set lien_waiver_confirmed_at = coalesce(lien_waiver_nft_minted_at, reviewed_at, now())
 where lien_waiver_nft_id is not null and lien_waiver_confirmed_at is null;
