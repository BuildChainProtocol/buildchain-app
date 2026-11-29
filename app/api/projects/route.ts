import { createClient } from '@/lib/supabase/server'
import { NextRequest, NextResponse } from 'next/server'
import { sameKey } from '@/lib/api-key'

const SERVER_FIELDS = ['id', 'settlement_method', 'loan_account', 'amount_drawn', 'loan_nft_token_id', 'loan_nft_mint_hash', 'loan_nft_burn_hash', 'created_at']
function withoutServerFields(body: Record<string, unknown>): Record<string, unknown> {
  const out = { ...(body ?? {}) }
  for (const field of SERVER_FIELDS) delete out[field]
  return out
}

// Node.js runtime required for XRPL (WebSocket + dynamic import of xrpl)
export const runtime = 'nodejs'

export async function GET(request: NextRequest) {
  // ── BB API key auth path — used for health probes ─────────────────────────
  // BB calls GET /api/projects?probe=1 with the same Bearer key used on all
  // other /api/buildingblock/* routes to verify URL + key are valid.
  const bbKey = process.env.BUILDINGBLOCK_API_KEY
  if (bbKey) {
    const authHeader = request.headers.get('authorization') ?? ''
    const incomingKey = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''
    if (sameKey(incomingKey, bbKey)) {
      // Valid BB key — return a lightweight health response rather than all project data
      return NextResponse.json({ ok: true, service: 'buildchain', authenticated: 'api_key' })
    }
  }

  // ── Normal Supabase session auth path ────────────────────────────────────
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { data, error } = await supabase
    .from('projects')
    .select(`*, borrowers(company_name, contact_name, email), lenders(company_name, contact_name)`)
    .order('created_at', { ascending: false })

  if (error) return NextResponse.json({ error: error.message }, { status: 400 })
  return NextResponse.json({ data })
}

export async function POST(request: NextRequest) {
  const supabase = await createClient()
  const body = await request.json()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  if (profile?.role !== 'admin') return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  // Generate loan number
  const loanNumber = `LN-${new Date().getFullYear()}-${String(Date.now()).slice(-4)}`

  const { data, error } = await supabase
    .from('projects')
    // How a project settles, its ledger account, its drawn total and its NFT
    // fields are set by their own routes, never from this form.
    .insert({ ...withoutServerFields(body), loan_number: loanNumber })
    .select()
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 400 })

  // Create default required documents
  const defaultDocs = [
    { name: 'Executed Loan Agreement', doc_type: 'loan_agreement', required: true },
    { name: 'Title Commitment', doc_type: 'title_commitment', required: true },
    { name: 'Approved Plans & Permits', doc_type: 'plans_permits', required: true },
    { name: 'Insurance Certificate', doc_type: 'insurance', required: true },
  ]

  await supabase.from('documents').insert(defaultDocs.map(d => ({ ...d, project_id: data.id })))

  await supabase.from('activity_log').insert({
    project_id: data.id,
    user_id: user.id,
    action: 'project_created',
    entity_type: 'project',
    entity_id: data.id,
    details: { name: body.name },
  })

  // ─── XRPL: Mint loan NFT (optional — non-fatal if XRPL unavailable) ────────
  // The NFT carries the project id and loan terms; names and the property
  // address stay off the public ledger (lib/xrpl/nft-uri.ts).
  // This runs after the project is created so a failure here never blocks origination.
  try {
    const { isXrplConfigured, mintLoanNFT } = await import('@/lib/xrpl/nft')
    if (isXrplConfigured()) {
      const nft = await mintLoanNFT({
        projectId: data.id,
        loanNumber: loanNumber,
        loanAmount: body.loan_amount,
        interestRate: body.interest_rate ?? null,
        maturityDate: body.maturity_date ?? null,
      })

      // Persist the NFT token ID and mint hash on the project record
      await supabase.from('projects').update({
        loan_nft_token_id: nft.nftTokenId,
        loan_nft_mint_hash: nft.txnHash,
      }).eq('id', data.id)

      await supabase.from('activity_log').insert({
        project_id: data.id,
        user_id: user.id,
        action: 'loan_nft_minted',
        entity_type: 'project',
        entity_id: data.id,
        details: { nft_token_id: nft.nftTokenId, mint_hash: nft.txnHash },
      })

      console.log(`[XRPL] Loan NFT minted — tokenId ${nft.nftTokenId}`)
    } else {
      console.log('[XRPL] Not configured — loan created without NFT')
    }
  } catch (nftError) {
    const message = nftError instanceof Error ? nftError.message : String(nftError)
    console.warn('[XRPL] Loan NFT mint skipped (non-fatal):', message.slice(0, 200))
  }

  return NextResponse.json({ data }, { status: 201 })
}

// Never keep a copy of a database, ledger, email or webhook answer. Without
// this, Next.js stores the answers of calls made in a GET handler that reads
// no cookie for a year, and the next run acts on the stale copy.
export const fetchCache = 'force-no-store'
