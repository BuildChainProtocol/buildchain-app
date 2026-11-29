import { onTestNetwork } from '@/lib/network'
/**
 * Building Block webhook sender.
 *
 * Implementation contract: §4 of the BB↔BC integration spec.
 *
 * Signing scheme
 * --------------
 * Header:    X-BuildChain-Signature: sha256=<hex HMAC-SHA256(secret, "{ts}.{raw_body}")>
 * Header:    X-BuildChain-Timestamp: <unix seconds>
 * Header:    X-BuildChain-Event-Id:  <stable UUID per event>
 *
 * The HMAC input is  `${unixSeconds}.${rawBodyString}` — NOT just the body.
 * BB verifies with BUILDCHAIN_WEBHOOK_REQUIRE_TS=1 and rejects timestamps
 * older than 600 seconds.
 *
 * Retry policy
 * ------------
 * 3 attempts: immediate → 1 s → 4 s (capped at 10 s per attempt).
 * BB replies:
 *   200        success (also for duplicates / unknown events)
 *   401        bad signature / stale timestamp  → do NOT retry
 *   400        bad body                         → do NOT retry
 *   409        already processing               → do NOT retry
 *   5xx        transient                        → retry
 *
 * Environment variables required
 * --------------------------------
 *   BUILDINGBLOCK_WEBHOOK_URL     e.g. https://building-block.fly.dev
 *   BUILDINGBLOCK_WEBHOOK_SECRET  shared HMAC secret (must match BB side)
 *
 * Non-fatal: failures are logged but never throw to callers.
 */

import crypto from 'crypto'

// ── Types ─────────────────────────────────────────────────────────────────────

export type BuildingBlockEvent =
  | 'draw_approved'
  | 'draw_held'
  | 'draw_declined'
  | 'draw_rejected'
  | 'inspector_nft_minted'
  | 'waiver_nft_minted'
  | 'escrow_released'
  | 'payment_confirmed'
  | 'escrow_failed'

/** Per-sub payment row included in escrow_released and payment_confirmed webhooks */
export interface BBPaymentRow {
  /** BuildChain's own id for this payee's payment on a dollar-token draw */
  bc_payment_id?: string | null
  /** BB's pay-app id — the primary match key. Use sub_code as fallback. */
  bb_pay_app_id:  number | null
  sub_code:       string | null
  sub_name:       string | null
  /** USD — never XRP or drops */
  amount:         number
  /** 'held' = no payee wallet, so nothing was paid to this payee (BB Round 4 #6) */
  status:         'paid' | 'held' | 'pending' | 'failed'
  tx_hash:        string | null   // XRPL EscrowFinish hash (null when held)
  wallet:         string | null   // The payee's own XRP address as BB sent it — never a substitute
  ledger_index:   number | null   // XRPL ledger index of finish tx
}

export interface BuildingBlockWebhookPayload {
  event:      BuildingBlockEvent
  bc_draw_id: string
  event_id?:  string   // server fills if omitted
  timestamp?: string   // ISO — server fills if omitted
  [key: string]: unknown
}

// ── Internal helpers ──────────────────────────────────────────────────────────

function isConfigured(): boolean {
  // Without the shared secret a webhook could not be signed, and an unsigned
  // one must never be sent.
  return !!process.env.BUILDINGBLOCK_WEBHOOK_URL && !!process.env.BUILDINGBLOCK_WEBHOOK_SECRET
}

function sign(unixSeconds: number, rawBody: string): string {
  const secret = process.env.BUILDINGBLOCK_WEBHOOK_SECRET || ''
  if (!secret) return ''
  // Spec: HMAC-SHA256( secret, "{unix_seconds}.{raw_body}" )
  return 'sha256=' + crypto
    .createHmac('sha256', secret)
    .update(`${unixSeconds}.${rawBody}`)
    .digest('hex')
}

async function sendWithRetry(
  url: string,
  headers: Record<string, string>,
  body: string,
  eventName: string,
  drawId: string,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const MAX_ATTEMPTS  = 3
  const RETRY_DELAYS  = [0, 1000, 4000]  // ms before each attempt
  const PER_ATTEMPT_TIMEOUT_MS = 10_000

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (RETRY_DELAYS[attempt] > 0) {
      await new Promise(r => setTimeout(r, RETRY_DELAYS[attempt]))
    }
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), PER_ATTEMPT_TIMEOUT_MS)
      const resp = await fetch(url, { method: 'POST', headers, body, signal: controller.signal })
      clearTimeout(timer)

      const text = await resp.text().catch(() => '')

      if (resp.ok) {
        console.log(`[BB webhook] ${eventName} → 200 (attempt ${attempt + 1}) bc_draw_id=${drawId}`)
        return { ok: true, status: resp.status }
      }

      // Do NOT retry on client errors (auth/bad body/duplicate)
      if (resp.status === 401 || resp.status === 400 || resp.status === 409) {
        console.warn(`[BB webhook] ${eventName} → ${resp.status} — not retrying. body=${text.slice(0, 200)}`)
        return { ok: false, status: resp.status, error: text }
      }

      console.warn(`[BB webhook] ${eventName} → ${resp.status} (attempt ${attempt + 1}) — ${text.slice(0, 200)}`)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.warn(`[BB webhook] ${eventName} network error (attempt ${attempt + 1}): ${msg}`)
      if (attempt === MAX_ATTEMPTS - 1) return { ok: false, error: msg }
    }
  }
  return { ok: false, error: 'max retries exceeded' }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Fire a signed, retried webhook to Building Block.
 *
 * Non-throwing — returns result object. Log lines identify each attempt.
 */
export async function sendBuildingBlockWebhook(
  payload: BuildingBlockWebhookPayload
): Promise<{ ok: boolean; status?: number; body?: string; error?: string }> {
  if (!isConfigured()) {
    return { ok: true, status: 0, body: 'BB webhook URL not configured — skipping' }
  }

  const url = process.env.BUILDINGBLOCK_WEBHOOK_URL!.replace(/\/$/, '') +
              '/api/webhooks/buildchain'

  const unixSeconds = Math.floor(Date.now() / 1000)
  const eventId = payload.event_id || crypto.randomUUID()

  const testnet = onTestNetwork()
  const bodyObj = {
    ...payload,
    event_id:  eventId,
    timestamp: new Date(unixSeconds * 1000).toISOString(),
    // Stated on every event: which ledger network this happened on, and
    // whether real funds moved. On the test network nothing of value moves,
    // whatever dollar amounts the event carries.
    network:     testnet ? 'testnet' : 'mainnet',
    funds_moved: !testnet && (payload.event === 'escrow_released' || payload.event === 'payment_confirmed'),
  }
  const rawBody = JSON.stringify(bodyObj)
  const sig     = sign(unixSeconds, rawBody)

  const headers: Record<string, string> = {
    'Content-Type':           'application/json',
    'X-BuildChain-Timestamp': String(unixSeconds),
    'X-BuildChain-Event-Id':  eventId,
    'User-Agent':             'BuildChain-Webhook/1.0',
  }
  if (sig) headers['X-BuildChain-Signature'] = sig

  const sent = await sendWithRetry(url, headers, rawBody, payload.event, payload.bc_draw_id)
  if (!sent.ok) {
    // Building Block records money facts only from these notices, so a lost
    // one leaves the two products disagreeing until someone steps in.
    const { alertOwner } = await import('@/lib/alerts')
    await alertOwner({
      title: 'Building Block did not accept a notice',
      body: `The "${payload.event}" notice for a draw was not accepted after three tries. Building Block may show that draw in an older state.`,
      link: '/admin/draws',
      details: { event: payload.event, draw: payload.bc_draw_id, status: sent.status ?? 'no answer', error: String(sent.error ?? '').slice(0, 200) },
    })
  }
  return sent
}

// ── Convenience builders ──────────────────────────────────────────────────────

/**
 * Build a payments[] array for the escrow_released event from the payees
 * stored on the draw_request row and the XRPL finish transaction details.
 *
 * payees is the JSONB array we stored from BB's submit call.
 * All amounts are USD — we do NOT send XRP or drops.
 *
 * A row reports the payee's own wallet as BB sent it. A payee without one is
 * reported 'held' with no wallet and no transaction — never paid to the GC's
 * or borrower's wallet in its place (BB Round 4 #6), since BB records a
 * payment as going wherever the row says it went.
 */
export function buildPaymentsRows(
  payees: any[] | null,
  drawLineItems: Array<{ bb_pay_app_id: number | null; sub_code: string | null; sub_name?: string | null; current_payment_due: number | null }>,
  opts: {
    escrowFinishHash:  string | null
    ledgerIndex?:      number | null
  },
): BBPaymentRow[] {
  const paidOrHeld = (wallet: string | null) => wallet
    ? { status: 'paid' as const, tx_hash: opts.escrowFinishHash, wallet, ledger_index: opts.ledgerIndex ?? null }
    : { status: 'held' as const, tx_hash: null, wallet: null, ledger_index: null }

  // Prefer payees from the stored JSONB (richer — has bb_pay_app_id + sub_code + amount).
  // Fall back to draw_line_items current_payment_due if payees weren't stored.
  if (payees && payees.length > 0) {
    return payees.map((p: any) => ({
      bb_pay_app_id:  p.bb_pay_app_id ?? null,
      sub_code:       p.sub_code      ?? null,
      sub_name:       p.sub_name      ?? null,
      amount:         Math.round(parseFloat(p.amount || 0) * 100) / 100,
      ...paidOrHeld(typeof p.wallet === 'string' && p.wallet ? p.wallet : null),
    }))
  }

  // Fallback: aggregate from draw_line_items grouped by bb_pay_app_id. Line
  // items carry no payee wallet, so these rows are held.
  const map = new Map<number | null, BBPaymentRow>()
  for (const li of drawLineItems) {
    const key = li.bb_pay_app_id ?? null
    const existing = map.get(key)
    const amt = parseFloat(String(li.current_payment_due || 0))
    if (existing) {
      existing.amount = Math.round((existing.amount + amt) * 100) / 100
    } else {
      map.set(key, {
        bb_pay_app_id:  key,
        sub_code:       li.sub_code ?? null,
        sub_name:       (li as any).sub_name ?? null,
        amount:         Math.round(amt * 100) / 100,
        ...paidOrHeld(null),
      })
    }
  }
  return [...map.values()]
}

// A release notice has the same id every time it is sent for the same draw
// (and payee), so one sent again after a failure is recognisably the same.
function stableId(...parts: Array<string | number | null>): string {
  const h = crypto.createHash('sha256').update(parts.join('|')).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/**
 * payment_confirmed for one payee paid after the rest of its draw (it was on
 * hold when the draw was released). Same shape and same stable id as the
 * notices sent with a release, plus `late: true`.
 */
export async function sendLatePaymentConfirmed(opts: {
  bcDrawId: string
  payment: BBPaymentRow
  confirmedAt: string
  /** the draw's total actually paid, now including this payee */
  releasedAmount: number | null
}): Promise<boolean> {
  const p = opts.payment
  const sent = await sendBuildingBlockWebhook({
    event:           'payment_confirmed',
    event_id:        stableId('payment_confirmed', opts.bcDrawId, p.bc_payment_id ?? p.bb_pay_app_id ?? p.sub_code ?? p.tx_hash),
    bc_draw_id:      opts.bcDrawId,
    bb_pay_app_id:   p.bb_pay_app_id,
    sub_code:        p.sub_code,
    sub_name:        p.sub_name,
    amount:          p.amount,
    status:          p.status,
    tx_hash:         p.tx_hash,
    wallet:          p.wallet,
    ledger_index:    p.ledger_index,
    confirmed_at:    opts.confirmedAt,
    trigger:         'orchestrator',
    late:            true,
    released_amount: opts.releasedAmount,
  })
  return sent.ok
}

/**
 * escrow_released (with payments[]) and then one payment_confirmed per paid
 * payee (held payees get none — nothing was paid to them).
 *
 * Every release path sends exactly this: the lender's manual Fund and the
 * orchestrator, whichever condition (inspection or lien waiver) completed
 * last. BB records sub payments only from these rows, and a release with no
 * amount or no rows leaves its draw unsettled.
 */
export async function sendEscrowReleasedWebhooks(opts: {
  bcDrawId:          string
  escrowFinishHash:  string | null
  /** USD — the draw's net (callers fall back to the gross for older draws) */
  netAmount:         number | null
  payees:            any[] | null
  lineItems:         Array<{ bb_pay_app_id: number | null; sub_code: string | null; sub_name?: string | null; current_payment_due: number | null }>
  fundedAt:          string
  trigger:           'manual' | 'orchestrator'
  /** Dollar-token draws: what the ledger did per payee. Used as given, never inferred. */
  payments?:         BBPaymentRow[] | null
  /** USD actually paid out by this release (less than the net when a payee is on hold) */
  releasedAmount?:   number | null
}): Promise<boolean> {
  const payments = opts.payments ?? buildPaymentsRows(opts.payees, opts.lineItems, {
    escrowFinishHash:  opts.escrowFinishHash,
    ledgerIndex:       null,
  })

  const released = await sendBuildingBlockWebhook({
    event:              'escrow_released',
    event_id:           stableId('escrow_released', opts.bcDrawId),
    bc_draw_id:         opts.bcDrawId,
    escrow_finish_hash: opts.escrowFinishHash,
    funded_at:          opts.fundedAt,
    net_amount:         opts.netAmount,
    // What was actually paid: the sum of the 'paid' rows below.
    released_amount:    opts.releasedAmount ??
      Math.round(payments.filter(p => p.status === 'paid').reduce((t, p) => t + p.amount, 0) * 100) / 100,
    trigger:            opts.trigger,
    payments,
  })

  // If Building Block did not take the release notice, the payee notices are
  // not sent after it: they are sent together when it is tried again.
  if (!released.ok) return false

  // payment_confirmed — one event per paid payee for per-sub granularity
  const confirmed = await Promise.allSettled(
    payments.filter(p => p.status === 'paid').map((p, i) =>
      sendBuildingBlockWebhook({
        event:         'payment_confirmed',
        event_id:      stableId('payment_confirmed', opts.bcDrawId, p.bc_payment_id ?? p.bb_pay_app_id ?? p.sub_code ?? `row-${i}`),
        bc_draw_id:    opts.bcDrawId,
        bb_pay_app_id: p.bb_pay_app_id,
        sub_code:      p.sub_code,
        sub_name:      p.sub_name,
        amount:        p.amount,
        status:        p.status,
        tx_hash:       p.tx_hash,
        wallet:        p.wallet,
        ledger_index:  p.ledger_index,
        confirmed_at:  opts.fundedAt,
        trigger:       opts.trigger,
      })
    )
  )
  return released.ok && confirmed.every(c => c.status === 'fulfilled' && c.value.ok)
}

/**
 * waiver_nft_minted. The Lien Waiver NFT is minted once per draw, but BB
 * marks each sub's waiver by its bb_waiver_id and ignores an event without
 * one, so one event goes out per BB waiver stored on the draw at submit.
 * A draw with no BB waivers gets the single draw-level event.
 */
export async function sendWaiverNftMintedWebhooks(opts: {
  bcDrawId:   string
  nftTokenId: string
  nftTxnHash: string
  mintedAt:   string
  waivers:    Array<{ bb_waiver_id: number | null; bb_pay_app_id: number | null }>
}): Promise<void> {
  const base: BuildingBlockWebhookPayload = {
    event:        'waiver_nft_minted',
    bc_draw_id:   opts.bcDrawId,
    nft_token_id: opts.nftTokenId,
    nft_txn_hash: opts.nftTxnHash,
    minted_at:    opts.mintedAt,
    taxon:        2,
  }
  const bbWaivers = opts.waivers.filter(w => w.bb_waiver_id != null)
  if (bbWaivers.length === 0) {
    await sendBuildingBlockWebhook(base)
    return
  }
  await Promise.allSettled(
    bbWaivers.map(w =>
      sendBuildingBlockWebhook({ ...base, bb_waiver_id: w.bb_waiver_id, bb_pay_app_id: w.bb_pay_app_id })
    )
  )
}
