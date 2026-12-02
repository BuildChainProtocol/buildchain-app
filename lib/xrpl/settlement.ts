/**
 * Dollar-token settlement on the XRP Ledger (RLUSD).
 *
 * Draws are dollar amounts and the company's ruling (2026-11-27) is that real
 * settlement is in RLUSD. This file holds the two release methods, built so
 * that BuildChain never holds the lender's funds or keys:
 *
 *   A. Native token escrow (TokenEscrow / XLS-85).
 *      The LENDER signs an EscrowCreate from its own wallet. The escrow pays
 *      the contractor, carries BuildChain's crypto-condition and a CancelAfter
 *      date. BuildChain releases it by submitting EscrowFinish with the
 *      fulfillment once both draw conditions are recorded. Needs the token's
 *      issuer to have enabled Allow Trust Line Locking; the mainnet RLUSD
 *      issuer has not (checked 2026-11-27).
 *
 *   B. Two-signature loan account.
 *      One ledger account per loan whose master key is disabled and whose
 *      signer list is {lender, BuildChain}, quorum 2. The lender deposits
 *      RLUSD. At approval the lender signs the release payment; BuildChain
 *      adds the second signature only when both draw conditions are recorded.
 *      Works with RLUSD on mainnet today. Limits: returning unreleased funds
 *      also needs both signatures (there is no ledger-enforced deadline).
 *
 * Nothing here reads environment variables or the database: callers pass a
 * connected client and plain values, so both methods can be proved on the
 * test network by scripts/prove-rlusd-settlement.js. The app's approve and
 * release routes do not call this file yet.
 */

import { decode, encode, hashes, multisign } from 'xrpl'
import type { Client, Wallet } from 'xrpl'

const RIPPLE_EPOCH = 946684800
/** lsfAllowTrustLineLocking: the issuer lets its token be held in escrow. */
const LSF_ALLOW_TRUST_LINE_LOCKING = 0x40000000
/** asfAllowTrustLineLocking, for AccountSet.SetFlag. */
export const ASF_ALLOW_TRUST_LINE_LOCKING = 17
const ASF_DISABLE_MASTER = 4
const LSF_DISABLE_MASTER = 0x00100000

export interface TokenSpec {
  /** 'USD', 'RLUSD', or a 40-character hex currency code */
  currency: string
  issuer: string
}

type Tx = Record<string, unknown>

// ── Amounts ───────────────────────────────────────────────────────────────────

/** XRPL currency code: 3 characters as-is, anything else as 40 hex characters. */
export function currencyCode(code: string): string {
  if (/^[0-9A-Fa-f]{40}$/.test(code)) return code.toUpperCase()
  if (code.length === 3) return code
  if (code.length > 20) throw new Error(`Currency code too long: ${code}`)
  return Buffer.from(code, 'ascii').toString('hex').toUpperCase().padEnd(40, '0')
}

/** A dollar amount as the ledger's token value: whole cents, never rounded up silently. */
export function usdValue(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) throw new Error(`Not a positive dollar amount: ${usd}`)
  const cents = Math.round(usd * 100)
  if (Math.abs(usd * 100 - cents) > 1e-6) throw new Error(`Dollar amount has fractions of a cent: ${usd}`)
  return (cents / 100).toFixed(2)
}

export function tokenAmount(token: TokenSpec, usd: number) {
  return { currency: currencyCode(token.currency), issuer: token.issuer, value: usdValue(usd) }
}

export function toRippleTime(date: Date): number {
  return Math.floor(date.getTime() / 1000) - RIPPLE_EPOCH
}

function memo(data: Record<string, unknown>) {
  const hex = (s: string) => Buffer.from(s, 'utf8').toString('hex').toUpperCase()
  return [{ Memo: { MemoType: hex('application/json'), MemoData: hex(JSON.stringify(data)) } }]
}

// ── Ledger reads ──────────────────────────────────────────────────────────────

/** Has the token's issuer enabled Allow Trust Line Locking (required for method A)? */
export async function issuerAllowsEscrow(client: Client, issuer: string): Promise<boolean> {
  const info = await client.request({ command: 'account_info', account: issuer, ledger_index: 'validated' })
  const flags = Number((info.result.account_data as unknown as { Flags: number }).Flags)
  // Bit 30 set; compare as unsigned.
  return ((flags >>> 0) & LSF_ALLOW_TRUST_LINE_LOCKING) !== 0
}

/** The account's balance of the token, or null when it has no trust line for it. */
export async function tokenBalance(client: Client, account: string, token: TokenSpec): Promise<string | null> {
  const res = await client.request({
    command: 'account_lines', account, peer: token.issuer, ledger_index: 'validated',
  })
  const code = currencyCode(token.currency)
  const line = (res.result.lines as Array<{ currency: string; balance: string }>).find(l => l.currency === code)
  return line ? line.balance : null
}

/** The ledger server's own error code for a failed request ('entryNotFound', 'txnNotFound', ...), or ''. */
export function ledgerErrorCode(err: unknown): string {
  const data = (err as { data?: { error?: unknown } } | null)?.data
  return typeof data?.error === 'string' ? data.error : ''
}

/**
 * The validated transaction that used a given ticket on an account, if any.
 * Returns null only when the account's history was read and holds no such
 * transaction; a failed read throws, so "could not look" is never mistaken
 * for "nothing there".
 */
export async function findTicketUse(client: Client, account: string, ticketSequence: number): Promise<{ hash: string; result: string } | null> {
  let marker: unknown = undefined
  for (let page = 0; page < 25; page++) {
    const res = await client.request({
      command: 'account_tx', account, ledger_index_min: -1, ledger_index_max: -1, limit: 200, forward: false,
      ...(marker ? { marker } : {}),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)
    const result = res.result as unknown as { transactions?: Tx[]; marker?: unknown }
    for (const item of result.transactions ?? []) {
      const txj = ((item.tx_json ?? item.tx ?? {}) as Tx)
      const meta = (item.meta ?? {}) as Tx
      // The account's OWN transaction: anyone can send it a payment that
      // happens to use the same ticket number on their own account.
      if (item.validated !== false && txj.Account === account && Number(txj.TicketSequence) === ticketSequence) {
        return { hash: String(item.hash ?? txj.hash ?? ''), result: String(meta.TransactionResult) }
      }
    }
    marker = result.marker
    if (!marker) return null
  }
  throw new Error('The loan account has too long a history to search in one go')
}

/**
 * A wallet's turn to send (see lib/xrpl/wallet-turn.ts). `next` is the number
 * the run before left behind, when it is fresh. `done` gives the turn back:
 * `used` leaves a number for the next run, `clear` forgets the one there.
 */
export type WalletTurn = { next: number | null; done: (o?: { used?: number; clear?: boolean }) => Promise<void> }
type WalletQueue = (address: string) => Promise<WalletTurn | null>
let walletQueue: WalletQueue | null = null
/** Switched on by the app (lib/xrpl/wallet-turn.ts). Without it nothing here touches a database. */
export function setWalletQueue(q: WalletQueue | null): void { walletQueue = q }
async function takeTurn(address: string): Promise<WalletTurn | null> {
  if (!walletQueue) return null
  try { return await walletQueue(address) } catch { return null }
}

/**
 * Submit a signed blob. Answers its hash once a ledger server has taken it;
 * throws if it was refused. With `allowHeld`, "an earlier number is missing"
 * counts as taken: the server keeps the transaction and applies it when the
 * earlier one arrives.
 */
export async function submitOnly(client: Client, txBlob: string, o: { allowHeld?: boolean } = {}): Promise<{ hash: string; held: boolean }> {
  const sub = await client.request({ command: 'submit', tx_blob: txBlob })
  const r = sub.result as unknown as { engine_result: string; engine_result_message?: string; tx_json: { hash: string } }
  const first = r.engine_result
  const held = !!o.allowHeld && first === 'terPRE_SEQ'
  if (!(held || first === 'tesSUCCESS' || first === 'terQUEUED' || first.startsWith('tec'))) {
    throw new Error(`${first}: ${r.engine_result_message ?? 'transaction was not accepted'}`)
  }
  return { hash: r.tx_json.hash, held }
}

/** Wait until a submitted transaction is in a validated ledger. */
export async function confirmValidated(client: Client, hash: string): Promise<{ hash: string; result: string; meta: Tx }> {
  // The ledger closes every few seconds. 24 seconds is several closes; past
  // that the caller decides from the ledger's history, never by waiting on.
  for (let i = 0; i < 16; i++) {
    await new Promise(res => setTimeout(res, 1500))
    try {
      const tx = await client.request({ command: 'tx', transaction: hash })
      const t = tx.result as unknown as { validated?: boolean; meta?: Tx }
      if (t.validated) {
        const result = String(t.meta?.TransactionResult)
        if (result !== 'tesSUCCESS') throw new Error(result)
        return { hash, result, meta: t.meta as Tx }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/^te[cfm]/.test(msg)) throw err
      // txnNotFound: not validated yet
    }
  }
  throw new Error(`Transaction ${hash} was not validated in time`)
}

/** Submit a signed blob and wait until it is in a validated ledger. */
export async function submitAndConfirm(client: Client, txBlob: string): Promise<{ hash: string; result: string; meta: Tx }> {
  const { hash } = await submitOnly(client, txBlob)
  return confirmValidated(client, hash)
}

/**
 * Sign, submit and confirm a transaction that uses the wallet's own sequence
 * number.
 *
 * The wallet's turn is held from reading the number until the transaction is
 * submitted, so two runs in the same moment do not pick the same number (see
 * lib/xrpl/wallet-turn.ts). The turn is given back before the wait for the
 * ledger's confirmation.
 *
 * If, even so, another transaction from the same wallet took that number,
 * this one was refused and can never apply: it is built again with the next
 * number and sent again. `onSigned` is told each attempt's hash before it is
 * submitted.
 */
export async function submitWithFreshSequence(client: Client, wallet: Wallet, tx: Tx, onSigned?: (hash: string) => Promise<void>): Promise<{ hash: string; meta: Tx; sequence: number }> {
  for (let attempt = 0; ; attempt++) {
    const turn = await takeTurn(wallet.address)
    let hash = ''
    let sequence = 0
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const prepared = await client.autofill(tx as any) as any
      // The number the run before left behind is ahead of what this server
      // has heard only when that run's transaction is still on its way.
      const hinted = turn?.next != null && tx.Sequence == null && tx.TicketSequence == null && turn.next > Number(prepared.Sequence)
      if (hinted) prepared.Sequence = turn!.next
      const signed = wallet.sign(prepared)
      if (onSigned) await onSigned(signed.hash)
      sequence = Number(prepared.Sequence)
      const sent = await submitOnly(client, signed.tx_blob, { allowHeld: hinted })
      hash = sent.hash
      // Held for a missing earlier number: do not build on it.
      await turn?.done(sent.held ? { clear: true } : { used: sequence + 1 })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      await turn?.done({ clear: /^(tefPAST_SEQ|terPRE_SEQ)/.test(message) })
      // (Only "sequence already used": a transaction held for a missing earlier
      // one may still apply, and must not be sent a second time.)
      if (attempt < 4 && /^tefPAST_SEQ/.test(message)) { await new Promise(res => setTimeout(res, 900 + attempt * 600)); continue }
      throw err
    }
    const done = await confirmValidated(client, hash)
    return { hash: done.hash, meta: done.meta, sequence }
  }
}

async function signSubmit(client: Client, wallet: Wallet, tx: Tx): Promise<{ hash: string; meta: Tx; sequence: number }> {
  return submitWithFreshSequence(client, wallet, tx)
}

// ── Method A: native token escrow, funded and signed by the lender ───────────

/**
 * The EscrowCreate the LENDER signs in its own wallet. BuildChain only builds
 * it. A token escrow must carry CancelAfter; the condition makes it releasable
 * only with BuildChain's fulfillment.
 */
export function buildLenderEscrowCreate(o: {
  lender: string
  payee: string
  token: TokenSpec
  usd: number
  condition: string
  cancelAfter: Date
  finishAfter?: Date
  drawRequestId?: string
}): Tx {
  return {
    TransactionType: 'EscrowCreate',
    Account: o.lender,
    Destination: o.payee,
    Amount: tokenAmount(o.token, o.usd),
    Condition: o.condition.toUpperCase(),
    CancelAfter: toRippleTime(o.cancelAfter),
    ...(o.finishAfter ? { FinishAfter: toRippleTime(o.finishAfter) } : {}),
    Memos: memo({ platform: 'BuildChain', event: 'escrow_create', drid: o.drawRequestId ?? null, usd: usdValue(o.usd) }),
  }
}

/**
 * Before BuildChain records a draw as escrowed, it checks the escrow the
 * lender created against what was agreed. Returns every mismatch found.
 */
export async function verifyLenderEscrow(client: Client, o: {
  owner: string
  sequence: number
  payee: string
  token: TokenSpec
  usd: number
  condition: string
  /** the escrow must stay cancellable no earlier than this */
  minCancelAfter?: Date
}): Promise<string[]> {
  let node: Tx
  try {
    const entry = await client.request({
      command: 'ledger_entry', escrow: { owner: o.owner, seq: o.sequence }, ledger_index: 'validated',
    })
    node = entry.result.node as unknown as Tx
  } catch (err) {
    // Only the ledger saying "no such entry" means there is no escrow. A
    // dropped connection or a busy server says nothing either way, and must
    // never be read as a mismatch.
    if (ledgerErrorCode(err) !== 'entryNotFound') throw err
    return ['No escrow with that owner and sequence is on the ledger']
  }
  const problems: string[] = []
  const want = tokenAmount(o.token, o.usd)
  const amt = node.Amount as { currency?: string; issuer?: string; value?: string } | string
  if (typeof amt === 'string') {
    problems.push('The escrow holds XRP, not the settlement token')
  } else {
    if (amt.currency !== want.currency || amt.issuer !== want.issuer) problems.push('The escrow holds a different token')
    if (Number(amt.value) !== Number(want.value)) problems.push(`The escrow holds ${amt.value}, not ${want.value}`)
  }
  if (node.Destination !== o.payee) problems.push('The escrow pays a different account')
  if (String(node.Condition ?? '').toUpperCase() !== o.condition.toUpperCase()) problems.push('The escrow does not carry BuildChain\'s release condition')
  if (o.minCancelAfter && Number(node.CancelAfter ?? 0) < toRippleTime(o.minCancelAfter)) problems.push('The escrow can be cancelled too early')
  return problems
}

/**
 * The validated EscrowFinish that released an escrow, if there is one. Reads
 * the owner's whole history, page by page. Returns null only when all of it
 * was read and holds no such release; a failed or cut-short read throws, so
 * "could not look" is never mistaken for "not released".
 */
export async function findEscrowFinish(client: Client, owner: string, sequence: number): Promise<string | null> {
  let marker: unknown = undefined
  for (let page = 0; page < 40; page++) {
    const res = await client.request({
      command: 'account_tx', account: owner, ledger_index_min: -1, ledger_index_max: -1, limit: 200, forward: false,
      ...(marker ? { marker } : {}),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)
    const result = res.result as unknown as { transactions?: Tx[]; marker?: unknown }
    for (const item of result.transactions ?? []) {
      const txj = ((item.tx_json ?? item.tx ?? {}) as Tx)
      const meta = (item.meta ?? {}) as Tx
      if (txj.TransactionType === 'EscrowFinish' && txj.Owner === owner && Number(txj.OfferSequence) === sequence &&
          item.validated !== false && meta.TransactionResult === 'tesSUCCESS') {
        return String(item.hash ?? txj.hash ?? '') || null
      }
    }
    marker = result.marker
    if (!marker) return null
  }
  throw new Error('This wallet has too long a history to search in one go')
}

/**
 * BuildChain releases the lender's escrow by revealing the fulfillment. Any
 * account may submit this.
 *
 * Safe to call again. Two things make it so:
 *  - The hash of each attempt is handed to `onSigned` BEFORE it is submitted,
 *    and a later call given that hash as `priorHash` asks the ledger about it
 *    first. A release whose confirmation was lost is found by its own hash.
 *  - Failing that, if the escrow is gone, the owner's whole history is read
 *    for the release that removed it.
 * Paid once, reported once. Nothing here ever decides "not released" from a
 * read that failed or was incomplete.
 */
export async function finishTokenEscrow(client: Client, releaser: Wallet, o: {
  owner: string
  sequence: number
  condition: string
  fulfillment: string
  drawRequestId?: string
  /** the hash of an earlier attempt, if one was recorded */
  priorHash?: string | null
  /** called with this attempt's hash before it is submitted */
  onSigned?: (hash: string) => Promise<void>
}): Promise<{ hash: string }> {
  if (o.priorHash) {
    try {
      const found = await client.request({ command: 'tx', transaction: o.priorHash })
      const r = found.result as unknown as { validated?: boolean; meta?: Tx }
      if (r.validated && r.meta?.TransactionResult === 'tesSUCCESS') return { hash: o.priorHash }
    } catch (err) {
      if (ledgerErrorCode(err) !== 'txnNotFound') throw err
    }
  }
  /** Is the escrow gone from the validated ledger? Throws if the ledger did not answer. */
  const escrowGone = async (): Promise<boolean> => {
    try {
      await client.request({ command: 'ledger_entry', escrow: { owner: o.owner, seq: o.sequence }, ledger_index: 'validated' })
      return false
    } catch (err) {
      if (ledgerErrorCode(err) !== 'entryNotFound') throw err
      return true
    }
  }
  try {
    const done = await submitWithFreshSequence(client, releaser, {
      TransactionType: 'EscrowFinish',
      Account: releaser.address,
      Owner: o.owner,
      OfferSequence: o.sequence,
      Condition: o.condition.toUpperCase(),
      Fulfillment: o.fulfillment.toUpperCase(),
      Memos: memo({ platform: 'BuildChain', event: 'escrow_finish', drid: o.drawRequestId ?? null }),
    }, o.onSigned)
    return { hash: done.hash }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (/tecNO_TARGET|not validated in time|tefPAST_SEQ|tefALREADY/i.test(message)) {
      // Give a just-submitted release a few ledgers to be validated, then
      // read the history for whichever release removed the escrow.
      for (let i = 0; i < 5; i++) {
        if (await escrowGone()) {
          const hash = await findEscrowFinish(client, o.owner, o.sequence)
          if (hash) return { hash }
        }
        await new Promise(res => setTimeout(res, 2000))
      }
    }
    throw err
  }
}

/**
 * An escrow owned by `owner` that carries `condition`, if one is on the
 * ledger. A payment's release condition is unique to it, so this finds that
 * payment's escrow even when the request that created it was lost track of.
 * Returns its sequence and creating transaction. A failed read throws: no
 * answer is never taken as "none".
 */
export async function findEscrowByCondition(client: Client, owner: string, condition: string): Promise<{ sequence: number; hash: string } | null> {
  const want = condition.toUpperCase()
  let marker: unknown = undefined
  for (let page = 0; page < 20; page++) {
    const res = await client.request({
      command: 'account_objects', account: owner, type: 'escrow', ledger_index: 'validated', limit: 200,
      ...(marker ? { marker } : {}),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)
    const result = res.result as unknown as { account_objects?: Tx[]; marker?: unknown }
    for (const obj of result.account_objects ?? []) {
      if (obj.Account !== owner || String(obj.Condition ?? '').toUpperCase() !== want) continue
      const created = await client.request({ command: 'tx', transaction: String(obj.PreviousTxnID) })
      const r = created.result as unknown as Tx
      const txj = (r.tx_json ?? r) as Tx
      if (txj.TransactionType !== 'EscrowCreate') continue
      return { sequence: Number(txj.Sequence) || Number(txj.TicketSequence), hash: String(r.hash ?? obj.PreviousTxnID) }
    }
    marker = result.marker
    if (!marker) return null
  }
  throw new Error('This wallet holds too many escrows to search in one go')
}

// ── Method B: two-signature loan account ──────────────────────────────────────

/**
 * Turns a freshly funded account into a loan account: a trust line for the
 * token, a {lender, BuildChain} signer list with quorum 2, a batch of tickets
 * (one per future release), and then the master key disabled, after which the
 * key that created it controls nothing.
 */
export async function setUpLoanAccount(client: Client, loanWallet: Wallet, o: {
  lender: string
  buildchain: string
  token: TokenSpec
  tickets: number
  trustLimit?: string
}): Promise<{ address: string; ticketSequences: number[] }> {
  await signSubmit(client, loanWallet, {
    TransactionType: 'TrustSet',
    Account: loanWallet.address,
    LimitAmount: { currency: currencyCode(o.token.currency), issuer: o.token.issuer, value: o.trustLimit ?? '1000000000' },
  })
  await signSubmit(client, loanWallet, {
    TransactionType: 'SignerListSet',
    Account: loanWallet.address,
    SignerQuorum: 2,
    SignerEntries: [
      { SignerEntry: { Account: o.lender, SignerWeight: 1 } },
      { SignerEntry: { Account: o.buildchain, SignerWeight: 1 } },
    ],
  })
  await signSubmit(client, loanWallet, {
    TransactionType: 'TicketCreate',
    Account: loanWallet.address,
    TicketCount: o.tickets,
  })
  await signSubmit(client, loanWallet, {
    TransactionType: 'AccountSet',
    Account: loanWallet.address,
    SetFlag: ASF_DISABLE_MASTER,
  })
  return { address: loanWallet.address, ticketSequences: await loanTickets(client, loanWallet.address) }
}

/** Unused ticket sequences on the loan account, lowest first. */
export async function loanTickets(client: Client, loanAccount: string): Promise<number[]> {
  const res = await client.request({
    command: 'account_objects', account: loanAccount, type: 'ticket', ledger_index: 'validated',
  })
  return (res.result.account_objects as unknown as Array<{ TicketSequence: number }>)
    .map(t => t.TicketSequence).sort((a, b) => a - b)
}

/** What a lender (or anyone) can check on the ledger before depositing. Returns every problem found. */
export async function verifyLoanAccount(client: Client, loanAccount: string, o: {
  lender: string
  buildchain: string
  token: TokenSpec
}): Promise<string[]> {
  const problems: string[] = []
  const info = await client.request({
    command: 'account_info', account: loanAccount, ledger_index: 'validated', signer_lists: true,
  })
  const data = info.result.account_data as unknown as Tx
  if (((Number(data.Flags) >>> 0) & LSF_DISABLE_MASTER) === 0) problems.push('The master key is still enabled')
  if (data.RegularKey) problems.push('A regular key is set')
  const lists = ((info.result as unknown as Tx).signer_lists ?? (data as Tx).signer_lists ?? []) as Array<{
    SignerQuorum: number; SignerEntries: Array<{ SignerEntry: { Account: string; SignerWeight: number } }>
  }>
  const list = lists[0]
  if (!list) {
    problems.push('No signer list')
  } else {
    const signers = list.SignerEntries.map(e => e.SignerEntry)
    const ok = list.SignerQuorum === 2 && signers.length === 2 &&
      signers.every(s => s.SignerWeight === 1) &&
      signers.some(s => s.Account === o.lender) && signers.some(s => s.Account === o.buildchain)
    if (!ok) problems.push('The signer list is not exactly {lender, BuildChain} with both required')
  }
  if ((await tokenBalance(client, loanAccount, o.token)) === null) problems.push('No trust line for the settlement token')
  return problems
}

/**
 * The release payment for one draw, ready to be signed by both signers. It
 * uses a ticket so several draws can be pending at once, and has no expiry so
 * the lender can sign at approval and BuildChain can add its signature later.
 */
export function buildReleasePayment(o: {
  loanAccount: string
  payee: string
  token: TokenSpec
  usd: number
  ticketSequence: number
  drawRequestId?: string
  /** drops; a two-signature transaction costs three times the base fee */
  fee?: string
}): Tx {
  return {
    TransactionType: 'Payment',
    Account: o.loanAccount,
    Destination: o.payee,
    Amount: tokenAmount(o.token, o.usd),
    Sequence: 0,
    TicketSequence: o.ticketSequence,
    Fee: o.fee ?? '1000',
    SigningPubKey: '',
    Memos: memo({ platform: 'BuildChain', event: 'draw_release', drid: o.drawRequestId ?? null, usd: usdValue(o.usd) }),
  }
}

/** One signer's signature over a transaction (the lender's wallet does the same thing on its side). */
export function signAsSigner(signer: Wallet, tx: Tx): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return signer.sign(tx as any, true).tx_blob
}

/** Combine the signers' blobs and submit. Fails on the ledger unless the quorum is met. */
export async function submitMultisigned(client: Client, signedBlobs: string[]): Promise<{ hash: string }> {
  const combined = signedBlobs.length > 1 ? multisign(signedBlobs) : signedBlobs[0]
  const done = await submitAndConfirm(client, combined)
  return { hash: done.hash }
}

/**
 * A lender's signature over a loan-account transaction, as it comes back from
 * the lender's wallet. Checks that what was signed is exactly the transaction
 * BuildChain asked for, nothing added, signed by the lender and nobody else.
 * Returns every problem found.
 */
export function verifyLenderSigned(signedBlob: string, expected: Tx, lender: string): string[] {
  let tx: Tx
  try { tx = decode(signedBlob) as Tx } catch { return ['The signed transaction could not be read'] }
  const problems: string[] = []
  // Compare by value, whatever order the fields come back in.
  const canon = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canon)
      : v && typeof v === 'object'
        ? Object.keys(v as Tx).sort().reduce((acc: Tx, k) => { acc[k] = canon((v as Tx)[k]); return acc }, {})
        : v
  const same = (x: unknown, y: unknown) => JSON.stringify(canon(x)) === JSON.stringify(canon(y))
  const cents = (v?: string) => Math.round(Number(v) * 100)

  for (const field of Object.keys(expected)) {
    const want = expected[field]
    const got = tx[field]
    if (field === 'Amount' && want && typeof want === 'object') {
      // The ledger's encoding drops trailing zeros ("61500.50" comes back as
      // "61500.5"), so a token amount is compared as a number of cents.
      const w = want as { currency: string; issuer: string; value: string }
      const g = got as { currency?: string; issuer?: string; value?: string } | string | undefined
      if (!g || typeof g === 'string' || g.currency !== w.currency || g.issuer !== w.issuer ||
          !Number.isFinite(Number(g.value)) || cents(g.value) !== cents(w.value) ||
          Math.abs(Number(g.value) - Number(w.value)) > 1e-9) {
        problems.push('Amount is not what was requested')
      }
    } else if (!same(got, want)) {
      problems.push(`${field} is not what was requested`)
    }
  }
  for (const field of Object.keys(tx)) {
    if (field in expected || field === 'Signers') continue
    if (field === 'Flags' && (tx.Flags === 0 || tx.Flags === undefined)) continue
    problems.push(`Unexpected ${field}`)
  }
  if (tx.SigningPubKey !== '') problems.push('Not a multi-signature transaction')
  const signers = (tx.Signers as Array<{ Signer: { Account: string } }> | undefined) ?? []
  if (signers.length !== 1 || signers[0].Signer.Account !== lender) problems.push('It is not signed by the lender alone')
  return problems
}

/** The same check, under the name the release path uses. */
export const verifyLenderSignedRelease = verifyLenderSigned

/**
 * The loan-account transaction reached the ledger but did not do its job (or
 * the slot it was signed for is gone with no successful transaction). The
 * lender's signature for it can never be used again: a new one is needed.
 */
export class SlotUsedUp extends Error {
  constructor(result: string) { super(`The ledger used up this release slot without paying (${result})`) }
}

/**
 * Is the validated transaction `hash` exactly the transaction `tx`, whoever
 * signed it? Both are compared with their signatures taken off. A failed read
 * throws: the caller must not guess.
 */
async function sameUnsigned(client: Client, hash: string, tx: Tx): Promise<boolean> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await client.request({ command: 'tx', transaction: hash, binary: true } as any)
  const r = res.result as unknown as { tx_blob?: string; tx?: string }
  const blob = r.tx_blob ?? r.tx
  if (typeof blob !== 'string') throw new Error('The ledger did not return the transaction that used this release slot')
  const onLedger = decode(blob) as Tx
  delete onLedger.Signers
  delete onLedger.TxnSignature
  const mine: Tx = { ...tx }
  delete mine.Signers
  delete mine.TxnSignature
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return encode(onLedger as any) === encode(mine as any)
}

/**
 * BuildChain's half of a release: add its signature to the payment the
 * lender already signed and submit both. Called only when both draw
 * conditions are recorded.
 */
export async function countersignAndSubmit(client: Client, buildchain: Wallet, lenderSignedBlob: string): Promise<{ hash: string }> {
  const tx = decode(lenderSignedBlob) as Tx
  delete tx.Signers
  delete tx.TxnSignature
  const combined = multisign([lenderSignedBlob, signAsSigner(buildchain, tx)])
  // Signing is deterministic, so the same two signatures always make the same
  // transaction with the same hash. That lets a retry tell "already paid" from
  // "refused": if an earlier attempt went through but its confirmation was
  // lost, the ledger rejects the second submission (the ticket is used up)
  // and the first one is found by its hash. Paid once, reported once.
  const hash = hashes.hashSignedTx(combined)
  try {
    return { hash: (await submitAndConfirm(client, combined)).hash }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const account = String(tx.Account)
    const ticket = Number(tx.TicketSequence)
    if (/tefNO_TICKET|tefPAST_SEQ|tefALREADY|not validated in time/.test(message) && Number.isFinite(ticket) && ticket > 0) {
      // What happened to this slot is decided from the account's own
      // validated history, never from a lookup that came back empty: a
      // payment that went through must not be mistaken for one that did not,
      // or the payee could be paid twice. Any failed read here throws, and
      // the caller leaves the payment as it is.
      let stillThere = false
      for (let i = 0; i < 5; i++) {
        const used = await findTicketUse(client, account, ticket)
        if (used) {
          if (used.hash === hash && used.result === 'tesSUCCESS') return { hash }
          // A different hash is not always a different payment. BuildChain's
          // signing key can be replaced; a payment countersigned with the key
          // before is the same payment under another hash. It is recognised by
          // what it pays, and recorded under the hash the ledger has.
          if (used.hash !== hash && used.result === 'tesSUCCESS' && await sameUnsigned(client, used.hash, tx)) return { hash: used.hash }
          // Another transaction used the slot, or this one reached the ledger
          // and failed there: this signature can never pay.
          throw new SlotUsedUp(used.hash === hash ? used.result : 'the slot was used by another transaction')
        }
        // Not in the validated history yet. The ledger refused this try
        // because the slot is spoken for, so something that uses it is on its
        // way in (an earlier try, sent moments ago) even if the last
        // validated ledger still shows the slot. Wait for it to land.
        stillThere = (await loanTickets(client, account)).includes(ticket)
        await new Promise(res => setTimeout(res, 2500))
      }
      // After several ledgers the slot is still there and nothing used it:
      // nothing happened. An ordinary failure, safe to try again later.
      if (stillThere) throw err
      throw new Error('The release slot is gone from the ledger but no transaction that used it was found. Left as it is so nothing can be paid twice; this needs a person to look.')
    }
    // A transaction that used the account's own sequence, not a slot (adding
    // slots does): an earlier try may have gone through. Its hash says so.
    if (/tefPAST_SEQ|tefALREADY|not validated in time/.test(message)) {
      for (let i = 0; i < 4; i++) {
        try {
          const found = await client.request({ command: 'tx', transaction: hash })
          const r = found.result as unknown as { validated?: boolean; meta?: Tx }
          if (r.validated && r.meta?.TransactionResult === 'tesSUCCESS') return { hash }
          if (r.validated) break
        } catch (lookupErr) {
          if (ledgerErrorCode(lookupErr) !== 'txnNotFound') throw lookupErr
        }
        await new Promise(res => setTimeout(res, 2000))
      }
    }
    // A "tec" result here came from a validated ledger: final, and it
    // consumed the slot.
    if (/^tec[A-Z_]+/.test(message)) throw new SlotUsedUp(message)
    throw err
  }
}

// ── Deposits and take-backs ───────────────────────────────────────────────────

/** The lender's deposit into a two-signature loan account. Signed and submitted from the lender's wallet. */
export function buildDeposit(o: { lender: string; loanAccount: string; token: TokenSpec; usd: number }): Tx {
  return {
    TransactionType: 'Payment',
    Account: o.lender,
    Destination: o.loanAccount,
    Amount: tokenAmount(o.token, o.usd),
    Memos: memo({ platform: 'BuildChain', event: 'loan_deposit', usd: usdValue(o.usd) }),
  }
}

/**
 * Method A take-back: once an escrow's CancelAfter has passed without a
 * release, the lender cancels it and the funds return to the lender's wallet.
 * The ledger enforces the date; BuildChain cannot stop or delay this.
 */
export function buildEscrowCancel(o: { lender: string; sequence: number }): Tx {
  return { TransactionType: 'EscrowCancel', Account: o.lender, Owner: o.lender, OfferSequence: o.sequence }
}

/** Method B take-back: money goes from the loan account back to the lender. Needs both signatures, like a release. */
export function buildRefundPayment(o: {
  loanAccount: string; lender: string; token: TokenSpec; usd: number; ticketSequence: number; fee?: string
}): Tx {
  return {
    TransactionType: 'Payment',
    Account: o.loanAccount,
    Destination: o.lender,
    Amount: tokenAmount(o.token, o.usd),
    Sequence: 0,
    TicketSequence: o.ticketSequence,
    Fee: o.fee ?? '1000',
    SigningPubKey: '',
    Memos: memo({ platform: 'BuildChain', event: 'loan_refund', usd: usdValue(o.usd) }),
  }
}

/**
 * Method B: withdraw a release the lender already signed (the draw was
 * declined or changed). A transaction that does nothing is signed by both
 * and uses up the release's ticket, after which the earlier signature can
 * never be used: the ledger itself refuses it.
 */
export function buildVoidTicket(o: { loanAccount: string; ticketSequence: number; drawRequestId?: string; fee?: string }): Tx {
  return {
    TransactionType: 'AccountSet',
    Account: o.loanAccount,
    Sequence: 0,
    TicketSequence: o.ticketSequence,
    Fee: o.fee ?? '1000',
    SigningPubKey: '',
    Memos: memo({ platform: 'BuildChain', event: 'release_withdrawn', drid: o.drawRequestId ?? null }),
  }
}

/**
 * The final result of a transaction the lender's wallet submitted, once it is
 * in a validated ledger ('tesSUCCESS' when it did what it said). Null when it
 * has not been validated in time.
 */
/**
 * A transaction the lender's own wallet will submit is given a last ledger
 * it can enter: about 45 minutes away, longer than a sign request lives. Past
 * that, a signed transaction that never arrived is provably dead, so nothing
 * waits on it for ever.
 */
export async function withLastLedger(client: Client, tx: Tx, ledgers = 900): Promise<Tx> {
  return { ...tx, LastLedgerSequence: (await client.getLedgerIndex()) + ledgers }
}

/**
 * True when a signed transaction can no longer enter the ledger: the
 * validated ledger is past the last one it named, and the ledger itself says
 * it has no such transaction. False whenever that is not certain.
 */
export async function isDeadTransaction(client: Client, signedHex: string | null, hash: string | null): Promise<boolean> {
  if (!signedHex || !hash) return false
  let last = 0
  try { last = Number((decode(signedHex) as Tx).LastLedgerSequence ?? 0) } catch { return false }
  if (!(last > 0)) return false
  if ((await client.getLedgerIndex()) <= last + 3) return false
  try {
    await client.request({ command: 'tx', transaction: hash })
    return false                       // it is known to the ledger
  } catch (err) {
    return ledgerErrorCode(err) === 'txnNotFound'
  }
}

export async function validatedResult(client: Client, hash: string, tries = 20): Promise<string | null> {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await client.request({ command: 'tx', transaction: hash })
      const r = res.result as unknown as { validated?: boolean; meta?: Tx }
      if (r.validated) return String(r.meta?.TransactionResult)
    } catch { /* not validated yet */ }
    await new Promise(res => setTimeout(res, 1500))
  }
  return null
}

/**
 * More release slots for a two-signature loan account. Every payment, refund
 * and withdrawal uses one slot (a ledger "ticket"), and a loan with several
 * payees per draw runs through them. Creating more is a transaction on the
 * loan account like any other: both signatures. It uses the account's own
 * sequence number, so it is signed and countersigned straight away.
 */
export async function buildAddSlots(client: Client, o: { loanAccount: string; count: number; fee?: string }): Promise<Tx> {
  const info = await client.request({ command: 'account_info', account: o.loanAccount, ledger_index: 'current' })
  const sequence = Number((info.result.account_data as unknown as { Sequence: number }).Sequence)
  return {
    TransactionType: 'TicketCreate',
    Account: o.loanAccount,
    TicketCount: Math.max(1, Math.min(100, Math.floor(o.count))),
    Sequence: sequence,
    Fee: o.fee ?? '1000',
    SigningPubKey: '',
    Memos: memo({ platform: 'BuildChain', event: 'loan_add_slots' }),
  }
}
