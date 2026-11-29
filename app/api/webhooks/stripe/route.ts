import { NextRequest, NextResponse } from 'next/server'
import { serviceClient } from '@/lib/supabase/service'
import { verifyStripeWebhook } from '@/lib/stripe'
import { onTestNetwork } from '@/lib/network'
import { alertOwner } from '@/lib/alerts'

// Stripe tells BuildChain when a fee invoice has been paid.
//
// Only a request signed with this endpoint's Stripe signing secret is
// believed. An invoice is marked paid only if Stripe's invoice id is the one
// BuildChain stored for it when it was sent, it is still "sent", and the
// amount Stripe collected is the amount due. Anything else that names one of
// our invoices is put in front of the owner instead of being dropped.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest) {
  const raw = await req.text()
  const event = verifyStripeWebhook(raw, req.headers.get('stripe-signature'))
  if (!event) return NextResponse.json({ error: 'Signature not accepted' }, { status: 400 })

  if (event.type === 'invoice.paid') {
    const inv = event.data.object as { id?: string; metadata?: Record<string, string>; amount_paid?: number; total?: number; amount_remaining?: number; livemode?: boolean }
    // "Paid" means the whole invoice is settled. Part of it can come from a
    // credit balance the customer holds in Stripe, so the card amount alone
    // (amount_paid) can be less than the invoice: what must match is the
    // invoice's total, with nothing left owing.
    const billed = Number(inv.total ?? inv.amount_paid)
    const fromCredit = Math.max(0, billed - Number(inv.amount_paid ?? billed))
    const bcId = inv.metadata?.bc_invoice_id
    if (inv.id && bcId) {
      const admin = serviceClient()
      const { data: ours, error: readErr } = await admin.from('fee_invoices')
        .select('id, number, status, amount_due, stripe_invoice_id').eq('id', bcId).maybeSingle()
      // A database failure is answered with an error so Stripe sends it again.
      if (readErr) return NextResponse.json({ error: 'Could not read the invoice' }, { status: 500 })
      const warn = async (title: string, body: string) => {
        try { await alertOwner({ title, body, link: '/admin/fees', details: { stripe_invoice: inv.id, invoice: bcId } }) } catch { /* nothing more to do */ }
      }
      if (!ours || ours.stripe_invoice_id !== inv.id) {
        await warn('Stripe reported a payment BuildChain cannot match', 'A Stripe invoice that names a BuildChain invoice was paid, but it is not the one on file for it. Nothing was marked paid. Look at it in Stripe.')
      } else if (inv.livemode === false && !onTestNetwork()) {
        await warn(`A test-mode payment was reported for invoice ${ours.number}`, 'Stripe\'s test mode reported this invoice paid. No real money moved, so it was not marked paid.')
      } else if (Math.round(Number(ours.amount_due) * 100) !== billed || Number(inv.amount_remaining ?? 0) !== 0) {
        await warn(`Invoice ${ours.number}: Stripe settled a different amount`, `Stripe reports an invoice of ${(billed / 100).toFixed(2)} with ${(Number(inv.amount_remaining ?? 0) / 100).toFixed(2)} still owing, against ${Number(ours.amount_due).toFixed(2)} due here. It was not marked paid. Look at it in Stripe.`)
      } else if (ours.status !== 'sent') {
        // A repeat of a notice already handled says "paid" here too: that one is expected and quiet.
        const { data: same } = await admin.from('fee_invoices').select('payment_reference').eq('id', bcId).single()
        if (!(ours.status === 'paid' && String(same?.payment_reference ?? '').includes(inv.id))) {
          await warn(`Invoice ${ours.number} was paid in Stripe but is "${ours.status}" here`, ours.status === 'paid'
            ? 'It was already marked paid here another way, so it may have been paid twice (once by transfer, once online). Check and refund one if so.'
            : 'It is not waiting for payment here, so the payment may need to be refunded in Stripe.')
        }
      } else {
        const { data: updated, error } = await admin.from('fee_invoices').update({
          status: 'paid', paid_at: new Date().toISOString(),
          payment_reference: `Stripe ${inv.id}${inv.livemode === false ? ' (test mode)' : ''}${fromCredit ? ` (${(fromCredit / 100).toFixed(2)} of it from the customer's credit balance in Stripe)` : ''}`,
        }).eq('id', bcId).eq('stripe_invoice_id', inv.id).eq('status', 'sent').select('id')
        if (error) return NextResponse.json({ error: 'Could not record the payment' }, { status: 500 })
        if (updated?.length) {
          await warn(`Invoice ${ours.number} was paid`, `Stripe reports invoice ${ours.number} paid${inv.livemode === false ? ' (test mode: no real money)' : ''}.${fromCredit ? ` ${(fromCredit / 100).toFixed(2)} of it came from the customer's credit balance in Stripe, the rest by payment.` : ''}`)
        }
      }
    }
  }
  // Every other event, and a repeat of one already handled, is acknowledged.
  return NextResponse.json({ received: true })
}

// Never keep a copy of a database, ledger, email or webhook answer. Without
// this, Next.js stores the answers of calls made in a GET handler that reads
// no cookie for a year, and the next run acts on the stale copy.
export const fetchCache = 'force-no-store'
