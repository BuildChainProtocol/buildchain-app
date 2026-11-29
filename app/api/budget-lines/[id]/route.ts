import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { serviceClient } from '@/lib/supabase/service'

// PUT /api/budget-lines/[id]
export async function PUT(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const params = await ctx.params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json()
  const { line_no, description, scheduled_value, csi_division, trade, sort_order } = body

  const { data, error } = await supabase
    .from('budget_line_items')
    .update({ line_no, description, scheduled_value, csi_division, trade, sort_order, updated_at: new Date().toISOString() })
    .eq('id', params.id)
    .select()
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ data })
}

// DELETE /api/budget-lines/[id]
// Signed-in users cannot delete rows directly (the database does not allow
// it), so this used to fail for everyone. The caller must be an admin or the
// project's own builder, the people who manage a schedule of values; the
// delete itself is then done by the server.
export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const params = await ctx.params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  // Row-level security lets the caller read the line only if the project is theirs.
  const { data: line } = await supabase.from('budget_line_items')
    .select('id, projects ( borrowers ( profile_id ) )').eq('id', params.id).maybeSingle()
  if (!line) return NextResponse.json({ error: 'Line not found' }, { status: 404 })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const builder = (line as any).projects?.borrowers?.profile_id
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if ((profile as any)?.role !== 'admin' && builder !== user.id) {
    return NextResponse.json({ error: 'Only the project\'s builder or an admin can remove a line' }, { status: 403 })
  }

  const admin = serviceClient()
  const { count: used } = await admin.from('draw_line_items').select('id', { count: 'exact', head: true }).eq('budget_line_item_id', params.id)
  if (used) return NextResponse.json({ error: 'This line has been billed on a draw, so it cannot be removed' }, { status: 409 })
  const { error } = await admin.from('budget_line_items').delete().eq('id', params.id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}

// Never keep a copy of a database, ledger, email or webhook answer. Without
// this, Next.js stores the answers of calls made in a GET handler that reads
// no cookie for a year, and the next run acts on the stale copy.
export const fetchCache = 'force-no-store'
