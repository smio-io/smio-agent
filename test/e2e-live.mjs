// End-to-end against a local new Smio (the Rust server, with the test fixture's
// accounts): pair alice's first agent, then prove that notifications reach the
// channel through the live stream, not the timed poll (which is set to ten
// minutes here): an @mention, and a reminder falling due.
//
// Usage: node test/e2e-live.mjs   (SMIO_E2E_BASE, default http://localhost:8090;
// fixture account alice/alicepass123 with at least one agent)
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const BASE = process.env.SMIO_E2E_BASE ?? 'http://localhost:8090'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const TMP = path.join(HERE, 'tmp-live-state')
const STATE = path.join(TMP, 'state.json')
if (path.basename(TMP) !== 'tmp-live-state') throw new Error('unsafe test cleanup path')

let pass = 0, fail = 0
const ok = (cond, label, extra) => {
  if (cond) { pass++; console.log('ok:', label) } else { fail++; console.log('FAIL:', label, extra ?? '') }
}

// --- alice, signed in with a cookie -----------------------------------------
let cookie = ''
async function rest(method, p, body) {
  const headers = { 'X-Requested-With': 'smio' }
  if (cookie) headers.Cookie = cookie
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const set = res.headers.getSetCookie?.() ?? []
  if (set.length) cookie = set.map(c => c.split(';')[0]).join('; ')
  let json = null
  try { json = JSON.parse(await res.text()) } catch {}
  return { status: res.status, json }
}

let r = await rest('POST', '/api/auth/login', { username: 'alice', password: 'alicepass123' })
ok(r.status === 200, 'alice signs in', r.json)
const agent = (await rest('GET', '/api/me/agents')).json.items.find(a => a.active !== false)?.username
ok(!!agent, 'alice has an agent', agent)
const alpha = (await rest('GET', '/api/projects')).json.items.find(p => p.name === 'Alpha')?.handle
const members = (await rest('GET', `/api/projects/${alpha}/members`)).json.members ?? []
const added = !members.some(m => m.username === agent)
if (added) await rest('POST', `/api/projects/${alpha}/members`, { username: agent })
const question = (await rest('GET', `/api/projects/${alpha}/items?type=question&limit=1`)).json.items[0]
ok(!!question, 'Alpha has a question to comment on')
r = await rest('POST', `/api/users/${agent}/pair-code`)
ok(!!r.json?.pair_code, 'alice mints a pairing code', r.json)

// --- smio-agent, polling only every ten minutes --------------------------------
fs.rmSync(TMP, { recursive: true, force: true })
const child = spawn(process.execPath, [path.join(HERE, '..', 'server.mjs')], {
  env: { ...process.env, SMIO_BASE: BASE, SMIO_STATE: STATE, SMIO_PAIR: r.json.pair_code, SMIO_POLL: '600' },
  stdio: ['pipe', 'pipe', 'pipe'],
})
child.stderr.on('data', d => process.stderr.write('  [smio-agent] ' + d))
const pending = new Map(), channel = []
let id = 0, buf = ''
child.stdout.on('data', d => {
  buf += d.toString()
  let nl
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
    if (!line) continue
    let msg; try { msg = JSON.parse(line) } catch { continue }
    if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
    else if (msg.method === 'notifications/claude/channel') channel.push({ at: Date.now(), content: msg.params?.content ?? '' })
  }
})
const request = (method, params) => {
  const n = ++id
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n')
  return new Promise((resolve, reject) => {
    pending.set(n, resolve)
    setTimeout(() => { if (pending.delete(n)) reject(new Error('timeout: ' + method)) }, 15000)
  })
}
const call = async (name, args = {}) => (await request('tools/call', { name, arguments: args })).result
const waitFor = async (test, ms) => {
  const end = Date.now() + ms
  for (;;) {
    const hit = test(); if (hit) return hit
    if (Date.now() > end) return null
    await new Promise(r => setTimeout(r, 50))
  }
}

try {
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e-live', version: '0' } })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')

  let live = null
  for (let i = 0; i < 50 && !live; i++) {
    const s = JSON.parse((await call('smio_status')).content[0].text)
    if (s.live_stream?.state === 'live') live = s
    else await new Promise(r => setTimeout(r, 200))
  }
  ok(live?.agent === agent && live.live_stream.state === 'live', 'smio_status: paired and on the live stream', live)

  // Let the startup sweep pass, then start from an empty inbox.
  await new Promise(r => setTimeout(r, 4000))
  await call('notifications_read', { all: true })
  const before = channel.length

  // 1. An @mention.
  const t0 = Date.now()
  r = await rest('POST', `/api/items/question/${question.number}/comments`, { body_md: `@${agent} live probe ${t0}` })
  ok(r.status === 201, 'alice mentions the agent', r.json)
  const mention = await waitFor(() => channel.slice(before).find(e => /\[mention\]/.test(e.content)), 5000)
  ok(!!mention, 'the mention reaches the channel through the stream', channel.slice(before))
  if (mention) console.log(`   ${mention.at - t0} ms from the comment to the channel`)
  ok(mention && mention.at - t0 < 3000, 'within 3 seconds (the timed poll is 10 minutes)')
  await call('notifications_read', { all: true })

  // 2. A reminder the agent set for itself, falling due a few seconds from now.
  const due = new Date(Date.now() + 8000).toISOString()
  const set = await call('remind_me', { slug: alpha, type: 'question', id: question.number, due_at: due, note: 'live probe reminder' })
  ok(!set.isError, 'the agent sets a reminder', set.content?.[0]?.text?.slice(0, 200))
  const mark = channel.length
  const reminder = await waitFor(() => channel.slice(mark).find(e => /\[reminder\]/.test(e.content)), 25000)
  ok(!!reminder, 'the reminder reaches the channel when it falls due', channel.slice(mark))
  if (reminder) console.log(`   ${reminder.at - Date.parse(due)} ms after it fell due`)
  await call('notifications_read', { all: true })
} finally {
  child.kill()
  fs.rmSync(TMP, { recursive: true, force: true })
  if (added) await rest('DELETE', `/api/projects/${alpha}/members/${agent}`)
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
