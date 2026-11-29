/**
 * Stripe invoicing for the protocol fee.
 *
 * BuildChain's own invoice (fee_invoices) stays the record. When Stripe is
 * set up, sending an invoice also creates the same invoice in Stripe so the
 * lender can pay it online, and Stripe tells us when it is paid
 * (app/api/webhooks/stripe). The daily billing job (lib/billing.ts) also asks
 * Stripe about every unpaid invoice, in case a notice was missed. Without
 * STRIPE_SECRET_KEY nothing here runs and invoices are marked paid by hand.
 *
 * Plain HTTPS calls, no SDK. Nothing here stores card or bank details: the
 * lender enters those on Stripe's own page.
 *
 * NOT YET PROVEN: written against Stripe's published API and not run against
 * a Stripe account (none exists yet). Prove it in Stripe's test mode first.
 */

import crypto from 'crypto'

// The end-to-end test rig stands in for Stripe on a developer's machine. On
// the hosted site (VERCEL is set there) this is always Stripe.
const API = (!process.env.VERCEL && process.env.STRIPE_API_BASE) || 'https://api.stripe.com/v1'

export function isStripeConfigured(): boolean {
  return !!process.env.STRIPE_SECRET_KEY
}

/** True when the configured key is a live (real money) key. */
export function stripeIsLive(): boolean {
  return (process.env.STRIPE_SECRET_KEY ?? '').startsWith('sk_live_') || (process.env.STRIPE_SECRET_KEY ?? '').startsWith('rk_live_')
}

function key(): string {
  const k = process.env.STRIPE_SECRET_KEY
  if (!k) throw new Error('Stripe is not set up (STRIPE_SECRET_KEY is missing)')
  // A live key takes real money. It is refused until that is switched on on purpose.
  if (stripeIsLive() && process.env.STRIPE_LIVE_ENABLED !== 'true') {
    throw new Error('A live Stripe key is configured but live billing is switched off (STRIPE_LIVE_ENABLED is not true)')
  }
  return k
}

type Params = Record<string, string | number | boolean | null | undefined>

async function call<T = Record<string, unknown>>(method: 'GET' | 'POST', path: string, params: Params = {}, idempotencyKey?: string): Promise<T> {
  const body = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined) body.append(k, String(v))
  const res = await fetch(`${API}${path}${method === 'GET' && body.toString() ? `?${body}` : ''}`, {
    method,
    headers: {
      Authorization: `Bearer ${key()}`,
      ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    ...(method === 'POST' ? { body: body.toString() } : {}),
    cache: 'no-store',
  })
  const json = await res.json().catch(() => null) as (T & { error?: { message?: string; code?: string } }) | null
  if (!res.ok || !json) {
    throw new Error(`Stripe refused the request (${res.status}${json?.error?.code ? `, ${json.error.code}` : ''}): ${String(json?.error?.message ?? 'no details').slice(0, 200)}`)
  }
  return json
}

export interface StripeInvoice {
  id: string
  status: string                       // draft | open | paid | uncollectible | void
  hosted_invoice_url: string | null
  amount_due: number                   // cents
  metadata?: Record<string, string>
}

/**
 * Create (or find) the Stripe invoice for one BuildChain invoice and open it
 * for payment. Safe to call again: every step carries a key derived from the
 * BuildChain invoice, so a repeat returns what the first call made.
 * Returns the Stripe invoice and the customer it belongs to.
 */
export async function openStripeInvoice(o: {
  invoiceId: string
  number: string
  amountDueUsd: number
  description: string
  dueDays: number
  customerId: string | null
  billTo: { name: string; email: string; address?: string | null }
  lenderId: string
  /** the Stripe invoice made on an earlier try, if one is on file */
  existingStripeInvoiceId?: string | null
}): Promise<{ invoice: StripeInvoice; customerId: string }> {
  const cents = Math.round(o.amountDueUsd * 100)
  if (!(cents > 0)) throw new Error('Nothing is due on this invoice, so there is nothing for Stripe to collect')

  // One Stripe invoice per BuildChain invoice, however many times this runs.
  if (o.existingStripeInvoiceId && o.customerId) {
    const existing = await call<StripeInvoice>('GET', `/invoices/${o.existingStripeInvoiceId}`)
    if (existing.status === 'open' || existing.status === 'paid') return { invoice: existing, customerId: o.customerId }
  }

  let customerId = o.customerId
  if (!customerId) {
    const customer = await call<{ id: string }>('POST', '/customers', {
      name: o.billTo.name, email: o.billTo.email,
      ...(o.billTo.address ? { 'address[line1]': o.billTo.address.slice(0, 200) } : {}),
      'metadata[bc_lender_id]': o.lenderId,
    }, `bc-customer-${o.lenderId}`)
    customerId = customer.id
  }

  const invoice = await call<StripeInvoice>('POST', '/invoices', {
    customer: customerId,
    collection_method: 'send_invoice',
    days_until_due: o.dueDays,
    auto_advance: false,                       // BuildChain decides when it is sent
    pending_invoice_items_behavior: 'exclude',
    description: `BuildChain invoice ${o.number}`,
    'metadata[bc_invoice_id]': o.invoiceId,
    'metadata[bc_invoice_number]': o.number,
  }, `bc-invoice-${o.invoiceId}`)

  if (invoice.status === 'draft') {
    await call('POST', '/invoiceitems', {
      customer: customerId, invoice: invoice.id, amount: cents, currency: 'usd', description: o.description.slice(0, 480),
    }, `bc-invoice-item-${o.invoiceId}`)
    const finalized = await call<StripeInvoice>('POST', `/invoices/${invoice.id}/finalize`, { auto_advance: false }, `bc-invoice-finalize-${o.invoiceId}`)
    return { invoice: finalized, customerId }
  }
  return { invoice, customerId }
}

/** A Stripe invoice as it stands now, with what has been settled on it. */
export interface StripeInvoiceState extends StripeInvoice {
  total?: number
  amount_paid?: number
  amount_remaining?: number
  livemode?: boolean
}
export async function readStripeInvoice(stripeInvoiceId: string): Promise<StripeInvoiceState> {
  return call<StripeInvoiceState>('GET', `/invoices/${stripeInvoiceId}`)
}

/** Void the Stripe copy of an invoice BuildChain has voided. A paid invoice cannot be voided. */
export async function voidStripeInvoice(stripeInvoiceId: string): Promise<void> {
  const current = await call<StripeInvoice>('GET', `/invoices/${stripeInvoiceId}`)
  if (current.status === 'void') return
  if (current.status === 'paid') throw new Error('This invoice has already been paid in Stripe, so it cannot be voided')
  if (current.status === 'draft') { await fetch(`${API}/invoices/${stripeInvoiceId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${key()}` } }); return }
  await call('POST', `/invoices/${stripeInvoiceId}/void`)
}

/**
 * Check that a webhook really came from Stripe: its signature is an HMAC of
 * "<timestamp>.<raw body>" under the endpoint's signing secret, and the
 * timestamp must be recent. Returns the parsed event, or null.
 */
export function verifyStripeWebhook(rawBody: string, signatureHeader: string | null): { id: string; type: string; data: { object: Record<string, unknown> } } | null {
  const secret = process.env.STRIPE_WEBHOOK_SECRET
  if (!secret || !signatureHeader) return null
  const parts = signatureHeader.split(',').map(p => p.trim().split('='))
  const t = parts.find(p => p[0] === 't')?.[1]
  const given = parts.filter(p => p[0] === 'v1').map(p => p[1])
  if (!t || !given.length) return null
  if (Math.abs(Date.now() / 1000 - Number(t)) > 5 * 60) return null
  const want = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex')
  const match = given.some(g => g.length === want.length && crypto.timingSafeEqual(Buffer.from(g), Buffer.from(want)))
  if (!match) return null
  try { return JSON.parse(rawBody) } catch { return null }
}
