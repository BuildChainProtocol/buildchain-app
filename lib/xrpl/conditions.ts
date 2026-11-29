/**
 * The two release conditions, and making sure each has its ledger record.
 *
 * A draw releases when (1) an inspection has passed AND its credential is
 * recorded on the ledger, and (2) the lender has confirmed the lien waivers
 * AND that confirmation is recorded on the ledger.
 *
 * Every route that records a condition goes through this file, and so do
 * "Check again" and the daily check, so a record that failed to write (the
 * ledger did not answer, the run was cut off) is written by whichever of them
 * looks next, and a draw is never left "approved" with no way forward.
 *
 * Each record is written once: before minting, the row is claimed for 90
 * seconds, and the token id is saved only where none is saved yet. Two
 * clicks, or a click racing the daily check, cannot record a condition twice.
 */

import { isXrplConfigured, mintInspectorCredentialNFT, mintLienWaiverNFT } from './escrow'
import { runOrchestrator } from './orchestrator'

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface ConditionsResult {
  ok: boolean
  inspection: { passed: boolean; recorded: boolean }
  lienWaiver: { confirmed: boolean; recorded: boolean }
  released: boolean
  reason?: string
}

const CLAIM_MS = 90 * 1000
const stale = () => new Date(Date.now() - CLAIM_MS).toISOString()
const short = (err: unknown) => (err instanceof Error ? err.message.slice(0, 200) : 'Ledger error')

/**
 * Write the inspection credential for a passed inspection that has none.
 * `admin` is the service-key client.
 */
export async function ensureInspectionCredential(admin: any, drawId: string): Promise<{ passed: boolean; recorded: boolean; error?: string }> {
  const { data: rows } = await admin
    .from('inspections')
    .select('id, status, credential_nft_id, submitted_at, inspector_name, bb_inspection_result_id')
    .eq('draw_request_id', drawId)
  const passed = ((rows ?? []) as any[]).filter(r => r.status === 'passed')
  if (!passed.length) return { passed: false, recorded: false }
  if (passed.some(r => r.credential_nft_id)) return { passed: true, recorded: true }
  if (!isXrplConfigured()) return { passed: true, recorded: false, error: 'The ledger is not configured' }

  const inspection = passed[0]
  // One writer at a time. The timestamp is the claim; it is cleared if the
  // write fails, and a claim left by a run that died lapses after 90 seconds.
  const { data: claim } = await admin.from('inspections')
    .update({ credential_nft_minted_at: new Date().toISOString() })
    .eq('id', inspection.id).is('credential_nft_id', null)
    .or(`credential_nft_minted_at.is.null,credential_nft_minted_at.lt.${stale()}`)
    .select('id')
  if (!claim?.length) return { passed: true, recorded: false, error: 'The inspection is being recorded on the ledger right now' }

  try {
    const nft = await mintInspectorCredentialNFT({
      drawRequestId: drawId,
      inspectionId: inspection.id,
      ...(inspection.bb_inspection_result_id != null ? { bbInspectionResultId: inspection.bb_inspection_result_id } : {}),
      passedAt: inspection.submitted_at ?? new Date().toISOString(),
    } as any)
    const { data: saved } = await admin
      .from('inspections')
      .update({ credential_nft_id: nft.nftTokenId, credential_nft_hash: nft.txnHash, credential_nft_minted_at: new Date().toISOString() })
      .eq('id', inspection.id).is('credential_nft_id', null).select('id')
    if (saved?.length) {
      try {
        const { sendBuildingBlockWebhook } = await import('@/lib/webhooks/building-block')
        await sendBuildingBlockWebhook({
          event: 'inspector_nft_minted',
          bc_draw_id: drawId,
          nft_token_id: nft.nftTokenId,
          nft_txn_hash: nft.txnHash,
          minted_at: new Date().toISOString(),
          inspector_name: inspection.inspector_name,
          ...(inspection.bb_inspection_result_id != null ? { bb_inspection_result_id: inspection.bb_inspection_result_id } : {}),
          taxon: 3,
        } as any)
      } catch { /* the notice is best effort; the record is what matters */ }
    }
    return { passed: true, recorded: true }
  } catch (err) {
    await admin.from('inspections').update({ credential_nft_minted_at: null }).eq('id', inspection.id).is('credential_nft_id', null)
    return { passed: true, recorded: false, error: short(err) }
  }
}

/**
 * Write the ledger record of the lender's lien-waiver confirmation, if the
 * lender has confirmed and it is not recorded yet. The contractor's (or
 * Building Block's) own statement that waivers are signed is not a
 * confirmation and never reaches here.
 */
export async function ensureLienWaiverRecord(admin: any, drawId: string): Promise<{ confirmed: boolean; recorded: boolean; error?: string }> {
  const { data: draw, error } = await admin.from('draw_requests')
    .select('id, status, request_number, amount, lien_waiver_confirmed_at, lien_waiver_nft_id')
    .eq('id', drawId).single()
  if (error || !draw) return { confirmed: false, recorded: false, error: error?.message ?? 'Draw not found' }
  if (draw.lien_waiver_nft_id) return { confirmed: true, recorded: true }
  if (!draw.lien_waiver_confirmed_at) return { confirmed: false, recorded: false }
  if (draw.status !== 'approved') return { confirmed: true, recorded: false, error: 'The draw is not approved yet' }
  if (!isXrplConfigured()) return { confirmed: true, recorded: false, error: 'The ledger is not configured' }

  const { data: claim } = await admin.from('draw_requests')
    .update({ lien_waiver_nft_minted_at: new Date().toISOString() })
    .eq('id', drawId).is('lien_waiver_nft_id', null)
    .or(`lien_waiver_nft_minted_at.is.null,lien_waiver_nft_minted_at.lt.${stale()}`)
    .select('id')
  if (!claim?.length) return { confirmed: true, recorded: false, error: 'The confirmation is being recorded on the ledger right now' }

  try {
    const nft = await mintLienWaiverNFT({
      drawRequestId: drawId,
      drawNumber: draw.request_number,
      drawAmount: draw.amount,
      waiverType: 'conditional',
    })
    const { data: saved } = await admin.from('draw_requests')
      .update({ lien_waiver_nft_id: nft.nftTokenId, lien_waiver_nft_hash: nft.txnHash, lien_waiver_nft_minted_at: new Date().toISOString() })
      .eq('id', drawId).is('lien_waiver_nft_id', null).select('id')
    if (saved?.length) {
      // Building Block marks each sub's waiver by its own id: one notice per waiver it sent.
      try {
        const { data: bbWaivers } = await admin.from('lien_waivers')
          .select('bb_waiver_id, bb_pay_app_id').eq('draw_request_id', drawId).not('bb_waiver_id', 'is', null)
        const { sendWaiverNftMintedWebhooks } = await import('@/lib/webhooks/building-block')
        await sendWaiverNftMintedWebhooks({
          bcDrawId: drawId, nftTokenId: nft.nftTokenId, nftTxnHash: nft.txnHash,
          mintedAt: new Date().toISOString(), waivers: bbWaivers ?? [],
        })
      } catch { /* the notice is best effort; the record is what matters */ }
    }
    return { confirmed: true, recorded: true }
  } catch (err) {
    await admin.from('draw_requests').update({ lien_waiver_nft_minted_at: null }).eq('id', drawId).is('lien_waiver_nft_id', null)
    return { confirmed: true, recorded: false, error: short(err) }
  }
}

/** Re-do any missing ledger record for a draw, then try to release it if it is approved. */
export async function checkConditions(admin: any, drawId: string, opts: { hop?: number; deadline?: number } = {}): Promise<ConditionsResult> {
  const { data: draw } = await admin
    .from('draw_requests').select('status, lien_waiver_nft_id, lien_waiver_confirmed_at, settlement_method').eq('id', drawId).single()
  if (!draw) return { ok: false, inspection: { passed: false, recorded: false }, lienWaiver: { confirmed: false, recorded: false }, released: false, reason: 'Draw not found' }

  const waiverNow = { confirmed: !!(draw.lien_waiver_confirmed_at || draw.lien_waiver_nft_id), recorded: !!draw.lien_waiver_nft_id }
  if (draw.status === 'funded') {
    // A payee signed for after the draw was released is paid (and announced) now.
    if (draw.settlement_method === 'token_escrow' || draw.settlement_method === 'two_signature') {
      try {
        const late = await import('./late-payment')
        await late.reconcileLate(admin, drawId).catch(() => undefined)
        await late.releaseLatePayments(admin, drawId)
      } catch (err) { console.warn('[conditions] late payment check failed:', err instanceof Error ? err.message : err) }
    }
    return { ok: true, inspection: { passed: true, recorded: true }, lienWaiver: waiverNow, released: true }
  }
  if (draw.status === 'declined' || draw.status === 'draft') {
    return { ok: false, inspection: { passed: false, recorded: false }, lienWaiver: waiverNow, released: false, reason: `This draw is ${draw.status}; only an approved draw can be released` }
  }

  // An inspection can pass before the lender approves: its record is written either way.
  const inspection = await ensureInspectionCredential(admin, drawId)
  const lienWaiver = await ensureLienWaiverRecord(admin, drawId)
  const reasons: string[] = []
  if (!inspection.passed) reasons.push('No inspection has passed yet')
  else if (!inspection.recorded) reasons.push(`The inspection could not be recorded on the ledger${inspection.error ? ` (${inspection.error})` : ''}`)
  if (!lienWaiver.confirmed) reasons.push('The lender has not confirmed the lien waivers')
  else if (!lienWaiver.recorded && draw.status === 'approved') reasons.push(`The lien-waiver confirmation could not be recorded on the ledger${lienWaiver.error ? ` (${lienWaiver.error})` : ''}`)
  if (draw.status !== 'approved') reasons.push(`This draw is ${draw.status}; only an approved draw can be released`)

  let released = false
  if (draw.status === 'approved' && inspection.recorded && lienWaiver.recorded) {
    const result = await runOrchestrator(drawId, opts)
    released = result.escrowFinished
    if (!released && result.reason) reasons.push(result.reason)
  }
  return {
    ok: released || reasons.length === 0,
    inspection: { passed: inspection.passed, recorded: inspection.recorded },
    lienWaiver: { confirmed: lienWaiver.confirmed, recorded: lienWaiver.recorded }, released,
    ...(reasons.length ? { reason: reasons.join('. ') } : {}),
  }
}
