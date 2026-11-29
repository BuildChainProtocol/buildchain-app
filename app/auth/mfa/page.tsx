'use client'

import { useEffect, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { BuildChainLogo } from '@/components/shared/BuildChainLogo'

/**
 * Two-step sign-in. After the password, an admin or a lender gives a 6-digit
 * code from an authenticator app. The first time, this page sets the app up.
 * The database refuses a session that has not done this (migration 033), so
 * this page is the only place such a session can go.
 */
type Mode = 'loading' | 'setup' | 'code' | 'failed'

const FACTOR_NAME = 'Authenticator app'

export default function TwoStepPage() {
  const supabase = useRef(createClient()).current
  const started = useRef(false)
  const [mode, setMode] = useState<Mode>('loading')
  const [factorId, setFactorId] = useState('')
  const [qr, setQr] = useState('')
  const [secret, setSecret] = useState('')
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (started.current) return
    started.current = true
    ;(async () => {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) { window.location.assign('/login'); return }
      const { data: level } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
      if (level?.currentLevel === 'aal2') { window.location.assign('/'); return }

      const { data: factors, error: listError } = await supabase.auth.mfa.listFactors()
      if (listError) { setError(listError.message); setMode('failed'); return }
      const ready = (factors?.totp ?? []).find(f => f.status === 'verified')
      if (ready) { setFactorId(ready.id); setMode('code'); return }

      // A set-up that was started and never finished is thrown away and begun again.
      for (const f of factors?.all ?? []) {
        if (f.factor_type === 'totp' && f.status !== 'verified') await supabase.auth.mfa.unenroll({ factorId: f.id })
      }
      const { data: made, error: enrollError } = await supabase.auth.mfa.enroll({ factorType: 'totp', friendlyName: FACTOR_NAME })
      if (enrollError || !made) { setError(enrollError?.message || 'Two-step sign-in could not be set up.'); setMode('failed'); return }
      setFactorId(made.id); setQr(made.totp.qr_code); setSecret(made.totp.secret); setMode('setup')
    })()
  }, [supabase])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const digits = code.replace(/\D/g, '')
    if (digits.length !== 6) { setError('Enter the 6-digit code from your authenticator app.'); return }
    setBusy(true); setError('')
    const { error: verifyError } = await supabase.auth.mfa.challengeAndVerify({ factorId, code: digits })
    if (verifyError) {
      setBusy(false); setCode('')
      setError('That code was not accepted. Codes change every 30 seconds; enter the one showing now.')
      return
    }
    window.location.assign('/')
  }

  async function signOut() {
    await supabase.auth.signOut()
    window.location.assign('/login')
  }

  const field = { background: 'rgba(255,255,255,0.05)', border: '1px solid var(--bc-border)', color: '#e8edf2' }

  return (
    <div className="min-h-screen flex items-center justify-center py-10" style={{ background: 'var(--bc-dark)' }}>
      <div className="w-full max-w-md px-6">
        <div className="text-center mb-8">
          <BuildChainLogo variant="lockup" height={96} alt="BuildChain Protocol" style={{ margin: '0 auto' }} />
        </div>
        <div className="rounded-xl p-8 border" style={{ background: 'var(--bc-navy)', borderColor: 'var(--bc-border)', color: '#e8edf2' }}>
          <h1 className="text-xl font-bold mb-2">
            {mode === 'setup' ? 'Set up two-step sign-in' : 'Enter your sign-in code'}
          </h1>

          {mode === 'loading' && <p className="text-sm" style={{ color: 'var(--bc-muted)' }}>One moment…</p>}

          {mode === 'setup' && (
            <div className="text-sm space-y-3 mb-5" style={{ color: 'var(--bc-muted)' }}>
              <p>
                Accounts that approve or release money sign in with a password and a code from your phone.
                You set this up once.
              </p>
              <ol className="list-decimal pl-5 space-y-1.5">
                <li>Open an authenticator app on your phone (Google Authenticator, Microsoft Authenticator or 1Password).</li>
                <li>Add an account and scan this code.</li>
                <li>Enter the 6-digit code the app shows.</li>
              </ol>
              {qr && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={qr} alt="Code to scan with your authenticator app" width={188} height={188} className="mx-auto rounded-md bg-white p-2" />
              )}
              <p className="text-xs break-all">
                Cannot scan it? Type this key into the app instead: <span className="font-mono" style={{ color: '#e8edf2' }}>{secret}</span>
              </p>
            </div>
          )}

          {mode === 'code' && (
            <p className="text-sm mb-5" style={{ color: 'var(--bc-muted)' }}>
              Open your authenticator app and enter the 6-digit code it shows for BuildChain.
            </p>
          )}

          {error && (
            <div className="mb-4 p-3 rounded-lg text-sm border" role="alert"
              style={{ background: 'rgba(231,76,60,0.1)', borderColor: 'rgba(231,76,60,0.3)', color: '#e74c3c' }}>
              {error}
            </div>
          )}

          {(mode === 'setup' || mode === 'code') && (
            <form onSubmit={submit} className="space-y-4">
              <div>
                <label htmlFor="code" className="block text-xs font-semibold uppercase tracking-wide mb-1.5" style={{ color: 'var(--bc-muted)' }}>
                  6-digit code
                </label>
                <input id="code" name="code" inputMode="numeric" autoComplete="one-time-code" autoFocus maxLength={7}
                  value={code} onChange={e => setCode(e.target.value)}
                  className="w-full rounded-lg px-3 py-2.5 text-lg tracking-widest outline-none" style={field} placeholder="000000" />
              </div>
              <button type="submit" disabled={busy} className="w-full py-2.5 rounded-lg font-bold text-sm"
                style={{ background: 'var(--bc-gold)', color: 'var(--bc-dark)', opacity: busy ? 0.6 : 1 }}>
                {busy ? 'Checking…' : mode === 'setup' ? 'Turn on two-step sign-in' : 'Continue'}
              </button>
            </form>
          )}

          <div className="mt-6 pt-5 border-t text-xs space-y-2" style={{ borderColor: 'var(--bc-border)', color: 'var(--bc-muted)' }}>
            <p>
              Lost or replaced your phone? Email{' '}
              <a href="mailto:info@buildchain.finance" className="underline">info@buildchain.finance</a>. We reset
              two-step sign-in after confirming who you are.
            </p>
            <button type="button" onClick={signOut} className="underline">Sign out</button>
          </div>
        </div>
      </div>
    </div>
  )
}
