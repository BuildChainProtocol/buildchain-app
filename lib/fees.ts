/**
 * The protocol fee record.
 *
 * Every released draw gets one row in fee_accruals: the fee under the rate in
 * force (0.30% of the amount released unless PROTOCOL_FEE_BPS says otherwise)
 * and whether it is waived. Fees are waived unless PROTOCOL_FEES_ACTIVE is
 * 'true', always on the test network, and on a lender's first real draw.
 *
 * The fee itself is taken on the ledger, with the draw: when the lender signs
 * for a draw's payees they sign one more payment, the fee, to BuildChain's
 * wallet (PROTOCOL_FEE_WALLET). It is locked or authorized like a payee's
 * payment and released in the same run, so it is paid only when the draw is.
 * The fee line then records what was taken. A fee that was not taken that way
 * (a payee paid later, no fee wallet set) stays open and is invoiced monthly.
 */

import { createClient } from '@supabase/supabase-js'
import { isValidClassicAddress } from 'xrpl'
import { isTestnet } from '@/lib/xrpl/escrow'

/**
 * The version of the fee terms in force (the text is in lib/fee-terms.ts).
 * A fee can be due only from a lender who has accepted this version.
 */
export const FEE_TERMS_VERSION = '2026-11-29'

export function feeRateBps(): number {
  const bps = parseInt(process.env.PROTOCOL_FEE_BPS ?? '30', 10)
  return Number.isFinite(bps) && bps >= 0 && bps <= 1000 ? bps : 30
}

/** The fee on a released amount, to the cent. */
export function feeFor(releaseAmount: number, bps = feeRateBps()): number {
  if (!Number.isFinite(releaseAmount) || releaseAmount <= 0) return 0
  return Math.round((releaseAmount * bps) / 100) / 100
}

/** The name the fee's payment carries on a draw's payment list. */
export const PROTOCOL_FEE_NAME = 'BuildChain protocol fee'

/** BuildChain's own wallet for fees: a public address, never a key. Null until it is set. */
export function feeWallet(): string | null {
  const w = (process.env.PROTOCOL_FEE_WALLET ?? '').trim()
  return w && isValidClassicAddress(w) ? w : null
}

const isToken = (method: unknown) => method === 'token_escrow' || method === 'two_signature'

/**
 * No fee where no real funds move: everything on the test network. (The
 * end-to-end rig, on a developer's machine only, switches fees on for its
 * dollar-token draws so the fee's own path can be tested. The hosted site,
 * where VERCEL is set, never does.)
 */
function noFundsMove(method: unknown): boolean {
  if (!isTestnet()) return false
  return !(!process.env.VERCEL && process.env.PROTOCOL_FEE_ON_TESTNET === 'true' && isToken(method))
}

/**
 * Is this the lender's free first draw? The offer goes to one draw per
 * lender, held in lenders.first_free_draw_id. A draw that was declined gives
 * it up to the next one.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function isFirstFreeDraw(db: any, lenderId: string, drawId: string, holder: string | null | undefined): Promise<boolean> {
  if (holder === drawId) return true
  if (holder) {
    const { data: held, error } = await db.from('draw_requests').select('status').eq('id', holder).maybeSingle()
    if (error || (held && held.status !== 'declined')) return false
  } else {
    // Before the offer was recorded per draw, it was read from the fee lines.
    const { count, error } = await db.from('fee_accruals').select('id', { count: 'exact', head: true })
      .eq('lender_id', lenderId).eq('network', isTestnet() ? 'testnet' : 'mainnet').neq('draw_request_id', drawId)
      // Only a draw that was charged, or was itself the free first draw,
      // uses up the offer. A draw waived because fees were not yet in
      // force (or the terms not yet accepted) does not.
      .or('waived.eq.false,waiver_reason.eq.First draw free')
    if (error || (count ?? 0) > 0) return false
  }
  let claim = db.from('lenders').update({ first_free_draw_id: drawId }).eq('id', lenderId)
  claim = holder ? claim.eq('first_free_draw_id', holder) : claim.is('first_free_draw_id', null)
  const { data: won } = await claim.select('id')
  if (won?.length) return true
  // Not won: another call for this same draw (a second tab) may have won it.
  const { data: now } = await db.from('lenders').select('first_free_draw_id').eq('id', lenderId).maybeSingle()
  return now?.first_free_draw_id === drawId
}

/**
 * The fee to take on the ledger with a draw, or null when none is taken:
 * fees not in force, the test network, the lender has not accepted the
 * current terms, the free first draw, or no fee wallet set. `payableUsd` is
 * what the draw's payees who can be paid add up to.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function feeToCollect(db: any, o: { drawId: string; lenderId: string | null | undefined; method: string; payableUsd: number }): Promise<{ amount: number; wallet: string } | null> {
  const wallet = feeWallet()
  if (!wallet || !o.lenderId || process.env.PROTOCOL_FEES_ACTIVE !== 'true' || noFundsMove(o.method)) return null
  const amount = feeFor(o.payableUsd)
  if (!(amount > 0)) return null
  const { data: lender } = await db.from('lenders')
    .select('fee_terms_version, fee_terms_accepted_at, first_free_draw_id').eq('id', o.lenderId).maybeSingle()
  if (!lender || lender.fee_terms_version !== FEE_TERMS_VERSION || !lender.fee_terms_accepted_at) return null
  if (await isFirstFreeDraw(db, o.lenderId, o.drawId, lender.first_free_draw_id)) return null
  return { amount, wallet }
}

/**
 * Write onto a draw's fee line what was taken for it on the ledger, and tell
 * the owner. Safe to call any number of times: it acts once per fee payment.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function syncFeeCollection(db: any, drawId: string): Promise<boolean> {
  const { data: pay } = await db.from('draw_payments').select('id, amount, released_at, release_txn_hash')
    .eq('draw_request_id', drawId).eq('kind', 'protocol_fee').eq('status', 'released').limit(1).maybeSingle()
  if (!pay) return false
  const { data: line } = await db.from('fee_accruals').select('id, fee_amount, waived, collected_at')
    .eq('draw_request_id', drawId).is('payment_id', null).maybeSingle()
  if (!line || line.collected_at) return false
  const { data: marked } = await db.from('fee_accruals').update({
    collected_amount: Number(pay.amount), collected_at: pay.released_at ?? new Date().toISOString(), collected_txn_hash: pay.release_txn_hash ?? null,
  }).eq('id', line.id).is('collected_at', null).select('id')
  if (!marked?.length) return false
  try {
    const { alertOwner } = await import('@/lib/alerts')
    const { data: draw } = await db.from('draw_requests').select('request_number, projects ( name, lenders ( company_name ) )').eq('id', drawId).maybeSingle()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const project = (draw as any)?.projects
    const usd = (n: unknown) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(Number(n))
    const due = line.waived ? 0 : Number(line.fee_amount)
    const taken = Number(pay.amount)
    const differs = Math.round(due * 100) !== Math.round(taken * 100)
    await alertOwner({
      kind: differs ? 'attention' : 'info',
      title: differs
        ? `Draw ${draw?.request_number ?? ''}: the fee taken (${usd(taken)}) is not the fee due (${usd(due)})`
        : `Fee received: ${usd(taken)} on draw ${draw?.request_number ?? ''}`,
      body: differs
        ? `${usd(taken)} was paid to BuildChain's wallet with this draw, but the fee on what the draw actually paid out is ${usd(due)}${line.waived ? ' (it is waived)' : ''}. This happens when a payee signed for was not paid in the end. Settle the difference with the lender.`
        : `${project?.lenders?.company_name ?? 'The lender'} paid the ${usd(taken)} protocol fee on draw ${draw?.request_number ?? ''}${project?.name ? ` (${project.name})` : ''}. It was paid to BuildChain's wallet on the ledger in the same run that paid the draw.`,
      link: '/admin/fees',
      details: { draw: drawId, transaction: pay.release_txn_hash ?? '' },
    })
  } catch { /* never let reporting cause a problem */ }
  return true
}

/** Best effort: a failed fee record never blocks or undoes a release. */
export async function recordFeeAccrual(draw: {
  id: string
  project_id: string
  amount: number
  net_amount?: number | null
  settlement_amount?: number | null
  settlement_method?: string | null
  /** when the draw was released; the fee line carries the same moment */
  funded_at?: string | null
}, late?: {
  /** a payee paid after the rest of the draw: its own fee line, on its own amount */
  paymentId: string
  amount: number
  releasedAt: string
}): Promise<void> {
  try {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!url || !key) return
    const supabase = createClient(url, key, { auth: { persistSession: false } })
    const { data: project } = await supabase.from('projects')
      .select('lender_id, lenders ( fee_terms_version, fee_terms_accepted_at, first_free_draw_id )').eq('id', draw.project_id).single()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const terms = (project as any)?.lenders
    // The Terms promise no fee applies until the lender has agreed to it.
    const agreed = terms?.fee_terms_version === FEE_TERMS_VERSION && !!terms?.fee_terms_accepted_at
    // The draw's own line covers what its release paid. A payee paid later has
    // their own line, so their amount is never counted here a second time.
    let released = late ? Number(late.amount) : Number(draw.settlement_amount ?? draw.net_amount ?? draw.amount)
    if (!late && (draw.settlement_method === 'token_escrow' || draw.settlement_method === 'two_signature')) {
      const { data: pays, error: paysErr } = await supabase.from('draw_payments').select('amount, late').eq('draw_request_id', draw.id).eq('status', 'released').eq('kind', 'payee')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const first = ((pays ?? []) as any[]).filter(p => !p.late)
      if (!paysErr && first.length) released = Math.round(first.reduce((t, p) => t + Number(p.amount), 0) * 100) / 100
    }
    const testnet = isTestnet()
    const pilot = noFundsMove(draw.settlement_method ?? 'test_xrp')
    const active = process.env.PROTOCOL_FEES_ACTIVE === 'true'
    // "The first draw is free": one draw per lender carries no fee. It is the
    // same draw the lender was not asked to sign a fee for.
    let firstDraw = false
    if (!pilot && active && agreed && project?.lender_id) {
      firstDraw = await isFirstFreeDraw(supabase, project.lender_id, draw.id, terms?.first_free_draw_id ?? null)
    }
    const waived = pilot || !active || !agreed || firstDraw
    const { error: feeErr } = await supabase.from('fee_accruals').insert({
      draw_request_id: draw.id,
      ...(late ? { payment_id: late.paymentId } : {}),
      project_id: draw.project_id,
      lender_id: project?.lender_id ?? null,
      released_at: late?.releasedAt ?? draw.funded_at ?? new Date().toISOString(),
      release_amount: released,
      rate_bps: feeRateBps(),
      fee_amount: feeFor(released),
      waived,
      waiver_reason: pilot ? 'Pilot on the test network: no funds moved' : !active ? 'Fees not yet in force' : !agreed ? 'The lender has not accepted the fee terms' : firstDraw ? 'First draw free' : null,
      settlement_method: draw.settlement_method ?? 'test_xrp',
      network: testnet ? 'testnet' : 'mainnet',
    })
    // Already written (this is a second try): fine. Any other refusal counts
    // as a failure and is reported.
    if (feeErr && feeErr.code !== '23505') throw new Error(feeErr.message)
    // If the fee was taken on the ledger with this draw, the line says so.
    if (!late) await syncFeeCollection(supabase, draw.id)
  } catch (err) {
    console.warn('[fees] accrual not recorded (non-fatal):', err instanceof Error ? err.message : err)
    try {
      const { alertOwner } = await import('@/lib/alerts')
      await alertOwner({
        title: 'A fee line could not be written',
        body: 'A draw was released but its fee line was not recorded. The daily check will try again.',
        link: '/admin/fees',
        details: { draw: draw.id, error: err instanceof Error ? err.message.slice(0, 200) : 'error' },
      })
    } catch { /* never let reporting a problem cause another */ }
  }
}
