import { NextRequest, NextResponse } from 'next/server'
import { timingSafeEqual } from 'crypto'
import { serviceClient } from '@/lib/supabase/service'
import { alertOwner } from '@/lib/alerts'
import { noteRefusedScheduler, recordJobRun } from '@/lib/job-runs'
import { runBilling } from '@/lib/billing'

// The daily billing job (see "crons" in vercel.json). Nobody has to press
// anything: after a month ends it builds and sends each lender's fee invoice,
// then every day it asks Stripe about unpaid ones, reminds lenders, and emails
// the owner what went out, what came in and what is late (lib/billing.ts).
//
// It runs only for the hosting platform's own scheduler, which presents
// CRON_SECRET. Without that secret set it does nothing and says so.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

function isScheduler(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return false
  const given = Buffer.from((req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, ''))
  const want = Buffer.from(secret)
  return given.length === want.length && timingSafeEqual(given, want)
}

export async function GET(req: NextRequest) {
  if (!isScheduler(req) || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    // The scheduler itself, without the right secret: the job should have run.
    if (process.env.SUPABASE_SERVICE_ROLE_KEY) await noteRefusedScheduler(req, 'billing')
    return NextResponse.json({ ok: true, at: new Date().toISOString(), billing: 'skipped' })
  }
  let problems: string[] = []
  let done: string[] = []
  try {
    // The platform stops this job at 60 seconds; no new step starts after 40.
    const r = await runBilling(serviceClient(), { deadline: Date.now() + 40 * 1000 })
    problems = r.problems; done = r.done
  } catch (err) {
    problems.push(`The billing job itself failed part-way: ${err instanceof Error ? err.message.slice(0, 200) : 'error'}`)
  }
  if (problems.length) {
    await alertOwner({
      title: `Billing: ${problems.length} item${problems.length === 1 ? '' : 's'} need${problems.length === 1 ? 's' : ''} attention`,
      body: problems.slice(0, 6).join(' · ') + (problems.length > 6 ? ` · and ${problems.length - 6} more` : ''),
      link: '/admin/fees',
      details: { done_automatically: done.length, checked_at: new Date().toISOString() },
    })
  }
  await recordJobRun('billing', problems.length === 0, { problems: problems.length, done: done.length })
  return NextResponse.json({ ok: true, at: new Date().toISOString(), billing: { problems, done } })
}

// Never keep a copy of a database, ledger, email or webhook answer. Without
// this, Next.js stores the answers of calls made in a GET handler that reads
// no cookie for a year, and the next run acts on the stale copy.
export const fetchCache = 'force-no-store'
