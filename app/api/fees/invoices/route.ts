import { createClient } from '@/lib/supabase/server'
import { serviceClient } from '@/lib/supabase/service'
import { NextRequest, NextResponse } from 'next/server'
import { INVOICE_DUE_DAYS } from '@/lib/fee-terms'
import { buildInvoice } from '@/lib/billing'

// Monthly fee invoices.
//   GET                 invoices (an admin sees all; a lender sees their own issued ones)
//   POST (admin)        { lender_id, month: 'YYYY-MM' } build that lender's invoice for the month
//
// An invoice gathers the month's fee lines for one lender. Waived lines are
// shown on it and not charged. Building an invoice makes a draft; sending and
// marking paid are separate steps (PATCH /api/fees/invoices/[id]).
//
// The daily billing job (app/api/cron/billing) builds and sends each month's
// invoices on its own. This route is for building one by hand; a draft built
// here is sent by the person who built it.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/* eslint-disable @typescript-eslint/no-explicit-any */

export async function GET() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  // Row-level security: every invoice for an admin, own issued invoices for a lender.
  const { data, error } = await supabase.from('fee_invoices')
    .select('id, number, lender_id, period_start, period_end, released_total, fee_total, waived_total, amount_due, status, issued_at, due_at, paid_at, bill_to_name, lenders ( company_name )')
    .order('period_start', { ascending: false }).limit(200)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ invoices: data ?? [] })
}

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  if ((profile as any)?.role !== 'admin') return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const body = await req.json().catch(() => ({}))
  const built = await buildInvoice(serviceClient(), { lenderId: String(body?.lender_id ?? ''), month: String(body?.month ?? ''), createdBy: user.id })
  if (!built.ok) return NextResponse.json({ error: built.error, ...(built.invoiceId ? { invoiceId: built.invoiceId } : {}) }, { status: built.status })
  return NextResponse.json({ invoiceId: built.invoiceId, number: built.number, dueDays: INVOICE_DUE_DAYS }, { status: 201 })
}

// Never keep a copy of a database, ledger, email or webhook answer. Without
// this, Next.js stores the answers of calls made in a GET handler that reads
// no cookie for a year, and the next run acts on the stale copy.
export const fetchCache = 'force-no-store'
