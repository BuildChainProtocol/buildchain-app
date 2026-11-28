/**
 * End-to-end test rig: the real routes, a real (throwaway) database, the real
 * XRP Ledger TEST network, and scripted people.
 *
 *   supabase start            (once; needs Docker running)
 *   node scripts/e2e/run.js   (resets the local database, runs every scenario)
 *
 * What is real: every route in app/api, the database with every migration
 * applied (a local Supabase, never the live one), sign-in, row-level
 * security, and every ledger transaction (test network, faucet wallets, a
 * test dollar token issued for the run).
 *
 * What is stood in for: the Xaman wallet service. A small server here plays
 * it, and "the lender's phone" is this script signing with the lender's test
 * wallet. So this proves BuildChain's handling of every wallet answer, not
 * Xaman itself.
 *
 * It forces the things reviews can only reason about: two browser tabs at
 * once, a status check racing itself, three release runs at once, a run that
 * died after paying and before writing it down, a payee who cannot be paid, a
 * sign request lost track of, and paying a payee after the draw has closed.
 *
 * No real funds, no stored keys: every wallet is made for the run.
 */
const { spawn, execFileSync, execSync } = require('child_process')
const http = require('http')
const path = require('path')
const fs = require('fs')
const crypto = require('crypto')

const root = path.join(__dirname, '..', '..')
const out = path.join(root, 'node_modules', '.cache', 'e2e-rig')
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
const { Client, Wallet, xrpToDrops } = require('xrpl')
const { createClient } = require('@supabase/supabase-js')
const { createServerClient } = require('@supabase/ssr')

const TESTNET = 'wss://s.altnet.rippletest.net:51233'
const APP_PORT = 3210
const XAMAN_PORT = 4010
const APP = `http://127.0.0.1:${APP_PORT}`
const CRON_SECRET = 'rig-' + crypto.randomBytes(8).toString('hex')
const only = (process.argv.find(a => a.startsWith('--only=')) || '').slice(7)

let passed = 0
const failures = []
function ok(label, cond, detail) {
  if (cond) { passed++; console.log(`ok    ${label}${detail ? ' — ' + detail : ''}`) }
  else { failures.push(label); console.error(`FAIL  ${label}${detail ? ' — ' + detail : ''}`) }
  return !!cond
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const cents = n => Math.round(Number(n) * 100)

// ── The stand-in wallet service ──────────────────────────────────────────────
const payloads = new Map()          // uuid -> { txjson, options, meta, response, created }
let client                           // ledger connection
let created = 0
function startXaman() {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }
      const m = /^\/payload(?:\/([0-9a-f-]{36}))?$/.exec(req.url)
      if (!m) return send(404, {})
      if (req.method === 'POST' && !m[1]) {
        const j = JSON.parse(body || '{}')
        const uuid = crypto.randomUUID()
        created++
        payloads.set(uuid, { uuid, txjson: j.txjson, options: j.options || {}, userToken: j.user_token || null, identifier: j.custom_meta && j.custom_meta.identifier,
          meta: { resolved: false, signed: false, expired: false, cancelled: false }, response: {} })
        return send(200, { uuid, next: { always: `http://rig/sign/${uuid}` }, refs: { qr_png: `http://rig/qr/${uuid}.png` }, pushed: !!j.user_token })
      }
      const p = payloads.get(m[1])
      if (!p) return send(404, { error: { code: 404 } })
      if (req.method === 'GET') {
        return send(200, { meta: p.meta, response: p.response, application: { issued_user_token: p.meta.signed ? 'rig-user-token' : null } })
      }
      if (req.method === 'DELETE') {
        if (p.meta.resolved) return send(200, { result: { cancelled: false, reason: 'ALREADY_RESOLVED' } })
        if (p.meta.cancelled) return send(200, { result: { cancelled: false, reason: 'ALREADY_CANCELLED' } })
        p.meta.cancelled = true
        return send(200, { result: { cancelled: true, reason: 'OK' } })
      }
      send(405, {})
    })
  })
  return new Promise(resolve => server.listen(XAMAN_PORT, '127.0.0.1', () => resolve(server)))
}
const openPayloads = () => [...payloads.values()].filter(p => !p.meta.resolved && !p.meta.cancelled && !p.meta.expired)
/** "The lender approves the request on their phone." */
async function signOnPhone(p, wallet) {
  if (p.options.multisign) {
    p.response = { account: wallet.address, txid: null, hex: S.signAsSigner(wallet, p.txjson) }
  } else {
    const prepared = await client.autofill({ ...p.txjson, Account: p.txjson.Account || wallet.address })
    const signed = wallet.sign(prepared)
    await S.submitAndConfirm(client, signed.tx_blob)
    p.response = { account: wallet.address, txid: signed.hash, hex: signed.tx_blob }
  }
  p.meta.resolved = true; p.meta.signed = true
}

// ── Helpers ──────────────────────────────────────────────────────────────────
async function api(method, url, cookie, body) {
  const res = await fetch(APP + url, {
    method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  let json = null
  try { json = await res.json() } catch { /* not JSON */ }
  return { status: res.status, json: json || {} }
}
const atOnce = (n, fn) => Promise.all(Array.from({ length: n }, () => fn()))

async function ledgerSend(wallet, tx) {
  const prepared = await client.autofill(tx)
  const { tx_blob } = wallet.sign(prepared)
  return S.submitAndConfirm(client, tx_blob)
}

function supabaseStatus() {
  const raw = execSync('supabase status -o json', { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString()
  const j = JSON.parse(raw.slice(raw.indexOf('{')))
  return { url: j.API_URL, anon: j.ANON_KEY, service: j.SERVICE_ROLE_KEY }
}

async function sessionCookie(sb, email, password) {
  let jar = []
  const c = createServerClient(sb.url, sb.anon, {
    cookies: { getAll: () => jar, setAll: list => { for (const x of list) { jar = jar.filter(y => y.name !== x.name); if (x.value) jar.push({ name: x.name, value: x.value }) } } },
  })
  const { error } = await c.auth.signInWithPassword({ email, password })
  if (error) throw new Error(`sign-in failed for ${email}: ${error.message}`)
  return jar.map(x => `${x.name}=${x.value}`).join('; ')
}

async function startApp(env) {
  const log = fs.createWriteStream(path.join(out, 'app.log'))
  const child = spawn(process.execPath, [path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next'), 'dev', '-p', String(APP_PORT)], {
    cwd: root, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.pipe(log); child.stderr.pipe(log)
  for (let i = 0; i < 90; i++) {
    await sleep(2000)
    try { const r = await fetch(APP + '/api/cron/daily'); if (r.status < 500) return child } catch { /* not up yet */ }
  }
  child.kill()
  throw new Error('The app did not start; see ' + path.join(out, 'app.log'))
}

// ── The run ──────────────────────────────────────────────────────────────────
async function main() {
  if (!process.argv.includes('--no-reset')) {
    console.log('Resetting the local test database (every migration, from nothing)…')
    execSync('supabase db reset', { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
  }
  const sb = supabaseStatus()
  if (!/127\.0\.0\.1|localhost/.test(sb.url)) throw new Error('Refusing to run: the database is not a local one')
  const db = createClient(sb.url, sb.service, { auth: { persistSession: false } })

  client = new Client(TESTNET)
  await client.connect()
  console.log('Connected to the XRPL test network. Creating throwaway wallets…')
  // One wallet from the test network's faucet (it refuses many requests at
  // once); every other wallet is made here and funded from that one.
  let bank = null
  for (let i = 0; i < 8 && !bank; i++) {
    try { bank = (await client.fundWallet()).wallet } catch (e) { console.log('   the faucet is busy; trying again in 30 s…'); await sleep(30000) }
  }
  if (!bank) throw new Error('The test network faucet would not fund a wallet. Try again later.')
  const bankXrp = Number(await client.getXrpBalance(bank.address))
  const names = ['issuer', 'lender', 'bc', 'gc', 'sub1', 'sub2', 'sub3', 'loan']
  const need = { loan: 14, bc: 12, lender: 8 }
  const total = names.reduce((t, n) => t + (need[n] || 5), 0)
  if (bankXrp < total + 3) throw new Error(`The faucet gave ${bankXrp} test XRP; the rig needs ${total + 3}`)
  const made = {}
  for (const n of names) {
    made[n] = Wallet.generate()
    await ledgerSend(bank, { TransactionType: 'Payment', Account: bank.address, Destination: made[n].address, Amount: xrpToDrops(String(need[n] || 5)) })
  }
  const { issuer, lender, bc, gc, sub1, sub2, sub3, loan } = made
  const token = { currency: 'RLUSD', issuer: issuer.address }
  const trust = w => ledgerSend(w, { TransactionType: 'TrustSet', Account: w.address, LimitAmount: { currency: S.currencyCode('RLUSD'), issuer: issuer.address, value: '1000000000' } })
  await ledgerSend(issuer, { TransactionType: 'AccountSet', Account: issuer.address, SetFlag: 8 })
  await ledgerSend(issuer, { TransactionType: 'AccountSet', Account: issuer.address, SetFlag: S.ASF_ALLOW_TRUST_LINE_LOCKING })
  await Promise.all([trust(lender), trust(gc), trust(sub1), trust(sub3)])        // sub2 is NOT set up
  await ledgerSend(issuer, { TransactionType: 'Payment', Account: issuer.address, Destination: lender.address, Amount: S.tokenAmount(token, 500000) })
  await S.setUpLoanAccount(client, loan, { lender: lender.address, buildchain: bc.address, token, tickets: 20 })
  await ledgerSend(lender, { TransactionType: 'Payment', Account: lender.address, Destination: loan.address, Amount: S.tokenAmount(token, 200000) })
  const bal = async a => Number(await S.tokenBalance(client, a, token) || 0)
  console.log('Ledger ready: a lender with test dollars, a two-signature loan account, payees.\n')

  // People.
  const password = 'Rig-' + crypto.randomBytes(9).toString('base64url')
  const person = async (email, role, name) => {
    const { data, error } = await db.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { role, full_name: name } })
    if (error) throw new Error(`could not create ${email}: ${error.message}`)
    const { error: upErr } = await db.from('profiles').upsert({ id: data.user.id, role, email, full_name: name })
    const { data: back } = await db.from('profiles').select('role').eq('id', data.user.id).single()
    if (upErr || !back || back.role !== role) throw new Error(`could not give ${email} the role ${role}: ${upErr ? upErr.message : 'role is ' + (back && back.role)}`)
    return data.user.id
  }
  const lenderUser = await person('lender@rig.test', 'lender', 'Rig Lender')
  const borrowerUser = await person('builder@rig.test', 'borrower', 'Rig Builder')
  const otherLenderUser = await person('other-lender@rig.test', 'lender', 'Another Lender')
  const one = async (q) => { const { data, error } = await q; if (error) throw new Error(error.message); return data }
  const lenderRow = await one(db.from('lenders').insert({ company_name: 'Rig Lending', profile_id: lenderUser, xrp_address: lender.address, email: 'lender@rig.test' }).select().single())
  await one(db.from('lenders').insert({ company_name: 'Another Lending', profile_id: otherLenderUser, email: 'other-lender@rig.test' }).select().single())
  const borrowerRow = await one(db.from('borrowers').insert({ company_name: 'Rig Builders', profile_id: borrowerUser, xrp_address: gc.address, email: 'builder@rig.test' }).select().single())
  const project = async (name, method) => one(db.from('projects').insert({
    name, loan_amount: 1000000, borrower_id: borrowerRow.id, lender_id: lenderRow.id, stage: 'active',
    settlement_method: method, loan_account: method === 'two_signature' ? loan.address : null, loan_number: 'RIG-' + crypto.randomBytes(3).toString('hex'),
  }).select().single())
  const projB = await project('Rig Tower (two-signature)', 'two_signature')
  const projA = await project('Rig Court (escrow)', 'token_escrow')
  const newDraw = async (proj, payees) => {
    const net = payees.reduce((t, p) => t + p.amount, 0)
    return one(db.from('draw_requests').insert({
      project_id: proj.id, amount: net, net_amount: net, status: 'submitted', submitted_at: new Date().toISOString(),
      purpose: 'Rig draw', payees, submitted_by: borrowerUser,
    }).select().single())
  }
  const meetConditions = async (draw) => {
    await one(db.from('inspections').insert({
      project_id: draw.project_id, draw_request_id: draw.id, inspector_name: 'Rig Inspector', inspector_email: 'inspector@rig.test', status: 'passed',
      credential_nft_id: 'RIG' + crypto.randomBytes(30).toString('hex').toUpperCase(), submitted_at: new Date().toISOString(),
    }).select().single())
    await one(db.from('draw_requests').update({
      inspection_done: true, lien_waiver: true, lien_waiver_nft_id: 'RIG' + crypto.randomBytes(30).toString('hex').toUpperCase(),
    }).eq('id', draw.id).select().single())
  }
  const rows = async id => (await one(db.from('draw_payments').select('*').eq('draw_request_id', id).order('seq')))
  const drawNow = async id => one(db.from('draw_requests').select('*').eq('id', id).single())
  const drawn = async pid => Number((await one(db.from('projects').select('amount_drawn').eq('id', pid).single())).amount_drawn || 0)

  const xaman = await startXaman()
  console.log('Starting the app against the test database (first start compiles; a minute or two)…')
  const app = await startApp({
    NEXT_PUBLIC_SUPABASE_URL: sb.url, NEXT_PUBLIC_SUPABASE_ANON_KEY: sb.anon, SUPABASE_SERVICE_ROLE_KEY: sb.service,
    NEXT_PUBLIC_APP_URL: APP, XRPL_NETWORK: TESTNET, XRPL_WALLET_SEED: bc.seed, XRPL_DEFAULT_DESTINATION: gc.address,
    SETTLEMENT_TOKEN_ISSUER: issuer.address, SETTLEMENT_TOKEN_CURRENCY: 'RLUSD',
    XAMAN_API_KEY: 'rig', XAMAN_API_SECRET: 'rig', XAMAN_API_BASE: `http://127.0.0.1:${XAMAN_PORT}`,
    CRON_SECRET, RESEND_API_KEY: '', BUILDINGBLOCK_WEBHOOK_URL: '', VERCEL: '',
  })
  const stop = async () => { try { app.kill() } catch {} try { xaman.close() } catch {} try { await client.disconnect() } catch {} }

  try {
    const cookie = await sessionCookie(sb, 'lender@rig.test', password)
    const otherCookie = await sessionCookie(sb, 'other-lender@rig.test', password)
    const builderCookie = await sessionCookie(sb, 'builder@rig.test', password)
    const cron = () => fetch(APP + '/api/cron/daily', { headers: { Authorization: `Bearer ${CRON_SECRET}` } }).then(r => r.json())

    /** The lender signs every payee on a draw, with two tabs open the whole time. */
    async function signDraw(drawId, { tabs = 2 } = {}) {
      const before = created
      let last = await atOnce(tabs, () => api('POST', `/api/draws/${drawId}/sign`, cookie))
      if (last.every(r => r.status >= 400)) console.log('   (sign answered ' + last.map(r => `${r.status} ${String(r.json.error || '').slice(0, 140)}`).join(' | ') + ')')
      for (let i = 0; i < 40; i++) {
        const open = openPayloads()
        if (open.length > 1) ok('never two sign requests open at once', false, `${open.length} open`)
        if (open.length === 1) await signOnPhone(open[0], lender)
        last = await atOnce(tabs, () => api('GET', `/api/draws/${drawId}/sign`, cookie))
        const states = last.map(r => r.json.state)
        if (states.includes('locked')) break
        if (states.every(s => s === 'none' || s === 'problem' || s === 'expired' || s === 'rejected')) {
          last = await atOnce(tabs, () => api('POST', `/api/draws/${drawId}/sign`, cookie))
          if (last.some(r => r.json.signatureNeeded === false)) break
          if (last.every(r => r.status >= 400)) break
        }
        await sleep(600)
      }
      return { asked: created - before, last }
    }
    const check = drawId => api('POST', `/api/draws/${drawId}/conditions`, cookie)

    // ── 1. A normal draw, with everything done twice at once ──────────────────
    if (!only || only === '1') {
      console.log('\n1. Two-signature draw: three payees (one not set up), two tabs, three release runs at once')
      const d = await newDraw(projB, [
        { sub_name: 'Rig Builders', wallet: gc.address, amount: 15000.25, bb_pay_app_id: 101 },
        { sub_name: 'Sub One', sub_code: 'S1', wallet: sub1.address, amount: 10000.5, bb_pay_app_id: 102 },
        { sub_name: 'Sub Two', sub_code: 'S2', wallet: sub2.address, amount: 5000, bb_pay_app_id: 103 },
      ])
      const wrong = await api('POST', `/api/draws/${d.id}/sign`, otherCookie)
      ok('another lender cannot sign this loan\'s draw', wrong.status === 403 || wrong.status === 404, String(wrong.status))
      const builder = await api('POST', `/api/draws/${d.id}/sign`, builderCookie)
      ok('the builder cannot sign their own draw', builder.status === 403, String(builder.status))

      const start = { gc: await bal(gc.address), sub1: await bal(sub1.address), loan: await bal(loan.address), drawn: await drawn(projB.id) }
      const signed = await signDraw(d.id)
      let r = await rows(d.id)
      ok('the payment list has every payee and adds up to the draw', r.length === 3 && cents(r.reduce((t, x) => t + Number(x.amount), 0)) === cents(30000.75), `${r.length} rows`)
      ok('two payees signed for, the one without a wallet set-up on hold', r.filter(x => x.status === 'locked').length === 2 && r.find(x => x.sub_code === 'S2').status === 'held', r.map(x => x.status).join(','))
      ok('the lender was asked exactly once per payable payee, despite two tabs', signed.asked === 2, `${signed.asked} requests`)
      const tickets = r.filter(x => x.status === 'locked').map(x => x.release_ticket)
      ok('each signed payee has its own release slot', tickets.length === 2 && tickets[0] !== tickets[1] && tickets.every(t => t != null), tickets.join(','))
      let dn = await drawNow(d.id)
      ok('the draw is locked for what was signed, not for its full amount', dn.settlement_state === 'locked' && cents(dn.settlement_amount) === cents(25000.75), `${dn.settlement_state} ${dn.settlement_amount}`)

      const approvals = await atOnce(2, () => api('PATCH', `/api/draws/${d.id}`, cookie, { status: 'approved' }))
      dn = await drawNow(d.id)
      ok('approved once, by two clicks at once', dn.status === 'approved' && approvals.every(a => a.status === 200 || a.status === 409), approvals.map(a => a.status).join(','))
      const early = await check(d.id)
      ok('nothing is released before both conditions are recorded', early.json.released === false && (await bal(gc.address)) === start.gc)

      await meetConditions(d)
      const runs = await atOnce(3, () => check(d.id))
      for (let i = 0; i < 20 && (await drawNow(d.id)).status !== 'funded'; i++) { await sleep(3000); await check(d.id) }
      dn = await drawNow(d.id); r = await rows(d.id)
      ok('the draw is released', dn.status === 'funded', `${dn.status}; runs said ${runs.map(x => x.json.released).join(',')}`)
      ok('the builder was paid exactly once', cents(await bal(gc.address)) === cents(start.gc + 15000.25), String(await bal(gc.address) - start.gc))
      ok('the subcontractor was paid exactly once', cents(await bal(sub1.address)) === cents(start.sub1 + 10000.5), String(await bal(sub1.address) - start.sub1))
      ok('the loan account fell by exactly what was paid', cents(await bal(loan.address)) === cents(start.loan - 25000.75))
      ok('the draw closed for what was paid, with the unpaid payee still on hold', cents(dn.settlement_amount) === cents(25000.75) && r.find(x => x.sub_code === 'S2').status === 'held')
      ok('the loan\'s drawn amount rose once, by what was paid', cents(await drawn(projB.id)) === cents(start.drawn + 25000.75), String(await drawn(projB.id) - start.drawn))
      for (let i = 0; i < 10 && !(await drawNow(d.id)).release_announced_at; i++) await sleep(1500)
      const fees = await one(db.from('fee_accruals').select('*').eq('draw_request_id', d.id))
      ok('one fee line, on what was paid, waived on the test network', fees.length === 1 && cents(fees[0].release_amount) === cents(25000.75) && fees[0].waived === true, JSON.stringify(fees.map(f => [f.release_amount, f.waived])))
      const notes = await one(db.from('notifications').select('id').eq('user_id', borrowerUser).eq('type', 'draw_funded'))
      ok('the builder was told once', notes.length === 1, `${notes.length} notices`)

      // The payee who was on hold sets their wallet up; the lender signs for them after the draw closed.
      console.log('   …the payee on hold sets up their wallet; the lender signs for them after the draw has closed')
      await trust(sub2)
      const lateStart = await bal(sub2.address)
      const late = await signDraw(d.id)
      ok('the lender is asked once for the late payee', late.asked === 1, `${late.asked} requests`)
      for (let i = 0; i < 25; i++) { r = await rows(d.id); if (r.find(x => x.sub_code === 'S2').status === 'released') break; await sleep(3000); await check(d.id) }
      dn = await drawNow(d.id)
      ok('the late payee is paid exactly once', r.find(x => x.sub_code === 'S2').status === 'released' && cents(await bal(sub2.address)) === cents(lateStart + 5000), String(await bal(sub2.address) - lateStart))
      ok('the draw and the loan now count the late payee, once', cents(dn.settlement_amount) === cents(30000.75) && cents(await drawn(projB.id)) === cents(start.drawn + 30000.75), `${dn.settlement_amount} / ${await drawn(projB.id) - start.drawn}`)
      for (let i = 0; i < 10; i++) { r = await rows(d.id); if (r.find(x => x.sub_code === 'S2').late_announced_at) break; await sleep(1500); await check(d.id) }
      const fees2 = await one(db.from('fee_accruals').select('*').eq('draw_request_id', d.id))
      ok('the late payee has their own fee line, and the first line is unchanged', fees2.length === 2 && fees2.some(f => f.payment_id && cents(f.release_amount) === 500000) && fees2.some(f => !f.payment_id && cents(f.release_amount) === cents(25000.75)), JSON.stringify(fees2.map(f => [f.release_amount, !!f.payment_id])))
      const again = await api('POST', `/api/draws/${d.id}/sign`, cookie)
      ok('with nobody left to sign for, the lender is told so, not "signed"', again.status === 409 && again.json.code === 'no_payable_payee', `${again.status} ${again.json.code}`)
    }

    // ── 2. The run died after paying and before writing it down ───────────────
    if (!only || only === '2') {
      console.log('\n2. A release run that died after the payment went through')
      const d = await newDraw(projB, [
        { sub_name: 'Rig Builders', wallet: gc.address, amount: 7000, bb_pay_app_id: 201 },
        { sub_name: 'Sub One', sub_code: 'S1', wallet: sub1.address, amount: 3000, bb_pay_app_id: 202 },
      ])
      await signDraw(d.id)
      await api('PATCH', `/api/draws/${d.id}`, cookie, { status: 'approved' })
      await meetConditions(d)
      const start = { gc: await bal(gc.address), sub1: await bal(sub1.address), drawn: await drawn(projB.id) }
      // What a dying run leaves behind: the payment is on the ledger, the row still says "being paid".
      let r = await rows(d.id)
      const first = r.find(x => x.bb_pay_app_id === 201)
      const sig = await one(db.from('payment_signatures').select('signed_blob').eq('payment_id', first.id).single())
      const paid = await S.countersignAndSubmit(client, bc, sig.signed_blob)
      await one(db.from('draw_payments').update({ status: 'releasing', updated_at: new Date(Date.now() - 10 * 60 * 1000).toISOString() }).eq('id', first.id).select().single())
      ok('(set-up) the builder was paid on the ledger and the record does not know', cents(await bal(gc.address)) === cents(start.gc + 7000))
      await atOnce(2, () => check(d.id))
      for (let i = 0; i < 20 && (await drawNow(d.id)).status !== 'funded'; i++) { await sleep(3000); await check(d.id) }
      r = await rows(d.id)
      const dn = await drawNow(d.id)
      ok('the next run records the payment it finds, under the same transaction', r.find(x => x.id === first.id).status === 'released' && r.find(x => x.id === first.id).release_txn_hash === paid.hash)
      ok('the builder was not paid a second time', cents(await bal(gc.address)) === cents(start.gc + 7000), String(await bal(gc.address) - start.gc))
      ok('the other payee was paid and the draw closed for the full amount, once', dn.status === 'funded' && cents(await bal(sub1.address)) === cents(start.sub1 + 3000) && cents(await drawn(projB.id)) === cents(start.drawn + 10000), `${dn.status} ${await drawn(projB.id) - start.drawn}`)

      // The run died after closing the draw and before telling anyone.
      for (let i = 0; i < 10 && !(await drawNow(d.id)).release_announced_at; i++) await sleep(1500)
      await db.from('fee_accruals').delete().eq('draw_request_id', d.id)
      await db.from('draw_requests').update({ release_announced_at: null, funded_at: new Date(Date.now() - 30 * 60 * 1000).toISOString() }).eq('id', d.id)
      const before = (await one(db.from('notifications').select('id').eq('user_id', borrowerUser).eq('type', 'draw_funded'))).length
      const job = await cron()
      const fee = await one(db.from('fee_accruals').select('*').eq('draw_request_id', d.id))
      const after = (await one(db.from('notifications').select('id').eq('user_id', borrowerUser).eq('type', 'draw_funded'))).length
      ok('the daily check finishes a release announcement that was cut short', !!(await drawNow(d.id)).release_announced_at && fee.length === 1, JSON.stringify(job.reconcile || job).slice(0, 160))
      ok('without telling the builder a second time', after === before, `${before} -> ${after}`)

      // Declining: one notice, from the site.
      const dd = await newDraw(projB, [{ sub_name: 'Rig Builders', wallet: gc.address, amount: 500, bb_pay_app_id: 251 }])
      const declined = await api('PATCH', `/api/draws/${dd.id}`, cookie, { status: 'declined', decline_reason: 'Rig: not this month' })
      const dnotes = await one(db.from('notifications').select('id, body').eq('user_id', borrowerUser).eq('type', 'draw_declined'))
      ok('declining a draw tells the builder once, with the reason', declined.status === 200 && dnotes.length === 1 && /not this month/.test(dnotes[0].body || ''), `${declined.status}, ${dnotes.length} notices`)
    }

    // ── 3. A payee who can no longer be paid ──────────────────────────────────
    if (!only || only === '3') {
      console.log('\n3. A payee closes their wallet to the token after the lender has signed')
      const d = await newDraw(projB, [
        { sub_name: 'Rig Builders', wallet: gc.address, amount: 2000, bb_pay_app_id: 301 },
        { sub_name: 'Sub Three', sub_code: 'S3', wallet: sub3.address, amount: 1000, bb_pay_app_id: 302 },
      ])
      await signDraw(d.id)
      await api('PATCH', `/api/draws/${d.id}`, cookie, { status: 'approved' })
      await ledgerSend(sub3, { TransactionType: 'TrustSet', Account: sub3.address, LimitAmount: { currency: S.currencyCode('RLUSD'), issuer: issuer.address, value: '0' } })
      await meetConditions(d)
      const start = { gc: await bal(gc.address), loan: await bal(loan.address), drawn: await drawn(projB.id) }
      await check(d.id)
      await sleep(4000); await check(d.id)
      let r = await rows(d.id); let dn = await drawNow(d.id)
      const s3 = () => r.find(x => x.sub_code === 'S3')
      ok('the payee the ledger refused is sent back for a new signature, not marked paid', s3().status === 'pending' && s3().release_ticket == null, s3().status)
      ok('the draw waits, still approved, and says it needs the lender', dn.status === 'approved' && dn.settlement_state === 'awaiting_lender_signature', `${dn.status} ${dn.settlement_state}`)
      ok('the builder, who could be paid, was paid', cents(await bal(gc.address)) === cents(start.gc + 2000))
      const told = await one(db.from('notifications').select('id').eq('user_id', lenderUser).eq('type', 'signature_needed'))
      ok('the lender is told a signature is needed again', told.length >= 1)
      // The lender does nothing for a day.
      await db.from('draw_payments').update({ updated_at: new Date(Date.now() - 25 * 3600 * 1000).toISOString() }).eq('id', s3().id)
      await db.from('draw_requests').update({ reviewed_at: new Date(Date.now() - 3600 * 1000).toISOString() }).eq('id', d.id)
      await cron()
      for (let i = 0; i < 10 && (await drawNow(d.id)).status !== 'funded'; i++) { await sleep(3000); await check(d.id) }
      r = await rows(d.id); dn = await drawNow(d.id)
      ok('after a day unsigned, that payee goes on hold and the draw closes for what was paid', dn.status === 'funded' && s3().status === 'held' && cents(dn.settlement_amount) === 200000, `${dn.status} ${s3().status} ${dn.settlement_amount}`)
      ok('nothing left the loan account for the unpaid payee, and the loan counts only what was paid', cents(await bal(loan.address)) === cents(start.loan - 2000) && cents(await drawn(projB.id)) === cents(start.drawn + 2000))
    }

    // ── 4. Escrow: a sign request lost track of, and two releases at once ─────
    if (!only || only === '4') {
      console.log('\n4. Lender escrow: a signed request the app lost track of, then two release runs at once')
      const d = await newDraw(projA, [
        { sub_name: 'Rig Builders', wallet: gc.address, amount: 4000, bb_pay_app_id: 401 },
        { sub_name: 'Sub One', sub_code: 'S1', wallet: sub1.address, amount: 1000.75, bb_pay_app_id: 402 },
      ])
      const start = { gc: await bal(gc.address), sub1: await bal(sub1.address), lender: await bal(lender.address), drawn: await drawn(projA.id) }
      const before = created
      await api('POST', `/api/draws/${d.id}/sign`, cookie)
      let open = openPayloads()
      ok('a request is open for the first payee', open.length === 1)
      // The lender signs on the phone (the escrow is created on the ledger)…
      await signOnPhone(open[0], lender)
      // …but the app has lost the request: no record of it, and long enough ago to give up on.
      let r = await rows(d.id)
      const firstRow = r.find(x => x.status === 'awaiting_signature')
      await db.from('payment_signatures').delete().eq('payment_id', firstRow.id)
      await db.from('draw_payments').update({ updated_at: new Date(Date.now() - 40 * 60 * 1000).toISOString() }).eq('id', firstRow.id)
      const lockedOnce = cents(start.lender - await bal(lender.address))
      await api('GET', `/api/draws/${d.id}/sign`, cookie)
      const signed = await signDraw(d.id)
      r = await rows(d.id)
      ok('the escrow already on the ledger is picked up; the lender is not asked to lock that money again', r.find(x => x.id === firstRow.id).status === 'locked' && r.find(x => x.id === firstRow.id).escrow_sequence != null, r.map(x => x.status).join(','))
      ok('only the second payee needed a new request', created - before === 2, `${created - before} requests in all`)
      ok('the lender\'s wallet is down by exactly the draw, not more', cents(start.lender - await bal(lender.address)) === cents(5000.75) && lockedOnce === cents(Number(firstRow.amount)), String(start.lender - await bal(lender.address)))
      await api('PATCH', `/api/draws/${d.id}`, cookie, { status: 'approved' })
      await meetConditions(d)
      await atOnce(2, () => check(d.id))
      for (let i = 0; i < 20 && (await drawNow(d.id)).status !== 'funded'; i++) { await sleep(3000); await check(d.id) }
      const dn = await drawNow(d.id)
      ok('both escrows released once each, the draw closed and counted once', dn.status === 'funded' && cents(await bal(gc.address)) === cents(start.gc + 4000) && cents(await bal(sub1.address)) === cents(start.sub1 + 1000.75) && cents(await drawn(projA.id)) === cents(start.drawn + 5000.75),
        `${dn.status} gc+${await bal(gc.address) - start.gc} sub+${await bal(sub1.address) - start.sub1} drawn+${await drawn(projA.id) - start.drawn}`)
      void signed
    }
  } finally {
    await stop()
  }

  console.log(failures.length
    ? `\n${failures.length} of ${passed + failures.length} checks FAILED:\n - ${failures.join('\n - ')}`
    : `\nAll ${passed} end-to-end checks passed.`)
  if (failures.length) process.exitCode = 1
}

main().catch(e => { console.error('\nThe rig stopped: ' + (e && e.stack || e)); process.exitCode = 1; setTimeout(() => process.exit(1), 1500) })
