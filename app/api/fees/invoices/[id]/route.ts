import { createClient } from '@/lib/supabase/server'
import { serviceClient } from '@/lib/supabase/service'
import { NextRequest, NextResponse } from 'next/server'
import { feeTerms } from '@/lib/fee-terms'
import { isStripeConfigured, voidStripeInvoice } from '@/lib/stripe'
import { sendInvoice } from '@/lib/billing'

// One fee invoice.
//   GET             the invoice with its lines (admin; or the lender it belongs to, once issued)
//   PATCH (admin)   { action: 'send' | 'mark_paid' | 'void', payment_reference? }
//
//   send       draft -> sent: stamps the invoice and due dates and emails the lender a link
//              (an invoice with nothing due goes out as a statement and is closed at once)
//   mark_paid  sent -> paid: records when, and the bank or Stripe reference
//   void       draft or sent -> void: frees its fee lines to be invoiced again
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/* eslint-disable @typescript-eslint/no-explicit-any */

export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const params = await ctx.params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  // Row-level security decides whether this caller may see it.
  const { data: invoice } = await supabase.from('fee_invoices').select('*, lenders ( company_name )').eq('id', params.id).maybeSingle()
  if (!invoice) return NextResponse.json({ error: 'Invoice not found' }, { status: 404 })
  const { data: lines } = await supabase.from('fee_accruals')
    .select('id, released_at, release_amount, rate_bps, fee_amount, waived, waiver_reason, projects ( name, loan_number ), draw_requests ( request_number )')
    .eq('invoice_id', params.id).order('released_at')
  return NextResponse.json({ invoice, lines: lines ?? [], terms: feeTerms() })
}

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const params = await ctx.params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  if ((profile as any)?.role !== 'admin') return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const body = await req.json().catch(() => ({}))
  const action = String(body?.action ?? '')
  const admin = serviceClient()
  const { data: inv } = await admin.from('fee_invoices').select('*').eq('id', params.id).maybeSingle()
  if (!inv) return NextResponse.json({ error: 'Invoice not found' }, { status: 404 })

  if (action === 'send') {
    const sent = await sendInvoice(admin, inv.id)
    if (!sent.ok) return NextResponse.json({ error: sent.error }, { status: sent.status })
    return NextResponse.json({ status: sent.status })
  }

  if (action === 'mark_paid') {
    if (inv.status !== 'sent') return NextResponse.json({ error: 'Only an invoice that has been sent can be marked paid' }, { status: 409 })
    const reference = typeof body?.payment_reference === 'string' ? body.payment_reference.trim().slice(0, 200) : ''
    if (!reference) return NextResponse.json({ error: 'Enter the payment reference (bank transfer or Stripe id)' }, { status: 400 })
    // Paid another way: its copy in Stripe is closed first, so the lender's
    // "pay online" link can no longer take the money a second time. If it
    // has already been paid there, Stripe says so and this stops.
    if (inv.stripe_invoice_id) {
      if (!isStripeConfigured()) {
        return NextResponse.json({ error: 'This invoice is open in Stripe, and Stripe is not set up on this site right now. Void it in Stripe first, so it cannot be paid twice, then mark it paid here.' }, { status: 409 })
      }
      try { await voidStripeInvoice(inv.stripe_invoice_id) }
      catch (err) { return NextResponse.json({ error: `Not marked paid. ${err instanceof Error ? err.message.slice(0, 200) : 'Stripe did not answer'}` }, { status: 409 }) }
    }
    const { error } = await admin.from('fee_invoices').update({
      status: 'paid', paid_at: new Date().toISOString(), payment_reference: reference,
    }).eq('id', inv.id).eq('status', 'sent')
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ status: 'paid' })
  }

  if (action === 'void') {
    if (!['draft', 'sent', 'void'].includes(inv.status)) return NextResponse.json({ error: `A ${inv.status} invoice cannot be voided` }, { status: 409 })
    if (inv.status === 'void') {
      // Voiding again only finishes freeing its lines, if that failed before.
      await admin.from('fee_accruals').update({ invoice_id: null }).eq('invoice_id', inv.id)
      return NextResponse.json({ status: 'void' })
    }
    // Its copy in Stripe goes first: if the lender has already paid there, it
    // cannot be voided here either.
    if (inv.stripe_invoice_id && !isStripeConfigured()) {
      return NextResponse.json({ error: 'This invoice is open in Stripe, and Stripe is not set up on this site right now. Void it in Stripe first, then void it here.' }, { status: 409 })
    }
    if (inv.stripe_invoice_id && isStripeConfigured()) {
      try { await voidStripeInvoice(inv.stripe_invoice_id) }
      catch (err) { return NextResponse.json({ error: `Not voided. ${err instanceof Error ? err.message.slice(0, 200) : 'Stripe did not answer'}` }, { status: 409 }) }
    }
    // Void first (a paid invoice can no longer be voided), then free its lines.
    const { data: voided, error } = await admin.from('fee_invoices').update({ status: 'void' })
      .eq('id', inv.id).in('status', ['draft', 'sent']).select('id')
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    if (!voided?.length) return NextResponse.json({ error: 'This invoice was just changed. Reload the page.' }, { status: 409 })
    const { error: freeErr } = await admin.from('fee_accruals').update({ invoice_id: null }).eq('invoice_id', inv.id)
    if (freeErr) return NextResponse.json({ error: `The invoice is void, but its fee lines could not be freed: ${freeErr.message}. Try voiding again.` }, { status: 500 })
    return NextResponse.json({ status: 'void' })
  }

  return NextResponse.json({ error: 'action must be send, mark_paid or void' }, { status: 400 })
}

// Never keep a copy of a database, ledger, email or webhook answer. Without
// this, Next.js stores the answers of calls made in a GET handler that reads
// no cookie for a year, and the next run acts on the stale copy.
export const fetchCache = 'force-no-store'
