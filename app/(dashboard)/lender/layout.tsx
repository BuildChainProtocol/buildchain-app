import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import DashboardShell from '@/components/shared/DashboardShell'

const lenderNav = [
  { href: '/lender', label: 'Portfolio', group: 'Overview' },
  { href: '/lender/loans', label: 'My Loans', group: 'Lending' },
  { href: '/lender/approvals', label: 'Approvals', group: 'Lending', badge: 0 },
  { href: '/lender/funding', label: 'Funding', group: 'Lending' },
  { href: '/lender/documents', label: 'Documents', group: 'Lending' },
]

export default async function LenderLayout({ children }: { children: React.ReactNode }) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase.from('profiles').select('*').eq('id', user.id).single()
  if (!profile || (profile.role !== 'lender' && profile.role !== 'admin')) redirect(`/${profile?.role || 'login'}`)

  const { data: lender } = await supabase.from('lenders').select('id').eq('profile_id', user.id).single()
  let pendingCount = 0

  if (lender) {
    const { data: projects } = await supabase.from('projects').select('id').eq('lender_id', lender.id)
    if (projects && projects.length > 0) {
      const { count } = await supabase.from('draw_requests').select('*', { count: 'exact', head: true })
        .in('project_id', projects.map(p => p.id)).in('status', ['pending', 'submitted'])
      pendingCount = count || 0
    }
  }

  const navWithBadge = lenderNav.map(n => n.href === '/lender/approvals' ? { ...n, badge: pendingCount } : n)
  const { count: notifCount } = await supabase.from('notifications').select('*', { count: 'exact', head: true }).eq('user_id', user.id).eq('read', false)

  return (
    <DashboardShell profile={profile} items={navWithBadge} unreadCount={notifCount || 0}>
      {children}
    </DashboardShell>
  )
}
