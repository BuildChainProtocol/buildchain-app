/**
 * Fee billing, and the part of it that runs itself.
 *
 * The fee is normally taken on the ledger with each draw (lib/fees.ts) and
 * never reaches an invoice. What is here collects the rest: a fee that could
 * not be taken that way (a payee paid after the draw, no fee wallet set).
 *
 * The same steps a person takes on the admin Fees page live here, so the
 * daily billing job (app/api/cron/billing) can take them without anyone
 * signing in:
 *
 *   build    after a month ends, one invoice per lender with fees in it
 *   send     email it to the lender, with a pay link when Stripe is set up
 *   settle   mark it paid when Stripe says so (its notice, or asked again daily)
 *   remind   a week before the due date, then weekly once it is past due
 *   report   email the owner what went out, what came in and what is late
 *
 * BuildChain never holds card or bank details: the lender pays on Stripe's
 * page, and Stripe pays out to the company's bank account on its own schedule.
 */

import { INVOICE_DUE_DAYS } from '@/lib/fee-terms'
import { sendEmail } from '@/lib/email/send'
import { appUrl } from '@/lib/app-url'
import { alertOwner } from '@/lib/alerts'
import { onTestNetwork } from '@/lib/network'
import { isStripeConfigured, openStripeInvoice, readStripeInvoice } from '@/lib/stripe'

/* eslint-disable @typescript-eslint/no-explicit-any */
type Db = any

export type Result<T> = ({ ok: true } & T) | { ok: false; status: number; error: string; invoiceId?: string }

const DAY = 24 * 3600 * 1000
const money = (n: number) => Math.round(n * 100) / 100
const usd = (n: unknown) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(Number(n))
const esc = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const longDate = (d: Date | string) => new Date(d).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
/** "2026-10-01" -> "October 2026" */
const monthName = (day: string) => new Date(`${String(day).slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })

// ── Build ────────────────────────────────────────────────────────────────────

/**
 * Build one lender's invoice for a month that has ended ('YYYY-MM'). It
 * gathers that month's fee lines and any earlier line not yet on an invoice.
 * The invoice is a draft until it is sent. createdBy is the admin who asked,
 * or null when the billing job built it.
 */
export async function buildInvoice(admin: Db, o: { lenderId: string; month: string; createdBy: string | null }): Promise<Result<{ invoiceId: string; number: string }>> {
  const { lenderId, month } = o
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return { ok: false, status: 400, error: 'month must look like 2026-12' }
  const [y, m] = month.split('-').map(Number)
  const start = new Date(Date.UTC(y, m - 1, 1))
  const next = new Date(Date.UTC(y, m, 1))
  if (next.getTime() > Date.now()) return { ok: false, status: 409, error: 'That month is not over yet. Fees are invoiced after the month ends.' }

  const { data: lender } = await admin.from('lenders')
    .select('id, company_name, legal_name, billing_email, billing_address, email').eq('id', lenderId).maybeSingle()
  if (!lender) return { ok: false, status: 404, error: 'Lender not found' }

  const { data: existing } = await admin.from('fee_invoices').select('id, number, status')
    .eq('lender_id', lenderId).eq('period_start', start.toISOString().slice(0, 10)).neq('status', 'void').limit(1).maybeSingle()
  if (existing) return { ok: false, status: 409, error: `Invoice ${existing.number} already covers that month for this lender.`, invoiceId: existing.id }

  // This month's lines, and any earlier line not yet on an invoice (one
  // written late, after its own month was invoiced): nothing is left behind.
  const { data: lines } = await admin.from('fee_accruals')
    .select('id, release_amount, fee_amount, waived')
    .eq('lender_id', lenderId).eq('network', 'mainnet').lt('released_at', next.toISOString()).is('invoice_id', null).is('collected_at', null)
  const rows: any[] = lines ?? []
  if (!rows.length) return { ok: false, status: 409, error: 'No fee is waiting to be invoiced for this lender for that month or earlier. Fees taken on the ledger with their draw, and draws on the test network, are never invoiced.' }

  const feeTotal = money(rows.reduce((t, r) => t + Number(r.fee_amount), 0))
  const waivedTotal = money(rows.filter(r => r.waived).reduce((t, r) => t + Number(r.fee_amount), 0))
  const insertInvoice = (number: string) => admin.from('fee_invoices').insert({
    number, lender_id: lenderId,
    period_start: start.toISOString().slice(0, 10),
    period_end: new Date(next.getTime() - DAY).toISOString().slice(0, 10),
    released_total: money(rows.reduce((t, r) => t + Number(r.release_amount), 0)),
    fee_total: feeTotal, waived_total: waivedTotal, amount_due: money(feeTotal - waivedTotal),
    status: 'draft',
    bill_to_name: lender.legal_name ?? lender.company_name,
    bill_to_email: lender.billing_email ?? lender.email,
    bill_to_address: lender.billing_address,
    created_by: o.createdBy,
  }).select('id, number').single()

  // BC-2026-12-0001: the month, then the next number after the highest one
  // used for that month. Voided invoices stay on file, so a number is never
  // used twice. If someone else takes the number first, take the next.
  const prefix = `BC-${month}-`
  let invoice: any = null
  let error: any = null
  for (let attempt = 0; attempt < 5 && !invoice; attempt++) {
    const { data: used } = await admin.from('fee_invoices').select('number').like('number', `${prefix}%`)
    const highest = ((used ?? []) as any[]).reduce((top, r) => Math.max(top, parseInt(String(r.number).slice(prefix.length), 10) || 0), 0)
    const made = await insertInvoice(`${prefix}${String(highest + 1).padStart(4, '0')}`)
    invoice = made.data; error = made.error
    // 23505 on the number: try the next. On the lender-and-month rule: someone
    // else just built this invoice.
    if (error?.code === '23505' && String(error.message).includes('fee_invoices_lender_period_uniq')) {
      return { ok: false, status: 409, error: 'An invoice for that month was just created for this lender. Reload the page.' }
    }
    if (error && error.code !== '23505') break
  }
  if (error || !invoice) return { ok: false, status: 500, error: error?.message ?? 'The invoice could not be created' }

  // Only lines nobody else has invoiced in the meantime.
  const { data: linked, error: linkErr } = await admin.from('fee_accruals').update({ invoice_id: invoice.id })
    .in('id', rows.map(r => r.id)).is('invoice_id', null).select('id')
  if (linkErr || (linked ?? []).length !== rows.length) {
    await admin.from('fee_accruals').update({ invoice_id: null }).eq('invoice_id', invoice.id)
    await admin.from('fee_invoices').delete().eq('id', invoice.id)
    return { ok: false, status: 409, error: linkErr?.message ?? 'Some of these fee lines were just put on another invoice. Reload and try again.' }
  }
  return { ok: true, invoiceId: invoice.id, number: invoice.number }
}

// ── Send ─────────────────────────────────────────────────────────────────────

/**
 * Send a draft invoice: stamp its dates, open it in Stripe when Stripe is set
 * up, and email the lender. If any step fails it is put back to draft, never
 * "sent" when nothing was sent. An invoice with nothing due (every fee on it
 * waived) goes out as a statement and is closed at once.
 *
 * onlinePaymentRequired: the billing job sets this, so an invoice with money
 * due never goes out on its own without a way to pay it online.
 */
export async function sendInvoice(admin: Db, invoiceId: string, opts: { onlinePaymentRequired?: boolean } = {}): Promise<Result<{ status: 'sent' | 'paid' }>> {
  const { data: found } = await admin.from('fee_invoices').select('*').eq('id', invoiceId).maybeSingle()
  if (!found) return { ok: false, status: 404, error: 'Invoice not found' }
  let inv = found
  if (inv.status !== 'draft') return { ok: false, status: 409, error: `This invoice is already ${inv.status}` }

  // The billing details are the ones in force when the invoice is issued,
  // which is now: a billing email added after the draft was built is used.
  const { data: lender } = await admin.from('lenders')
    .select('company_name, legal_name, billing_email, billing_address, email, stripe_customer_id').eq('id', inv.lender_id).maybeSingle()
  if (lender) {
    const billTo = {
      bill_to_name: lender.legal_name ?? lender.company_name ?? inv.bill_to_name,
      bill_to_email: lender.billing_email ?? lender.email ?? inv.bill_to_email,
      bill_to_address: lender.billing_address ?? inv.bill_to_address,
    }
    if (billTo.bill_to_name !== inv.bill_to_name || billTo.bill_to_email !== inv.bill_to_email || billTo.bill_to_address !== inv.bill_to_address) {
      await admin.from('fee_invoices').update(billTo).eq('id', inv.id).eq('status', 'draft')
      inv = { ...inv, ...billTo }
    }
  }
  if (!inv.bill_to_email) return { ok: false, status: 409, error: 'This lender has no billing email on file. Add one on the lender\'s record, then send the invoice.' }
  // lib/email/send skips silently when email is not set up; an invoice must
  // never be recorded as sent when nothing went out.
  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) {
    return { ok: false, status: 503, error: 'Email is not set up on this site (RESEND_API_KEY or EMAIL_FROM is missing), so the invoice cannot be sent. It is still a draft.' }
  }
  const owes = Number(inv.amount_due) > 0
  if (owes && opts.onlinePaymentRequired && !isStripeConfigured()) {
    return { ok: false, status: 503, error: 'Stripe is not set up on this site, so the lender would have no way to pay online. It is still a draft; send it by hand from the Fees page, or connect Stripe.' }
  }

  const issued = new Date()
  const due = new Date(issued.getTime() + INVOICE_DUE_DAYS * DAY)
  // Claim it first, so two tries send one email.
  const { data: claimed, error } = await admin.from('fee_invoices').update({
    status: 'sent', issued_at: issued.toISOString(), due_at: due.toISOString(),
  }).eq('id', inv.id).eq('status', 'draft').select('id')
  if (error) return { ok: false, status: 500, error: error.message }
  if (!claimed?.length) return { ok: false, status: 409, error: 'This invoice was just sent or changed. Reload the page.' }
  const toDraft = () => admin.from('fee_invoices').update({ status: 'draft', issued_at: null, due_at: null }).eq('id', inv.id).eq('status', 'sent')

  // With Stripe set up, the same invoice is opened there so the lender can
  // pay it online. If Stripe refuses, nothing is sent and it stays a draft.
  let payUrl: string | null = null
  if (owes && isStripeConfigured()) {
    try {
      const opened = await openStripeInvoice({
        invoiceId: inv.id, number: inv.number, amountDueUsd: Number(inv.amount_due), dueDays: INVOICE_DUE_DAYS,
        description: `BuildChain protocol fee, ${inv.period_start} to ${inv.period_end}. Released ${usd(inv.released_total)}; fees ${usd(inv.fee_total)}; waived ${usd(inv.waived_total)}.`,
        customerId: lender?.stripe_customer_id ?? null, lenderId: inv.lender_id,
        billTo: { name: inv.bill_to_name ?? 'Lender', email: inv.bill_to_email, address: inv.bill_to_address },
        existingStripeInvoiceId: inv.stripe_invoice_id ?? null,
      })
      payUrl = opened.invoice.hosted_invoice_url
      await admin.from('lenders').update({ stripe_customer_id: opened.customerId }).eq('id', inv.lender_id)
      const { error: saveErr } = await admin.from('fee_invoices')
        .update({ stripe_invoice_id: opened.invoice.id, stripe_hosted_url: payUrl }).eq('id', inv.id)
      if (saveErr) throw new Error(saveErr.message)
    } catch (err) {
      await toDraft()
      return { ok: false, status: 502, error: `The invoice could not be opened in Stripe, so it was not sent. It is still a draft. ${err instanceof Error ? err.message.slice(0, 200) : ''}` }
    }
  }

  const went = await sendEmail({
    to: inv.bill_to_email,
    subject: owes
      ? `BuildChain invoice ${inv.number}: ${usd(inv.amount_due)} due ${longDate(due)}`
      : `BuildChain statement ${inv.number}: nothing to pay`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px">
      <h2 style="margin:0 0 8px">${owes ? 'Invoice' : 'Statement'} ${esc(inv.number)}</h2>
      <p>To ${esc(inv.bill_to_name)},</p>
      <p>Your BuildChain protocol fee ${owes ? 'invoice' : 'statement'} for ${esc(inv.period_start)} to ${esc(inv.period_end)} is ready.</p>
      ${owes
        ? `<p><strong>Amount due: ${esc(usd(inv.amount_due))}</strong>, due ${esc(longDate(due))}.</p>`
        : `<p><strong>Nothing is due.</strong> Fees of ${esc(usd(inv.waived_total))} on ${esc(usd(inv.released_total))} released were waived.</p>`}
      <p><a href="${appUrl()}/lender/invoices/${esc(inv.id)}">View the ${owes ? 'invoice' : 'statement'}</a> (sign in to BuildChain).</p>
      ${payUrl ? `<p><a href="${esc(payUrl)}">Pay this invoice online</a> (a secure page run by Stripe).</p>` : ''}
      <p style="color:#5b6573;font-size:12px">BuildChain Protocol, Inc.</p>
    </div>`,
  }).catch(() => false)
  if (!went) {
    await toDraft()
    return { ok: false, status: 502, error: 'The email service did not accept the message, so the invoice was not sent. It is still a draft.' }
  }
  if (!owes) {
    await admin.from('fee_invoices').update({ status: 'paid', paid_at: issued.toISOString(), payment_reference: 'Nothing was due: every fee on it was waived' })
      .eq('id', inv.id).eq('status', 'sent')
    return { ok: true, status: 'paid' }
  }
  return { ok: true, status: 'sent' }
}

// ── Settle ───────────────────────────────────────────────────────────────────

export interface StripePaidInvoice {
  id?: string
  metadata?: Record<string, string>
  amount_paid?: number
  total?: number
  amount_remaining?: number
  livemode?: boolean
}

/**
 * Stripe says one of its invoices is paid. Mark ours paid only if Stripe's
 * invoice id is the one stored for it when it was sent, it is still "sent",
 * and the amount Stripe settled is the amount due. Anything else that names
 * one of our invoices is put in front of the owner instead of being dropped.
 * Returns 'retry' when the database did not answer, so the caller asks again.
 */
export async function applyStripePaid(admin: Db, inv: StripePaidInvoice): Promise<'paid' | 'not_paid' | 'retry'> {
  // "Paid" means the whole invoice is settled. Part of it can come from a
  // credit balance the customer holds in Stripe, so the card amount alone
  // (amount_paid) can be less than the invoice: what must match is the
  // invoice's total, with nothing left owing.
  const billed = Number(inv.total ?? inv.amount_paid)
  const fromCredit = Math.max(0, billed - Number(inv.amount_paid ?? billed))
  const bcId = inv.metadata?.bc_invoice_id
  if (!inv.id || !bcId) return 'not_paid'
  const { data: ours, error: readErr } = await admin.from('fee_invoices')
    .select('id, number, status, amount_due, bill_to_name, stripe_invoice_id, payment_reference').eq('id', bcId).maybeSingle()
  if (readErr) return 'retry'
  const tell = async (title: string, body: string, kind: 'attention' | 'info' = 'attention') => {
    try { await alertOwner({ kind, title, body, link: '/admin/fees', details: { stripe_invoice: inv.id, invoice: bcId } }) } catch { /* nothing more to do */ }
  }
  if (!ours || ours.stripe_invoice_id !== inv.id) {
    await tell('Stripe reported a payment BuildChain cannot match', 'A Stripe invoice that names a BuildChain invoice was paid, but it is not the one on file for it. Nothing was marked paid. Look at it in Stripe.')
    return 'not_paid'
  }
  if (inv.livemode === false && !onTestNetwork()) {
    await tell(`A test-mode payment was reported for invoice ${ours.number}`, 'Stripe\'s test mode reported this invoice paid. No real money moved, so it was not marked paid.')
    return 'not_paid'
  }
  if (Math.round(Number(ours.amount_due) * 100) !== billed || Number(inv.amount_remaining ?? 0) !== 0) {
    await tell(`Invoice ${ours.number}: Stripe settled a different amount`, `Stripe reports an invoice of ${(billed / 100).toFixed(2)} with ${(Number(inv.amount_remaining ?? 0) / 100).toFixed(2)} still owing, against ${Number(ours.amount_due).toFixed(2)} due here. It was not marked paid. Look at it in Stripe.`)
    return 'not_paid'
  }
  if (ours.status !== 'sent') {
    // A repeat of a notice already handled says "paid" here too: that one is expected and quiet.
    if (ours.status === 'paid' && String(ours.payment_reference ?? '').includes(inv.id)) return 'paid'
    await tell(`Invoice ${ours.number} was paid in Stripe but is "${ours.status}" here`, ours.status === 'paid'
      ? 'It was already marked paid here another way, so it may have been paid twice (once by transfer, once online). Check and refund one if so.'
      : 'It is not waiting for payment here, so the payment may need to be refunded in Stripe.')
    return 'not_paid'
  }
  const test = inv.livemode === false
  const { data: updated, error } = await admin.from('fee_invoices').update({
    status: 'paid', paid_at: new Date().toISOString(),
    payment_reference: `Stripe ${inv.id}${test ? ' (test mode)' : ''}${fromCredit ? ` (${(fromCredit / 100).toFixed(2)} of it from the customer's credit balance in Stripe)` : ''}`,
  }).eq('id', bcId).eq('stripe_invoice_id', inv.id).eq('status', 'sent').select('id')
  if (error) return 'retry'
  if (updated?.length) {
    await tell(`${ours.bill_to_name ?? 'A lender'} paid invoice ${ours.number}: ${usd(ours.amount_due)}`,
      `Stripe reports invoice ${ours.number} paid in full${test ? ' (test mode: no real money)' : ''}.${fromCredit ? ` ${(fromCredit / 100).toFixed(2)} of it came from the customer's credit balance in Stripe, the rest by payment.` : ''}${test ? '' : ' Stripe pays it out to the company bank account on its usual schedule.'}`, 'info')
  }
  return 'paid'
}

/** Tell the lender a payment they made did not go through, with the link to pay again. */
export async function tellLenderPaymentFailed(inv: any): Promise<boolean> {
  if (!inv?.bill_to_email) return false
  return sendEmail({
    to: inv.bill_to_email,
    subject: `Your payment for BuildChain invoice ${inv.number} did not go through`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px">
      <h2 style="margin:0 0 8px">Invoice ${esc(inv.number)}</h2>
      <p>To ${esc(inv.bill_to_name)},</p>
      <p>A payment for BuildChain invoice ${esc(inv.number)} (${esc(usd(inv.amount_due))}) failed or was returned by the bank, so the invoice is still due${inv.due_at ? ` (due date ${esc(longDate(inv.due_at))})` : ''}.</p>
      ${inv.stripe_hosted_url ? `<p><a href="${esc(inv.stripe_hosted_url)}">Pay this invoice online</a> (a secure page run by Stripe).</p>` : ''}
      <p>Questions: reply to this email.</p>
      <p style="color:#5b6573;font-size:12px">BuildChain Protocol, Inc.</p>
    </div>`,
  }).catch(() => false)
}

// ── The daily billing run ────────────────────────────────────────────────────

async function remind(inv: any, overdueDays: number): Promise<boolean> {
  const late = overdueDays > 0
  return sendEmail({
    to: inv.bill_to_email,
    subject: late
      ? `Past due: BuildChain invoice ${inv.number}, ${usd(inv.amount_due)}`
      : `Reminder: BuildChain invoice ${inv.number} is due ${longDate(inv.due_at)}`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px">
      <h2 style="margin:0 0 8px">Invoice ${esc(inv.number)}</h2>
      <p>To ${esc(inv.bill_to_name)},</p>
      <p>${late
        ? `BuildChain invoice ${esc(inv.number)} for ${esc(usd(inv.amount_due))} was due ${esc(longDate(inv.due_at))} and has not been paid.`
        : `This is a reminder that BuildChain invoice ${esc(inv.number)} for ${esc(usd(inv.amount_due))} is due ${esc(longDate(inv.due_at))}.`}</p>
      ${inv.stripe_hosted_url ? `<p><a href="${esc(inv.stripe_hosted_url)}">Pay this invoice online</a> (a secure page run by Stripe).</p>` : ''}
      <p><a href="${appUrl()}/lender/invoices/${esc(inv.id)}">View the invoice</a> (sign in to BuildChain).</p>
      <p>If you have already paid, thank you: no action is needed. Questions: reply to this email.</p>
      <p style="color:#5b6573;font-size:12px">BuildChain Protocol, Inc.</p>
    </div>`,
  }).catch(() => false)
}

/**
 * Everything billing needs done today. Safe to run any number of times: each
 * step looks at what is still owed and does only that.
 */
export async function runBilling(db: Db, o: { deadline: number }): Promise<{ problems: string[]; done: string[] }> {
  const problems: string[] = []
  const done: string[] = []
  const timeLeft = () => Date.now() < o.deadline
  const now = new Date()
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const prevStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
  const month = prevStart.toISOString().slice(0, 7)
  const prevDay = prevStart.toISOString().slice(0, 10)
  // Whether last month's invoicing is finished: the monthly summary waits for it.
  let complete = true

  // 1. Build last month's invoice for every lender with fees waiting.
  const { data: waiting, error: waitErr } = await db.from('fee_accruals').select('lender_id')
    .eq('network', 'mainnet').is('invoice_id', null).is('collected_at', null).lt('released_at', monthStart.toISOString()).limit(5000)
  if (waitErr) { complete = false; problems.push(`The fee lines waiting to be invoiced could not be read (${String(waitErr.message).slice(0, 100)})`) }
  const lines = (waiting ?? []) as any[]
  if (lines.some(l => !l.lender_id)) problems.push('Some fee lines name no lender, so they cannot be invoiced. Open the Fees page and look at them.')
  const lenderIds = Array.from(new Set(lines.map(l => l.lender_id as string).filter(Boolean)))
  if (lenderIds.length) {
    const { data: have } = await db.from('fee_invoices').select('lender_id').eq('period_start', prevDay).neq('status', 'void').in('lender_id', lenderIds)
    // A lender whose invoice for last month already exists: a line written
    // late waits for next month's invoice.
    const invoiced = new Set(((have ?? []) as any[]).map(r => r.lender_id))
    for (const lenderId of lenderIds) {
      if (invoiced.has(lenderId)) continue
      if (!timeLeft()) { complete = false; problems.push('There was no time to build every invoice today; the rest are built tomorrow'); break }
      const built = await buildInvoice(db, { lenderId, month, createdBy: null })
      if (built.ok) done.push(`Invoice ${built.number} was built`)
      else if (!built.invoiceId) { complete = false; problems.push(`An invoice for ${monthName(prevDay)} could not be built for a lender: ${built.error}`) }
    }
  }

  // 2. Send every invoice the billing job built that has not gone out yet.
  //    A draft a person built by hand is theirs to send.
  const { data: drafts } = await db.from('fee_invoices').select('id, number, amount_due, bill_to_name')
    .eq('status', 'draft').is('created_by', null).order('created_at').limit(50)
  const sentNow: any[] = []
  for (const d of (drafts ?? []) as any[]) {
    if (!timeLeft()) { complete = false; problems.push('There was no time to send every invoice today; the rest go out tomorrow'); break }
    const sent = await sendInvoice(db, d.id, { onlinePaymentRequired: true })
    if (sent.ok) { sentNow.push(d); done.push(`Invoice ${d.number} was sent`) }
    else { complete = false; problems.push(`Invoice ${d.number} (${d.bill_to_name ?? 'a lender'}) is built but was not sent: ${sent.error}`) }
  }
  if (sentNow.length) {
    const owed = sentNow.filter(d => Number(d.amount_due) > 0)
    await alertOwner({
      kind: 'info',
      title: `${sentNow.length} invoice${sentNow.length === 1 ? '' : 's'} sent: ${usd(owed.reduce((t, d) => t + Number(d.amount_due), 0))} billed`,
      body: sentNow.map(d => `${d.number}, ${d.bill_to_name ?? 'lender'}, ${Number(d.amount_due) > 0 ? usd(d.amount_due) : 'nothing due (fees waived)'}`).join(' · ').slice(0, 480),
      link: '/admin/fees',
    })
  }

  // 3. Invoices waiting for payment: ask Stripe (a missed notice must not
  //    leave a paid invoice looking unpaid), then remind the lender.
  const { data: open } = await db.from('fee_invoices').select('*').eq('status', 'sent').gt('amount_due', 0).order('due_at').limit(200)
  for (const inv of (open ?? []) as any[]) {
    if (!timeLeft()) { problems.push('There was no time to look at every unpaid invoice today; the rest are looked at tomorrow'); break }
    if (inv.stripe_invoice_id && isStripeConfigured()) {
      try {
        const s = await readStripeInvoice(inv.stripe_invoice_id)
        if (s.status === 'paid') {
          const r = await applyStripePaid(db, s)
          if (r === 'paid') { done.push(`Invoice ${inv.number} was found paid in Stripe and marked paid`); continue }
        } else if (s.status === 'void' || s.status === 'uncollectible') {
          problems.push(`Invoice ${inv.number} is still due here, but its copy in Stripe is ${s.status}, so the lender cannot pay it online. Void it on the Fees page; it is rebuilt and sent again on the next run.`)
          continue
        }
      } catch (err) {
        problems.push(`Stripe did not answer about invoice ${inv.number} (${err instanceof Error ? err.message.slice(0, 100) : 'error'})`)
      }
    }
    if (!inv.due_at || !inv.bill_to_email) continue
    const due = new Date(inv.due_at).getTime()
    const last = inv.last_reminder_at ? new Date(inv.last_reminder_at).getTime() : 0
    const overdueDays = Math.floor((now.getTime() - due) / DAY)
    // Once, in the week before it is due; once when it passes due; then weekly.
    const dueSoon = now.getTime() < due && due - now.getTime() <= 7 * DAY && !last
    const pastDue = now.getTime() >= due && (last < due || now.getTime() - last >= 7 * DAY)
    if (!dueSoon && !pastDue) continue
    // Claim the reminder first, so two runs send one email.
    const sentCount = Number(inv.reminders_sent ?? 0)
    const { data: claimed } = await db.from('fee_invoices')
      .update({ reminders_sent: sentCount + 1, last_reminder_at: now.toISOString() })
      .eq('id', inv.id).eq('status', 'sent').eq('reminders_sent', sentCount).select('id')
    if (!claimed?.length) continue
    const went = await remind(inv, pastDue ? Math.max(1, overdueDays) : 0)
    if (!went) {
      await db.from('fee_invoices').update({ reminders_sent: sentCount, last_reminder_at: inv.last_reminder_at ?? null }).eq('id', inv.id)
      problems.push(`A reminder for invoice ${inv.number} could not be emailed to the lender`)
      continue
    }
    done.push(`A ${pastDue ? 'past-due notice' : 'reminder'} for invoice ${inv.number} was sent to the lender`)
    if (pastDue) {
      await alertOwner({
        kind: 'info',
        title: `Invoice ${inv.number} is ${Math.max(1, overdueDays)} day${overdueDays > 1 ? 's' : ''} past due: ${usd(inv.amount_due)}`,
        body: `${inv.bill_to_name ?? 'The lender'} has not paid invoice ${inv.number}, due ${longDate(inv.due_at)}. A past-due notice was emailed to them, and another goes out each week until it is paid. Nothing for you to do unless you want to call them.`,
        link: `/admin/fees/invoices/${inv.id}`,
      })
    }
  }

  // 4. Once last month's invoicing is finished, one summary email to the owner.
  if (complete) {
    const { error: claimErr } = await db.from('billing_runs').insert({ month: prevDay })
    if (!claimErr) {
      const { data: issued } = await db.from('fee_invoices').select('amount_due').eq('period_start', prevDay).neq('status', 'void')
      const { data: paid } = await db.from('fee_invoices').select('amount_due').eq('status', 'paid').gte('paid_at', prevStart.toISOString()).lt('paid_at', monthStart.toISOString())
      const { data: owing } = await db.from('fee_invoices').select('amount_due, due_at').eq('status', 'sent').gt('amount_due', 0)
      const sum = (rows: any) => ((rows ?? []) as any[]).reduce((t, r) => t + Number(r.amount_due), 0)
      const late = ((owing ?? []) as any[]).filter(r => r.due_at && new Date(r.due_at).getTime() < now.getTime())
      const summary = {
        invoices: (issued ?? []).length, billed: money(sum(issued)), collected: money(sum(paid)),
        outstanding: money(sum(owing)), past_due: money(sum(late)),
      }
      await db.from('billing_runs').update({ summary }).eq('month', prevDay)
      await alertOwner({
        kind: 'info',
        title: `Billing for ${monthName(prevDay)}: ${summary.invoices ? `${usd(summary.billed)} invoiced` : 'nothing to invoice'}`,
        body: summary.invoices
          ? `${summary.invoices} invoice${summary.invoices === 1 ? '' : 's'} went out for ${monthName(prevDay)}, ${usd(summary.billed)} in total. Collected during ${monthName(prevDay)}: ${usd(summary.collected)}. Waiting to be paid now: ${usd(summary.outstanding)}${summary.past_due ? `, of which ${usd(summary.past_due)} is past due` : ''}.`
          : `No fee was left to invoice for ${monthName(prevDay)} (fees are taken on the ledger with each draw), so no invoice went out. Collected during ${monthName(prevDay)}: ${usd(summary.collected)}. Waiting to be paid now: ${usd(summary.outstanding)}${summary.past_due ? `, of which ${usd(summary.past_due)} is past due` : ''}.`,
        link: '/admin/fees',
        details: { invoices: summary.invoices, billed: usd(summary.billed), collected: usd(summary.collected), waiting: usd(summary.outstanding), past_due: usd(summary.past_due) },
      })
      done.push(`The billing summary for ${monthName(prevDay)} was emailed`)
    } else if (claimErr.code !== '23505') {
      problems.push(`The monthly billing summary could not be recorded (${String(claimErr.message).slice(0, 100)})`)
    }
  }

  return { problems, done }
}
