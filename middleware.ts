import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'

export async function middleware(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  const { data: { user } } = await supabase.auth.getUser()

  const pathname = request.nextUrl.pathname

  // Redirect unauthenticated users away from protected routes
  if (!user && !pathname.startsWith('/login') && !pathname.startsWith('/signup') && !pathname.startsWith('/api') && !pathname.startsWith('/auth') && !pathname.startsWith('/inspect') && pathname !== '/privacy' && pathname !== '/terms' && pathname !== '/wallet-setup' && pathname !== '/') {
    return NextResponse.redirect(new URL('/login', request.url))
  }

  // Redirect authenticated users away from auth pages.
  // IMPORTANT: only redirect if profile lookup actually returns a role.
  // If profiles returns null (e.g. RLS error), fall through and let the
  // user stay on /login — redirecting creates an infinite loop:
  //   middleware → /borrower → borrower layout → /login → middleware → repeat
  if (user && (pathname === '/login' || pathname === '/signup' || pathname === '/')) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', user.id)
      .single()

    if (profile?.role) {
      return NextResponse.redirect(new URL(`/${profile.role}`, request.url))
    }
    // Profile lookup failed — don't redirect, let the user stay on the page
    return supabaseResponse
  }

  // Role-based route protection
  if (user) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', user.id)
      .single()

    const role = profile?.role
    if (!role) return supabaseResponse

    // Two-step sign-in. An admin or a lender (and anyone who has set a second
    // step up) must have given it in this session. Until then the only page
    // open to them is the one that asks for it, and the API answers 401. The
    // database enforces the same rule on its own (migration 033).
    const open = pathname.startsWith('/auth') || pathname.startsWith('/api/auth') || pathname.startsWith('/inspect')
      || pathname === '/privacy' || pathname === '/terms' || pathname === '/wallet-setup'
    if (!open) {
      const { data: level } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
      const required = role === 'admin' || role === 'lender' || level?.nextLevel === 'aal2'
      if (required && level?.currentLevel !== 'aal2') {
        if (pathname.startsWith('/api')) {
          return NextResponse.json({ error: 'Two-step sign-in is required', code: 'two_step_required' }, { status: 401 })
        }
        return NextResponse.redirect(new URL('/auth/mfa', request.url))
      }
    }

    // Prevent wrong role from accessing wrong dashboard
    if (pathname.startsWith('/admin') && role !== 'admin') {
      return NextResponse.redirect(new URL(`/${role}`, request.url))
    }
    if (pathname.startsWith('/lender') && role !== 'lender' && role !== 'admin') {
      return NextResponse.redirect(new URL(`/${role}`, request.url))
    }
    if (pathname.startsWith('/borrower') && role !== 'borrower' && role !== 'admin') {
      return NextResponse.redirect(new URL(`/${role}`, request.url))
    }
  }

  return supabaseResponse
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
}
