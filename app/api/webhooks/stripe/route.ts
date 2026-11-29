import { NextRequest, NextResponse } from 'next/server'
import { serviceClient } from '@/lib/supabase/service'
import { verifyStripeWebhook } from '@/lib/stripe'
import { alertOwner } from '@/lib/alerts'
import { applyStripePaid, tellLenderPaymentFailed } from '@/lib/billing'

// Stripe tells BuildChain what happened to a fee invoice and to the money.
//
//   invoice.paid             mark our invoice paid (the rules are in lib/billing.ts)
//   invoice.payment_failed   tell the lender and the owner; the invoice stays due
//   charge.dispute.created   tell the owner: a payer disputed a payment with their bank
//   payout.paid / .failed    tell the owner money is on its way to the bank, or was sent back
//
// Only a request signed with this endpoint's Stripe signing secret is believed.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const usdCents = (n: unknown) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(Number(n ?? 0) / 100)
const day = (unix: unknown) => new Date(Number(unix ?? 0) * 1000).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })

export async function POST(req: NextRequest) {
  const raw = await req.text()
  const event = verifyStripeWebhook(raw, req.headers.get('stripe-signature'))
  if (!event) return NextResponse.json({ error: 'Signature not accepted' }, { status: 400 })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const o = event.data.object as any
  const test = o?.livemode === false ? ' (Stripe test mode: no real money)' : ''
  const tell = async (kind: 'attention' | 'info', title: string, body: string, details: Record<string, unknown>) => {
    try { await alertOwner({ kind, title, body, link: '/admin/fees', details }) } catch { /* nothing more to do */ }
  }

  if (event.type === 'invoice.paid') {
    // A database failure is answered with an error so Stripe sends it again.
    if (await applyStripePaid(serviceClient(), o) === 'retry') return NextResponse.json({ error: 'Could not record the payment' }, { status: 500 })
  } else if (event.type === 'invoice.payment_failed' && o?.metadata?.bc_invoice_id) {
    const admin = serviceClient()
    const { data: ours } = await admin.from('fee_invoices').select('id, number, status, amount_due, bill_to_name, bill_to_email, stripe_invoice_id, stripe_hosted_url, due_at')
      .eq('id', o.metadata.bc_invoice_id).maybeSingle()
    if (ours && ours.stripe_invoice_id === o.id && ours.status === 'sent') {
      const told = await tellLenderPaymentFailed(ours)
      await tell('attention', `A payment for invoice ${ours.number} did not go through${test}`,
        `${ours.bill_to_name ?? 'The lender'} tried to pay invoice ${ours.number} and the payment failed or was returned by their bank. The invoice is still due. ${told ? 'They were emailed a link to pay again.' : 'They could not be emailed; you may want to contact them.'}`,
        { stripe_invoice: o.id, invoice: ours.id })
    }
  } else if (event.type === 'charge.dispute.created') {
    await tell('attention', `A payment of ${usdCents(o?.amount)} was disputed${test}`,
      'A payer told their bank or card company that a payment to BuildChain was not valid. Stripe holds the money until it is settled and gives a date to answer by. Open Stripe, then Disputes.',
      { stripe_dispute: o?.id, stripe_charge: o?.charge, reason: o?.reason })
  } else if (event.type === 'payout.paid') {
    await tell('info', `Stripe sent ${usdCents(o?.amount)} to the company bank account${test}`,
      `Stripe paid out ${usdCents(o?.amount)}. It should show in the bank account on or about ${day(o?.arrival_date)}.`,
      { stripe_payout: o?.id })
  } else if (event.type === 'payout.failed') {
    await tell('attention', `A Stripe payout of ${usdCents(o?.amount)} to the bank did not go through${test}`,
      'The bank sent the money back to Stripe, usually because the bank account details in Stripe are wrong or the account is closed. Open Stripe, then Balances, then Payouts, and check the bank account.',
      { stripe_payout: o?.id, reason: o?.failure_message ?? o?.failure_code })
  }
  // Every other event, and a repeat of one already handled, is acknowledged.
  return NextResponse.json({ received: true })
}

// Never keep a copy of a database, ledger, email or webhook answer. Without
// this, Next.js stores the answers of calls made in a GET handler that reads
// no cookie for a year, and the next run acts on the stale copy.
export const fetchCache = 'force-no-store'
