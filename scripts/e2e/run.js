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
 * What is stood in for: the Xaman wallet service, Building Block, Stripe and
 * the email service. A small server here plays each (the last two only keep
 * what they were sent). "The lender's phone" is this script signing with
 * the lender's test wallet, and "Building Block" checks each notice's
 * signature and keeps what it was sent (and can be switched off, to play an
 * outage). So this proves BuildChain's handling of every wallet answer and
 * exactly what it tells Building Block, not those two products themselves.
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
    path.join(root, 'lib', 'xrpl', 'wallet-turn.ts'),
    '--outDir', out, '--rootDir', path.join(root, 'lib'), '--module', 'commonjs', '--target', 'es2020',
    '--skipLibCheck', '--esModuleInterop', '--moduleResolution', 'node',
  ], { stdio: 'pipe' })
} catch (e) { /* type complaints do not stop the emit */ }
const S = require(path.join(out, 'xrpl', 'settlement.js'))
const { Client, Wallet, xrpToDrops } = require('xrpl')
const { createClient } = require('@supabase/supabase-js')
const { createServerClient } = require('@supabase/ssr')

const TESTNET = 'wss://s.altnet.rippletest.net:51233'
const APP_PORT = 3210
const XAMAN_PORT = 4010
const APP = `http://127.0.0.1:${APP_PORT}`
const CRON_SECRET = 'rig-' + crypto.randomBytes(8).toString('hex')
const BB_PORT = 4020
const BB_SECRET = 'rig-bb-' + crypto.randomBytes(12).toString('hex')
const BB_API_KEY = 'rig-bb-key-' + crypto.randomBytes(12).toString('hex')
const MAIL_PORT = 4030
const STRIPE_PORT = 4040
const STRIPE_HOOK_SECRET = 'whsec_rig_' + crypto.randomBytes(12).toString('hex')
const only = (process.argv.find(a => a.startsWith('--only=')) || '').slice(7)
const want = n => !only || only.split(',').includes(n)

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

// ── The stand-in Building Block ──────────────────────────────────────────────
const bbEvents = []                  // every notice accepted (answered 200)
const bbAttempts = []                // every notice sent, accepted or not
let bbDownFor = null                 // a draw id Building Block "is down" for
function startBuildingBlock() {
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/api/webhooks/buildchain') { res.writeHead(404); return res.end() }
      const ts = req.headers['x-buildchain-timestamp']
      const want = 'sha256=' + crypto.createHmac('sha256', BB_SECRET).update(`${ts}.${raw}`).digest('hex')
      let j = {}
      try { j = JSON.parse(raw) } catch { /* not JSON */ }
      const seen = { ...j, _valid: req.headers['x-buildchain-signature'] === want && Math.abs(Date.now() / 1000 - Number(ts)) < 600 }
      bbAttempts.push(seen)
      if (bbDownFor && j.bc_draw_id === bbDownFor) { res.writeHead(503); return res.end('down') }
      bbEvents.push(seen)
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}')
    })
  })
  return new Promise(resolve => server.listen(BB_PORT, '127.0.0.1', () => resolve(server)))
}
const told = (drawId, event) => bbEvents.filter(e => e.bc_draw_id === drawId && e.event === event)

// ── The stand-in email service and the stand-in Stripe ───────────────────────
const mail = []                      // every email the site sent
function startMail() {
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', () => {
      try { const j = JSON.parse(raw); mail.push({ to: [].concat(j.to || []).join(','), subject: j.subject || '', html: j.html || '' }) } catch { /* not JSON */ }
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ id: crypto.randomUUID() }))
    })
  })
  return new Promise(resolve => server.listen(MAIL_PORT, '127.0.0.1', () => resolve(server)))
}
const stripe = { customers: [], invoices: new Map(), calls: [] }
function startStripe() {
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', () => {
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }
      const form = Object.fromEntries(new URLSearchParams(raw))
      const path = req.url.split('?')[0]
      stripe.calls.push(`${req.method} ${path}`)
      let m
      if (req.method === 'POST' && path === '/v1/customers') { const c = { id: 'cus_' + crypto.randomBytes(6).toString('hex'), email: form.email, name: form.name }; stripe.customers.push(c); return send(200, c) }
      if (req.method === 'POST' && path === '/v1/invoices') {
        const inv = { id: 'in_' + crypto.randomBytes(6).toString('hex'), status: 'draft', hosted_invoice_url: null, amount_due: 0, customer: form.customer,
          metadata: { bc_invoice_id: form['metadata[bc_invoice_id]'], bc_invoice_number: form['metadata[bc_invoice_number]'] } }
        stripe.invoices.set(inv.id, inv); return send(200, inv)
      }
      if (req.method === 'POST' && path === '/v1/invoiceitems') { const inv = stripe.invoices.get(form.invoice); if (!inv) return send(404, { error: { message: 'no such invoice' } }); inv.amount_due += Number(form.amount); return send(200, { id: 'ii_x' }) }
      if ((m = /^\/v1\/invoices\/(in_[0-9a-f]+)(\/(finalize|void))?$/.exec(path))) {
        const inv = stripe.invoices.get(m[1])
        if (!inv) return send(404, { error: { message: 'no such invoice' } })
        if (req.method === 'GET') return send(200, inv)
        if (req.method === 'DELETE') { stripe.invoices.delete(inv.id); return send(200, { deleted: true }) }
        if (m[3] === 'finalize') { inv.status = 'open'; inv.hosted_invoice_url = `http://stripe.rig/pay/${inv.id}`; return send(200, inv) }
        if (m[3] === 'void') { if (inv.status === 'paid') return send(400, { error: { message: 'paid invoices cannot be voided' } }); inv.status = 'void'; return send(200, inv) }
      }
      send(404, { error: { message: 'not played by the rig: ' + path } })
    })
  })
  return new Promise(resolve => server.listen(STRIPE_PORT, '127.0.0.1', () => resolve(server)))
}
/** What Stripe would send when an invoice is paid, signed the way Stripe signs. */
async function stripeSays(type, object, { secret = STRIPE_HOOK_SECRET } = {}) {
  const raw = JSON.stringify({ id: 'evt_' + crypto.randomBytes(6).toString('hex'), type, data: { object } })
  const t = Math.floor(Date.now() / 1000)
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')
  const res = await fetch(`${APP}/api/webhooks/stripe`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': `t=${t},v1=${v1}` }, body: raw })
  return res.status
}

// ── Helpers ──────────────────────────────────────────────────────────────────
async function api(method, url, cookie, body) {
  const res = await fetch(APP + url, {
    method, headers: { Connection: 'close', ...(cookie ? { Cookie: cookie } : {}),   // a fresh connection each time: the dev server closes idle ones under us
      ...(body ? { 'Content-Type': 'application/json' } : {}) },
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

// The 6-digit code an authenticator app would show for this key, now.
function authenticatorCode(secret) {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = ''
  for (const ch of secret.replace(/=+$/, '').toUpperCase()) bits += letters.indexOf(ch).toString(2).padStart(5, '0')
  const key = Buffer.from((bits.match(/.{8}/g) || []).map(b => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)))
  const h = crypto.createHmac('sha1', key).update(counter).digest()
  const at = h[19] & 15
  return String((h.readUInt32BE(at) & 0x7fffffff) % 1000000).padStart(6, '0')
}

// Signs in the way a browser does. An admin or a lender also gives the second
// step (set up the first time, as the site's own page does), unless
// passwordOnly asks for a session that has not.
const authenticatorKeys = {}         // email -> { factorId, secret }
async function signIn(sb, email, password, { passwordOnly = false } = {}) {
  let jar = []
  const c = createServerClient(sb.url, sb.anon, {
    cookies: { getAll: () => jar, setAll: list => { for (const x of list) { jar = jar.filter(y => y.name !== x.name); if (x.value) jar.push({ name: x.name, value: x.value }) } } },
  })
  const { data, error } = await c.auth.signInWithPassword({ email, password })
  if (error) throw new Error(`sign-in failed for ${email}: ${error.message}`)
  const role = data.user && data.user.user_metadata && data.user.user_metadata.role
  if (!passwordOnly && (role === 'admin' || role === 'lender')) {
    if (!authenticatorKeys[email]) {
      const made = await c.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'Authenticator app' })
      if (made.error) throw new Error(`two-step set-up failed for ${email}: ${made.error.message}`)
      authenticatorKeys[email] = { factorId: made.data.id, secret: made.data.totp.secret }
    }
    const k = authenticatorKeys[email]
    const done = await c.auth.mfa.challengeAndVerify({ factorId: k.factorId, code: authenticatorCode(k.secret) })
    if (done.error) throw new Error(`two-step sign-in failed for ${email}: ${done.error.message}`)
  }
  return { client: c, cookie: () => jar.map(x => `${x.name}=${x.value}`).join('; ') }
}
async function sessionCookie(sb, email, password, opts) {
  return (await signIn(sb, email, password, opts)).cookie()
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
  const names = ['issuer', 'lender', 'bc', 'gc', 'sub1', 'sub2', 'sub3', 'loan', 'feeW']
  const need = { loan: 14, bc: 26, lender: 8 }
  const total = names.reduce((t, n) => t + (need[n] || 5), 0)
  if (bankXrp < total + 3) throw new Error(`The faucet gave ${bankXrp} test XRP; the rig needs ${total + 3}`)
  const made = {}
  for (const n of names) {
    made[n] = Wallet.generate()
    await ledgerSend(bank, { TransactionType: 'Payment', Account: bank.address, Destination: made[n].address, Amount: xrpToDrops(String(need[n] || 5)) })
  }
  const { issuer, lender, bc, gc, sub1, sub2, sub3, loan, feeW } = made
  // --regular-key: BuildChain's wallet keeps its own key offline and the app is
  // given a second, replaceable key for it (and a separate secret for escrow
  // conditions). Without the flag the app holds the wallet's own key, as the
  // live site does today.
  const regularKey = process.argv.includes('--regular-key') ? Wallet.generate() : null
  const conditionSecret = regularKey ? 'rig-condition-' + crypto.randomBytes(16).toString('hex') : bc.seed
  if (regularKey) {
    await ledgerSend(bc, { TransactionType: 'SetRegularKey', Account: bc.address, RegularKey: regularKey.address })
    console.log('BuildChain\'s wallet has a replaceable key; the app is given only that key.')
  }
  const token = { currency: 'RLUSD', issuer: issuer.address }
  const trust = w => ledgerSend(w, { TransactionType: 'TrustSet', Account: w.address, LimitAmount: { currency: S.currencyCode('RLUSD'), issuer: issuer.address, value: '1000000000' } })
  await ledgerSend(issuer, { TransactionType: 'AccountSet', Account: issuer.address, SetFlag: 8 })
  await ledgerSend(issuer, { TransactionType: 'AccountSet', Account: issuer.address, SetFlag: S.ASF_ALLOW_TRUST_LINE_LOCKING })
  await Promise.all([trust(lender), trust(gc), trust(sub1), trust(sub3), trust(feeW)])        // sub2 is NOT set up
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
  await person('admin@rig.test', 'admin', 'Rig Admin')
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
  const projP = await project('Rig Row (pilot)', 'test_xrp')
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
  const bb = await startBuildingBlock()
  const mailServer = await startMail()
  const stripeServer = await startStripe()
  fs.rmSync(path.join(root, '.next', 'cache', 'fetch-cache'), { recursive: true, force: true })   // copies of answers kept by an earlier run
  console.log('Starting the app against the test database (first start compiles; a minute or two)…')
  const app = await startApp({
    NEXT_PUBLIC_SUPABASE_URL: sb.url, NEXT_PUBLIC_SUPABASE_ANON_KEY: sb.anon, SUPABASE_SERVICE_ROLE_KEY: sb.service,
    NEXT_PUBLIC_APP_URL: APP, XRPL_NETWORK: TESTNET, XRPL_WALLET_SEED: regularKey ? regularKey.seed : bc.seed, XRPL_DEFAULT_DESTINATION: gc.address,
    ...(regularKey ? { XRPL_WALLET_ADDRESS: bc.address, ESCROW_CONDITION_SECRET: conditionSecret } : {}),
    PLATFORM_WALLET_MIN_XRP: '0.5',   // the rig's wallet is small; scenario 15 runs it down past this
    SETTLEMENT_TOKEN_ISSUER: issuer.address, SETTLEMENT_TOKEN_CURRENCY: 'RLUSD',
    XAMAN_API_KEY: 'rig', XAMAN_API_SECRET: 'rig', XAMAN_API_BASE: `http://127.0.0.1:${XAMAN_PORT}`,
    CRON_SECRET, VERCEL: '',
    // Fees are in force for the rig's dollar-token draws; a lender is charged only after accepting the terms (scenario 10).
    PROTOCOL_FEES_ACTIVE: 'true', PROTOCOL_FEE_ON_TESTNET: 'true', PROTOCOL_FEE_WALLET: feeW.address,
    RESEND_API_KEY: 're_rig', EMAIL_FROM: 'BuildChain <rig@rig.test>', RESEND_BASE_URL: `http://127.0.0.1:${MAIL_PORT}`,
    STRIPE_SECRET_KEY: 'sk_test_rig', STRIPE_API_BASE: `http://127.0.0.1:${STRIPE_PORT}/v1`, STRIPE_WEBHOOK_SECRET: STRIPE_HOOK_SECRET,
    BUILDINGBLOCK_WEBHOOK_URL: `http://127.0.0.1:${BB_PORT}`, BUILDINGBLOCK_WEBHOOK_SECRET: BB_SECRET, BUILDINGBLOCK_API_KEY: BB_API_KEY,
  })
  const stop = async () => { try { app.kill() } catch {} try { xaman.close() } catch {} try { bb.close() } catch {} try { mailServer.close() } catch {} try { stripeServer.close() } catch {} try { await client.disconnect() } catch {} }

  try {
    const cookie = await sessionCookie(sb, 'lender@rig.test', password)
    const otherCookie = await sessionCookie(sb, 'other-lender@rig.test', password)
    const builderCookie = await sessionCookie(sb, 'builder@rig.test', password)
    const adminCookie = await sessionCookie(sb, 'admin@rig.test', password)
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
    // "Check again" is safe to press twice, so a dropped connection to the local app is retried once (and said).
    const check = async drawId => { try { return await api('POST', `/api/draws/${drawId}/conditions`, cookie) } catch (e) { console.log('   (the local app dropped a connection: ' + ((e.cause && e.cause.code) || e.message) + '; asking again)'); await sleep(2000); return api('POST', `/api/draws/${drawId}/conditions`, cookie) } }

    // ── 1. A normal draw, with everything done twice at once ──────────────────
    if (want('1')) {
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
      const appr = told(d.id, 'draw_approved')
      ok('Building Block is told of the approval once, with what the lender actually signed for', appr.length === 1 && appr[0]._valid && cents(appr[0].escrow_amount) === cents(25000.75) && appr[0].settlement_method === 'two_signature', JSON.stringify(appr.map(a => [a.escrow_amount, a.settlement_method])))
      const rel = told(d.id, 'escrow_released')
      ok('Building Block is told of the release once (three runs ran), signed, on the test network, no funds moved',
        rel.length === 1 && rel[0]._valid && rel[0].network === 'testnet' && rel[0].funds_moved === false, `${rel.length} notices`)
      ok('the release notice gives what was paid, and each payee as paid or held',
        rel.length === 1 && cents(rel[0].released_amount) === cents(25000.75) && cents(rel[0].net_amount) === cents(30000.75) &&
        rel[0].payments.filter(x => x.status === 'paid' && x.tx_hash && x.wallet).length === 2 && rel[0].payments.filter(x => x.status === 'held' && !x.tx_hash && !x.wallet).length === 1,
        rel[0] && JSON.stringify(rel[0].payments.map(x => [x.sub_code, x.status])))
      const conf = told(d.id, 'payment_confirmed')
      ok('one payment notice per paid payee, none for the payee on hold', conf.length === 2 && !conf.some(c => c.sub_code === 'S2') && new Set(conf.map(c => c.event_id)).size === 2, `${conf.length} notices`)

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
      const lateNotice = told(d.id, 'payment_confirmed').filter(c => c.late === true)
      ok('Building Block is told of the late payee once, marked late, with the draw\'s new total', lateNotice.length === 1 && lateNotice[0].sub_code === 'S2' && cents(lateNotice[0].amount) === 500000 && cents(lateNotice[0].released_amount) === cents(30000.75) && told(d.id, 'escrow_released').length === 1,
        JSON.stringify(lateNotice.map(c => [c.sub_code, c.amount, c.released_amount])))
    }

    // ── 2. The run died after paying and before writing it down ───────────────
    if (want('2')) {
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
      bbDownFor = d.id                      // Building Block is down for this draw's release
      await atOnce(2, () => check(d.id))
      for (let i = 0; i < 20 && (await drawNow(d.id)).status !== 'funded'; i++) { await sleep(3000); await check(d.id) }
      r = await rows(d.id)
      const dn = await drawNow(d.id)
      ok('the next run records the payment it finds, under the same transaction', r.find(x => x.id === first.id).status === 'released' && r.find(x => x.id === first.id).release_txn_hash === paid.hash)
      ok('the builder was not paid a second time', cents(await bal(gc.address)) === cents(start.gc + 7000), String(await bal(gc.address) - start.gc))
      ok('the other payee was paid and the draw closed for the full amount, once', dn.status === 'funded' && cents(await bal(sub1.address)) === cents(start.sub1 + 3000) && cents(await drawn(projB.id)) === cents(start.drawn + 10000), `${dn.status} ${await drawn(projB.id) - start.drawn}`)

      // Building Block was down throughout, and the fee line is lost too.
      for (let i = 0; i < 16 && bbAttempts.filter(e => e.bc_draw_id === d.id && e.event === 'escrow_released').length < 3; i++) await sleep(1500)
      await sleep(8000)
      const tried = bbAttempts.filter(e => e.bc_draw_id === d.id && e.event === 'escrow_released')
      ok('while Building Block is down the release is not marked as announced', !(await drawNow(d.id)).release_announced_at && told(d.id, 'escrow_released').length === 0 && tried.length >= 1, `${tried.length} tries`)
      const toldBuilder = (await one(db.from('notifications').select('id, created_at').eq('user_id', borrowerUser).eq('type', 'draw_funded').gte('created_at', new Date(Date.now() - 5 * 60 * 1000).toISOString()))).length
      ok('but the builder was told anyway (people are not kept waiting on Building Block)', toldBuilder >= 1, `${toldBuilder} notices in the last 5 minutes`)
      bbDownFor = null                      // Building Block is back
      await db.from('fee_accruals').delete().eq('draw_request_id', d.id)
      await db.from('draw_payments').update({ released_at: new Date(Date.now() - 31 * 60 * 1000).toISOString() }).eq('draw_request_id', d.id)   // the payments came before the draw closed, as they always do
      await db.from('draw_requests').update({ release_announced_at: null, funded_at: new Date(Date.now() - 30 * 60 * 1000).toISOString() }).eq('id', d.id)
      const before = (await one(db.from('notifications').select('id').eq('user_id', borrowerUser).eq('type', 'draw_funded'))).length
      const job = await cron()
      const resent = told(d.id, 'escrow_released')
      ok('the daily check sends Building Block the notice it missed, under the same id as the tries it refused', resent.length === 1 && tried.length >= 1 && resent[0].event_id === tried[0].event_id && cents(resent[0].released_amount) === 1000000, `${resent.length} accepted`)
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
    if (want('3')) {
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
      ok('Building Block is not told the release failed: it is waiting, not broken', bbEvents.filter(e => e.bc_draw_id === d.id && e.event === 'escrow_failed').length === 0)
      // The lender does nothing for a day.
      await db.from('draw_payments').update({ updated_at: new Date(Date.now() - 25 * 3600 * 1000).toISOString() }).eq('id', s3().id)
      await db.from('draw_requests').update({ reviewed_at: new Date(Date.now() - 3600 * 1000).toISOString() }).eq('id', d.id)
      await cron()
      for (let i = 0; i < 10 && (await drawNow(d.id)).status !== 'funded'; i++) { await sleep(3000); await check(d.id) }
      r = await rows(d.id); dn = await drawNow(d.id)
      ok('after a day unsigned, that payee goes on hold and the draw closes for what was paid', dn.status === 'funded' && s3().status === 'held' && cents(dn.settlement_amount) === 200000, `${dn.status} ${s3().status} ${dn.settlement_amount}`)
      ok('nothing left the loan account for the unpaid payee, and the loan counts only what was paid', cents(await bal(loan.address)) === cents(start.loan - 2000) && cents(await drawn(projB.id)) === cents(start.drawn + 2000))
      const rel3 = bbEvents.filter(e => e.bc_draw_id === d.id && e.event === 'escrow_released')
      ok('Building Block then hears of the release once: one payee paid, one held with a reason to show',
        rel3.length === 1 && cents(rel3[0].released_amount) === 200000 && rel3[0].payments.find(x => x.sub_code === 'S3').status === 'held', `${rel3.length} notices`)
    }

    // ── 4. Escrow: a sign request lost track of, and two releases at once ─────
    if (want('4')) {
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

    // ── 5. The funding desk ───────────────────────────────────────────────────
    if (want('5')) {
      console.log('\n5. The funding desk: deposits, refunds, committed money, withdrawals, more slots')
      const fundReq = (body, c = cookie) => api('POST', '/api/funding', c, body)
      const outcome = async (id) => {
        for (let i = 0; i < 30; i++) {
          const r = await api('GET', `/api/funding?request=${id}`, cookie)
          if (r.json.state && r.json.state !== 'waiting') return r.json
          await sleep(1500)
        }
        return { state: 'still waiting' }
      }
      const approveOnPhone = async () => { const open = openPayloads(); for (const o of open) await signOnPhone(o, lender); return open.length }
      const reqRow = id => one(db.from('settlement_requests').select('*').eq('id', id).single())

      const stranger = await fundReq({ projectId: projB.id, kind: 'deposit', amount: 10 }, otherCookie)
      ok('another lender cannot open a funding request on this loan', stranger.status === 403 || stranger.status === 404, String(stranger.status))
      const byBuilder = await fundReq({ projectId: projB.id, kind: 'refund', amount: 10 }, builderCookie)
      ok('the builder cannot ask for the lender\'s money back', byBuilder.status === 403, String(byBuilder.status))

      // Deposit.
      let loanBal = await bal(loan.address)
      let r = await fundReq({ projectId: projB.id, kind: 'deposit', amount: 1000 })
      await approveOnPhone()
      let res = await outcome(r.json.requestId)
      ok('a deposit reaches the loan account and is recorded done', r.status === 200 && res.state === 'done' && cents(await bal(loan.address)) === cents(loanBal + 1000), `${r.status} ${res.state} ${res.error || ''}`)

      // Refund: needs both signatures; the lender signs, BuildChain countersigns.
      let lenderBal = await bal(lender.address); loanBal = await bal(loan.address)
      r = await fundReq({ projectId: projB.id, kind: 'refund', amount: 400 })
      await approveOnPhone()
      res = await outcome(r.json.requestId)
      ok('a refund returns exactly that much to the lender', res.state === 'done' && cents(await bal(lender.address)) === cents(lenderBal + 400) && cents(await bal(loan.address)) === cents(loanBal - 400), `${res.state} ${res.error || ''}`)

      // Signed on the phone after the dialog was closed: nothing polls it. Opening the page finishes it.
      loanBal = await bal(loan.address)
      r = await fundReq({ projectId: projB.id, kind: 'deposit', amount: 250 })
      await approveOnPhone()
      await sleep(22000)
      await api('GET', '/api/funding', cookie)
      for (let i = 0; i < 8 && (await reqRow(r.json.requestId)).state === 'waiting'; i++) { await sleep(2000); await api('GET', '/api/funding', cookie) }
      ok('a request signed after its dialog was closed is finished when the lender next opens the page', (await reqRow(r.json.requestId)).state === 'done' && cents(await bal(loan.address)) === cents(loanBal + 250), (await reqRow(r.json.requestId)).state)

      // Money committed to signed payments cannot be taken back.
      const d = await newDraw(projB, [
        { sub_name: 'Rig Builders', wallet: gc.address, amount: 6000, bb_pay_app_id: 501 },
        { sub_name: 'Sub One', sub_code: 'S1', wallet: sub1.address, amount: 4000, bb_pay_app_id: 502 },
      ])
      await signDraw(d.id)
      loanBal = await bal(loan.address)
      const tooMuch = await fundReq({ projectId: projB.id, kind: 'refund', amount: Math.floor(loanBal - 5000) })
      ok('a refund that would dip into money committed to signed payments is refused', tooMuch.status === 409 && /committed/i.test(tooMuch.json.error || ''), `${tooMuch.status} ${String(tooMuch.json.error || '').slice(0, 80)}`)

      // Two refunds at once, each most of what is free.
      const free = loanBal - 10000
      const each = Math.floor(free * 0.6)
      const pair = await atOnce(2, () => fundReq({ projectId: projB.id, kind: 'refund', amount: each }))
      await approveOnPhone()
      const ends = []
      for (const x of pair) if (x.json.requestId) ends.push(await outcome(x.json.requestId))
      const after = await bal(loan.address)
      ok('two refunds opened at once can never take committed money between them', cents(after) >= cents(10000) && ends.filter(e => e.state === 'done').length <= 1,
        `opened ${pair.map(x => x.status).join(',')}; ended ${ends.map(e => e.state).join(',')}; left ${after}`)

      // Withdrawing an approval, one payee at a time.
      let pays = await rows(d.id)
      const slotOf = pays[0].release_ticket
      loanBal = await bal(loan.address)
      r = await fundReq({ projectId: projB.id, kind: 'withdraw_release', paymentId: pays[0].id })
      await approveOnPhone()
      res = await outcome(r.json.requestId)
      pays = await rows(d.id)
      let dn = await drawNow(d.id)
      ok('withdrawing one payee\'s approval marks that payee withdrawn and uses up their slot on the ledger', res.state === 'done' && pays[0].status === 'withdrawn' && !(await S.loanTickets(client, loan.address)).includes(slotOf), `${res.state} ${res.error || ''} ${pays[0].status}`)
      ok('the draw stays locked for the other payee, for less, and no money moved', dn.settlement_state === 'locked' && cents(dn.settlement_amount) === 400000 && pays[1].status === 'locked' && cents(await bal(loan.address)) === cents(loanBal), `${dn.settlement_state} ${dn.settlement_amount}`)
      r = await fundReq({ projectId: projB.id, kind: 'withdraw_release', paymentId: pays[1].id })
      await approveOnPhone()
      res = await outcome(r.json.requestId)
      dn = await drawNow(d.id)
      ok('withdrawing the last approval puts the draw back in review with a clean slate', res.state === 'done' && dn.status === 'submitted' && dn.settlement_state == null && (await rows(d.id)).length === 0, `${res.state} ${dn.status} ${dn.settlement_state}`)
      const reapprove = await api('PATCH', `/api/draws/${d.id}`, cookie, { status: 'approved' })
      ok('and it cannot be approved again without signing again', reapprove.status === 409 && reapprove.json.code === 'signature_needed', `${reapprove.status} ${reapprove.json.code}`)

      // More release slots.
      const slots = (await S.loanTickets(client, loan.address)).length
      r = await fundReq({ projectId: projB.id, kind: 'add_slots' })
      const second = await fundReq({ projectId: projB.id, kind: 'add_slots' })
      await approveOnPhone()
      res = await outcome(r.json.requestId)
      ok('adding release slots adds fifty, once, and a second request while one is open is refused', r.status === 200 && second.status === 409 && res.state === 'done' && (await S.loanTickets(client, loan.address)).length === slots + 50, `${r.status}/${second.status} ${res.state} ${res.error || ''} ${(await S.loanTickets(client, loan.address)).length - slots}`)

      // An escrow cannot be taken back before its deadline.
      const e = await newDraw(projA, [{ sub_name: 'Rig Builders', wallet: gc.address, amount: 300, bb_pay_app_id: 551 }])
      await signDraw(e.id)
      const locked = (await rows(e.id))[0]
      const early = await fundReq({ projectId: projA.id, kind: 'escrow_cancel', paymentId: locked.id })
      ok('an escrow cannot be taken back before the date the ledger allows', locked.status === 'locked' && early.status === 409 && /on or after/i.test(early.json.error || ''), `${locked.status} ${early.status} ${String(early.json.error || '').slice(0, 70)}`)
    }

    // ── 6. The pilot, exactly as a first user meets it ────────────────────────
    if (want('6')) {
      console.log('\n6. The pilot (test XRP): submit, approve, the inspector\'s link, lien-waiver confirmation, release')
      const xrp = async a => Number(await client.getXrpBalance(a))
      const made = await api('POST', '/api/draws', builderCookie, { project_id: projP.id, amount: 12000, net_amount: 10800, retainage_held: 1200, retainage_rate: 0.1, purpose: 'Framing', phase: 'Framing' })
      const id = made.json.data && made.json.data.id
      ok('the builder submits a draw', !!id && made.json.data.status === 'submitted' && cents(made.json.data.net_amount) === 1080000, `${made.status} ${String(made.json.error || '')}`)
      ok('the lender is emailed that a draw needs review', mail.some(m => /lender@rig\.test/.test(m.to)), `${mail.length} emails so far`)
      const forged = await api('POST', '/api/draws', builderCookie, { project_id: projP.id, amount: 500, status: 'funded', lien_waiver: true, inspection_done: true, escrow_sequence: 7 })
      ok('a builder cannot submit a draw that is already "funded" or pre-verified', forged.json.data && forged.json.data.status === 'submitted' && forged.json.data.lien_waiver === false && forged.json.data.inspection_done === false && forged.json.data.escrow_sequence == null, JSON.stringify(forged.json.data && [forged.json.data.status, forged.json.data.lien_waiver, forged.json.data.escrow_sequence]))
      const notTheirs = await api('PATCH', `/api/draws/${id}`, otherCookie, { status: 'approved' })
      const bySelf = await api('PATCH', `/api/draws/${id}`, builderCookie, { status: 'approved' })
      ok('neither another lender nor the builder can approve it', [403, 404].includes(notTheirs.status) && bySelf.status === 403, `${notTheirs.status} ${bySelf.status}`)

      const start = { gc: await xrp(gc.address), drawn: await drawn(projP.id), escrows: (await client.request({ command: 'account_objects', account: bc.address, type: 'escrow', ledger_index: 'validated' })).result.account_objects.length }
      const approvals = await atOnce(2, () => api('PATCH', `/api/draws/${id}`, cookie, { status: 'approved' }))
      let dn = await drawNow(id)
      await sleep(5000)
      const escrowsNow = (await client.request({ command: 'account_objects', account: bc.address, type: 'escrow', ledger_index: 'validated' })).result.account_objects.length
      ok('two approvals at once approve it once and create one escrow on the ledger', dn.status === 'approved' && dn.escrow_sequence != null && escrowsNow === start.escrows + 1, `${approvals.map(a => a.status).join(',')}; escrows +${escrowsNow - start.escrows}`)
      const early = await check(id)
      ok('nothing is released on approval alone', early.json.released === false && (await drawNow(id)).status === 'approved')

      // The inspection: requested by an admin, done by the inspector through the emailed link.
      const asked = await api('POST', '/api/inspections', adminCookie, { draw_request_id: id, inspector_name: 'Pat Inspector', inspector_email: 'pat@rig.test' })
      const insp = (await one(db.from('inspections').select('*').eq('draw_request_id', id)))[0]
      const invite = mail.find(m => /pat@rig\.test/.test(m.to))
      ok('the inspector is emailed a link that carries their own key', [200, 201].includes(asked.status) && !!insp && !!invite && invite.html.includes(`/inspect/${insp.token}`), `${asked.status} ${String(asked.json.error || '')}`)
      const lenderAsks = await api('POST', '/api/inspections', cookie, { draw_request_id: id, inspector_name: 'X', inspector_email: 'x@rig.test' })
      ok('only an admin can request an inspection', lenderAsks.status === 403, String(lenderAsks.status))
      const wrongKey = await api('PATCH', `/api/inspections/${crypto.randomUUID()}`, null, { status: 'passed' })
      const passes = await atOnce(2, () => api('PATCH', `/api/inspections/${insp.token}`, null, { status: 'passed', notes: 'Framing complete' }))
      ok('a made-up link does nothing, and the real one is accepted exactly once', wrongKey.status === 404 && passes.filter(x => x.status === 200).length === 1 && passes.filter(x => x.status === 409).length === 1, `${wrongKey.status}; ${passes.map(x => x.status).join(',')}`)
      let cred = null
      for (let i = 0; i < 30 && !cred; i++) { await sleep(3000); cred = (await one(db.from('inspections').select('credential_nft_id').eq('id', insp.id).single())).credential_nft_id }
      ok('the passed inspection is recorded on the ledger', !!cred, cred ? String(cred).slice(0, 16) + '…' : 'no credential after 90 s')
      ok('one condition alone releases nothing', (await drawNow(id)).status === 'approved')

      // The lender confirms the lien waivers; with both recorded, the draw releases by itself.
      const confirms = await atOnce(2, () => api('PATCH', `/api/draws/${id}`, cookie, { lien_waiver: true }))   // a double click
      const confirm = confirms[0]
      for (let i = 0; i < 40 && (await drawNow(id)).status !== 'funded'; i++) { await sleep(4000); if (i > 12 && i % 5 === 0) await check(id) }
      dn = await drawNow(id)
      ok('with both conditions recorded the draw releases without anyone pressing anything', confirm.status === 200 && dn.status === 'funded' && !!dn.lien_waiver_nft_id && !!dn.escrow_finish_hash, `${confirm.status} ${dn.status}`)
      ok('the escrow\'s 1 test XRP reached the builder\'s wallet, once', Math.abs((await xrp(gc.address)) - start.gc - 1) < 0.001, String((await xrp(gc.address)) - start.gc))
      ok('the loan counts what the draw pays out (its net, not the retainage held back), once', cents(await drawn(projP.id)) === cents(start.drawn + 10800), String(await drawn(projP.id) - start.drawn))
      for (let i = 0; i < 12 && !(await drawNow(id)).release_announced_at; i++) await sleep(1500)
      const fee = await one(db.from('fee_accruals').select('*').eq('draw_request_id', id))
      ok('one fee line on the same figure, waived: "no funds moved"', fee.length === 1 && cents(fee[0].release_amount) === 1080000 && fee[0].waived === true && /test network/i.test(fee[0].waiver_reason || ''), JSON.stringify(fee.map(f => [f.release_amount, f.waived, f.waiver_reason])))
      const notes = await one(db.from('notifications').select('body').eq('user_id', borrowerUser).eq('type', 'draw_funded').order('created_at', { ascending: false }).limit(3))
      const mine = notes.filter(n => n.body.includes(dn.request_number) && /10,800/.test(n.body))
      ok('the builder is told once, with the amount paid and that no funds were transferred', mine.length === 1 && /no funds were transferred/i.test(mine[0].body), JSON.stringify(notes.map(n => n.body.slice(0, 90))))
      ok('Building Block hears each step once: approved, inspection recorded, waiver recorded, released',
        told(id, 'draw_approved').length === 1 && told(id, 'inspector_nft_minted').length === 1 && told(id, 'waiver_nft_minted').length === 1 && told(id, 'escrow_released').length === 1 &&
        told(id, 'escrow_released')[0].network === 'testnet' && told(id, 'escrow_released')[0].funds_moved === false && bbEvents.filter(e => e.bc_draw_id === id).every(e => e._valid),
        ['draw_approved', 'inspector_nft_minted', 'waiver_nft_minted', 'escrow_released', 'escrow_failed'].map(e => `${e}:${told(id, e).length}`).join(' '))
      const againFund = await api('PATCH', `/api/draws/${id}`, cookie, { status: 'funded' })
      const againDecline = await api('PATCH', `/api/draws/${id}`, cookie, { status: 'declined', decline_reason: 'too late' })
      ok('a released draw cannot be funded again or declined', cents(await drawn(projP.id)) === cents(start.drawn + 10800) && againDecline.status === 409 && (await drawNow(id)).status === 'funded', `${againFund.status} ${againDecline.status}`)

      // Hold, take off hold, decline.
      const h = await api('POST', '/api/draws', builderCookie, { project_id: projP.id, amount: 900, purpose: 'Hold me' })
      const hid = h.json.data.id
      const held = await api('PATCH', `/api/draws/${hid}`, cookie, { status: 'held', hold_reason: 'Need the permit first' })
      const approveHeld = await api('PATCH', `/api/draws/${hid}`, cookie, { status: 'funded' })
      const back = await api('PATCH', `/api/draws/${hid}`, cookie, { status: 'submitted' })
      ok('a draw can be put on hold and taken off it, and cannot be funded while held', held.status === 200 && approveHeld.status === 409 && back.status === 200 && (await drawNow(hid)).status === 'submitted' && told(hid, 'draw_held').length === 1, `${held.status} ${approveHeld.status} ${back.status}`)

      // The usual order on a busy day: the inspection passes first, then the
      // lender approves and confirms the waivers in the same breath.
      console.log('   …inspection first, then approve and confirm within a second of each other')
      const submitDraw = async (amount, purpose) => (await api('POST', '/api/draws', builderCookie, { project_id: projP.id, amount, purpose })).json.data.id
      const inspectAndPass = async (drawId) => {
        await api('POST', '/api/inspections', adminCookie, { draw_request_id: drawId, inspector_name: 'Pat Inspector', inspector_email: 'pat@rig.test' })
        const row = (await one(db.from('inspections').select('*').eq('draw_request_id', drawId)))[0]
        await api('PATCH', `/api/inspections/${row.token}`, null, { status: 'passed' })
        for (let i = 0; i < 30; i++) { await sleep(3000); if ((await one(db.from('inspections').select('credential_nft_id').eq('id', row.id).single())).credential_nft_id) return true }
        return false
      }
      const q = await submitDraw(2500, 'Quick')
      ok('an inspection that passes before the approval is still recorded on the ledger', await inspectAndPass(q))
      const gcQ = await xrp(gc.address)
      await api('PATCH', `/api/draws/${q}`, cookie, { status: 'approved' })
      await api('PATCH', `/api/draws/${q}`, cookie, { lien_waiver: true })
      for (let i = 0; i < 45 && (await drawNow(q)).status !== 'funded'; i++) await sleep(3000)
      ok('approve then confirm straight away: the draw releases by itself, with no failure reported to anyone',
        (await drawNow(q)).status === 'funded' && Math.abs((await xrp(gc.address)) - gcQ - 1) < 0.001 && told(q, 'escrow_failed').length === 0 && told(q, 'escrow_released').length === 1,
        `${(await drawNow(q)).status}; failed notices ${told(q, 'escrow_failed').length}`)

      // The release went through on the ledger, but the app never heard (the
      // run was cut off), AND the waiver record had failed to write earlier.
      console.log('   …a release whose confirmation was lost, and a waiver record that failed to write')
      const lost = await submitDraw(3300, 'Lost')
      await inspectAndPass(lost)
      await api('PATCH', `/api/draws/${lost}`, cookie, { status: 'approved' })
      let ld = await drawNow(lost)
      // The lender confirmed, but the ledger record of it was never written:
      // (a run died while writing it, so its 90-second claim is still held)
      await db.from('draw_requests').update({ lien_waiver: true, lien_waiver_confirmed_at: new Date().toISOString(), lien_waiver_nft_minted_at: new Date().toISOString() }).eq('id', lost)
      // ...and the escrow is finished on the ledger without the app knowing.
      const preimage = crypto.createHmac('sha256', conditionSecret).update(`buildchain:escrow-condition:${lost}`).digest()
      const fingerprint = crypto.createHash('sha256').update(preimage).digest('hex')
      await sleep(Math.max(0, new Date(ld.escrow_finish_after).getTime() + 12000 - Date.now()))
      const gcL = await xrp(gc.address), drawnL = await drawn(projP.id)
      const outside = await ledgerSend(bc, { TransactionType: 'EscrowFinish', Account: bc.address, Owner: bc.address, OfferSequence: ld.escrow_sequence,
        Condition: ('A0258020' + fingerprint + '810120').toUpperCase(), Fulfillment: ('A0228020' + preimage.toString('hex')).toUpperCase() })
      const again = await check(lost)
      for (let i = 0; i < 45 && (await drawNow(lost)).status !== 'funded'; i++) { await sleep(3000); await check(lost) }
      ld = await drawNow(lost)
      ok('"Check again" writes the waiver record that had failed, instead of saying the lender never confirmed', !!ld.lien_waiver_nft_id && !/has not confirmed/i.test(again.json.reason || ''), String(again.json.reason || '').slice(0, 90))
      ok('and finds the release already on the ledger: the draw closes under that transaction, paid and counted once',
        ld.status === 'funded' && ld.escrow_finish_hash === outside.hash && Math.abs((await xrp(gc.address)) - gcL - 1) < 0.001 && cents(await drawn(projP.id)) === cents(drawnL + 3300) && told(lost, 'escrow_failed').length === 0,
        `${ld.status}; same transaction ${ld.escrow_finish_hash === outside.hash}; drawn +${await drawn(projP.id) - drawnL}`)

      // Building Block relays the lender's approval twice (its own retry after a timeout).
      const viaBb = await submitDraw(1800, 'Via Building Block')
      const escrowCount = async () => (await client.request({ command: 'account_objects', account: bc.address, type: 'escrow', ledger_index: 'validated' })).result.account_objects.length
      const before = await escrowCount()
      const decide = body => fetch(`${APP}/api/buildingblock/draws/${viaBb}/decision`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${BB_API_KEY}` }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, json: await r.json().catch(() => ({})) }))
      const noKey = await fetch(`${APP}/api/buildingblock/draws/${viaBb}/decision`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong' }, body: JSON.stringify({ decision: 'approved', decided_by: 'x' }) })
      const twice = await atOnce(2, () => decide({ decision: 'approved', decided_by: 'Lender at Building Block' }))
      await sleep(5000)
      ok('an approval relayed twice by Building Block creates one escrow; without its key, nothing', noKey.status === 401 && (await drawNow(viaBb)).status === 'approved' && (await escrowCount()) === before + 1 && twice.some(x => x.status === 200), `${noKey.status}; ${twice.map(x => x.status).join(',')}; escrows +${(await escrowCount()) - before}`)
      const byHand = await api('PATCH', `/api/draws/${viaBb}`, cookie, { status: 'funded' })
      ok('a draw cannot be released by hand before both conditions are recorded', byHand.status === 409 && (await drawNow(viaBb)).status === 'approved', String(byHand.status))

      // Declined while its release is waiting out the escrow's hold.
      console.log('   …a decline that arrives while the release is waiting; a declined draw\'s leftover escrow')
      const racer = await submitDraw(900, 'Declined mid-release')
      await inspectAndPass(racer)
      const gcR = await xrp(gc.address), drawnR = await drawn(projP.id)
      await api('PATCH', `/api/draws/${racer}`, cookie, { status: 'approved' })
      await api('PATCH', `/api/draws/${racer}`, cookie, { lien_waiver: true })       // the release starts and waits about 40 s
      await sleep(8000)
      const declineR = await api('PATCH', `/api/draws/${racer}`, cookie, { status: 'declined', decline_reason: 'Rig: changed my mind' })
      await sleep(50000)
      const rd = await drawNow(racer)
      ok('a draw declined while its release was waiting is not released, counted or announced',
        declineR.status === 200 && rd.status === 'declined' && !rd.escrow_finish_hash && Math.abs((await xrp(gc.address)) - gcR) < 0.001 && cents(await drawn(projP.id)) === cents(drawnR) && told(racer, 'escrow_released').length === 0 && told(racer, 'escrow_failed').length === 0,
        `${declineR.status} ${rd.status}; builder +${(await xrp(gc.address)) - gcR}; released notices ${told(racer, 'escrow_released').length}, failed ${told(racer, 'escrow_failed').length}`)

      // Its escrow is still on the ledger. Past its cancel date the daily check takes it back.
      // (The real one cancels after 90 days, so the rig swaps in one that cancels in 20 seconds.)
      const rippleNow = () => Math.floor(Date.now() / 1000) - 946684800
      const shortSeq = (await client.request({ command: 'account_info', account: bc.address, ledger_index: 'current' })).result.account_data.Sequence
      await ledgerSend(bc, { TransactionType: 'EscrowCreate', Account: bc.address, Destination: gc.address, Amount: '1000000', FinishAfter: rippleNow() + 6, CancelAfter: rippleNow() + 20 })
      let madeThere = true
      try { await client.request({ command: 'ledger_entry', escrow: { owner: bc.address, seq: shortSeq }, ledger_index: 'validated' }) } catch { madeThere = false }
      if (!madeThere) throw new Error('rig: the short-lived escrow is not on the ledger under sequence ' + shortSeq)
      await db.from('draw_requests').update({ escrow_sequence: shortSeq, reviewed_at: new Date(Date.now() - 100 * 24 * 3600 * 1000).toISOString() }).eq('id', racer)
      await sleep(34000)
      const tidy = await cron()
      let stillThere = true
      try { await client.request({ command: 'ledger_entry', escrow: { owner: bc.address, seq: shortSeq }, ledger_index: 'validated' }) } catch { stillThere = false }
      ok('the daily check takes back a declined draw\'s unused escrow once the ledger allows it', !stillThere && (await drawNow(racer)).escrow_sequence == null && JSON.stringify(tidy.reconcile || tidy).includes('taken back'), `on ledger ${stillThere}; ${JSON.stringify(tidy.reconcile || tidy).slice(0, 140)}`)
    }

    // ── 7. Line items and the schedule of values ──────────────────────────────
    if (want('7')) {
      console.log('\n7. Line items and the schedule of values')
      const line = async (no, desc, value) => (await api('POST', '/api/budget-lines', builderCookie, { project_id: projP.id, line_no: no, description: desc, scheduled_value: value })).json.data
      const a = await line('01', 'Foundation', 50000), b = await line('02', 'Framing', 80000), c = await line('03', 'Unused line', 1000)
      ok('the builder sets up a schedule of values', !!(a && b && c))
      const d = (await api('POST', '/api/draws', builderCookie, { project_id: projP.id, amount: 1, purpose: 'Lines' })).json.data
      const body = { draw_request_id: d.id, lines: [
        { budget_line_item_id: a.id, scheduled_value: 50000, work_completed_period: 10000, materials_stored: 0 },
        { budget_line_item_id: b.id, scheduled_value: 80000, work_completed_period: 5000, materials_stored: 0 } ] }
      const first = await api('POST', '/api/draw-lines', builderCookie, body)
      const second = await api('POST', '/api/draw-lines', builderCookie, body)
      const lines = await one(db.from('draw_line_items').select('id').eq('draw_request_id', d.id))
      const dn = await drawNow(d.id)
      ok('saving a draw\'s lines twice leaves one copy, not two', first.status === 200 && second.status === 200 && lines.length === 2, `${first.status}/${second.status}, ${lines.length} lines`)
      ok('the draw\'s amounts follow its lines: gross, retainage held, net', cents(dn.amount) === 1500000 && cents(dn.retainage_held) === 150000 && cents(dn.net_amount) === 1350000, `${dn.amount} ${dn.retainage_held} ${dn.net_amount}`)
      const byLender = await api('POST', '/api/draw-lines', cookie, { draw_request_id: d.id, lines: [{ budget_line_item_id: a.id, scheduled_value: 50000, work_completed_period: 1, materials_stored: 0 }] })
      const byOther = await api('POST', '/api/draw-lines', otherCookie, body)
      ok('the lender cannot change the builder\'s lines, and they are still there', byLender.status === 403 && [403, 404].includes(byOther.status) && (await one(db.from('draw_line_items').select('id').eq('draw_request_id', d.id))).length === 2, `${byLender.status} ${byOther.status}`)
      const usedLine = await api('DELETE', `/api/budget-lines/${a.id}`, builderCookie)
      const lenderDel = await api('DELETE', `/api/budget-lines/${c.id}`, cookie)
      const builderDel = await api('DELETE', `/api/budget-lines/${c.id}`, builderCookie)
      const gone = await api('DELETE', `/api/budget-lines/${c.id}`, builderCookie)
      ok('a line billed on a draw cannot be removed; an unused one can, by its builder only', usedLine.status === 409 && lenderDel.status === 403 && builderDel.status === 200 && gone.status === 404, `${usedLine.status} ${lenderDel.status} ${builderDel.status} ${gone.status}`)
    }

    // ── 8. Fee invoices, with Stripe ──────────────────────────────────────────
    if (want('8')) {
      console.log('\n8. Fee invoices: build, send, pay online, pay by transfer, void')
      // Fee lines as real-money releases would leave them (the test network's own lines are never invoiced).
      const monthOf = back => { const n = new Date(); const dt = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - back, 15)); return { month: dt.toISOString().slice(0, 7), at: dt.toISOString() } }
      const feeLine = async (back, released) => {
        const dr = await one(db.from('draw_requests').insert({ project_id: projB.id, amount: released, net_amount: released, status: 'funded', funded_at: monthOf(back).at, release_announced_at: monthOf(back).at, settlement_method: 'two_signature', settlement_amount: released, submitted_by: borrowerUser }).select().single())
        return one(db.from('fee_accruals').insert({ draw_request_id: dr.id, project_id: projB.id, lender_id: lenderRow.id, released_at: monthOf(back).at, release_amount: released, rate_bps: 30, fee_amount: Math.round(released * 0.3) / 100, waived: false, settlement_method: 'two_signature', network: 'mainnet' }).select().single())
      }
      await feeLine(1, 100000)
      const build = back => api('POST', '/api/fees/invoices', adminCookie, { lender_id: lenderRow.id, month: monthOf(back).month })
      const act = (invId, body) => api('PATCH', `/api/fees/invoices/${invId}`, adminCookie, body)
      const inv = invId => one(db.from('fee_invoices').select('*').eq('id', invId).single())

      const byLender = await api('POST', '/api/fees/invoices', cookie, { lender_id: lenderRow.id, month: monthOf(1).month })
      const b1 = await build(1)
      let i1 = await inv(b1.json.invoiceId)
      ok('only an admin builds an invoice; it gathers the month\'s fees', byLender.status === 403 && b1.status === 201 && cents(i1.amount_due) === 30000 && cents(i1.released_total) === 10000000 && i1.status === 'draft', `${byLender.status} ${b1.status} ${i1.amount_due}`)
      const again = await build(1)
      ok('the same month cannot be invoiced twice', again.status === 409, String(again.status))
      const draftSeen = await api('GET', `/api/fees/invoices/${i1.id}`, cookie)
      ok('the lender cannot see a draft', draftSeen.status === 404, String(draftSeen.status))

      const mailBefore = mail.length
      const sent = await act(i1.id, { action: 'send' })
      i1 = await inv(i1.id)
      const s1 = stripe.invoices.get(i1.stripe_invoice_id)
      const note = mail.slice(mailBefore).find(m => /lender@rig\.test/.test(m.to))
      ok('sending opens the same invoice in Stripe for the same amount and emails the lender a pay link', sent.status === 200 && i1.status === 'sent' && !!s1 && s1.status === 'open' && s1.amount_due === 30000 && !!note && note.html.includes(s1.hosted_invoice_url), `${sent.status} ${i1.status} ${s1 && s1.amount_due}`)
      const sentTwice = await act(i1.id, { action: 'send' })
      ok('it cannot be sent twice, and Stripe has one invoice for it', sentTwice.status === 409 && [...stripe.invoices.values()].filter(x => x.metadata.bc_invoice_id === i1.id).length === 1, String(sentTwice.status))
      const seen = await api('GET', `/api/fees/invoices/${i1.id}`, cookie)
      const seenByOther = await api('GET', `/api/fees/invoices/${i1.id}`, otherCookie)
      ok('the lender sees their sent invoice; another lender does not', seen.status === 200 && seenByOther.status === 404, `${seen.status} ${seenByOther.status}`)

      const forged = await stripeSays('invoice.paid', { id: s1.id, metadata: s1.metadata, amount_paid: 30000, livemode: false }, { secret: 'whsec_wrong' })
      const short = await stripeSays('invoice.paid', { id: s1.id, metadata: s1.metadata, amount_paid: 100, livemode: false })
      ok('a payment notice with a wrong signature, or for the wrong amount, does not mark it paid', forged === 400 && short === 200 && (await inv(i1.id)).status === 'sent', `${forged} ${short} ${(await inv(i1.id)).status}`)
      const owing = await stripeSays('invoice.paid', { id: s1.id, metadata: s1.metadata, total: 30000, amount_paid: 20000, amount_remaining: 10000, livemode: false })
      ok('a notice for the right invoice with money still owing does not mark it paid', owing === 200 && (await inv(i1.id)).status === 'sent')
      // $200 by card and $100 from a credit balance the lender holds in Stripe: settled in full.
      const paid = await stripeSays('invoice.paid', { id: s1.id, metadata: s1.metadata, total: 30000, amount_paid: 20000, amount_remaining: 0, livemode: false })
      i1 = await inv(i1.id)
      ok('Stripe\'s real notice marks it paid, with Stripe\'s reference', paid === 200 && i1.status === 'paid' && String(i1.payment_reference).includes(s1.id), `${paid} ${i1.status} ${i1.payment_reference}`)
      ok('an invoice settled partly from a credit balance in Stripe is paid, and the record says how', /100\.00 of it from the customer's credit balance/.test(String(i1.payment_reference)), String(i1.payment_reference))

      // Paid by bank transfer instead: the online copy must be closed so it cannot be paid twice.
      await feeLine(2, 200000)
      const b2 = await build(2)
      await act(b2.json.invoiceId, { action: 'send' })
      let i2 = await inv(b2.json.invoiceId)
      const s2 = stripe.invoices.get(i2.stripe_invoice_id)
      const wire = await act(i2.id, { action: 'mark_paid', payment_reference: 'WIRE-20261128' })
      i2 = await inv(i2.id)
      ok('marking it paid by transfer closes the Stripe copy, so the pay link is dead', wire.status === 200 && i2.status === 'paid' && s2.status === 'void', `${wire.status} ${i2.status} ${s2.status}`)
      await stripeSays('invoice.paid', { id: s2.id, metadata: s2.metadata, amount_paid: 60000, livemode: false })
      ok('a late online payment notice does not overwrite the transfer on record', (await inv(i2.id)).payment_reference === 'WIRE-20261128')

      // Void and re-issue.
      await feeLine(3, 50000)
      const b3 = await build(3)
      await act(b3.json.invoiceId, { action: 'send' })
      const i3 = await inv(b3.json.invoiceId)
      const v = await act(i3.id, { action: 'void' })
      const freed = await one(db.from('fee_accruals').select('id').eq('invoice_id', i3.id))
      const b3b = await build(3)
      const i3b = b3b.json.invoiceId ? await inv(b3b.json.invoiceId) : {}
      ok('voiding closes the Stripe copy and frees the fees; the corrected invoice gets a new number and the old one stays on file',
        v.status === 200 && (await inv(i3.id)).status === 'void' && stripe.invoices.get(i3.stripe_invoice_id).status === 'void' && freed.length === 0 && b3b.status === 201 && i3b.number !== i3.number && cents(i3b.amount_due) === 15000,
        `${v.status} ${b3b.status} ${i3.number} -> ${i3b.number}`)
      const voidPaid = await act(i1.id, { action: 'void' })
      ok('a paid invoice cannot be voided', voidPaid.status === 409, String(voidPaid.status))
      // A fee line that turns up late, for a month already invoiced, is not lost: it goes on the next invoice built.
      await feeLine(4, 10000)
      await feeLine(5, 20000)
      const b4 = await build(4)
      const i4 = b4.json.invoiceId ? await inv(b4.json.invoiceId) : {}
      ok('a fee line from an earlier month that was never invoiced is picked up by the next invoice', b4.status === 201 && cents(i4.amount_due) === 9000 && cents(i4.released_total) === 3000000, `${b4.status} ${i4.amount_due} on ${i4.released_total}`)
      const pilotLines = await one(db.from('fee_accruals').select('id, invoice_id').eq('network', 'testnet'))
      ok('fee lines from the test network are never put on an invoice', pilotLines.every(l => l.invoice_id == null), `${pilotLines.length} test-network lines`)
    }

    // ── 9. Billing that runs itself ───────────────────────────────────────────
    if (want('9')) {
      console.log('\n9. Billing with nobody pressing anything: build, send, settle, remind, report')
      const billing = async () => (await fetch(APP + '/api/cron/billing', { headers: { Authorization: `Bearer ${CRON_SECRET}`, Connection: 'close' } })).json()
      const DAY = 24 * 3600 * 1000
      const n = new Date()
      const lastMonth = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - 1, 15)).toISOString()
      const prevDay = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - 1, 1)).toISOString().slice(0, 10)
      const bank = (name, email) => one(db.from('lenders').insert({ company_name: name, email, billing_email: email || null }).select().single())
      const line = async (lenderId, released, o = {}) => {
        const at = o.at || lastMonth
        const dr = await one(db.from('draw_requests').insert({ project_id: projB.id, amount: released, net_amount: released, status: 'funded', funded_at: at, release_announced_at: at, settlement_method: 'two_signature', settlement_amount: released, submitted_by: borrowerUser }).select().single())
        return one(db.from('fee_accruals').insert({ draw_request_id: dr.id, project_id: projB.id, lender_id: lenderId, released_at: at, release_amount: released, rate_bps: 30, fee_amount: Math.round(released * 0.3) / 100,
          waived: !!o.waived, waiver_reason: o.waived ? 'First draw free' : null, settlement_method: 'two_signature', network: o.network || 'mainnet',
          ...(o.collected ? { collected_amount: Math.round(released * 0.3) / 100, collected_at: at, collected_txn_hash: 'RIG' + crypto.randomBytes(8).toString('hex') } : {}) }).select().single())
      }
      const invOf = async lenderId => (await one(db.from('fee_invoices').select('*').eq('lender_id', lenderId).neq('status', 'void').order('created_at')))
      const toOwner = from => mail.slice(from).filter(m => /admin@rig\.test/.test(m.to))
      const to = (from, who) => mail.slice(from).filter(m => m.to.includes(who))

      const A = await bank('Auto Bank A', 'ap@auto-a.rig.test')        // owes a fee
      const B = await bank('Auto Bank B', 'ap@auto-b.rig.test')        // every fee waived
      const C = await bank('Auto Bank C', '')                          // no billing email yet
      await line(A.id, 200000)
      const takenOnLedger = await line(A.id, 40000, { collected: true })
      await line(A.id, 70000, { network: 'testnet' })
      const thisMonth = await line(A.id, 90000, { at: new Date().toISOString() })
      await line(B.id, 50000, { waived: true })
      await line(C.id, 100000)

      const unsigned = await (await fetch(APP + '/api/cron/billing', { headers: { Connection: 'close' } })).json()
      ok('the billing job does nothing for a caller who is not the scheduler', unsigned.billing === 'skipped' && (await invOf(A.id)).length === 0, JSON.stringify(unsigned.billing))

      let m0 = mail.length
      const r1 = await billing()
      let [a] = await invOf(A.id); const [b] = await invOf(B.id); let [c] = await invOf(C.id)
      const sa = a && stripe.invoices.get(a.stripe_invoice_id)
      ok('with nobody signed in, last month\'s invoice is built and sent, with a pay link, for a lender who owes a fee',
        !!a && a.status === 'sent' && a.created_by == null && a.period_start === prevDay && cents(a.amount_due) === 60000 && !!sa && sa.status === 'open' && sa.amount_due === 60000
        && to(m0, 'ap@auto-a.rig.test').length === 1 && to(m0, 'ap@auto-a.rig.test')[0].html.includes(sa.hosted_invoice_url), `${a && a.status} ${a && a.amount_due} ${JSON.stringify(r1.billing)}`)
      const stillOpen = await one(db.from('fee_accruals').select('invoice_id').eq('id', thisMonth.id).single())
      const pilot = await one(db.from('fee_accruals').select('invoice_id').eq('lender_id', A.id).eq('network', 'testnet'))
      ok('a fee from the month still running, and one from the test network, are left off it', stillOpen.invoice_id == null && pilot.every(l => l.invoice_id == null))
      const taken = await one(db.from('fee_accruals').select('invoice_id').eq('id', takenOnLedger.id).single())
      ok('a fee already taken on the ledger with its draw is never invoiced', taken.invoice_id == null && cents(a.released_total) === 20000000, `${taken.invoice_id} ${a.released_total}`)
      ok('a lender whose fees were all waived gets a statement with nothing to pay, closed at once and never opened in Stripe',
        !!b && b.status === 'paid' && cents(b.amount_due) === 0 && !b.stripe_invoice_id && /Nothing was due/.test(b.payment_reference) && to(m0, 'ap@auto-b.rig.test').some(x => /nothing to pay/.test(x.subject)), `${b && b.status} ${b && b.payment_reference}`)
      ok('an invoice that cannot be sent (no billing email) stays a draft, and the owner is told which one and why',
        !!c && c.status === 'draft' && r1.billing.problems.some(x => x.includes(c.number) && /billing email/.test(x)) && toOwner(m0).some(x => /needs attention: Billing/.test(x.subject) && x.html.includes(c.number)), JSON.stringify(r1.billing.problems))
      ok('the owner is emailed what went out', toOwner(m0).some(x => /^BuildChain: 2 invoices sent: \$600\.00 billed/.test(x.subject)), toOwner(m0).map(x => x.subject).join(' | '))
      const runsEarly = await one(db.from('billing_runs').select('month').eq('month', prevDay))
      ok('the monthly summary waits until every invoice for the month has gone out', runsEarly.length === 0 && !toOwner(m0).some(x => /Billing for/.test(x.subject)))

      m0 = mail.length
      await billing()
      ok('running it again sends nothing twice: one invoice, one Stripe invoice, one email per lender',
        (await invOf(A.id)).length === 1 && [...stripe.invoices.values()].filter(x => x.metadata.bc_invoice_id === a.id).length === 1 && to(m0, 'ap@auto-a.rig.test').length === 0 && to(m0, 'ap@auto-b.rig.test').length === 0)

      // The owner adds the missing billing email; the next run finishes the month.
      await one(db.from('lenders').update({ billing_email: 'ap@auto-c.rig.test' }).eq('id', C.id).select())
      m0 = mail.length
      const r3 = await billing();
      [c] = await invOf(C.id)
      const runs = await one(db.from('billing_runs').select('month, summary').eq('month', prevDay))
      ok('once the billing email is on file the waiting invoice goes out on the next run', c.status === 'sent' && c.bill_to_email === 'ap@auto-c.rig.test' && to(m0, 'ap@auto-c.rig.test').length === 1, `${c.status} ${JSON.stringify(r3.billing)}`)
      ok('with the month fully invoiced, the owner gets one summary of what was billed, collected and is waiting',
        runs.length === 1 && Number(runs[0].summary.billed) >= 900 && Number(runs[0].summary.outstanding) >= 900 && toOwner(m0).filter(x => /^BuildChain: Billing for .*invoiced/.test(x.subject)).length === 1, JSON.stringify(runs[0] && runs[0].summary))
      m0 = mail.length
      await billing()
      ok('the summary is sent once a month, not once a day', !toOwner(m0).some(x => /Billing for/.test(x.subject)))

      // A payment whose notice from Stripe never arrived.
      Object.assign(sa, { status: 'paid', total: 60000, amount_paid: 60000, amount_remaining: 0, livemode: false })
      m0 = mail.length
      await billing();
      [a] = await invOf(A.id)
      ok('a payment whose notice was missed is found by asking Stripe, the invoice is marked paid and the owner is told',
        a.status === 'paid' && String(a.payment_reference).includes(sa.id) && toOwner(m0).some(x => /^BuildChain: Auto Bank A paid invoice/.test(x.subject)), `${a.status} ${toOwner(m0).map(x => x.subject).join(' | ')}`)

      // Reminders: a week before the due date, when it passes due, then weekly.
      const move = fields => one(db.from('fee_invoices').update(fields).eq('id', c.id).select())
      await move({ due_at: new Date(Date.now() + 5 * DAY).toISOString() })
      m0 = mail.length
      await billing(); await billing()
      ok('the lender gets one reminder in the week before the due date, with the pay link',
        to(m0, 'ap@auto-c.rig.test').length === 1 && /^Reminder: BuildChain invoice/.test(to(m0, 'ap@auto-c.rig.test')[0].subject) && to(m0, 'ap@auto-c.rig.test')[0].html.includes('stripe.rig/pay/'), to(m0, 'ap@auto-c.rig.test').map(x => x.subject).join(' | '))
      await move({ due_at: new Date(Date.now() - 2 * DAY).toISOString(), last_reminder_at: new Date(Date.now() - 6 * DAY).toISOString() })
      m0 = mail.length
      await billing(); await billing()
      ok('when it passes due the lender gets one past-due notice and the owner is told',
        to(m0, 'ap@auto-c.rig.test').length === 1 && /^Past due:/.test(to(m0, 'ap@auto-c.rig.test')[0].subject) && toOwner(m0).filter(x => /past due/.test(x.subject)).length === 1, mail.slice(m0).map(x => x.subject).join(' | '))
      await move({ last_reminder_at: new Date(Date.now() - 8 * DAY).toISOString() })
      m0 = mail.length
      await billing()
      ok('a past-due invoice is chased again each week until it is paid', to(m0, 'ap@auto-c.rig.test').length === 1 && (await invOf(C.id))[0].reminders_sent === 3, String((await invOf(C.id))[0].reminders_sent))

      // What Stripe says about a failed payment and about money on its way to the bank.
      const sc = stripe.invoices.get(c.stripe_invoice_id)
      m0 = mail.length
      const failed = await stripeSays('invoice.payment_failed', { id: sc.id, metadata: sc.metadata, livemode: false })
      ok('a payment that fails leaves the invoice due, and both the lender and the owner are told',
        failed === 200 && (await invOf(C.id))[0].status === 'sent' && to(m0, 'ap@auto-c.rig.test').some(x => /did not go through/.test(x.subject)) && toOwner(m0).some(x => /needs attention: A payment for invoice/.test(x.subject)), mail.slice(m0).map(x => x.subject).join(' | '))
      m0 = mail.length
      const payout = await stripeSays('payout.paid', { id: 'po_rig', amount: 123456, arrival_date: Math.floor(Date.now() / 1000) + 2 * 86400, livemode: false })
      const bounced = await stripeSays('payout.failed', { id: 'po_rig2', amount: 5000, failure_code: 'account_closed', livemode: false })
      ok('the owner is emailed when Stripe sends money to the bank, and when a payout is sent back',
        payout === 200 && bounced === 200 && toOwner(m0).some(x => /^BuildChain: Stripe sent \$1,234\.56 to the company bank account/.test(x.subject)) && toOwner(m0).some(x => /needs attention: A Stripe payout of \$50\.00/.test(x.subject)), toOwner(m0).map(x => x.subject).join(' | '))

      // A fee written late for a month already invoiced waits for the next invoice; it is not lost and not double-billed.
      const lateLine = await line(A.id, 30000)
      const r9 = await billing()
      const waits = await one(db.from('fee_accruals').select('invoice_id').eq('id', lateLine.id).single())
      ok('a fee written after its month was invoiced waits for next month\'s invoice', waits.invoice_id == null && (await invOf(A.id)).length === 1 && r9.billing.problems.length === 0, JSON.stringify(r9.billing))
    }

    // ── 10. The fee is taken on the ledger, with the draw ─────────────────────
    if (want('10')) {
      console.log('\n10. The protocol fee rides with the draw: first draw free, then taken at release, on both methods')
      const version = /FEE_TERMS_VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(root, 'lib', 'fees.ts'), 'utf8'))[1]
      const before = await newDraw(projB, [{ sub_name: 'Rig Builders', wallet: gc.address, amount: 500, bb_pay_app_id: 900 }])
      const s0 = await signDraw(before.id)
      ok('a lender who has not accepted the fee terms is never asked to sign a fee', s0.asked === 1 && (await rows(before.id)).every(x => x.kind === 'payee'), `${s0.asked} requests`)
      await one(db.from('lenders').update({ fee_terms_version: version, fee_terms_accepted_at: new Date().toISOString(), first_free_draw_id: null }).eq('id', lenderRow.id).select())
      const releaseIt = async d => {
        await api('PATCH', `/api/draws/${d.id}`, cookie, { status: 'approved' })
        await meetConditions(d)
        await check(d.id)
        for (let i = 0; i < 20 && (await drawNow(d.id)).status !== 'funded'; i++) { await sleep(3000); await check(d.id) }
        for (let i = 0; i < 10 && !(await drawNow(d.id)).release_announced_at; i++) await sleep(1500)
      }
      const feeLine = async id => (await one(db.from('fee_accruals').select('*').eq('draw_request_id', id).is('payment_id', null)))[0] || {}
      const toOwner = from => mail.slice(from).filter(m => /admin@rig\.test/.test(m.to))

      // The first draw after accepting the terms is free.
      let feeStart = await bal(feeW.address)
      const d1 = await newDraw(projB, [{ sub_name: 'Rig Builders', wallet: gc.address, amount: 1000, bb_pay_app_id: 901 }])
      const s1 = await signDraw(d1.id)
      await releaseIt(d1)
      let f1 = await feeLine(d1.id)
      ok('the first draw is free: no fee to sign, none taken, and the fee line says why',
        s1.asked === 1 && (await rows(d1.id)).length === 1 && (await drawNow(d1.id)).status === 'funded' && f1.waived === true && f1.waiver_reason === 'First draw free' && f1.collected_at == null && cents(await bal(feeW.address)) === cents(feeStart),
        `${s1.asked} requests; ${f1.waived} ${f1.waiver_reason}`)

      // The next draw carries the fee: two payees, then the fee, on the two-signature loan account.
      const d2 = await newDraw(projB, [
        { sub_name: 'Rig Builders', wallet: gc.address, amount: 2000, bb_pay_app_id: 902 },
        { sub_name: 'Sub One', sub_code: 'S1', wallet: sub1.address, amount: 1000, bb_pay_app_id: 903 },
      ])
      const start = { fee: await bal(feeW.address), gc: await bal(gc.address), sub1: await bal(sub1.address), loan: await bal(loan.address), drawn: await drawn(projB.id) }
      const s2 = await signDraw(d2.id)
      let r2 = await rows(d2.id)
      const feeRow = r2.find(x => x.kind === 'protocol_fee') || {}
      let dn = await drawNow(d2.id)
      const shown = (s2.last.find(x => x.json && x.json.summary) || { json: {} }).json.summary || {}
      ok('the lender signs once per payee and once more for the fee: 0.30% of what the draw pays, to BuildChain\'s wallet',
        s2.asked === 3 && r2.length === 3 && cents(feeRow.amount) === 900 && feeRow.wallet === feeW.address && feeRow.status === 'locked' && feeRow.seq === 3, `${s2.asked} requests; fee ${feeRow.amount} ${feeRow.status}`)
      ok('the draw is locked for what it pays its payees; the fee is shown beside it, not inside it',
        dn.settlement_state === 'locked' && cents(dn.settlement_amount) === 300000 && cents(shown.payableUsd) === 300000 && cents(shown.feeUsd) === 900, `${dn.settlement_amount} / ${shown.payableUsd} + ${shown.feeUsd}`)
      ok('nothing is taken at signing', cents(await bal(feeW.address)) === cents(start.fee))
      let m0 = mail.length
      await releaseIt(d2)
      dn = await drawNow(d2.id); r2 = await rows(d2.id)
      const paidFee = r2.find(x => x.kind === 'protocol_fee') || {}
      ok('at release the payees are paid and the fee lands in BuildChain\'s wallet, each exactly once',
        dn.status === 'funded' && cents(await bal(gc.address)) === cents(start.gc + 2000) && cents(await bal(sub1.address)) === cents(start.sub1 + 1000) && cents(await bal(feeW.address)) === cents(start.fee + 9) && cents(await bal(loan.address)) === cents(start.loan - 3009),
        `${dn.status}; fee wallet +${(await bal(feeW.address)) - start.fee}; loan ${(await bal(loan.address)) - start.loan}`)
      ok('the draw and the loan count what the payees were paid, not the fee', cents(dn.settlement_amount) === 300000 && cents(await drawn(projB.id)) === cents(start.drawn + 3000), `${dn.settlement_amount} / ${(await drawn(projB.id)) - start.drawn}`)
      const f2 = await feeLine(d2.id)
      ok('the fee line records the fee as taken, with its ledger transaction',
        f2.waived === false && cents(f2.fee_amount) === 900 && cents(f2.collected_amount) === 900 && !!f2.collected_at && f2.collected_txn_hash === paidFee.release_txn_hash && paidFee.late === false, JSON.stringify([f2.fee_amount, f2.collected_amount, f2.waived]))
      const rel2 = told(d2.id, 'escrow_released')
      ok('Building Block sees the two payees and what they were paid; the fee is not reported as a payee',
        rel2.length === 1 && rel2[0].payments.length === 2 && cents(rel2[0].released_amount) === 300000 && told(d2.id, 'payment_confirmed').length === 2, rel2[0] && JSON.stringify(rel2[0].payments.map(x => x.sub_name)))
      for (let i = 0; i < 6 && !toOwner(m0).some(x => /Fee received/.test(x.subject)); i++) await sleep(1000)
      ok('the owner is emailed that the fee came in', toOwner(m0).filter(x => /^BuildChain: Fee received: \$9\.00 on draw/.test(x.subject)).length === 1, toOwner(m0).map(x => x.subject).join(' | '))
      const again = await cron()
      ok('the daily check has nothing to correct and does not report the fee twice', !(again.reconcile.fixed || []).some(x => /fee taken/i.test(x)) && toOwner(m0).filter(x => /Fee received/.test(x.subject)).length === 1, JSON.stringify(again.reconcile))

      // The escrow method: the fee is its own escrow from the lender's wallet.
      const d3 = await newDraw(projA, [{ sub_name: 'Rig Builders', wallet: gc.address, amount: 1000, bb_pay_app_id: 904 }])
      const st3 = { fee: await bal(feeW.address), gc: await bal(gc.address), lender: await bal(lender.address) }
      const s3 = await signDraw(d3.id)
      const r3 = await rows(d3.id)
      ok('on an escrow loan the fee is locked from the lender\'s wallet beside the payee\'s money',
        s3.asked === 2 && r3.length === 2 && cents((r3.find(x => x.kind === 'protocol_fee') || {}).amount) === 300 && cents(await bal(lender.address)) === cents(st3.lender - 1003) && cents(await bal(feeW.address)) === cents(st3.fee),
        `${s3.asked} requests; lender ${(await bal(lender.address)) - st3.lender}`)
      await releaseIt(d3)
      const f3 = await feeLine(d3.id)
      ok('and is released to BuildChain with the draw', (await drawNow(d3.id)).status === 'funded' && cents(await bal(gc.address)) === cents(st3.gc + 1000) && cents(await bal(feeW.address)) === cents(st3.fee + 3) && cents(f3.collected_amount) === 300,
        `fee wallet +${(await bal(feeW.address)) - st3.fee}; line ${f3.collected_amount}`)
    }

    if (want('11')) {
      console.log('\n11. Two-step sign-in and the site\'s browser protections')
      const half = await signIn(sb, 'lender@rig.test', password, { passwordOnly: true })
      const viaApi = await api('GET', '/api/funding', half.cookie())
      ok('a lender who gave only a password is refused by the API', viaApi.status === 401 && viaApi.json.code === 'two_step_required', `${viaApi.status} ${viaApi.json.code || ''}`)
      const page = await fetch(APP + '/lender', { headers: { Cookie: half.cookie(), Connection: 'close' }, redirect: 'manual' })
      ok('and is sent to the two-step page instead of the dashboard', page.status >= 300 && page.status < 400 && /\/auth\/mfa$/.test(page.headers.get('location') || ''), `${page.status} ${page.headers.get('location')}`)
      const stepPage = await fetch(APP + '/auth/mfa', { headers: { Cookie: half.cookie(), Connection: 'close' }, redirect: 'manual' })
      ok('which opens for them', stepPage.status === 200, String(stepPage.status))
      const direct = {}
      for (const t of ['projects', 'draw_requests', 'lenders', 'draw_payments', 'fee_accruals', 'documents']) {
        const r = await half.client.from(t).select('id').limit(5)
        direct[t] = r.error ? 'error' : r.data.length
      }
      ok('going straight to the database with that session reads nothing', Object.values(direct).every(v => v === 0 || v === 'error'), JSON.stringify(direct))
      const write = await half.client.from('lenders').update({ phone: '000' }).eq('email', 'lender@rig.test').select('id')
      ok('and changes nothing', !!write.error || (write.data || []).length === 0, write.error ? write.error.message : `${(write.data || []).length} rows`)
      const own = await half.client.from('profiles').select('role').eq('email', 'lender@rig.test')
      ok('it can still read its own role, which is how the site knows to ask for the code', !own.error && (own.data || []).some(p => p.role === 'lender'), own.error ? own.error.message : JSON.stringify(own.data))

      const full = await signIn(sb, 'lender@rig.test', password)
      const seen = await full.client.from('projects').select('id').limit(5)
      const fullApi = await api('GET', '/api/funding', full.cookie())
      ok('after the code, the same lender reads their loans and the API answers', !seen.error && seen.data.length > 0 && fullApi.status === 200, `${seen.error ? seen.error.message : seen.data.length + ' projects'}; api ${fullApi.status}`)
      const builderPage = await fetch(APP + '/borrower', { headers: { Cookie: builderCookie, Connection: 'close' }, redirect: 'manual' })
      ok('a builder, who is not required to, still signs in with a password', builderPage.status === 200, `${builderPage.status} ${builderPage.headers.get('location') || ''}`)

      const anon = createClient(sb.url, sb.anon, { auth: { persistSession: false } })
      const calls = []
      for (const [fn, args] of [['can_see_lender', { p_lender_id: lenderUser }], ['can_see_borrower', { p_borrower_id: lenderUser }], ['is_project_party', { p_project_id: projA.id }], ['shares_project_with', { p_user: lenderUser }], ['is_project_party_path', { p_folder: 'x' }], ['two_step_ok', {}], ['end_sessions', { p_user: lenderUser }]]) {
        const r = await anon.rpc(fn, args)
        calls.push(`${fn}:${r.error ? 'refused' : 'ANSWERED'}`)
      }
      ok('the access helper functions refuse a caller who is not signed in', calls.every(c => c.endsWith('refused')), calls.join(' '))

      const login = await fetch(APP + '/login', { headers: { Connection: 'close' } })
      const hd = n => login.headers.get(n) || ''
      ok('pages are sent with the browser protections: no framing, no outside scripts or forms, no type guessing',
        /frame-ancestors 'none'/.test(hd('content-security-policy')) && /script-src 'self'/.test(hd('content-security-policy')) && /form-action 'self'/.test(hd('content-security-policy'))
        && hd('x-frame-options') === 'DENY' && hd('x-content-type-options') === 'nosniff' && !!hd('referrer-policy') && !!hd('permissions-policy') && !hd('x-powered-by'),
        `csp ${hd('content-security-policy').length} chars; frame ${hd('x-frame-options')}; powered-by "${hd('x-powered-by')}"`)

      // An admin resets a lender's two-step sign-in (a lost phone).
      const otherLender = await one(db.from('lenders').select('id, profile_id').eq('profile_id', otherLenderUser).single())
      const byLender = await api('DELETE', `/api/lenders/${otherLender.id}/two-step`, cookie)
      ok('a lender cannot reset anyone\'s two-step sign-in', byLender.status === 403, String(byLender.status))
      const reset = await api('DELETE', `/api/lenders/${otherLender.id}/two-step`, adminCookie)
      const left = await db.auth.admin.mfa.listFactors({ userId: otherLender.profile_id })
      ok('an admin can, and the account\'s set-up is gone', reset.status === 200 && reset.json.removed === 1 && ((left.data && left.data.factors) || []).length === 0, `${reset.status} ${JSON.stringify(reset.json)}`)
      const afterReset = await api('GET', '/api/funding', otherCookie)
      ok('the session they had open before the reset no longer works', afterReset.status === 401, String(afterReset.status))
    }

    // ── 12. The lender signs for the payees and refuses the fee ───────────────
    if (want('12')) {
      console.log('\n12. The lender signs for the payee and refuses the fee: the draw waits for the fee, and nobody is paid without it')
      const version = /FEE_TERMS_VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(root, 'lib', 'fees.ts'), 'utf8'))[1]
      const nowIso = new Date().toISOString()
      // The lender has accepted the terms and has had its free draw.
      let used = (await one(db.from('lenders').select('first_free_draw_id').eq('id', lenderRow.id).single())).first_free_draw_id
      if (!used) {
        used = (await one(db.from('draw_requests').insert({ project_id: projB.id, amount: 1, net_amount: 1, status: 'funded', funded_at: nowIso, release_announced_at: nowIso,
          settlement_method: 'two_signature', settlement_amount: 1, submitted_by: borrowerUser }).select().single())).id
      }
      await one(db.from('lenders').update({ fee_terms_version: version, fee_terms_accepted_at: nowIso, first_free_draw_id: used }).eq('id', lenderRow.id).select())
      const d = await newDraw(projB, [{ sub_name: 'Rig Builders', wallet: gc.address, amount: 4000, bb_pay_app_id: 920 }])
      const st = { fee: await bal(feeW.address), gc: await bal(gc.address), loan: await bal(loan.address), drawn: await drawn(projB.id) }
      // Sign what is for a payee; say no to what is for BuildChain's fee wallet.
      let refused = 0, signedFor = 0
      let last = await atOnce(2, () => api('POST', `/api/draws/${d.id}/sign`, cookie))
      for (let i = 0; i < 40 && !refused; i++) {
        const open = openPayloads()
        if (open.length === 1) {
          if (JSON.stringify(open[0].txjson).includes(feeW.address)) { open[0].meta.resolved = true; open[0].meta.signed = false; refused++ }
          else { await signOnPhone(open[0], lender); signedFor++ }
        }
        last = await atOnce(2, () => api('GET', `/api/draws/${d.id}/sign`, cookie))
        const states = last.map(r => r.json.state)
        if (!refused && states.every(s => s === 'none' || s === 'problem' || s === 'expired' || s === 'rejected')) {
          last = await atOnce(2, () => api('POST', `/api/draws/${d.id}/sign`, cookie))
          if (last.every(r => r.status >= 400)) break
        }
        await sleep(600)
      }
      let r = await rows(d.id)
      const payeeRow = () => r.find(x => x.kind === 'payee') || {}
      const feeRow = () => r.find(x => x.kind === 'protocol_fee') || {}
      ok('the lender signed for the payee and said no to the fee request',
        signedFor === 1 && refused === 1 && payeeRow().status === 'locked' && ['pending', 'awaiting_signature'].includes(feeRow().status) && cents(feeRow().amount) === 1200,
        `payee ${payeeRow().status}; fee ${feeRow().amount} ${feeRow().status}; sign said ${last.map(x => x.json.state).join(',')}`)

      // The lender tries to approve without the fee.
      const tryApprove = await api('PATCH', `/api/draws/${d.id}`, cookie, { status: 'approved' })
      let dn = await drawNow(d.id)
      ok('the draw cannot be approved while the fee is unsigned, and the lender is told the fee is what is missing',
        tryApprove.status === 409 && tryApprove.json.code === 'fee_signature_needed' && /protocol fee/.test(tryApprove.json.error || '') && dn.status === 'submitted',
        `${tryApprove.status} ${tryApprove.json.code}; draw ${dn.status}`)

      // Time alone does not get round it: a day later the draw is where it was.
      await one(db.from('draw_payments').update({ updated_at: new Date(Date.now() - 25 * 3600 * 1000).toISOString() }).eq('draw_request_id', d.id).select())
      await cron()
      await meetConditions(d)
      await check(d.id)
      dn = await drawNow(d.id); r = await rows(d.id)
      ok('a day later nothing has moved: the payee is not paid, no fee is taken, the payee\'s signature still stands',
        dn.status === 'submitted' && payeeRow().status === 'locked' && ['pending', 'awaiting_signature'].includes(feeRow().status)
        && cents(await bal(gc.address)) === cents(st.gc) && cents(await bal(feeW.address)) === cents(st.fee) && cents(await bal(loan.address)) === cents(st.loan),
        `${dn.status}; payee ${payeeRow().status}; fee ${feeRow().status}`)
      ok('Building Block has not been told anything was paid', told(d.id, 'escrow_released').length === 0 && told(d.id, 'payment_confirmed').length === 0)

      // The lender signs the fee after all: only the fee is asked for.
      const s2 = await signDraw(d.id)
      r = await rows(d.id)
      ok('opening the draw again asks only for the fee, not for the payee a second time', s2.asked === 1 && feeRow().status === 'locked' && payeeRow().status === 'locked' && (await drawNow(d.id)).settlement_state === 'locked', `${s2.asked} requests; fee ${feeRow().status}`)
      const approve = await api('PATCH', `/api/draws/${d.id}`, cookie, { status: 'approved' })
      await check(d.id)
      for (let i = 0; i < 20 && (await drawNow(d.id)).status !== 'funded'; i++) { await sleep(3000); await check(d.id) }
      for (let i = 0; i < 10 && !(await drawNow(d.id)).release_announced_at; i++) await sleep(1500)
      dn = await drawNow(d.id); r = await rows(d.id)
      ok('the draw is then approved and released: the payee is paid in full and the fee is taken, each once',
        approve.status === 200 && dn.status === 'funded' && cents(await bal(gc.address)) === cents(st.gc + 4000) && cents(await bal(feeW.address)) === cents(st.fee + 12) && cents(await bal(loan.address)) === cents(st.loan - 4012),
        `${approve.status}; ${dn.status}; gc +${(await bal(gc.address)) - st.gc}; fee wallet +${(await bal(feeW.address)) - st.fee}; loan ${(await bal(loan.address)) - st.loan}`)
      const line = (await one(db.from('fee_accruals').select('*').eq('draw_request_id', d.id).is('payment_id', null)))[0] || {}
      ok('the fee line records it as taken, and the loan counts only what the payee was paid',
        line.waived === false && cents(line.fee_amount) === 1200 && cents(line.collected_amount) === 1200 && !!line.collected_at && cents(await drawn(projB.id)) === cents(st.drawn + 4000),
        JSON.stringify([line.fee_amount, line.collected_amount, (await drawn(projB.id)) - st.drawn]))
      const rel = told(d.id, 'escrow_released')
      ok('Building Block is told the payee was paid, once, and nothing about the fee',
        rel.length === 1 && rel[0].payments.length === 1 && cents(rel[0].released_amount) === 400000 && told(d.id, 'payment_confirmed').length === 1, rel[0] && JSON.stringify(rel[0].payments.map(x => x.sub_name)))
    }

    // ── 13. BuildChain's ledger wallet takes turns ─────────────────────────────
    if (want('13')) {
      console.log('\n13. BuildChain\'s ledger wallet takes turns: one transaction at a time, however many runs want it')
      process.env.NEXT_PUBLIC_SUPABASE_URL = sb.url
      process.env.SUPABASE_SERVICE_ROLE_KEY = sb.service
      const Turn = require(path.join(out, 'xrpl', 'wallet-turn.js'))     // the app's own queue code; loading it switches the queue on
      const w = 'rRigTurn' + crypto.randomBytes(8).toString('hex')
      const a = await Turn.takeWalletTurn(w)
      let secondAt = 0
      const second = Turn.takeWalletTurn(w).then(x => { secondAt = Date.now(); return x })
      await sleep(1500)
      ok('a run takes the wallet\'s turn, and a second run waits while it is held', !!a && a.next === null && secondAt === 0, `first ${a ? 'has it' : 'refused'}; second ${secondAt ? 'did not wait' : 'waiting'}`)
      await a.done({ used: 77 })
      const b = await second
      ok('when the first gives it back the second has it, with the number the first left behind', !!b && b.next === 77, b ? String(b.next) : 'no turn')
      await b.done({ clear: true })
      const c = await Turn.takeWalletTurn(w)
      ok('a number that turned out wrong is forgotten, not handed on', !!c && c.next === null, c ? String(c.next) : 'no turn')
      // A run that died never gives the turn back; its time runs out.
      await one(db.from('wallet_turns').update({ held_until: new Date(Date.now() - 1000).toISOString() }).eq('wallet', w).select())
      const e = await Turn.takeWalletTurn(w)
      ok('a run that died does not hold the wallet for ever', !!e)
      if (e) await e.done()
      const anon = createClient(sb.url, sb.anon, { auth: { persistSession: false } })
      const sneak = await anon.rpc('take_wallet_turn', { p_wallet: w, p_holder: crypto.randomUUID(), p_seconds: 60 })
      const peek = await anon.from('wallet_turns').select('wallet')
      ok('nobody but the server can take a turn or read the queue', !!sneak.error && (!!peek.error || (peek.data || []).length === 0), `${sneak.error && sneak.error.code} / ${peek.error ? peek.error.code : (peek.data || []).length + ' rows'}`)

      // Six transactions from one wallet in the same moment.
      const built = []
      const burst = await Promise.allSettled(Array.from({ length: 6 }, () =>
        S.submitWithFreshSequence(client, bank, { TransactionType: 'Payment', Account: bank.address, Destination: gc.address, Amount: '10' }, async h => { built.push(h) })))
      const nums = burst.filter(x => x.status === 'fulfilled').map(x => x.value.sequence).sort((x, y) => x - y)
      ok('six transactions sent from one wallet in the same moment all enter the ledger, each built once, with six numbers in a row',
        nums.length === 6 && built.length === 6 && new Set(nums).size === 6 && nums[5] - nums[0] === 5,
        `${nums.length} entered; built ${built.length} times; numbers ${nums.join(',')}; ${burst.filter(x => x.status === 'rejected').map(x => String(x.reason && x.reason.message).slice(0, 80)).join(' | ')}`)
    }

    // ── 14. Accounts are by invitation ────────────────────────────────────────
    if (want('14')) {
      console.log('\n14. Someone makes an account for themselves, asking to be a lender')
      const anon = createClient(sb.url, sb.anon, { auth: { persistSession: false } })
      await one(db.from('lenders').insert({ company_name: 'Claimed Bank', email: 'walk-in@rig.test' }).select().single())
      const su = await anon.auth.signUp({ email: 'walk-in@rig.test', password, options: { data: { role: 'lender', full_name: 'Walk In', company_name: 'Claimed Bank' } } })
      if (su.error || !su.data.session) {
        ok('the sign-in service refuses a self-made account outright', !!su.error, su.error ? su.error.message : 'an account was made but not signed in')
      } else {
        const uid = su.data.user.id
        const prof = await one(db.from('profiles').select('role').eq('id', uid).single())
        ok('the account starts as a builder, whatever it asked to be', prof.role === 'borrower', prof.role)
        const claimed = await one(db.from('lenders').select('profile_id').eq('email', 'walk-in@rig.test').single())
        ok('it is not joined to the lender record that has the same email address', claimed.profile_id == null, String(claimed.profile_id))
        const mine = createClient(sb.url, sb.anon, { auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${su.data.session.access_token}` } } })
        const seen = []
        for (const table of ['projects', 'lenders', 'borrowers', 'draw_requests', 'draw_payments', 'fee_accruals', 'fee_invoices', 'inspections', 'documents', 'job_runs', 'wallet_turns', 'funding_requests']) {
          const q = await mine.from(table).select('*', { count: 'exact', head: true })
          if (!q.error && q.count) seen.push(`${table}:${q.count}`)
        }
        const others = await mine.from('profiles').select('id')
        ok('it can read no loan, lender, builder, draw, payment, fee or document, and no profile but its own', seen.length === 0 && (others.data || []).every(x => x.id === uid), seen.join(' ') || 'nothing')
        const up = await mine.from('profiles').update({ role: 'lender' }).eq('id', uid).select()
        const after = await one(db.from('profiles').select('role').eq('id', uid).single())
        ok('and cannot make itself a lender afterwards', after.role === 'borrower', `${after.role}; ${up.error ? up.error.message.slice(0, 80) : (up.data || []).length + ' rows changed'}`)
      }
      const signup = await (await fetch(APP + '/signup', { headers: { Connection: 'close' } })).text()
      const login = await (await fetch(APP + '/login', { headers: { Connection: 'close' } })).text()
      ok('the site offers no form to make an account: the page says accounts are by invitation', /Accounts are by invitation/.test(signup) && !/Create Account|type="password"/.test(signup) && !/Sign up</.test(login) && /by invitation/.test(login))
    }

    // ── 15. Scheduled jobs leave a record; the ledger wallet running low ──────
    if (want('15')) {
      console.log('\n15. A scheduled job that stops is noticed, and so is BuildChain\'s ledger wallet running low')
      const toOwner = from => mail.slice(from).filter(m => /admin@rig\.test/.test(m.to))
      const started = Date.now() - 5000
      await cron()
      await (await fetch(APP + '/api/cron/billing', { headers: { Authorization: `Bearer ${CRON_SECRET}`, Connection: 'close' } })).json()
      let runs = await one(db.from('job_runs').select('*'))
      const run = j => runs.find(x => x.job === j) || {}
      ok('each scheduled job writes down that it ran', new Date(run('daily').ran_at || 0).getTime() > started && new Date(run('billing').ran_at || 0).getTime() > started, runs.map(x => `${x.job} ${x.ran_at}`).join(' | '))

      let m0 = mail.length
      const asScheduler = path => fetch(APP + path, { headers: { 'User-Agent': 'vercel-cron/1.0', Connection: 'close' } }).then(x => x.json())
      const stranger = await (await fetch(APP + '/api/cron/daily', { headers: { Connection: 'close' } })).json()
      await sleep(1500)
      const noStranger = toOwner(m0).length
      const r1 = await asScheduler('/api/cron/daily')
      await asScheduler('/api/cron/daily')
      for (let i = 0; i < 8 && !toOwner(m0).length; i++) await sleep(1000)
      await sleep(1500)
      const told1 = toOwner(m0).filter(x => /daily check is not running/.test(x.subject))
      ok('the scheduler calling without the right secret runs nothing, and the owner is told once, not each time',
        stranger.reconcile === 'skipped' && noStranger === 0 && r1.reconcile === 'skipped' && told1.length === 1, `${told1.length} emails; ${toOwner(m0).map(x => x.subject).join(' | ')}`)

      await one(db.from('job_runs').update({ ran_at: new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString() }).eq('job', 'daily').select())
      const front = async () => (await fetch(APP + '/admin', { headers: { Cookie: adminCookie, Connection: 'close' } })).text()
      const stale = await front()
      await cron()
      const fresh = await front()
      ok('the admin\'s front page says when a scheduled check has stopped, and stops saying it once the check runs',
        /Scheduled checks are not running/.test(stale) && /daily check last ran/.test(stale) && !/Scheduled checks are not running/.test(fresh), `${/not running/.test(stale)} then ${/not running/.test(fresh)}`)

      if (regularKey) {
        const hist = await client.request({ command: 'account_tx', account: bc.address, limit: 60 })
        const own = hist.result.transactions.map(x => x.tx_json || x.tx || {}).filter(x => x.Account === bc.address && x.TransactionType !== 'SetRegularKey')
        const byApp = own.filter(x => x.SigningPubKey === regularKey.publicKey)
        ok('with a replaceable key, the app signed BuildChain\'s transactions with that key and never held the wallet\'s own', byApp.length > 0, `${byApp.length} of the last ${own.length} by the replaceable key`)
      }

      // Run the wallet down to almost nothing it can spend. (Last: the app cannot do much after this.)
      const before = await cron()
      const info = (await client.request({ command: 'account_info', account: bc.address, ledger_index: 'validated' })).result.account_data
      const led = (await client.request({ command: 'server_info' })).result.info.validated_ledger
      const spare = Number(info.Balance) / 1e6 - (Number(led.reserve_base_xrp) + Number(led.reserve_inc_xrp) * Number(info.OwnerCount || 0))
      if (spare > 0.35) await ledgerSend(bc, { TransactionType: 'Payment', Account: bc.address, Destination: bank.address, Amount: xrpToDrops((spare - 0.3).toFixed(6)) })
      m0 = mail.length
      await sleep(5000)
      const low = await cron()
      const said = (low.reconcile.problems || []).filter(x => /ledger wallet is running low/.test(x))
      for (let i = 0; i < 8 && !toOwner(m0).length; i++) await sleep(1000)
      ok('the daily check says when BuildChain\'s ledger wallet is running low, and emails the owner',
        !(before.reconcile.problems || []).some(x => /running low/.test(x)) && said.length === 1 && said[0].includes(bc.address) && toOwner(m0).some(x => /needs attention/.test(x.subject) && /running low/.test(x.html)),
        `${spare.toFixed(2)} XRP spare before; ${said[0] || JSON.stringify(low.reconcile.problems)}`)
    }
  } finally {
    await stop()
  }

  {

    // The app must never keep a copy of a database, ledger, email or webhook answer.

    const kept = fs.existsSync(path.join(root, '.next', 'cache', 'fetch-cache')) ? fs.readdirSync(path.join(root, '.next', 'cache', 'fetch-cache')).length : 0

    ok('no route kept a copy of any answer to reuse later (stale records)', kept === 0, kept + ' copies kept')

  }

  console.log(failures.length
    ? `\n${failures.length} of ${passed + failures.length} checks FAILED:\n - ${failures.join('\n - ')}`
    : `\nAll ${passed} end-to-end checks passed.`)
  if (failures.length) process.exitCode = 1
}

main().catch(e => { console.error('\nThe rig stopped: ' + (e && e.stack || e) + (e && e.cause ? '\n  cause: ' + (e.cause.code || '') + ' ' + (e.cause.message || e.cause) : '')); process.exitCode = 1; setTimeout(() => process.exit(1), 1500) })
