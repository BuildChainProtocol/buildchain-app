import { NextRequest, NextResponse } from 'next/server'
import { serviceClient } from '@/lib/supabase/service'
import { verifyStripeWebhook } from '@/lib/stripe'

// Stripe tells BuildChain when a fee invoice has been paid.
//
// Only a request signed with this endpoint's Stripe signing secret is
// believed. An invoice is marked paid only if Stripe's invoice id is the one
// BuildChain stored for it when it was sent, and only from "sent".
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest) {
  const raw = await req.text()
  const event = verifyStripeWebhook(raw, req.headers.get('stripe-signature'))
  if (!event) return NextResponse.json({ error: 'Signature not accepted' }, { status: 400 })

  if (event.type === 'invoice.paid') {
    const inv = event.data.object as { id?: string; metadata?: Record<string, string>; amount_paid?: number; livemode?: boolean }
    const bcId = inv.metadata?.bc_invoice_id
    if (inv.id && bcId) {
      const admin = serviceClient()
      const { data: updated, error } = await admin.from('fee_invoices').update({
        status: 'paid', paid_at: new Date().toISOString(),
        payment_reference: `Stripe ${inv.id}${inv.livemode === false ? ' (test mode)' : ''}`,
      }).eq('id', bcId).eq('stripe_invoice_id', inv.id).eq('status', 'sent').select('id, number')
      // A database failure is answered with an error so Stripe sends it again.
      if (error) return NextResponse.json({ error: 'Could not record the payment' }, { status: 500 })
      if (updated?.length) {
        try {
          const { alertOwner } = await import('@/lib/alerts')
          await alertOwner({
            title: `Invoice ${updated[0].number} was paid`,
            body: `Stripe reports invoice ${updated[0].number} paid${inv.livemode === false ? ' (test mode: no real money)' : ''}.`,
            link: '/admin/fees', details: { stripe_invoice: inv.id },
          })
        } catch { /* the record is what matters */ }
      }
    }
  }
  // Every other event, and a repeat of one already handled, is acknowledged.
  return NextResponse.json({ received: true })
}
