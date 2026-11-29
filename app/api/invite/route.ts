import { createClient } from '@/lib/supabase/server'
import { createClient as createAdminClient } from '@supabase/supabase-js'
import { NextRequest, NextResponse } from 'next/server'
import { appUrl } from '@/lib/app-url'

/**
 * POST /api/invite
 * Body: { email, role: 'lender' | 'borrower', name, company }
 *
 * Admin-only. Sends a Supabase magic-link invite email.
 * On first sign-in, migration 006 trigger auto-links profile_id.
 */
export async function POST(request: NextRequest) {
  const supabase = await createClient()

  // Auth check — caller must be admin
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { data: profile } = await supabase
    .from('profiles').select('role').eq('id', user.id).single()
  if (profile?.role !== 'admin') {
    return NextResponse.json({ error: 'Only admins can invite users' }, { status: 403 })
  }

  const body = await request.json()
  const { email, role, name, company } = body as {
    email: string
    role: 'lender' | 'borrower' | 'admin'
    name?: string
    company?: string
  }

  if (!email || !role) {
    return NextResponse.json({ error: 'email and role are required' }, { status: 400 })
  }

  // Service role key required for admin invite
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const serviceKey  = process.env.SUPABASE_SERVICE_ROLE_KEY!

  if (!serviceKey) {
    return NextResponse.json(
      { error: 'SUPABASE_SERVICE_ROLE_KEY not configured — cannot send invites' },
      { status: 500 },
    )
  }

  const admin = createAdminClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })

  const { data, error } = await admin.auth.admin.inviteUserByEmail(email, {
    data: {
      role,
      full_name: name || '',
      company_name: company || '',
    },
    redirectTo: `${appUrl()}/auth/accept`,
  })

  if (error) {
    // Supabase returns "User already registered" when re-inviting — handle gracefully
    if (error.message?.includes('already registered') || error.message?.includes('already been registered')) {
      return NextResponse.json({ warning: 'User already has an account. Check if profile_id is already linked.' })
    }
    return NextResponse.json({ error: error.message }, { status: 400 })
  }

  // The sign-up trigger never grants admin from sign-up data (anyone can send
  // that), so the role an admin chose is set here with the service key.
  if (data.user?.id) {
    const { error: roleErr } = await admin
      .from('profiles')
      .upsert({ id: data.user.id, email, role, full_name: name || '', company_name: company || '' }, { onConflict: 'id' })
    if (roleErr) {
      return NextResponse.json({ error: `Invite sent, but the role could not be set: ${roleErr.message}` }, { status: 500 })
    }
  }

  // Link the invited account to its lender or borrower record. The sign-up
  // trigger cannot be relied on for this (the invitation is stamped on the
  // account after the trigger has already run), and a public sign-up is
  // never linked by email at all.
  if (data.user?.id && (role === 'lender' || role === 'borrower')) {
    const { error: linkErr } = await admin
      .from(role === 'lender' ? 'lenders' : 'borrowers')
      .update({ profile_id: data.user.id })
      .eq('email', email).is('profile_id', null)
    if (linkErr) console.warn('[invite] could not link the record:', linkErr.message)
  }

  // Log the invite
  await supabase.from('activity_log').insert({
    project_id: null,
    user_id: user.id,
    action: 'user_invited',
    entity_type: 'profile',
    entity_id: data.user?.id ?? null,
    details: { email, role, name, company },
  })

  return NextResponse.json({ success: true, userId: data.user?.id })
}

// Never keep a copy of a database, ledger, email or webhook answer. Without
// this, Next.js stores the answers of calls made in a GET handler that reads
// no cookie for a year, and the next run acts on the stale copy.
export const fetchCache = 'force-no-store'
