import { serviceClient } from '@/lib/supabase/service'
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'

// GET /api/draw-lines?draw_request_id=xxx
export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const draw_request_id = req.nextUrl.searchParams.get('draw_request_id')
  if (!draw_request_id) return NextResponse.json({ error: 'draw_request_id required' }, { status: 400 })

  const { data, error } = await supabase
    .from('draw_line_items')
    .select('*, budget_line_items(line_no, description, scheduled_value, csi_division, trade, sort_order)')
    .eq('draw_request_id', draw_request_id)
    .order('budget_line_items(sort_order)', { ascending: true })

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ data })
}

// POST /api/draw-lines  — batch upsert all line items for a draw
// Body: { draw_request_id, lines: [{ budget_line_item_id, work_completed_period, materials_stored, retainage_rate }] }
export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { draw_request_id, lines } = await req.json()
  if (!draw_request_id || !Array.isArray(lines)) {
    return NextResponse.json({ error: 'draw_request_id and lines[] required' }, { status: 400 })
  }

  // Load prior draw totals per budget line item for this project
  const { data: draw } = await supabase
    .from('draw_requests')
    .select('project_id, retainage_rate, status, settlement_state, bb_draw_id, projects ( borrowers ( profile_id ) )')
    .eq('id', draw_request_id)
    .single()

  if (!draw) return NextResponse.json({ error: 'Draw not found' }, { status: 404 })
  // Being able to read the draw is not enough (its lender can too): only the
  // project's builder or an admin sets its line items.
  {
    const { data: me } = await supabase.from('profiles').select('role').eq('id', user.id).single()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((me as any)?.role !== 'admin' && (draw as any).projects?.borrowers?.profile_id !== user.id) {
      return NextResponse.json({ error: 'Only the project\'s builder or an admin can set a draw\'s line items' }, { status: 403 })
    }
  }
  if (!['draft', 'submitted', 'pending'].includes((draw as any).status) || (draw as any).settlement_state) {
    return NextResponse.json({ error: 'The line items of a draw can no longer be changed once the lender is signing it, or it is approved, funded or declined' }, { status: 409 })
  }

  // A draw sent by Building Block carries Building Block's own pay applications
  // and payees; rewriting its lines here would break the match between them.
  if ((draw as any).bb_draw_id != null) {
    return NextResponse.json({ error: 'This draw came from Building Block; change its line items there' }, { status: 409 })
  }

  // Compute each row
  const rows = lines.map((line: any) => {
    const prev = parseFloat(line.work_completed_prev) || 0
    const period = parseFloat(line.work_completed_period) || 0
    const stored = parseFloat(line.materials_stored) || 0
    const total = prev + period + stored
    const scheduled = parseFloat(line.scheduled_value) || 0
    const pct = scheduled > 0 ? Math.round((total / scheduled) * 10000) / 100 : 0
    const balance = scheduled - total
    // A rate of 0 is a real choice (no retainage); only a missing rate falls back to 10%.
    const parsedRate = parseFloat(draw?.retainage_rate)
    const retainage_rate = Number.isFinite(parsedRate) && parsedRate >= 0 && parsedRate < 1 ? parsedRate : 0.10
    const retainage_amount = Math.round(period * retainage_rate * 100) / 100
    const current_payment_due = Math.round((period - retainage_amount) * 100) / 100

    return {
      draw_request_id,
      budget_line_item_id: line.budget_line_item_id,
      work_completed_prev: prev,
      work_completed_period: period,
      materials_stored: stored,
      total_completed_stored: total,
      percent_complete: pct,
      balance_to_finish: balance,
      retainage_amount,
      current_payment_due,
    }
  }).filter((r: any) => r.work_completed_period > 0 || r.materials_stored > 0)

  if (rows.length === 0) return NextResponse.json({ data: [] })

  // Replace the draw's lines. Signed-in users cannot delete rows (the database
  // does not allow it), so the old lines were never removed and every save
  // added a second copy. The caller's right to change this draw is checked
  // above; the replacement itself is done by the server.
  // The new lines go in first (as the caller, so the database's own rules
  // apply); the old ones are removed only once that has worked, so a failure
  // never leaves the draw with no lines.
  const { data: oldLines } = await serviceClient().from('draw_line_items').select('id').eq('draw_request_id', draw_request_id)
  const { data, error } = await supabase.from('draw_line_items').insert(rows).select()
  if (!error && (oldLines ?? []).length) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: clearErr } = await serviceClient().from('draw_line_items').delete().in('id', (oldLines as any[]).map(l => l.id))
    if (clearErr) return NextResponse.json({ error: clearErr.message }, { status: 500 })
  }

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // Update draw total to sum of current_payment_due across lines
  const netTotal = rows.reduce((sum: number, r: any) => sum + r.current_payment_due, 0)
  const retainageTotal = rows.reduce((sum: number, r: any) => sum + r.retainage_amount, 0)
  const grossTotal = netTotal + retainageTotal
  await serviceClient().from('draw_requests').update({
    amount: Math.round(grossTotal * 100) / 100,
    retainage_held: Math.round(retainageTotal * 100) / 100,
    net_amount: Math.round(netTotal * 100) / 100,
    updated_at: new Date().toISOString(),
  }).eq('id', draw_request_id).in('status', ['draft', 'submitted', 'pending']).is('settlement_state', null)

  return NextResponse.json({ data })
}

// Never keep a copy of a database, ledger, email or webhook answer. Without
// this, Next.js stores the answers of calls made in a GET handler that reads
// no cookie for a year, and the next run acts on the stale copy.
export const fetchCache = 'force-no-store'
