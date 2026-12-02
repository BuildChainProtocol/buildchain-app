import Link from 'next/link'
import { BuildChainLogo } from '@/components/shared/BuildChainLogo'

// Accounts are opened by invitation. A lender or builder is sent a link by
// BuildChain and sets a password from it; nobody creates an account here.
export default function SignupPage() {
  return (
    <div className="min-h-screen flex items-center justify-center py-10" style={{ background: 'var(--bc-dark)' }}>
      <div className="w-full max-w-md px-6">
        <div className="text-center mb-8">
          <BuildChainLogo variant="lockup" height={120} alt="BuildChain Protocol" style={{ margin: '0 auto' }} />
        </div>

        <div className="rounded-xl p-8 border" style={{ background: 'var(--bc-navy)', borderColor: 'var(--bc-border)' }}>
          <h1 className="text-xl font-bold mb-4">Accounts are by invitation</h1>
          <p className="text-sm mb-4" style={{ color: 'var(--bc-muted)' }}>
            BuildChain is in pilot on the XRP Ledger test network. Lenders and builders are sent an invitation by
            email and set a password from the link in it.
          </p>
          <p className="text-sm" style={{ color: 'var(--bc-muted)' }}>
            To ask for an invitation, or if yours has not arrived, write to{' '}
            <a href="mailto:info@buildchain.finance" className="underline" style={{ color: 'var(--bc-gold)' }}>info@buildchain.finance</a>.
          </p>

          <div className="mt-6 pt-6 border-t text-center text-sm" style={{ borderColor: 'var(--bc-border)', color: 'var(--bc-muted)' }}>
            Already have an account?{' '}
            <Link href="/login" style={{ color: 'var(--bc-gold)' }} className="font-semibold hover:underline">Sign in</Link>
          </div>
        </div>
      </div>
    </div>
  )
}
