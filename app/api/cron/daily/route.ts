import { createClient } from '@supabase/supabase-js'
import { NextRequest, NextResponse } from 'next/server'
import { timingSafeEqual } from 'crypto'
import { alertOwner } from '@/lib/alerts'
import { noteRefusedScheduler, recordJobRun } from '@/lib/job-runs'

// The daily job (see "crons" in vercel.json).
//
// 1. Keep-alive: one small database read. Supabase's free plan pauses a
//    project after about a week with no activity.
// 2. Reconcile: look for draws that are not where they should be, fix what
//    can safely be fixed, and tell the owner about the rest.
//
// The keep-alive part answers anyone (it returns only "ok"). The reconcile
// part runs only for the hosting platform's own scheduler, which presents
// CRON_SECRET. Without that secret set it is skipped and says so.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

const MINUTE = 60 * 1000

function isScheduler(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return false
  const given = Buffer.from((req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, ''))
  const want = Buffer.from(secret)
  return given.length === want.length && timingSafeEqual(given, want)
}

export async function GET(req: NextRequest) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!url || !key) return NextResponse.json({ ok: false, error: 'Supabase is not configured' }, { status: 500 })
  const db = createClient(url, key, { auth: { persistSession: false } })

  const { error: pingErr } = await db.from('projects').select('id', { count: 'exact', head: true })
  if (pingErr) {
    console.error('[daily] database did not answer:', pingErr.message)
    return NextResponse.json({ ok: false, at: new Date().toISOString() }, { status: 503 })
  }
  if (!isScheduler(req) || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    // The scheduler itself, without the right secret: the job should have run.
    if (process.env.SUPABASE_SERVICE_ROLE_KEY) await noteRefusedScheduler(req, 'daily')
    return NextResponse.json({ ok: true, at: new Date().toISOString(), reconcile: 'skipped' })
  }

  // ── Reconcile ──────────────────────────────────────────────────────────────
  const problems: string[] = []
  const fixed: string[] = []
  const old = (minutes: number) => new Date(Date.now() - minutes * MINUTE).toISOString()
  // The platform stops this job at 60 seconds.
  const started = Date.now()
  // A single draw's release can itself take over 30 seconds, so no new
  // ledger work is started after 20.
  const timeLeft = () => Date.now() - started < 20 * 1000

  try {
    // 0. A payee the lender has not signed for within a day, on an approved
    //    draw, goes on hold so the rest of the draw can be released.
    {
      const { data: waiting } = await db.from('draw_payments')
        .select('draw_request_id, draw_requests!inner ( request_number, status )')
        .in('status', ['pending', 'awaiting_signature']).lt('updated_at', old(24 * 60))
        .in('draw_requests.status', ['approved', 'funded']).limit(40)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const byDraw = new Map<string, string>()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const p of (waiting ?? []) as any[]) {
        const d = Array.isArray(p.draw_requests) ? p.draw_requests[0] : p.draw_requests
        byDraw.set(p.draw_request_id, d?.request_number ?? '')
      }
      const { holdUnsignedPayees } = await import('@/lib/unsigned-payees')
      for (const [drawId, number] of Array.from(byDraw.entries())) {
        try {
          const r = await holdUnsignedPayees(db, drawId, old(24 * 60))
          if (r.held) fixed.push(`Draw ${number}: ${r.held} payee(s) not signed for within a day were put on hold so the rest can be released`)
          if (r.stillOpen) problems.push(`Draw ${number}: a signature request is still open or was signed but not confirmed; the lender should open the draw`)
        } catch (err) {
          problems.push(`Draw ${number}: its unsigned payees could not be looked at (${err instanceof Error ? err.message.slice(0, 100) : 'error'})`)
        }
      }
    }

    // a. Approved draws that have waited: re-do any missing ledger record and
    //    try the release again (the same thing as the "Check again" button).
    const { data: approved } = await db.from('draw_requests')
      .select('id, request_number, reviewed_at').eq('status', 'approved').lt('reviewed_at', old(15)).order('reviewed_at').limit(60)
    const { checkConditions } = await import('@/lib/xrpl/conditions')
    // Start at a different draw each day, so one slow draw at the front can
    // never keep the ones behind it from being looked at.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const queue = (approved ?? []) as any[]
    const offset = queue.length ? Math.floor(Date.now() / (24 * 60 * MINUTE)) % queue.length : 0
    const ordered = [...queue.slice(offset), ...queue.slice(0, offset)]
    let checked = 0
    for (const d of ordered) {
      if (!timeLeft()) {
        problems.push(`${ordered.length - checked} approved draw(s) were not checked today (the check ran out of time); they are first in line tomorrow, or use "Check again" on each`)
        break
      }
      checked++
      try {
        const r = await checkConditions(db, d.id, { deadline: started + 55 * 1000 })
        if (r.released) fixed.push(`Draw ${d.request_number} was released on a retry`)
        else if (r.inspection.recorded && r.lienWaiver.recorded) problems.push(`Draw ${d.request_number}: both conditions are recorded but it did not release (${r.reason ?? 'no reason given'})`)
        else if (r.inspection.passed && !r.inspection.recorded) problems.push(`Draw ${d.request_number}: the inspection passed but could not be recorded on the ledger`)
      } catch (err) {
        problems.push(`Draw ${d.request_number}: could not be checked (${err instanceof Error ? err.message.slice(0, 120) : 'error'})`)
      }
    }

    // b. Released draws with no fee line: write it.
    const { data: funded } = await db.from('draw_requests')
      .select('id, request_number, project_id, amount, net_amount, settlement_amount, settlement_method, funded_at, fee_accruals ( id, payment_id )')
      .eq('status', 'funded').order('funded_at', { ascending: false }).limit(200)
    const { recordFeeAccrual } = await import('@/lib/fees')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const d of (funded ?? []) as any[]) {
      // The draw's own line (a line for a payee paid later does not count).
      const lines = Array.isArray(d.fee_accruals) ? d.fee_accruals : d.fee_accruals ? [d.fee_accruals] : []
      if (lines.some((l: { payment_id: string | null }) => l.payment_id == null)) continue
      if (!timeLeft()) { problems.push('Some released draws have no fee line yet and there was no time to write it; they are first tomorrow'); break }
      await recordFeeAccrual(d)
      const { count } = await db.from('fee_accruals').select('id', { count: 'exact', head: true }).eq('draw_request_id', d.id).is('payment_id', null)
      if (count) fixed.push(`Draw ${d.request_number}: its missing fee line was written`)
      else problems.push(`Draw ${d.request_number} was released but has no fee line, and one could not be written`)
    }

    //    Released draws whose announcement was cut short (fee line, emails,
    //    Building Block's notices): finish it.
    {
      const { data: quiet } = await db.from('draw_requests')
        .select('id, request_number').eq('status', 'funded').is('release_announced_at', null).lt('funded_at', old(10)).limit(10)
      const { announceRelease } = await import('@/lib/xrpl/orchestrator')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const d of (quiet ?? []) as any[]) {
        if (!timeLeft()) { problems.push('Some release notices are still to be sent and there was no time; they are first tomorrow'); break }
        try {
          if (await announceRelease(db, d.id, 'orchestrator')) fixed.push(`Draw ${d.request_number}: its release notices, cut short at the time, were sent`)
        } catch (err) {
          problems.push(`Draw ${d.request_number} was released but its notices could not be sent (${err instanceof Error ? err.message.slice(0, 100) : 'error'})`)
        }
      }
    }

    //    A payee signed for after its draw was released, and not yet paid.
    {
      const { data: late } = await db.from('draw_payments')
        .select('draw_request_id, draw_requests!inner ( request_number, status )')
        .in('status', ['locked', 'failed', 'releasing']).eq('draw_requests.status', 'funded').lt('updated_at', old(10)).limit(20)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      // ...and a late payee who was paid but whose fee line or notice is still owed.
      const { data: owed } = await db.from('draw_payments').select('draw_request_id')
        .eq('status', 'released').eq('late', true).is('late_announced_at', null).limit(20)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ids = Array.from(new Set([...((late ?? []) as any[]), ...((owed ?? []) as any[])].map(p => p.draw_request_id as string)))
      // ...and any dollar-token draw closed in the last three days: bring its
      // totals up to what was actually paid, in case a run that paid a payee
      // after the close was cut off before counting them.
      const { data: recent } = await db.from('draw_requests').select('id')
        .eq('status', 'funded').in('settlement_method', ['token_escrow', 'two_signature']).gt('funded_at', old(3 * 24 * 60)).limit(30)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const d of (recent ?? []) as any[]) if (!ids.includes(d.id)) ids.push(d.id)
      const { releaseLatePayments, reconcileLate } = await import('@/lib/xrpl/late-payment')
      for (const id of ids) {
        if (!timeLeft()) { problems.push('Some payees signed for after their draw was released are still waiting to be paid; they are first in line tomorrow'); break }
        try {
          await reconcileLate(db, id)
          const r = await releaseLatePayments(db, id)
          if (r.paid) fixed.push(`${r.paid} payee(s) who had been on hold were paid`)
        } catch (err) {
          problems.push(`A payee who had been on hold could not be paid (${err instanceof Error ? err.message.slice(0, 100) : 'error'})`)
        }
      }
    }

    //    A fee taken on the ledger whose fee line does not say so yet.
    {
      const { data: taken } = await db.from('draw_payments').select('draw_request_id')
        .eq('kind', 'protocol_fee').eq('status', 'released').gt('released_at', old(7 * 24 * 60)).limit(50)
      const { syncFeeCollection } = await import('@/lib/fees')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const p of (taken ?? []) as any[]) {
        try { if (await syncFeeCollection(db, p.draw_request_id)) fixed.push('A fee taken on the ledger was written onto its fee line') }
        catch { /* tried again tomorrow */ }
      }
    }

    // c. Signatures and funding requests that have been open too long.
    //    A payee still to be signed for is told by its own payment row.
    const { data: stale } = await db.from('draw_payments')
      .select('draw_request_id, draw_requests ( request_number, status )')
      .in('status', ['pending', 'awaiting_signature']).lt('updated_at', old(180)).limit(100)
    const waitingDraws = new Set<string>()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const p of (stale ?? []) as any[]) {
      const d = Array.isArray(p.draw_requests) ? p.draw_requests[0] : p.draw_requests
      if (d && ['submitted', 'pending', 'approved', 'funded'].includes(d.status)) waitingDraws.add(d.request_number)
    }
    waitingDraws.forEach(n => problems.push(`Draw ${n} has been waiting on the lender's signature for over three hours`))

    //    A funding request nobody signed is closed (its sign request expired
    //    long ago). One that WAS signed but never finished is reported: the
    //    lender finishes it by opening the Funding page.
    const { data: staleRequests } = await db.from('settlement_requests')
      .select('id, kind, payload').eq('state', 'waiting').lt('created_at', old(180)).limit(20)
    if ((staleRequests ?? []).length) {
      const { getSignResult, isXamanConfigured } = await import('@/lib/xaman')
      let closed = 0
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const r of (staleRequests ?? []) as any[]) {
        if (!timeLeft() || !isXamanConfigured()) { problems.push('Some funding requests have been open for over three hours and could not be looked at'); break }
        try {
          const s = await getSignResult(r.payload)
          if (s.resolved && s.signed) {
            problems.push(`A signed funding request (${String(r.kind).replace('_', ' ')}) was never finished; it finishes when the lender opens the Funding page`)
          } else {
            await db.from('settlement_requests').update({ state: 'expired', completed_at: new Date().toISOString() }).eq('id', r.id).eq('state', 'waiting')
            closed++
          }
        } catch { problems.push('A funding request has been open for over three hours and the wallet service did not answer about it') }
      }
      if (closed) fixed.push(`${closed} unsigned funding request(s) were closed`)
    }

    //    A payment stuck "being paid" means a release run died part-way. The
    //    retry in (a) takes it over; say so if it is still there.
    const { data: stuck } = await db.from('draw_payments')
      .select('payee_name, draw_requests ( request_number )').eq('status', 'releasing').lt('updated_at', old(30)).limit(20)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const p of (stuck ?? []) as any[]) {
      const d = Array.isArray(p.draw_requests) ? p.draw_requests[0] : p.draw_requests
      problems.push(`Draw ${d?.request_number ?? ''}: the payment to ${p.payee_name ?? 'a payee'} has been "being paid" for over 30 minutes`)
    }

    // d. A draw the lender locked whose project has since lost its lender wallet or account.
    const { data: locked } = await db.from('draw_requests')
      .select('request_number, projects ( lenders ( xrp_address, profile_id ) )').eq('settlement_state', 'locked').limit(50)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const d of (locked ?? []) as any[]) {
      const l = d.projects?.lenders
      if (!l?.xrp_address || !l?.profile_id) problems.push(`Draw ${d.request_number} is locked, but its lender no longer has a wallet or an account on file`)
    }

    // e. A declined pilot draw's test escrow stays on the ledger until its
    //    cancel date (90 days by default). Past that date it is taken back, so
    //    BuildChain's test wallet does not fill up with dead escrows.
    {
      const cancelDays = Math.max(1, parseInt(process.env.XRPL_ESCROW_CANCEL_AFTER_DAYS ?? '90', 10) || 90)
      const { data: dead } = await db.from('draw_requests')
        .select('id, request_number, escrow_sequence')
        .eq('status', 'declined').not('escrow_sequence', 'is', null).is('escrow_finish_hash', null)
        .lt('reviewed_at', old(cancelDays * 24 * 60 + 60)).limit(5)
      if ((dead ?? []).length) {
        const { cancelDrawEscrow, isXrplConfigured } = await import('@/lib/xrpl/escrow')
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        for (const d of (dead ?? []) as any[]) {
          if (!isXrplConfigured() || !timeLeft()) break
          try {
            const r = await cancelDrawEscrow({ escrowSequence: Number(d.escrow_sequence) })
            if (r === 'not_yet') continue
            const { error: clearErr } = await db.from('draw_requests').update({ escrow_sequence: null }).eq('id', d.id).eq('status', 'declined')
            if (clearErr) throw new Error(`the escrow is off the ledger but the record could not be updated: ${clearErr.message}`)
            fixed.push(r === 'cancelled'
              ? `Draw ${d.request_number} (declined): its unused test escrow was taken back`
              : `Draw ${d.request_number} (declined): its test escrow was already off the ledger; the record now says so`)
          } catch (err) {
            problems.push(`Draw ${d.request_number} (declined): its unused test escrow could not be taken back (${err instanceof Error ? err.message.slice(0, 100) : 'error'})`)
          }
        }
      }
    }
  } catch (err) {
    problems.push(`The daily check itself failed part-way: ${err instanceof Error ? err.message.slice(0, 200) : 'error'}`)
  }

  // BuildChain's ledger wallet pays a small charge for every record and every
  // release. If it runs dry, everything on the ledger stops, so say so early.
  try {
    const { isXrplConfigured } = await import('@/lib/xrpl/escrow')
    if (isXrplConfigured() && Date.now() - started < 45 * 1000) {
      const { platformWallet } = await import('@/lib/xrpl/platform-wallet')
      const { getConnectedClient } = await import('@/lib/xrpl/client')
      const ledger = await getConnectedClient()
      try {
        const address = platformWallet().address
        const info = await ledger.request({ command: 'account_info', account: address, ledger_index: 'validated' })
        const server = await ledger.request({ command: 'server_info' })
        const acct = (info.result as unknown as { account_data: { Balance: string; OwnerCount?: number } }).account_data
        const led = (server.result as unknown as { info: { validated_ledger?: { reserve_base_xrp?: number; reserve_inc_xrp?: number } } }).info.validated_ledger
        // What the ledger keeps locked: a base amount, plus a little for each thing the wallet owns.
        const locked = Number(led?.reserve_base_xrp ?? 1) + Number(led?.reserve_inc_xrp ?? 0.2) * Number(acct.OwnerCount ?? 0)
        const spare = Number(acct.Balance) / 1_000_000 - locked
        const floor = Number(process.env.PLATFORM_WALLET_MIN_XRP ?? '5') || 5
        if (spare < floor) {
          problems.push(`BuildChain's ledger wallet is running low: it can spend ${spare.toFixed(2)} XRP (${address}). Below about ${floor} XRP it may stop recording and releasing. Send it XRP.`)
        }
      } finally { await ledger.disconnect() }
    }
  } catch (err) {
    console.warn('[daily] the ledger wallet\'s balance could not be read:', err instanceof Error ? err.message : err)
  }

  // The count of public requests only needs the last day.
  try { await db.from('public_request_log').delete().lt('created_at', old(2 * 24 * 60)) } catch { /* tidy-up only */ }

  if (problems.length) {
    await alertOwner({
      title: `${problems.length} item${problems.length === 1 ? '' : 's'} need${problems.length === 1 ? 's' : ''} attention`,
      body: problems.slice(0, 6).join(' · ') + (problems.length > 6 ? ` · and ${problems.length - 6} more` : ''),
      link: '/admin/draws',
      details: { fixed_automatically: fixed.length, checked_at: new Date().toISOString() },
    })
  }
  await recordJobRun('daily', problems.length === 0, { problems: problems.length, fixed: fixed.length })
  return NextResponse.json({ ok: true, at: new Date().toISOString(), reconcile: { problems, fixed } })
}

// Never keep a copy of a database, ledger, email or webhook answer. Without
// this, Next.js stores the answers of calls made in a GET handler that reads
// no cookie for a year, and the next run acts on the stale copy.
export const fetchCache = 'force-no-store'
