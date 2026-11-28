/**
 * Proves both dollar-token release methods in lib/xrpl/settlement.ts end to
 * end on the XRP Ledger TEST network, with throwaway faucet wallets and a
 * test dollar token issued by one of them (real RLUSD cannot be escrowed yet).
 *
 *   node scripts/prove-rlusd-settlement.js
 *
 * No real funds, no stored keys: every wallet is created for the run and
 * forgotten when it ends. Only addresses and transaction hashes are printed.
 */
const { execFileSync } = require('child_process')
const crypto = require('crypto')
const path = require('path')
const fs = require('fs')

const root = path.join(__dirname, '..')
const out = path.join(root, 'node_modules', '.cache', 'settlement-proof')
fs.mkdirSync(out, { recursive: true })
try {
  execFileSync(process.execPath, [
    path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
    path.join(root, 'lib', 'xrpl', 'settlement.ts'),
    '--outDir', out, '--module', 'commonjs', '--target', 'es2020',
    '--skipLibCheck', '--esModuleInterop', '--moduleResolution', 'node',
  ], { stdio: 'pipe' })
} catch (e) { /* type complaints do not stop the emit */ }
const S = require(path.join(out, 'settlement.js'))
const { Client, multisign } = require('xrpl')

const TESTNET = 'wss://s.altnet.rippletest.net:51233'
let passed = 0
function ok(label, cond, detail) {
  if (!cond) { console.error(`FAIL  ${label}${detail ? ' — ' + detail : ''}`); process.exitCode = 1; throw new Error('proof failed: ' + label) }
  passed++; console.log(`ok    ${label}${detail ? ' — ' + detail : ''}`)
}
async function expectRefused(label, fn) {
  try { await fn() } catch (e) { passed++; console.log(`ok    ${label} — refused (${String(e.message).slice(0, 60)})`); return }
  console.error(`FAIL  ${label} — it was accepted`); process.exitCode = 1; throw new Error('proof failed: ' + label)
}
async function send(client, wallet, tx) {
  const prepared = await client.autofill(tx)
  const { tx_blob } = wallet.sign(prepared)
  const done = await S.submitAndConfirm(client, tx_blob)
  return { hash: done.hash, sequence: prepared.Sequence }
}
function condition() {
  const preimage = crypto.randomBytes(32)
  const fp = crypto.createHash('sha256').update(preimage).digest('hex')
  return {
    condition: ('A0258020' + fp + '810120').toUpperCase(),
    fulfillment: ('A0228020' + preimage.toString('hex')).toUpperCase(),
  }
}

async function main() {
  const client = new Client(TESTNET)
  await client.connect()
  console.log('Connected to the XRPL test network. Creating throwaway wallets…')
  const fund = async () => (await client.fundWallet()).wallet
  const issuer = await fund(), lender = await fund(), payee = await fund(), bc = await fund(), loan = await fund()
  console.log(`issuer ${issuer.address}\nlender ${lender.address}\npayee  ${payee.address}\nBuildChain ${bc.address}\nloan account ${loan.address}\n`)

  // A test dollar token under the RLUSD currency code, issued by our own test issuer.
  const token = { currency: 'RLUSD', issuer: issuer.address }
  await send(client, issuer, { TransactionType: 'AccountSet', Account: issuer.address, SetFlag: 8 })
  ok('before the issuer opts in, the token is not escrowable', !(await S.issuerAllowsEscrow(client, issuer.address)))
  await send(client, issuer, { TransactionType: 'AccountSet', Account: issuer.address, SetFlag: S.ASF_ALLOW_TRUST_LINE_LOCKING })
  ok('issuer enabled Allow Trust Line Locking', await S.issuerAllowsEscrow(client, issuer.address))
  for (const w of [lender, payee]) {
    await send(client, w, { TransactionType: 'TrustSet', Account: w.address,
      LimitAmount: { currency: S.currencyCode('RLUSD'), issuer: issuer.address, value: '1000000000' } })
  }
  await send(client, issuer, { TransactionType: 'Payment', Account: issuer.address, Destination: lender.address,
    Amount: S.tokenAmount(token, 500000) })
  ok('lender holds 500,000.00 test dollars', Number(await S.tokenBalance(client, lender.address, token)) === 500000)

  // ── Method A: native token escrow ────────────────────────────────────────
  console.log('\nMethod A — native token escrow, signed by the lender')
  const draw1 = 84250.75
  const c1 = condition()
  const cancelAfter = new Date(Date.now() + 90 * 24 * 3600 * 1000)
  const createTx = S.buildLenderEscrowCreate({ lender: lender.address, payee: payee.address, token, usd: draw1,
    condition: c1.condition, cancelAfter, drawRequestId: 'proof-draw-1' })
  const created = await send(client, lender, createTx)          // the lender's own signature
  console.log(`      EscrowCreate ${created.hash}`)
  ok('lender balance fell by the draw while it is locked',
    Number(await S.tokenBalance(client, lender.address, token)) === 500000 - draw1)
  ok('BuildChain verifies the lender\'s escrow against the draw',
    (await S.verifyLenderEscrow(client, { owner: lender.address, sequence: created.sequence, payee: payee.address,
      token, usd: draw1, condition: c1.condition, minCancelAfter: new Date(Date.now() + 80 * 24 * 3600 * 1000) })).length === 0)
  ok('a wrong amount is caught by the same check',
    (await S.verifyLenderEscrow(client, { owner: lender.address, sequence: created.sequence, payee: payee.address,
      token, usd: draw1 + 1, condition: c1.condition })).length === 1)
  await expectRefused('nobody can release it without BuildChain\'s fulfillment', () =>
    send(client, payee, { TransactionType: 'EscrowFinish', Account: payee.address, Owner: lender.address, OfferSequence: created.sequence }))
  await expectRefused('the lender cannot cancel before the deadline', () =>
    send(client, lender, { TransactionType: 'EscrowCancel', Account: lender.address, Owner: lender.address, OfferSequence: created.sequence }))
  const fin = await S.finishTokenEscrow(client, bc, { owner: lender.address, sequence: created.sequence,
    condition: c1.condition, fulfillment: c1.fulfillment, drawRequestId: 'proof-draw-1' })
  console.log(`      EscrowFinish ${fin.hash}`)
  ok('payee received exactly the draw in test dollars', Number(await S.tokenBalance(client, payee.address, token)) === draw1,
    await S.tokenBalance(client, payee.address, token))

  // An unreleased escrow goes back to the lender after its deadline.
  const draw2 = 1000
  const c2 = condition()
  const soon = new Date(Date.now() + 20 * 1000)
  const created2 = await send(client, lender, S.buildLenderEscrowCreate({ lender: lender.address, payee: payee.address,
    token, usd: draw2, condition: c2.condition, cancelAfter: soon, drawRequestId: 'proof-draw-2' }))
  const before = Number(await S.tokenBalance(client, lender.address, token))
  console.log('      waiting for the cancel deadline (about 40 s)…')
  await new Promise(r => setTimeout(r, 40000))
  await send(client, lender, { TransactionType: 'EscrowCancel', Account: lender.address, Owner: lender.address, OfferSequence: created2.sequence })
  ok('after the deadline the lender gets an unreleased draw back',
    Number(await S.tokenBalance(client, lender.address, token)) === before + draw2)

  // ── Several payees on one draw: each is its own ledger payment ────────────
  console.log('\nOne draw, several payees — each paid by its own transaction')
  const sub1 = await fund(), sub2 = await fund()
  await send(client, sub1, { TransactionType: 'TrustSet', Account: sub1.address,
    LimitAmount: { currency: S.currencyCode('RLUSD'), issuer: issuer.address, value: '1000000000' } })
  // sub2 never sets its wallet up, so it cannot be paid.
  ok('a payee whose wallet is not set up is detected before anyone signs',
    (await S.tokenBalance(client, sub2.address, token)) === null && (await S.tokenBalance(client, sub1.address, token)) !== null)
  const gcShare = 12000.25, subShare = 8000.5
  const cGc = condition(), cSub = condition()       // a separate release condition per payee
  const payeeStart = Number(await S.tokenBalance(client, payee.address, token))
  const eGc = await send(client, lender, S.buildLenderEscrowCreate({ lender: lender.address, payee: payee.address, token, usd: gcShare,
    condition: cGc.condition, cancelAfter, drawRequestId: 'proof-draw-5' }))
  const eSub = await send(client, lender, S.buildLenderEscrowCreate({ lender: lender.address, payee: sub1.address, token, usd: subShare,
    condition: cSub.condition, cancelAfter, drawRequestId: 'proof-draw-5' }))
  await expectRefused('one payee\'s release key does not open another payee\'s escrow', () =>
    S.finishTokenEscrow(client, bc, { owner: lender.address, sequence: eSub.sequence, condition: cSub.condition, fulfillment: cGc.fulfillment }))
  await S.finishTokenEscrow(client, bc, { owner: lender.address, sequence: eGc.sequence, condition: cGc.condition, fulfillment: cGc.fulfillment })
  ok('the general contractor received exactly its share', Number(await S.tokenBalance(client, payee.address, token)) === payeeStart + gcShare)
  ok('the subcontractor has not been paid until its own release', Number(await S.tokenBalance(client, sub1.address, token)) === 0)
  await S.finishTokenEscrow(client, bc, { owner: lender.address, sequence: eSub.sequence, condition: cSub.condition, fulfillment: cSub.fulfillment })
  ok('the subcontractor received exactly its share, in its own wallet', Number(await S.tokenBalance(client, sub1.address, token)) === subShare)

  // ── Method B: two-signature loan account ─────────────────────────────────
  console.log('\nMethod B — two-signature loan account')
  const setup = await S.setUpLoanAccount(client, loan, { lender: lender.address, buildchain: bc.address, token, tickets: 3 })
  ok('loan account passes the on-ledger check a lender would run',
    (await S.verifyLoanAccount(client, loan.address, { lender: lender.address, buildchain: bc.address, token })).length === 0)
  ok('three release tickets are ready', setup.ticketSequences.length === 3)
  await send(client, lender, { TransactionType: 'Payment', Account: lender.address, Destination: loan.address,
    Amount: S.tokenAmount(token, 200000) })
  ok('lender deposited 200,000.00 test dollars', Number(await S.tokenBalance(client, loan.address, token)) === 200000)
  await expectRefused('the key that created the loan account can no longer move anything', () =>
    send(client, loan, { TransactionType: 'Payment', Account: loan.address, Destination: payee.address, Amount: S.tokenAmount(token, 1) }))

  const draw3 = 61500.5
  const payeeBefore = Number(await S.tokenBalance(client, payee.address, token))
  const release = S.buildReleasePayment({ loanAccount: loan.address, payee: payee.address, token, usd: draw3,
    ticketSequence: setup.ticketSequences[0], drawRequestId: 'proof-draw-3' })
  const lenderSig = S.signAsSigner(lender, release)             // at approval
  await expectRefused('the lender\'s signature alone releases nothing', () => S.submitMultisigned(client, [lenderSig]))
  const bcSig = S.signAsSigner(bc, release)                     // only when both conditions are recorded
  await expectRefused('BuildChain\'s signature alone releases nothing', () => S.submitMultisigned(client, [bcSig]))
  ok('BuildChain confirms the lender signed exactly this release',
    S.verifyLenderSignedRelease(lenderSig, release, lender.address).length === 0)
  ok('a signature over a different amount is caught',
    S.verifyLenderSignedRelease(S.signAsSigner(lender, { ...release, Amount: S.tokenAmount(token, draw3 + 1) }), release, lender.address).length > 0)
  ok('a signature from someone other than the lender is caught',
    S.verifyLenderSignedRelease(S.signAsSigner(payee, release), release, lender.address).length > 0)
  const rel = await S.countersignAndSubmit(client, bc, lenderSig)   // what the app does at release
  console.log(`      Release payment ${rel.hash}`)
  ok('payee received exactly the draw', Number(await S.tokenBalance(client, payee.address, token)) === payeeBefore + draw3)
  ok('loan account holds the remainder', Number(await S.tokenBalance(client, loan.address, token)) === 200000 - draw3)
  await expectRefused('the same signed release cannot be replayed', () => S.submitMultisigned(client, [lenderSig, bcSig]))
  // The app's own release step, run a second time (as after a lost confirmation):
  const again = await S.countersignAndSubmit(client, bc, lenderSig)
  ok('releasing the same payment again reports the first payment and pays nothing more',
    again.hash === rel.hash && Number(await S.tokenBalance(client, payee.address, token)) === payeeBefore + draw3)

  // Take-backs on the loan account.
  console.log('\nMethod B — refunds and withdrawn releases')
  const lenderBefore = Number(await S.tokenBalance(client, lender.address, token))
  const refund = S.buildRefundPayment({ loanAccount: loan.address, lender: lender.address, token, usd: 25000,
    ticketSequence: setup.ticketSequences[1] })
  const refundSig = S.signAsSigner(lender, refund)
  ok('the lender\'s refund signature matches the refund', S.verifyLenderSigned(refundSig, refund, lender.address).length === 0)
  await S.countersignAndSubmit(client, bc, refundSig)
  ok('the lender got 25,000.00 back from the loan account',
    Number(await S.tokenBalance(client, lender.address, token)) === lenderBefore + 25000)

  const withdrawn = S.buildReleasePayment({ loanAccount: loan.address, payee: payee.address, token, usd: 5000,
    ticketSequence: setup.ticketSequences[2], drawRequestId: 'proof-draw-4' })
  const withdrawnSig = S.signAsSigner(lender, withdrawn)          // the lender approved, then the draw is declined
  const voidTx = S.buildVoidTicket({ loanAccount: loan.address, ticketSequence: setup.ticketSequences[2], drawRequestId: 'proof-draw-4' })
  const voidSig = S.signAsSigner(lender, voidTx)
  ok('the lender\'s withdrawal signature matches', S.verifyLenderSigned(voidSig, voidTx, lender.address).length === 0)
  ok('a release signature cannot pass as a withdrawal', S.verifyLenderSigned(withdrawnSig, voidTx, lender.address).length > 0)
  await S.countersignAndSubmit(client, bc, voidSig)
  await expectRefused('after a withdrawal, the earlier release signature is dead', () => S.countersignAndSubmit(client, bc, withdrawnSig))
  ok('the withdrawn draw\'s money is still in the loan account',
    Number(await S.tokenBalance(client, loan.address, token)) === 200000 - draw3 - 25000)

  // More release slots, by both signatures.
  const slotsBefore = (await S.loanTickets(client, loan.address)).length
  const addSlots = await S.buildAddSlots(client, { loanAccount: loan.address, count: 5 })
  const addSig = S.signAsSigner(lender, addSlots)
  ok('the lender\'s signature for more slots matches the request', S.verifyLenderSigned(addSig, addSlots, lender.address).length === 0)
  await expectRefused('BuildChain cannot add slots (or anything else) on its own', () => S.submitMultisigned(client, [S.signAsSigner(bc, addSlots)]))
  await S.countersignAndSubmit(client, bc, addSig)
  ok('five release slots were added to the loan account', (await S.loanTickets(client, loan.address)).length === slotsBefore + 5)

  // ── When things go wrong ─────────────────────────────────────────────────
  // Each case below is forced, not assumed: a lost confirmation, two runs at
  // once, a payee who cannot be paid, a request lost track of.
  console.log('\nWhen things go wrong')
  const free = () => S.loanTickets(client, loan.address)
  const loanBal = async () => Number(await S.tokenBalance(client, loan.address, token))
  const payeeBal = async () => Number(await S.tokenBalance(client, payee.address, token))

  // 1. The payment went through but the app never heard back (the run was
  //    cut off). It is submitted here without waiting; the app's release step
  //    is then run as a later retry would run it.
  {
    const t = (await free())[0]
    const tx = S.buildReleasePayment({ loanAccount: loan.address, payee: payee.address, token, usd: 1111.11, ticketSequence: t, drawRequestId: 'proof-lost' })
    const sig = S.signAsSigner(lender, tx)
    const before = await payeeBal()
    await client.request({ command: 'submit', tx_blob: multisign([sig, S.signAsSigner(bc, tx)]) })   // sent; confirmation "lost"
    const retry = await S.countersignAndSubmit(client, bc, sig)
    ok('after a lost confirmation, the retry finds the payment already made and pays nothing more',
      !!retry.hash && await payeeBal() === before + 1111.11)
  }

  // 2. Two runs release the same payment at the same moment.
  {
    const t = (await free())[0]
    const tx = S.buildReleasePayment({ loanAccount: loan.address, payee: payee.address, token, usd: 2222.22, ticketSequence: t, drawRequestId: 'proof-twice' })
    const sig = S.signAsSigner(lender, tx)
    const before = await payeeBal()
    const second = new Client(TESTNET); await second.connect()
    const [a, b] = await Promise.all([S.countersignAndSubmit(client, bc, sig), S.countersignAndSubmit(second, bc, sig)])
    await second.disconnect()
    ok('two runs releasing the same payment at once both report one payment, made once',
      a.hash === b.hash && await payeeBal() === before + 2222.22)
  }

  // 3. A payee whose wallet cannot receive the token (sub2 never set it up).
  {
    const t = (await free())[0]
    const tx = S.buildReleasePayment({ loanAccount: loan.address, payee: sub2.address, token, usd: 3333.33, ticketSequence: t, drawRequestId: 'proof-refused' })
    const sig = S.signAsSigner(lender, tx)
    const before = await loanBal()
    let first = null, again = null
    try { await S.countersignAndSubmit(client, bc, sig) } catch (e) { first = e }
    ok('a payment the ledger refuses is reported as a used-up slot, not as a failure to retry', first instanceof S.SlotUsedUp, first && first.message)
    try { await S.countersignAndSubmit(client, bc, sig) } catch (e) { again = e }
    ok('trying it again gives the same definite answer, from the ledger\'s history', again instanceof S.SlotUsedUp)
    ok('nothing left the loan account', await loanBal() === before)
    ok('its slot is gone, so the old signature can never pay', !(await free()).includes(t))
  }

  // 4. Adding slots, run a second time after it had already succeeded.
  {
    const count = (await free()).length
    const tx = await S.buildAddSlots(client, { loanAccount: loan.address, count: 2 })
    const sig = S.signAsSigner(lender, tx)
    const one = await S.countersignAndSubmit(client, bc, sig)
    const two = await S.countersignAndSubmit(client, bc, sig)
    ok('adding slots twice with one signature adds them once', one.hash === two.hash && (await free()).length === count + 2)
  }

  // 5. An escrow whose sign request was lost track of is found by its
  //    condition, and an escrow released twice is released once.
  {
    const c = condition()
    const e = await send(client, lender, S.buildLenderEscrowCreate({ lender: lender.address, payee: payee.address, token, usd: 444.44,
      condition: c.condition, cancelAfter, drawRequestId: 'proof-found' }))
    const found = await S.findEscrowByCondition(client, lender.address, c.condition)
    ok('an escrow already on the ledger for a payee is found by its release condition', !!found && found.sequence === e.sequence && found.hash === e.hash)
    ok('a condition nobody has locked money under finds nothing', (await S.findEscrowByCondition(client, lender.address, condition().condition)) === null)
    const before = await payeeBal()
    const f1 = await S.finishTokenEscrow(client, bc, { owner: lender.address, sequence: e.sequence, condition: c.condition, fulfillment: c.fulfillment })
    const f2 = await S.finishTokenEscrow(client, bc, { owner: lender.address, sequence: e.sequence, condition: c.condition, fulfillment: c.fulfillment })
    ok('releasing an escrow a second time reports the first release and pays nothing more', f1.hash === f2.hash && await payeeBal() === before + 444.44)
    ok('once released, it is no longer found as locked', (await S.findEscrowByCondition(client, lender.address, c.condition)) === null)
    const f3 = await S.finishTokenEscrow(client, bc, { owner: lender.address, sequence: e.sequence, condition: c.condition, fulfillment: c.fulfillment, priorHash: f1.hash })
    ok('a release whose hash was written down first is found by that hash, without submitting again', f3.hash === f1.hash && await payeeBal() === before + 444.44)
  }

  // 6. A signed transaction that never reached the ledger is recognised as
  //    dead only once the ledger has moved past its last valid ledger.
  {
    const prepared = await client.autofill({ TransactionType: 'AccountSet', Account: payee.address })
    prepared.LastLedgerSequence = (await client.getLedgerIndex()) + 2
    const signed = payee.sign(prepared)                               // signed, never submitted
    ok('a just-signed transaction is not called dead', !(await S.isDeadTransaction(client, signed.tx_blob, signed.hash)))
    console.log('      waiting for the ledger to move past it (about 25 s)…')
    await new Promise(r => setTimeout(r, 25000))
    ok('once it can no longer enter the ledger, it is called dead', await S.isDeadTransaction(client, signed.tx_blob, signed.hash))
    ok('a transaction that did reach the ledger is never called dead', !(await S.isDeadTransaction(client, signed.tx_blob, rel.hash)))
  }

  // 7. The ledger not answering is never read as an answer.
  {
    const down = { request: async () => { throw new Error('websocket was closed') } }
    let threw = false
    try { await S.verifyLenderEscrow(down, { owner: lender.address, sequence: 1, payee: payee.address, token, usd: 1, condition: c1.condition }) } catch { threw = true }
    ok('a dropped connection while checking an escrow is an error, not "no escrow"', threw)
    const none = { request: async () => { const e = new Error('Requested ledger entry not found.'); e.data = { error: 'entryNotFound' }; throw e } }
    ok('the ledger saying "no such escrow" is reported as exactly that',
      (await S.verifyLenderEscrow(none, { owner: lender.address, sequence: 1, payee: payee.address, token, usd: 1, condition: c1.condition })).length === 1)
    threw = false
    try { await S.findEscrowFinish(down, lender.address, 1) } catch { threw = true }
    ok('a dropped connection while reading an escrow\'s history is an error, not "never released"', threw)
    threw = false
    try { await S.findTicketUse(down, loan.address, 5) } catch { threw = true }
    ok('a dropped connection while reading a slot\'s history is an error, not "unused"', threw)
    // Someone else's transaction that happens to use the same slot number on
    // THEIR account must not be mistaken for the loan account's own.
    const foreign = { request: async () => ({ result: { transactions: [
      { validated: true, hash: 'F'.repeat(64), tx_json: { Account: payee.address, TicketSequence: 5, TransactionType: 'Payment' }, meta: { TransactionResult: 'tesSUCCESS' } },
    ] } }) }
    ok('another account\'s transaction with the same slot number is ignored', (await S.findTicketUse(foreign, loan.address, 5)) === null)
    const own = { request: async () => ({ result: { transactions: [
      { validated: true, hash: 'A'.repeat(64), tx_json: { Account: loan.address, TicketSequence: 5, TransactionType: 'Payment' }, meta: { TransactionResult: 'tesSUCCESS' } },
    ] } }) }
    ok('the loan account\'s own transaction on that slot is found', (await S.findTicketUse(own, loan.address, 5))?.hash === 'A'.repeat(64))
  }

  await client.disconnect()
  console.log(`\nAll ${passed} checks passed on the XRPL test network.`)
}

main().catch(async (e) => { console.error(e.message); process.exitCode = 1; setTimeout(() => process.exit(1), 500) })
