/**
 * Scheduled jobs leave a record (table job_runs, migration 034).
 *
 * A job that never runs looks, from the outside, exactly like a job with
 * nothing to report. So each job writes down when it last ran, and a call
 * from the hosting platform's scheduler that did not carry the right secret
 * (CRON_SECRET not set, or set to something else) is written down too and
 * the owner is told, at most once a day.
 *
 * Nothing here throws: keeping the record must not stop the job.
 */

import type { NextRequest } from 'next/server'
import { alertOwner } from '@/lib/alerts'
import { serviceClient } from '@/lib/supabase/service'

export type JobName = 'daily' | 'billing'
const LABEL: Record<JobName, string> = { daily: 'daily check', billing: 'billing job' }
const HOUR = 3600 * 1000

export async function recordJobRun(job: JobName, ok: boolean, summary: Record<string, unknown>): Promise<void> {
  try {
    await serviceClient().from('job_runs').upsert({ job, ran_at: new Date().toISOString(), ok, summary }, { onConflict: 'job' })
  } catch (err) {
    console.error(`[job-runs] could not record the ${job} run:`, err instanceof Error ? err.message : err)
  }
}

/**
 * Called when a job is about to answer "skipped". If the caller says it is
 * the hosting platform's scheduler, the job should have run and did not.
 * (Anyone can claim to be the scheduler; all that buys them is this note and
 * one email a day to the owner.)
 */
export async function noteRefusedScheduler(req: NextRequest, job: JobName): Promise<void> {
  if (!/^vercel-cron\//i.test(req.headers.get('user-agent') ?? '')) return
  try {
    const db = serviceClient()
    const now = new Date()
    const { data } = await db.from('job_runs').select('refused_alert_at').eq('job', job).maybeSingle()
    const last = data?.refused_alert_at ? new Date(data.refused_alert_at).getTime() : 0
    const tell = now.getTime() - last > 20 * HOUR
    await db.from('job_runs').upsert(
      { job, refused_at: now.toISOString(), ...(tell ? { refused_alert_at: now.toISOString() } : {}) }, { onConflict: 'job' })
    if (!tell) return
    await alertOwner({
      title: `The ${LABEL[job]} is not running`,
      body: process.env.CRON_SECRET
        ? `The scheduler called the ${LABEL[job]} with a secret that does not match CRON_SECRET, so it did nothing. Set CRON_SECRET again in the hosting settings and redeploy.`
        : `The scheduler called the ${LABEL[job]}, but CRON_SECRET is not set in the hosting settings, so it did nothing. Nothing is being checked or retried until it is set.`,
      link: '/admin',
      details: { job, called_at: now.toISOString() },
    })
  } catch (err) {
    console.error(`[job-runs] could not note the refused ${job} call:`, err instanceof Error ? err.message : err)
  }
}

/** For the admin's front page: jobs that have not run in a day and a half. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function overdueJobs(rows: any[] | null | undefined, now = Date.now()): string[] {
  const out: string[] = []
  for (const job of ['daily', 'billing'] as JobName[]) {
    const r = (rows ?? []).find(x => x.job === job)
    const ran = r?.ran_at ? new Date(r.ran_at).getTime() : 0
    if (now - ran < 36 * HOUR) continue
    out.push(ran
      ? `The ${LABEL[job]} last ran ${new Date(ran).toISOString().slice(0, 16).replace('T', ' ')} UTC.`
      : `The ${LABEL[job]} has never run.`)
  }
  return out
}
