/**
 * Public API for the inspector portal — no auth required.
 * Only the inspection token grants access.
 *
 * Inspectors have no session and anon has no access to inspections
 * (migration 016), so both handlers use the service role. The token lookup
 * comes first and everything after it is scoped to the inspection it found;
 * PATCH writes nothing until that inspection is confirmed pending.
 *
 * When an inspection passes (status → 'passed'):
 *   1. Mints an XLS-20 Inspector Credential NFT on XRPL (Patent §III)
 *   2. Stores the NFT ID on the inspection record
 *   3. Runs the Verification Orchestrator (Patent §V)
 *      → If lien waiver NFT is also present, auto-releases escrow
 */
import { createClient } from '@supabase/supabase-js'
import { NextRequest, NextResponse } from 'next/server'
import { waitUntil } from '@vercel/functions'
import { sendEmail } from '@/lib/email/send'
import { inspectionPassedEmail, inspectionFailedEmail } from '@/lib/email/templates'

export const runtime = 'nodejs'
export const maxDuration = 60

function getServiceClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url) throw new Error('NEXT_PUBLIC_SUPABASE_URL is not set')
  if (!key) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set')
  return createClient(url, key)
}

// ─── GET /api/inspections/[token] ─────────────────────────────────────────────
// Returns the inspection + associated project + draw info
// (no sensitive borrower/lender data exposed)
export async function GET(
  _request: NextRequest,
  { params }: { params: { token: string } }
) {
  const supabase = getServiceClient()

  const { data: inspection, error } = await supabase
    .from('inspections')
    .select(`
      id, status, notes, submitted_at, scheduled_date,
      inspector_name, inspector_email,
      draw_requests (
        request_number, amount, phase, purpose, description
      ),
      projects (
        name, address, city, state, zip
      )
    `)
    .eq('token', params.token)
    .single()

  if (error || !inspection) {
    return NextResponse.json({ error: 'Inspection not found' }, { status: 404 })
  }

  return NextResponse.json({ data: inspection })
}

// ─── PATCH /api/inspections/[token] ───────────────────────────────────────────
// Inspector submits their result
export async function PATCH(
  request: NextRequest,
  { params }: { params: { token: string } }
) {
  const startedAt = Date.now()
  const supabase = getServiceClient()

  // Verify token exists and is still pending
  const { data: inspection, error: fetchErr } = await supabase
    .from('inspections')
    .select('id, status, draw_request_id')
    .eq('token', params.token)
    .single()

  if (fetchErr || !inspection) {
    return NextResponse.json({ error: 'Inspection not found' }, { status: 404 })
  }

  if (inspection.status !== 'pending') {
    return NextResponse.json(
      { error: `Inspection already ${inspection.status}` },
      { status: 409 }
    )
  }

  const body = await request.json()
  const { status, notes } = body

  if (!status || !['passed', 'failed'].includes(status)) {
    return NextResponse.json({ error: 'status must be "passed" or "failed"' }, { status: 400 })
  }

  // Only while still pending, so a second submit or BB anchoring the same
  // inspection (anchorBbInspection) can't overwrite a result that landed first
  const { data: updated, error: updateErr } = await supabase
    .from('inspections')
    .update({
      status,
      notes: notes?.trim() || null,
      submitted_at: new Date().toISOString(),
    })
    .eq('id', inspection.id)
    .eq('status', 'pending')
    .select()
    .maybeSingle()

  if (updateErr) {
    return NextResponse.json({ error: updateErr.message }, { status: 500 })
  }
  if (!updated) {
    return NextResponse.json({ error: 'Inspection already submitted' }, { status: 409 })
  }

  // If inspection passed, mark the draw's inspection_done flag
  if (status === 'passed') {
    await supabase
      .from('draw_requests')
      .update({ inspection_done: true })
      .eq('id', inspection.draw_request_id)
  }

  // Notify admins via activity log
  try {
    await supabase.from('activity_log').insert({
      action: status === 'passed' ? 'inspection_passed' : 'inspection_failed',
      details: {
        inspection_id: inspection.id,
        draw_request_id: inspection.draw_request_id,
        notes: notes?.trim() || null,
      },
    })
  } catch { /* non-fatal */ }

  // ── In-app + email notifications: borrower (pass/fail) + lender (pass only) ──
  try {
    const fmt = (n: number) =>
      new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n)

    // Fetch draw + project + borrower + lender profile data
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: drawCtx } = await (supabase as any)
      .from('draw_requests')
      .select(`
        request_number, amount, phase, purpose,
        projects (
          name,
          borrowers ( profile_id, email, company_name ),
          lenders   ( profile_id )
        )
      `)
      .eq('id', (inspection as any).draw_request_id)
      .single()

    const project      = (drawCtx as any)?.projects
    const borrowerRow  = project?.borrowers
    const lenderRow    = project?.lenders
    const drawNumber   = (drawCtx as any)?.request_number ?? '—'
    const drawAmount   = (drawCtx as any)?.amount ?? 0
    const phase        = (drawCtx as any)?.phase ?? (drawCtx as any)?.purpose ?? null
    const projectName  = project?.name ?? 'your project'

    // Get borrower email from profiles table
    let borrowerEmail: string | null = null
    let borrowerName = 'Borrower'
    if (borrowerRow?.profile_id) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: bp } = await (supabase as any)
        .from('profiles').select('email, full_name, company_name').eq('id', borrowerRow.profile_id).single()
      borrowerEmail = (bp as any)?.email ?? borrowerRow.email ?? null
      borrowerName  = (bp as any)?.full_name ?? (bp as any)?.company_name ?? borrowerRow.company_name ?? 'Borrower'
    }

    // In-app: notify borrower of inspection result
    if (borrowerRow?.profile_id) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (supabase as any).from('notifications').insert({
        user_id: borrowerRow.profile_id,
        type: status === 'passed' ? 'inspection_passed' : 'inspection_failed',
        title: status === 'passed'
          ? '✓ Inspection Passed'
          : 'Inspection Not Passed',
        body: status === 'passed'
          ? `Inspection for Draw #${drawNumber} on ${projectName} passed. Your lender will confirm the lien waiver to complete dual-condition release.`
          : `Inspection for Draw #${drawNumber} on ${projectName} was not approved${notes ? `: ${notes.trim()}` : '. Contact your lender for next steps.'}`,
        link: '/borrower',
      })
    }

    // In-app: notify lender when inspection PASSES — they need to confirm lien waiver next
    if (status === 'passed' && lenderRow?.profile_id) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (supabase as any).from('notifications').insert({
        user_id: lenderRow.profile_id,
        type: 'inspection_condition_met',
        title: '⬡ Condition 1 Satisfied — Action Required',
        body: `Inspector credential NFT minted for Draw #${drawNumber} (${fmt(drawAmount)}) on ${projectName}. Confirm the lien waiver to trigger dual-condition auto-release.`,
        link: '/lender/approvals',
      })
    }

    // Email borrower
    if (borrowerEmail && drawCtx) {
      try {
        if (status === 'passed') {
          const { subject, html } = inspectionPassedEmail({
            borrowerName,
            projectName,
            drawNumber,
            drawAmount,
            inspectorName: (updated as any).inspector_name ?? null,
            phase,
          })
          await sendEmail({ to: borrowerEmail, subject, html })
        } else {
          const { subject, html } = inspectionFailedEmail({
            borrowerName,
            projectName,
            drawNumber,
            drawAmount,
            inspectorName: (updated as any).inspector_name ?? null,
            notes: notes?.trim() ?? null,
          })
          await sendEmail({ to: borrowerEmail, subject, html })
        }
      } catch (emailErr) {
        console.warn('[Inspections] Email send failed (non-fatal):', emailErr instanceof Error ? emailErr.message : emailErr)
      }
    }
  } catch (notifErr) {
    console.warn('[Inspections] Notification block failed (non-fatal):', notifErr instanceof Error ? notifErr.message : notifErr)
  }

  // ── On-ledger credential NFT + Orchestrator (Patent §III + §V) ──────────────
  // Only runs when inspection passes — failed inspections do not trigger NFT mint
  if (status === 'passed') {
    // After the response under waitUntil — doesn't block the inspector's portal,
    // and Vercel keeps the function alive until the chain finishes.
    // Non-fatal: any failure is logged but does not fail the inspection submission
    waitUntil((async () => {
      try {
        const { isXrplConfigured, mintInspectorCredentialNFT } = await import('@/lib/xrpl/escrow')
        const { runOrchestrator } = await import('@/lib/xrpl/orchestrator')

        let credentialNftId: string | null = null
        let credentialNftHash: string | null = null

        // Step 1: Fetch draw + project context for NFT metadata
        const { data: drawData } = await supabase
          .from('draw_requests')
          .select('request_number, amount, phase, purpose, project_id, projects(name)')
          .eq('id', inspection.draw_request_id)
          .single()

        if (isXrplConfigured() && drawData) {
          // Step 2: Mint Inspector Credential NFT (XLS-20, taxon 3)
          const nft = await mintInspectorCredentialNFT({
            drawRequestId: inspection.draw_request_id,
            inspectionId: inspection.id,
            passedAt: updated.submitted_at ?? new Date().toISOString(),
          })

          credentialNftId   = nft.nftTokenId
          credentialNftHash = nft.txnHash
          console.log(`[Inspections] Credential NFT minted — ID ${nft.nftTokenId} hash ${nft.txnHash}`)

          // Step 3: Store NFT fields on inspection record
          await supabase
            .from('inspections')
            .update({
              credential_nft_id:        credentialNftId,
              credential_nft_hash:      credentialNftHash,
              credential_nft_minted_at: new Date().toISOString(),
            })
            .eq('id', inspection.id)

          // BB webhook: inspector NFT minted
          try {
            const { sendBuildingBlockWebhook } = await import('@/lib/webhooks/building-block')
            await sendBuildingBlockWebhook({
              event: 'inspector_nft_minted',
              bc_draw_id: inspection.draw_request_id,
              nft_token_id: credentialNftId,
              nft_txn_hash: credentialNftHash,
              minted_at:    new Date().toISOString(),
              inspector_name: updated.inspector_name,
              taxon:        3,
            })
          } catch (webhookErr) {
            console.warn('[BB webhook] inspector_nft_minted dispatch failed:', webhookErr)
          }
        } else if (!isXrplConfigured()) {
          console.log('[Inspections] XRPL not configured — skipping credential NFT mint')
        }

        // Step 4: Run Verification Orchestrator — checks if lien waiver NFT
        // is also present and auto-releases escrow if dual-condition is satisfied.
        // On release it sends BB escrow_released (with payments[]) and
        // payment_confirmed itself — the same payload as the lien waiver path.
        const orchResult = await runOrchestrator(inspection.draw_request_id, { deadline: startedAt + 55 * 1000 })
        console.log(
          `[Inspections] Orchestrator result for draw ${inspection.draw_request_id}:`,
          `conditions=${orchResult.conditionsMet}`,
          orchResult.escrowFinished ? `auto-funded! hash=${orchResult.finishHash}` : orchResult.reason
        )
      } catch (err) {
        console.warn(
          '[Inspections] NFT/Orchestrator non-fatal error:',
          err instanceof Error ? err.message : err
        )
      }
    })())
  }

  return NextResponse.json({ data: updated })
}
