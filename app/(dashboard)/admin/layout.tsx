import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import DashboardShell from '@/components/shared/DashboardShell'

const adminNav = [
  { href: '/admin', label: 'Dashboard', group: 'Overview' },
  { href: '/admin/projects', label: 'Projects', group: 'Lending' },
  { href: '/admin/draws', label: 'Draw Requests', group: 'Lending', badge: 0 },
  { href: '/admin/documents', label: 'Documents', group: 'Lending' },
  { href: '/admin/fees', label: 'Protocol Fees', group: 'Lending' },
  { href: '/admin/lenders', label: 'Lenders', group: 'Directory' },
  { href: '/admin/borrowers', label: 'Borrowers', group: 'Directory' },
]

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase.from('profiles').select('*').eq('id', user.id).single()
  if (!profile || profile.role !== 'admin') redirect(`/${profile?.role || 'borrower'}`)

  const { count } = await (supabase as any).from('draw_requests').select('*', { count: 'exact', head: true }).in('status', ['submitted', 'pending'])
  const navWithBadge = adminNav.map(n => n.href === '/admin/draws' ? { ...n, badge: count || 0 } : n)

  const { count: notifCount } = await supabase.from('notifications').select('*', { count: 'exact', head: true }).eq('user_id', user.id).eq('read', false)

  return (
    <DashboardShell profile={profile} items={navWithBadge} unreadCount={notifCount || 0}>
      {children}
    </DashboardShell>
  )
}
