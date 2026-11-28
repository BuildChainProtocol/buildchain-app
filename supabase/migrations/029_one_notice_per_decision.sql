-- 029: one notice to the builder when a draw is released or declined, not two.
--
-- Found 2026-11-28 by the end-to-end test rig. A trigger from the first
-- schema wrote a notification whenever a draw became funded or declined. The
-- site has long written its own, and that one is the accurate one: it gives
-- the amount actually paid (not the draw's full amount, which is wrong when a
-- payee is on hold) and says so when the release was on the test network and
-- no funds moved. The builder received both.
--
-- The site's notice stays; the trigger goes.
drop trigger if exists on_draw_decision on public.draw_requests;
drop function if exists public.notify_on_draw_decision();
