import { createClient } from '@/lib/supabase/server'
import { serviceClient } from '@/lib/supabase/service'
import { NextRequest, NextResponse } from 'next/server'

export const runtime = 'nodejs'

/**
 * DELETE /api/lenders/[id]/two-step   (admin only)
 *
 * Resets two-step sign-in for the account linked to a lender, for someone who
 * has lost or replaced their phone. Their authenticator set-up is removed and
 * they set it up again the next time they sign in. Their password is not
 * changed. The admin confirms who is asking before pressing this.
 */
const fail = (error: string, status: number) => NextResponse.json({ error }, { status })

export async function DELETE(_request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const params = await ctx.params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return fail('Unauthorized', 401)
  const { data: me } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  if ((me as { role?: string } | null)?.role !== 'admin') return fail('Only an admin can reset two-step sign-in', 403)

  const admin = serviceClient()
  const { data: lender } = await admin.from('lenders').select('id, company_name, profile_id').eq('id', params.id).maybeSingle()
  if (!lender) return fail('Lender not found', 404)
  if (!lender.profile_id) return fail('No account is linked to this lender', 409)

  const { data: listed, error: listError } = await admin.auth.admin.mfa.listFactors({ userId: lender.profile_id })
  if (listError) return fail(`The account's two-step set-up could not be read: ${listError.message}`, 502)
  const factors = listed?.factors ?? []
  for (const f of factors) {
    const { error } = await admin.auth.admin.mfa.deleteFactor({ id: f.id, userId: lender.profile_id })
    if (error) return fail(`Two-step sign-in could not be reset: ${error.message}`, 502)
  }
  // Sign the account out everywhere, so a session opened before the reset ends.
  await admin.rpc('end_sessions', { p_user: lender.profile_id })
  return NextResponse.json({ ok: true, removed: factors.length })
}

// Never keep a copy of a database, ledger, email or webhook answer.
export const fetchCache = 'force-no-store'
