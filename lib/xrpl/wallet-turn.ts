/**
 * One transaction at a time from a ledger wallet.
 *
 * Every transaction from a wallet carries the wallet's next number. Two
 * server runs that read that number in the same moment both use it, and the
 * ledger takes only one of them. Here a run holds the wallet's turn (a row in
 * the database, see migration 034) while it reads the number, signs and
 * submits. It then gives the turn back and leaves the next number behind, so
 * the run after it does not depend on how quickly the ledger's servers have
 * heard of the transaction before.
 *
 * The turn is held only until the transaction is submitted, a second or two,
 * and never while waiting for the ledger to confirm it.
 *
 * If the turn cannot be had (the database does not answer, or the wait is
 * over 20 seconds), the run carries on without it, exactly as it did before
 * there was a queue: a transaction refused for a used number is built again.
 *
 * Importing this file switches the queue on for lib/xrpl/settlement.ts, which
 * itself reads neither the environment nor the database.
 */

import { randomUUID } from 'crypto'
import { serviceClient } from '../supabase/service'
import { setWalletQueue } from './settlement'
import type { WalletTurn } from './settlement'

const HOLD_SECONDS = 15
const WAIT_MS = 20 * 1000

export async function takeWalletTurn(address: string): Promise<WalletTurn | null> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let db: any
  try { db = serviceClient() } catch { return null }
  const holder = randomUUID()
  const until = Date.now() + WAIT_MS
  for (;;) {
    let row: { taken?: boolean; next_seq?: number | string | null } | null = null
    try {
      const { data, error } = await db.rpc('take_wallet_turn', { p_wallet: address, p_holder: holder, p_seconds: HOLD_SECONDS })
      if (error) return null
      row = Array.isArray(data) ? data[0] : data
    } catch { return null }
    if (row?.taken) {
      let given = false
      return {
        next: row.next_seq == null ? null : Number(row.next_seq),
        done: async (o = {}) => {
          if (given) return
          given = true
          try {
            await db.rpc('give_wallet_turn', { p_wallet: address, p_holder: holder, p_next: o.used ?? null, p_clear: !!o.clear })
          } catch { /* the turn runs out by itself */ }
        },
      }
    }
    if (Date.now() > until) {
      console.warn(`[wallet-turn] no turn for ${address} within ${WAIT_MS / 1000}s; carrying on without one`)
      return null
    }
    await new Promise(res => setTimeout(res, 200 + Math.floor(Math.random() * 200)))
  }
}

setWalletQueue(takeWalletTurn)
