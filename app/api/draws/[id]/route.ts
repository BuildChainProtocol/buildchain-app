import { createClient } from '@/lib/supabase/server'
import { createClient as createServiceClient } from '@supabase/supabase-js'
import { NextRequest, NextResponse } from 'next/server'
import { waitUntil } from '@vercel/functions'
import { sendEmail } from '@/lib/email/send'
import { drawApprovedEmail, drawDeclinedEmail } from '@/lib/email/templates'
import { isTokenMethod } from '@/lib/xrpl/release'
import { serviceClient } from '@/lib/supabase/service'
import { bearer, sameKey } from '@/lib/api-key'

// Must run on Node.js runtime — xrpl uses WebSockets (not supported in Edge)
export const runtime = 'nodejs'
// Approving creates an escrow and funding finishes one: both wait on the ledger.
export const maxDuration = 60

// GET /api/draws/[id]
// Returns the current draw record. Accepts:
//   - Supabase auth (browser session)
//   - Bearer BUILDINGBLOCK_API_KEY (for Building Block sync polls)
export async function GET(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const params = await ctx.params
  // Two auth paths:
  //  - Bearer BUILDINGBLOCK_API_KEY → use service-role client (bypasses RLS)
  //  - Supabase session → use session client (RLS applies)
  const auth = request.headers.get('authorization') || ''
  const bbKey = process.env.BUILDINGBLOCK_API_KEY
  const isBB = sameKey(bearer(auth), bbKey)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let supabase: any
  if (isBB) {
    supabase = createServiceClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
  } else {
    supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const { data, error } = await supabase
    .from('draw_requests')
    .select('*')
    .eq('id', params.id)
    .single()

  if (error || !data) {
    return NextResponse.json({ error: 'Draw not found', detail: error?.message }, { status: 404 })
  }
  if (!isBB) return NextResponse.json(data)

  // For Building Block: everything a missed notice would have said. There is
  // no later redelivery of a notice, so this read is how the two are brought
  // back in step.
  const { onTestNetwork } = await import('@/lib/network')
  // Payees only: BuildChain's own fee payment is not one of the draw's payees.
  const { data: pays } = await supabase.from('draw_payments').select('*').eq('draw_request_id', params.id).eq('kind', 'payee').order('seq')
  const testnet = onTestNetwork()
  // A pilot draw has no per-payee payments of its own: its single test escrow
  // stands for the whole draw. Once it is released, this read gives the same
  // payee rows and the same released amount the release notice gave, built
  // the same way, so a missed notice and this read can never disagree.
  if (!isTokenMethod(data.settlement_method)) {
    let pilotRows: unknown[] = []
    if (data.status === 'funded') {
      const { data: lineItems } = await supabase.from('draw_line_items')
        .select('bb_pay_app_id, sub_code, current_payment_due').eq('draw_request_id', params.id)
      const { buildPaymentsRows } = await import('@/lib/webhooks/building-block')
      pilotRows = buildPaymentsRows(data.payees ?? null, lineItems ?? [], { escrowFinishHash: data.escrow_finish_hash ?? null, ledgerIndex: null })
    }
    return NextResponse.json({
      ...data,
      network: testnet ? 'testnet' : 'mainnet',
      funds_moved: false,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      released_amount: Math.round((pilotRows as any[]).filter(p => p.status === 'paid').reduce((t, p) => t + Number(p.amount), 0) * 100) / 100,
      payments: pilotRows,
    })
  }
  return NextResponse.json({
    ...data,
    network: testnet ? 'testnet' : 'mainnet',
    // Real money moved only if a dollar-token payment was actually released on mainnet.
    funds_moved: !testnet && isTokenMethod(data.settlement_method) && ((pays ?? []) as any[]).some(p => p.status === 'released'),
    released_amount: ((pays ?? []) as any[]).filter(p => p.status === 'released').reduce((t, p) => t + Number(p.amount), 0),
    // Dollar-token loans only: one row per payee, as the ledger stands now.
    payments: ((pays ?? []) as any[]).map(p => ({
      bb_pay_app_id: p.bb_pay_app_id ?? null,
      sub_code: p.sub_code ?? null,
      sub_name: p.payee_name ?? null,
      amount: Number(p.amount),
      status: p.status === 'released' ? 'paid' : (p.status === 'held' || p.status === 'withdrawn') ? 'held' : p.status === 'failed' ? 'failed' : 'pending',
      tx_hash: p.status === 'released' ? p.release_txn_hash : null,
      wallet: p.status === 'released' ? p.wallet : null,
      held_reason: (p.status === 'held' || p.status === 'withdrawn') ? p.held_reason : null,
    })),
  })
}

// The only draw statuses a lender or admin may set through this route.
// 'submitted' is accepted only to take a held draw off hold.
const SETTABLE_STATUSES = new Set(['approved', 'held', 'declined', 'funded', 'submitted'])

export async function PATCH(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const params = await ctx.params
  const startedAt = Date.now()
  const supabase = await createClient()

  // Only these fields are ever read from the request. Nothing else the caller
  // sends can reach the draw row (amounts, escrow hashes, NFT ids, payees and
  // wallets are set by the server alone).
  let raw: Record<string, unknown>
  try { raw = await request.json() } catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }) }
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 2000) : undefined)
  const body: {
    status?: string
    lien_waiver?: true
    decline_reason?: string
    hold_reason?: string
    notes?: string
  } = {
    ...(typeof raw?.status === 'string' ? { status: raw.status } : {}),
    ...(raw?.lien_waiver === true ? { lien_waiver: true as const } : {}),
    ...(text(raw?.decline_reason) ? { decline_reason: text(raw.decline_reason) } : {}),
    ...(text(raw?.hold_reason) ? { hold_reason: text(raw.hold_reason) } : {}),
    ...(text(raw?.notes) ? { notes: text(raw.notes) } : {}),
  }
  if (body.status !== undefined && !SETTABLE_STATUSES.has(body.status)) {
    return NextResponse.json({ error: `status must be one of: ${Array.from(SETTABLE_STATUSES).join(', ')}` }, { status: 400 })
  }
  if (body.status === undefined && body.lien_waiver === undefined) {
    return NextResponse.json({ error: 'Nothing to update: send a status or lien_waiver: true' }, { status: 400 })
  }

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  if (!profile || !['admin', 'lender'].includes(profile.role)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  // Fetch the draw before we mutate anything
  const { data: draw, error: fetchError } = await supabase
    .from('draw_requests')
    .select('*, projects(name, borrower_id, settlement_method, borrowers(xrp_address), lenders(profile_id))')
    .eq('id', params.id)
    .single()

  if (fetchError || !draw) {
    return NextResponse.json({ error: 'Draw not found' }, { status: 404 })
  }
  // Being able to read the draw is not enough (its borrower can too): only an
  // admin or this project's own lender decides it.
  if (profile.role !== 'admin' && (draw.projects as any)?.lenders?.profile_id !== user.id) {
    return NextResponse.json({ error: 'Only this loan\'s lender can decide its draws' }, { status: 403 })
  }

  // ── State guards ────────────────────────────────────────────────────────
  // The caller may act on this draw (row-level security let them read it and
  // their role is checked above). The database accepts changes to a draw's
  // state only from the server, so the writes below use the service key.
  const admin = serviceClient()

  // A funded or declined draw is final. Approving twice would lock a second
  // escrow, so a repeat approval returns the draw as it is.
  if (body.status && (draw.status === 'funded' || draw.status === 'declined') && body.status !== draw.status) {
    return NextResponse.json({ error: `This draw is already ${draw.status} and can no longer be changed` }, { status: 409 })
  }
  if (body.status === 'approved' && draw.status === 'approved') {
    return NextResponse.json({ data: draw })
  }
  if (body.status === 'approved' && !['submitted', 'pending', 'held'].includes(draw.status)) {
    return NextResponse.json({ error: `This draw is ${draw.status}; only a draw awaiting review can be approved` }, { status: 409 })
  }
  if (body.status === 'submitted' && draw.status !== 'held') {
    return NextResponse.json({ error: 'Only a draw that is on hold can be returned to review' }, { status: 409 })
  }
  if (body.status === 'held' && !['submitted', 'pending'].includes(draw.status)) {
    return NextResponse.json({ error: 'Only a draw awaiting review can be put on hold' }, { status: 409 })
  }
  if (body.status === 'funded' && draw.status !== 'approved' && draw.status !== 'funded') {
    return NextResponse.json({ error: 'Only an approved draw can be funded' }, { status: 409 })
  }

  // A draw the lender has locked by signature is undone on the Funding page
  // (withdraw the approval, or take back the escrow), not by a status click:
  // the signature or the escrow would otherwise outlive the decision.
  if ((body.status === 'declined' || body.status === 'held') && (draw as any).settlement_state === 'locked') {
    return NextResponse.json(
      { error: 'This draw is locked by the lender\'s signature. Withdraw the approval or take back the escrow on the Funding page first.' },
      { status: 409 }
    )
  }
  // Signing still in progress: a payee the lender has already signed for is
  // locked on the ledger, so the same rule applies. Otherwise the open
  // request is cancelled along with the draw's payment list.
  if ((body.status === 'declined' || body.status === 'held') && (draw as any).settlement_state === 'awaiting_lender_signature') {
    const { count: signedFor } = await admin.from('draw_payments')
      .select('id', { count: 'exact', head: true }).eq('draw_request_id', params.id).in('status', ['locked', 'releasing', 'failed', 'released'])
    if (signedFor) {
      return NextResponse.json(
        { error: 'The lender has already signed for part of this draw. Withdraw those approvals on the Funding page first.' },
        { status: 409 }
      )
    }
    // A request still open on the lender's phone must be withdrawn before the
    // payment list goes: signed afterwards, it would lock money with no record.
    const { data: unsignedPays } = await admin.from('draw_payments')
      .select('id, status, payment_signatures ( payload )').eq('draw_request_id', params.id).in('status', ['pending', 'held', 'awaiting_signature', 'withdrawn'])
    const openPays = ((unsignedPays ?? []) as any[]).filter(p => p.status === 'awaiting_signature')
    if ((openPays ?? []).length) {
      const { cancelSignRequest } = await import('@/lib/xaman')
      for (const p of (openPays ?? []) as any[]) {
        const sig = Array.isArray(p.payment_signatures) ? p.payment_signatures[0] : p.payment_signatures
        if (sig?.payload && !(await cancelSignRequest(sig.payload))) {
          return NextResponse.json(
            { error: 'A signature request for this draw is open in the lender\'s wallet, or was just signed. Open the draw to finish or reject it, then try again.' },
            { status: 409 }
          )
        }
      }
    }
    // Only payees nobody has signed for. A signature confirmed in the last
    // moment keeps its record.
    // Exactly the rows looked at above, each only if it is still in the state
    // it was in then: a payee whose sign request was opened a moment later
    // (and was therefore not withdrawn above) keeps its record.
    const idle = ((unsignedPays ?? []) as any[]).filter(p => p.status !== 'awaiting_signature').map(p => p.id)
    const withdrawnNow = ((openPays ?? []) as any[]).map(p => p.id)
    if (idle.length) await admin.from('draw_payments').delete().in('id', idle).in('status', ['pending', 'held', 'withdrawn'])
    if (withdrawnNow.length) await admin.from('draw_payments').delete().in('id', withdrawnNow).eq('status', 'awaiting_signature')
    const { count: lateSigned } = await admin.from('draw_payments')
      .select('id', { count: 'exact', head: true }).eq('draw_request_id', params.id)
    if (lateSigned) {
      return NextResponse.json(
        { error: 'The lender signed for a payee on this draw a moment ago. Withdraw that approval on the Funding page first.' },
        { status: 409 }
      )
    }
  }

  let claimedApproval = false
  const updates: Record<string, unknown> = {
    ...((body.status === 'declined' || body.status === 'held') && (draw as any).settlement_state === 'awaiting_lender_signature'
      ? { settlement_state: null, release_ticket: null } : {}),
    ...(body.status ? { status: body.status } : {}),
    // lien_waiver is also set by the contractor's side; the lender's own
    // confirmation is what the release condition reads.
    ...(body.lien_waiver ? { lien_waiver: true, lien_waiver_confirmed_at: (draw as any).lien_waiver_confirmed_at ?? new Date().toISOString() } : {}),
    ...(body.status === 'declined' && body.decline_reason ? { decline_reason: body.decline_reason } : {}),
    reviewed_at: new Date().toISOString(),
  }

  // ─── APPROVE ──────────────────────────────────────────────────────────────
  if (body.status === 'approved') {
    updates.approved_by = user.id

    // Dollar-token settlement: the lender locks the draw by signing it in
    // their own wallet (see /api/draws/[id]/sign). Approval only records that.
    const tokenSettled = isTokenMethod((draw.projects as any)?.settlement_method)
    if (tokenSettled && (draw as any).settlement_state !== 'locked') {
      // Every payee signed for and only BuildChain's fee left: say that, so the
      // lender knows which request is still waiting in their wallet.
      const { data: pays } = await admin.from('draw_payments').select('kind, status').eq('draw_request_id', params.id)
      const waiting = ((pays ?? []) as any[]).filter(p => p.status === 'pending' || p.status === 'awaiting_signature')
      if (waiting.length && waiting.every(p => p.kind === 'protocol_fee')) {
        return NextResponse.json(
          { error: 'Every payee on this draw is signed for. The protocol fee for it is not: open the draw and sign the fee request, then approve.', code: 'fee_signature_needed' },
          { status: 409 }
        )
      }
      return NextResponse.json(
        { error: 'The lender signs this draw in their wallet before it can be approved', code: 'signature_needed' },
        { status: 409 }
      )
    }

    // Pilot method: BuildChain's test wallet creates the escrow.
    // A draw that was held and is approved again keeps the escrow it has.
    // The approval is claimed first, so two approvals at once create one
    // escrow; if the escrow then fails, the claim is undone.
    if (!tokenSettled && draw.escrow_sequence == null) {
      const { data: claim } = await admin.from('draw_requests')
        .update({ status: 'approved', approved_by: user.id, reviewed_at: updates.reviewed_at })
        .eq('id', params.id).eq('status', draw.status).select('id')
      if (!claim?.length) {
        return NextResponse.json({ error: 'This draw changed while you were deciding. Reload and try again.' }, { status: 409 })
      }
      claimedApproval = true
    }
    if (!tokenSettled && draw.escrow_sequence == null) try {
      const { isXrplConfigured, createDrawEscrow } = await import('@/lib/xrpl/escrow')
      if (isXrplConfigured()) {
        // Prefer gc_wallet (set by BB on submit) over the borrower's registered XRP address
        const gcWallet = (draw as any).gc_wallet ?? undefined
        const borrowerXrpAddress = gcWallet ?? ((draw.projects as any)?.borrowers?.xrp_address ?? undefined)
        const escrow = await createDrawEscrow({
          destinationAddress: borrowerXrpAddress,
          drawAmountUsd: draw.net_amount ?? draw.amount,
          drawRequestId: params.id,
          projectId: draw.project_id,
        })
        updates.escrow_sequence     = escrow.escrowSequence
        updates.escrow_txn_hash     = escrow.txnHash
        updates.escrow_finish_after = escrow.finishAfter.toISOString()
        console.log(`[XRPL] EscrowCreate OK — seq ${escrow.escrowSequence} hash ${escrow.txnHash}`)
      } else {
        console.log('[XRPL] Not configured — approving draw without escrow')
      }
    } catch (xrplError) {
      // Never record an approval the ledger does not back: the draw stays as
      // it was and the lender sees why.
      const message = xrplError instanceof Error ? xrplError.message : String(xrplError)
      console.error('[XRPL] EscrowCreate failed — draw not approved:', message.slice(0, 300))
      await admin.from('draw_requests').update({ status: draw.status, approved_by: null })
        .eq('id', params.id).eq('status', 'approved').is('escrow_sequence', null)
      return NextResponse.json(
        { error: `The escrow could not be created on the XRP Ledger, so the draw was not approved. ${message.slice(0, 200)}` },
        { status: 502 }
      )
    }

    // Draw-level XRPL record: the EscrowCreate TX hash above is the record.
    // No separate NFT needed per draw — that would be redundant with the escrow.
    // The loan-level NFT (minted at project origination) is the digital title.
  }

  // ─── FUND: Manual lender-triggered fund ────────────────────────────────────
  // NOTE: Draws with both on-ledger conditions met (inspection credential NFT +
  // lien waiver NFT) are automatically funded by the Verification Orchestrator
  // (lib/xrpl/orchestrator.ts) without requiring this manual path.
  // This path remains as a fallback for draws without on-ledger NFTs.
  if (body.status === 'funded') {
    // Guard: prevent double-funding if the orchestrator already auto-funded this draw
    if (draw.status === 'funded') {
      console.log(`[Draws] Draw ${params.id} is already funded — skipping duplicate fund request`)
      return NextResponse.json({ data: draw })
    }

    // A dollar-token draw is released only by the Verification Orchestrator,
    // once the inspection and the lien waiver are both recorded. That is what
    // the lender signed for, so there is no manual release.
    if (isTokenMethod((draw as any).settlement_method)) {
      return NextResponse.json(
        { error: 'This draw releases automatically once the inspection and the lien waiver are both recorded' },
        { status: 409 }
      )
    }

    // Releasing by hand is still a release: both conditions must be recorded.
    {
      const { data: passed } = await admin.from('inspections').select('id')
        .eq('draw_request_id', params.id).eq('status', 'passed').not('credential_nft_id', 'is', null).limit(1)
      if (!passed?.length || !draw.lien_waiver_nft_id) {
        return NextResponse.json({ error: 'A draw is released only once the inspection and the lien-waiver confirmation are both recorded' }, { status: 409 })
      }
    }
    // The pilot stands in for a payment with 1 test XRP. Off the test network
    // that would record a real draw as paid when no money moved.
    {
      const { onTestNetwork } = await import('@/lib/network')
      if (!onTestNetwork()) {
        return NextResponse.json(
          { error: 'This project is on the pilot method, which only runs on the test network. Choose a dollar-token method for it before releasing.' },
          { status: 409 }
        )
      }
    }

    updates.funded_at = new Date().toISOString()

    try {
      const { isXrplConfigured } = await import('@/lib/xrpl/escrow')
      const { releaseDraw } = await import('@/lib/xrpl/release')

      if (isXrplConfigured() && draw.escrow_sequence != null) {
        const finish = await releaseDraw(draw as any, 'manual')
        updates.escrow_finish_hash = finish.txnHash
        console.log(`[XRPL] EscrowFinish OK — hash ${finish.txnHash}`)
      }
    } catch (xrplError) {
      // Never mark a draw funded when the release did not happen: tell
      // Building Block, leave the draw approved, and show the lender why.
      const message = xrplError instanceof Error ? xrplError.message : String(xrplError)
      console.error('[XRPL] EscrowFinish failed — draw not funded:', message.slice(0, 300))
      try {
        const { sendBuildingBlockWebhook } = await import('@/lib/webhooks/building-block')
        await sendBuildingBlockWebhook({
          event:      'escrow_failed',
          bc_draw_id: params.id,
          error:      message.slice(0, 500),
          trigger:    'manual',
          failed_at:  new Date().toISOString(),
        })
      } catch (wErr) {
        console.warn('[BB webhook] escrow_failed dispatch failed:', wErr)
      }
      return NextResponse.json(
        { error: `The escrow could not be released on the XRP Ledger, so the draw was not marked funded. ${message.slice(0, 200)}` },
        { status: 502 }
      )
    }

    // The release went through (or no escrow applies). Funded, and counted
    // against the loan, in one database step that only one caller can win;
    // then the same announcement the automatic release makes (fee line,
    // email, notices, Building Block).
    const { data: won, error: fundErr } = await admin.rpc('mark_draw_funded', {
      p_draw_id: params.id,
      // What the draw pays out: its net. Retainage held back is not drawn.
      p_amount: draw.net_amount ?? draw.amount,
      p_changes: {
        funded_at: updates.funded_at, reviewed_at: updates.reviewed_at,
        ...(updates.escrow_finish_hash ? { escrow_finish_hash: updates.escrow_finish_hash } : {}),
      },
    })
    if (fundErr) return NextResponse.json({ error: `The release went through on the ledger but the draw could not be recorded as funded: ${fundErr.message}` }, { status: 500 })
    if (won !== true) {
      return NextResponse.json({ error: 'This draw changed while you were deciding. Reload and try again.' }, { status: 409 })
    }
    const { announceRelease } = await import('@/lib/xrpl/orchestrator')
    await announceRelease(admin, params.id, 'manual')
    const { data: fundedDraw } = await admin.from('draw_requests').select('*').eq('id', params.id).single()
    return NextResponse.json({ data: fundedDraw })
  }

  // ─── HELD ──────────────────────────────────────────────────────────────────
  if (body.status === 'held') {
    updates.hold_reason = body.hold_reason ?? body.notes ?? null
  }

  // ─── DECLINE ───────────────────────────────────────────────────────────────
  if (body.status === 'declined') {
    updates.declined_by = user.id
  }

  // Apply updates, only if the draw is still in the state this decision was
  // made on (two people, or two clicks, deciding at once: one wins).
  let write = admin
    .from('draw_requests')
    .update(updates)
    .eq('id', params.id)
    .eq('status', claimedApproval ? 'approved' : draw.status)
  // A dollar-token draw is approved only while the lender's lock still stands
  // (they may have withdrawn it a moment ago on the Funding page).
  if (body.status === 'approved' && isTokenMethod((draw.projects as any)?.settlement_method)) {
    write = write.eq('settlement_state', 'locked')
  }
  const { data: updated, error } = await write.select().maybeSingle()

  if (error) return NextResponse.json({ error: error.message }, { status: 400 })
  if (!updated) {
    return NextResponse.json({ error: 'This draw changed while you were deciding. Reload and try again.' }, { status: 409 })
  }

  // ─── BB webhooks — per §4 of the BB↔BC integration spec ──────────────
  try {
    const { sendBuildingBlockWebhook } = await import('@/lib/webhooks/building-block')

    if (body.status === 'approved') {
      await sendBuildingBlockWebhook({
        event:               'draw_approved',
        bc_draw_id:          params.id,
        // Amounts in USD — never XRP or drops
        amount:              updated.amount,
        net_amount:          updated.net_amount ?? updated.amount,
        escrow_txn_hash:     updated.escrow_txn_hash     ?? null,
        xrpl_sequence:       updated.escrow_sequence     ?? null,
        escrow_finish_after: updated.escrow_finish_after ?? null,
        // Dollar-token draws: what the lender actually signed for (less than
        // the net when a payee is on hold). Null on the pilot method.
        settlement_method:   updated.settlement_method ?? null,
        escrow_amount:       isTokenMethod(updated.settlement_method) ? updated.settlement_amount ?? null : null,
        approved_by:         (profile?.role === 'lender' ? user.email : null) ?? user.id,
        approved_at:         updates.reviewed_at,
      })
    }

    if (body.status === 'held') {
      await sendBuildingBlockWebhook({
        event:      'draw_held',
        bc_draw_id: params.id,
        reason:     body.hold_reason ?? body.notes ?? null,
        decided_by: user.id,
        decided_at: updates.reviewed_at,
      })
    }

    if (body.status === 'declined') {
      await sendBuildingBlockWebhook({
        event:      'draw_declined',
        bc_draw_id: params.id,
        reason:     body.decline_reason ?? body.notes ?? null,
        decided_by: user.id,
        decided_at: updates.reviewed_at,
      })
    }

    // waiver_nft_minted is fired later (in the async IIFE below) after NFT minting.
    // A funded draw never reaches here: its release is announced above.
  } catch (webhookErr) {
    console.warn('[BB webhook] dispatch failed (non-fatal):', webhookErr instanceof Error ? webhookErr.message : webhookErr)
  }

  // Activity log
  await supabase.from('activity_log').insert({
    project_id: updated.project_id,
    user_id: user.id,
    action: `draw_${body.status ?? 'updated'}`,
    entity_type: 'draw_request',
    entity_id: params.id,
    details: {
      status: body.status,
      ...(body.status === 'approved' && updated.escrow_txn_hash
        ? { xrpl_escrow_hash: updated.escrow_txn_hash, xrpl_sequence: updated.escrow_sequence }
        : {}),
      ...(body.lien_waiver === true ? { lien_waiver_confirmed: true } : {}),
    },
  })

  // ── Transactional emails ─────────────────────────────────────────────────
  try {
    // Fetch borrower email + name, lender name, and project details
    const { data: project } = await supabase
      .from('projects')
      .select(`
        name, loan_amount, amount_drawn,
        borrowers(email, company_name, profile_id),
        lenders(company_name, profile_id)
      `)
      .eq('id', updated.project_id)
      .single()

    const borrowerRow = project?.borrowers as any
    const lenderRow   = project?.lenders as any

    // Get borrower auth email from profiles (more reliable than borrowers.email)
    let borrowerEmail: string | null = null
    let borrowerName  = 'Borrower'
    if (borrowerRow?.profile_id) {
      const { data: bp } = await admin
        .from('profiles').select('email, full_name, company_name').eq('id', borrowerRow.profile_id).single()
      borrowerEmail = bp?.email ?? borrowerRow.email ?? null
      borrowerName  = bp?.full_name ?? bp?.company_name ?? borrowerRow.company_name ?? 'Borrower'
    }

    const lenderName = lenderRow?.company_name ?? 'your lender'

    if (borrowerEmail && project) {
      if (body.status === 'approved') {
        const { subject, html } = drawApprovedEmail({
          borrowerName,
          lenderName,
          projectName: project.name,
          drawAmount: draw.amount,
          escrowTxnHash: updated.escrow_txn_hash ?? null,
        })
        await sendEmail({ to: borrowerEmail, subject, html })

      } else if (body.status === 'declined') {
        const { subject, html } = drawDeclinedEmail({
          borrowerName,
          lenderName,
          projectName: project.name,
          drawAmount: draw.amount,
          // body.decline_reason is the authoritative field; body.notes is a fallback
          declineNotes: body.decline_reason ?? body.notes ?? null,
        })
        await sendEmail({ to: borrowerEmail, subject, html })

      }
    }

    // ── In-app notifications for borrower ───────────────────────────────────
    const borrowerProfileId = borrowerRow?.profile_id
    if (borrowerProfileId) {
      const fmt = (n: number) =>
        new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n)

      const notifMap: Record<string, { type: string; title: string; body: string }> = {
        approved: {
          type: 'draw_approved',
          title: 'Draw Request Approved ✓',
          body: `Draw ${updated.request_number} for ${fmt(draw.amount)} has been approved by ${lenderName}.`,
        },
        held: {
          type: 'draw_held',
          title: 'Draw Request On Hold',
          body: body.hold_reason
            ? `Draw ${updated.request_number} has been placed on hold. Reason: ${body.hold_reason}`
            : `Draw ${updated.request_number} has been placed on hold by ${lenderName}. Contact them for details.`,
        },
        declined: {
          type: 'draw_declined',
          title: 'Draw Request Not Approved',
          body: body.decline_reason
            ? `Draw ${updated.request_number} was not approved. Reason: ${body.decline_reason}`
            : `Draw ${updated.request_number} was not approved. Contact ${lenderName} for details.`,
        },
      }
      const notif = notifMap[body.status]
      if (notif) {
        await supabase.from('notifications').insert({
          user_id: borrowerProfileId,
          ...notif,
          link: '/borrower',
        })
      }
    }
  } catch (emailErr) {
    console.warn('[Email] draw status email/notification skipped:', emailErr instanceof Error ? emailErr.message : emailErr)
  }

  // ── Approved after a condition was already met ───────────────────────────────
  // (An inspection can pass, and the lender can confirm waivers, before the
  // approval.) Nothing else would look at the draw again, so a fresh run does:
  // it records anything not yet on the ledger and releases if both are there.
  if (body.status === 'approved' && ((draw as any).inspection_done || (draw as any).lien_waiver_confirmed_at)) {
    waitUntil((async () => {
      try { const { continueInNewRun } = await import('@/lib/xrpl/orchestrator'); await continueInNewRun(params.id, 0) }
      catch (err) { console.warn('[Draws] follow-on check after approval could not be started:', err instanceof Error ? err.message : err) }
    })())
  }

  // ── The lender confirmed the lien waivers ────────────────────────────────────
  // The confirmation is on the draw (lien_waiver_confirmed_at, written above).
  // Recording it on the ledger, re-doing an inspection record that failed to
  // write, and releasing the draw if both conditions are now recorded all
  // happen in one place (lib/xrpl/conditions.ts), after the response, with
  // the time this request has left. If it is cut short, "Check again" and the
  // daily check pick up exactly where it stopped.
  if (body.lien_waiver === true && updated.status === 'approved') {
    waitUntil((async () => {
      try {
        const { checkConditions } = await import('@/lib/xrpl/conditions')
        const r = await checkConditions(admin, params.id, { deadline: startedAt + 55 * 1000 })
        console.log(`[Draws] After the lien-waiver confirmation on ${params.id}: released=${r.released}${r.reason ? ` (${r.reason})` : ''}`)
      } catch (err) {
        console.warn('[Draws] Lien-waiver record / release check failed (non-fatal):', err instanceof Error ? err.message : err)
      }
    })())
  }

  return NextResponse.json({ data: updated })
}

// Never keep a copy of a database, ledger, email or webhook answer. Without
// this, Next.js stores the answers of calls made in a GET handler that reads
// no cookie for a year, and the next run acts on the stale copy.
export const fetchCache = 'force-no-store'
