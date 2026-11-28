/**
 * Paying a payee after the rest of its draw has been released.
 *
 * A payee whose wallet was not ready is put on hold and the draw is released
 * without them. When the wallet is ready the lender signs for that payee
 * (the draw's conditions were met long ago), and this pays them: the same
 * ledger release as any other payee, recorded and counted in one database
 * step, with its own fee line and its own notice to Building Block.
 *
 * Safe to run again: a payment already made is found on the ledger and only
 * recorded, never repeated.
 */

import type { Client } from 'xrpl'
import { getConnectedClient } from './client'
import { isTokenMethod, PaymentCannotRelease, releasePayment, ReleaseNeedsNewSignature } from './release'
import { ledgerName, pilotNote } from '@/lib/network'

/* eslint-disable @typescript-eslint/no-explicit-any */

const BUDGET_MS = 16 * 1000

/** `admin` is the service-key client. */
export async function releaseLatePayments(admin: any, drawId: string): Promise<{ paid: number; problems: string[] }> {
  const started = Date.now()
  const problems: string[] = []
  let paid = 0
  const { data: draw } = await admin.from('draw_requests')
    .select('id, status, request_number, project_id, amount, net_amount, settlement_method, projects ( name, lenders ( xrp_address, profile_id ), borrowers ( profile_id ) )')
    .eq('id', drawId).single()
  if (!draw || draw.status !== 'funded' || !isTokenMethod(draw.settlement_method)) return { paid, problems }

  const { data: rows } = await admin.from('draw_payments')
    .select('*, payment_signatures ( txjson, signed_blob )')
    .eq('draw_request_id', drawId).in('status', ['locked', 'failed', 'releasing']).order('seq')
  const lenderWallet: string | null = draw.projects?.lenders?.xrp_address ?? null
  const stamp = () => new Date().toISOString()
  const usd = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n)

  let client: Client | null = null
  try {
    for (const p of (rows ?? []) as any[]) {
      if (Date.now() - started > BUDGET_MS) { problems.push('Ran out of time; the rest are paid on the next check'); break }
      // One run at a time per payment; a claim left by a run that died is taken over after 3 minutes.
      let claimed: any[] | null = null
      if (p.status === 'locked' || p.status === 'failed') {
        claimed = (await admin.from('draw_payments').update({ status: 'releasing', updated_at: stamp() })
          .eq('id', p.id).in('status', ['locked', 'failed']).select('id')).data
      } else if (Date.now() - new Date(p.updated_at).getTime() > 3 * 60 * 1000) {
        claimed = (await admin.from('draw_payments').update({ updated_at: stamp() })
          .eq('id', p.id).eq('status', 'releasing').eq('updated_at', p.updated_at).select('id')).data
      }
      if (!claimed?.length) continue

      const sig = Array.isArray(p.payment_signatures) ? p.payment_signatures[0] : p.payment_signatures
      try {
        if (!client) client = await getConnectedClient()
        const done = await releasePayment(
          { ...p, lender_sign_tx: sig?.txjson ?? null, lender_signed_blob: sig?.signed_blob ?? null },
          draw.settlement_method, lenderWallet, client)
        // Paid on the ledger: recorded, added to the draw and to the loan, in one step.
        const { data: recorded, error: recErr } = await admin.rpc('record_late_release', { p_payment_id: p.id, p_txn_hash: done.txnHash })
        if (recErr) throw new Error(`paid (${done.txnHash}) but could not be recorded: ${recErr.message}`)
        if (recorded !== true) continue                 // another run recorded it
        paid++
        const at = stamp()
        const amount = Number(p.amount)

        // Its own fee line (reports its own failure to the owner).
        try {
          const { recordFeeAccrual } = await import('@/lib/fees')
          await recordFeeAccrual(draw, { paymentId: p.id, amount, releasedAt: at })
        } catch { /* reported inside */ }

        // Building Block, then the people involved. None of this can undo the payment.
        try {
          const { data: fresh } = await admin.from('draw_requests').select('settlement_amount').eq('id', drawId).single()
          const { sendLatePaymentConfirmed } = await import('@/lib/webhooks/building-block')
          await sendLatePaymentConfirmed({
            bcDrawId: drawId, confirmedAt: at, releasedAmount: fresh?.settlement_amount != null ? Number(fresh.settlement_amount) : null,
            payment: {
              bb_pay_app_id: p.bb_pay_app_id ?? null, sub_code: p.sub_code ?? null, sub_name: p.payee_name ?? null,
              amount, status: 'paid', tx_hash: done.txnHash, wallet: p.wallet, ledger_index: null,
            },
          })
        } catch (err) { console.warn('[late payment] Building Block notice failed:', err instanceof Error ? err.message : err) }
        try {
          const body = `Draw ${draw.request_number}: ${p.payee_name ?? 'a payee'} had been on hold and has now been paid ${usd(amount)} on ${ledgerName()}.${pilotNote()}`
          const people = [draw.projects?.borrowers?.profile_id, draw.projects?.lenders?.profile_id].filter(Boolean)
          if (people.length) {
            await admin.from('notifications').insert(people.map((user_id: string) => ({
              user_id, type: 'payee_paid_late', title: 'A payee on hold has been paid', body, link: '/borrower',
            })))
          }
          await admin.from('activity_log').insert({
            project_id: draw.project_id, action: 'late_payee_release', entity_type: 'draw_request', entity_id: drawId,
            details: { payment_id: p.id, payee: p.payee_name, amount, xrpl_txn_hash: done.txnHash },
          })
        } catch (err) { console.warn('[late payment] notices failed:', err instanceof Error ? err.message : err) }
      } catch (err) {
        const m = err instanceof Error ? err.message : String(err)
        if (err instanceof ReleaseNeedsNewSignature || err instanceof PaymentCannotRelease) {
          // The ledger's final answer: this signature (or escrow) cannot pay.
          // Nothing was paid. Back on hold, with the reason; the lender can
          // sign for the payee again.
          await admin.from('draw_payments').update({
            status: 'held', updated_at: stamp(),
            ...(err instanceof ReleaseNeedsNewSignature ? { release_ticket: null } : {}),
            held_reason: `${m.slice(0, 200)}. Nothing was paid to this payee. Open the draw to sign for them again.`,
          }).eq('id', p.id).eq('status', 'releasing')
          if (err instanceof ReleaseNeedsNewSignature) await admin.from('payment_signatures').delete().eq('payment_id', p.id)
        } else {
          await admin.from('draw_payments').update({ status: 'failed', updated_at: stamp() }).eq('id', p.id).eq('status', 'releasing')
          try { await client?.disconnect() } catch { /* already gone */ }
          client = null
        }
        problems.push(`${p.payee_name ?? 'payee'}: ${m.slice(0, 160)}`)
      }
    }
  } finally {
    try { await client?.disconnect() } catch { /* already gone */ }
  }

  if (problems.length) {
    try {
      const { alertOwner } = await import('@/lib/alerts')
      await alertOwner({
        title: 'A payee on hold could not be paid',
        body: `Draw ${draw.request_number}: ${problems.slice(0, 3).join(' · ')}`,
        link: '/admin/draws', details: { draw: drawId },
      })
    } catch { /* never let reporting a problem cause another */ }
  }
  return { paid, problems }
}
