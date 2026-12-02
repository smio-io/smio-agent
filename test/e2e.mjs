// End-to-end against the wbtest container (:18080, seeded by the access
// matrix): pair as abot, proxy tools through the local server, trigger a real
// notification, watch it arrive as a channel event, mark it read.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const BASE = 'http://localhost:18080'
const HERE = path.dirname(fileURLToPath(import.meta.url))
// Deliberately nested + nonexistent: pairing must create the state directory
// (regression — a missing dir once ate a freshly redeemed pairing code).
const TMP = path.join(HERE, 'tmp-state')
const STATE = path.join(TMP, 'nested', 'state-test.json')
if (path.dirname(path.resolve(TMP)) !== path.resolve(HERE) || path.basename(TMP) !== 'tmp-state') {
  throw new Error('unsafe test cleanup path')
}

let pass = 0, fail = 0
const ok = (cond, label, extra) => {
  if (cond) { pass++; console.log('ok:', label) }
  else { fail++; console.log('FAIL:', label, extra ?? '') }
}

// --- tiny REST client (session-cookie humans) -------------------------------
function actor() { return { cookie: null } }
async function rest(a, method, p, body) {
  const headers = {}
  if (a?.cookie) headers['Cookie'] = a.cookie
  if (method !== 'GET') headers['X-Requested-With'] = 'fetch'
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  for (const c of res.headers.getSetCookie?.() ?? []) if (c.startsWith('wbsess=')) a.cookie = c.split(';')[0]
  let json = null
  try { json = JSON.parse(await res.text()) } catch {}
  return { status: res.status, json }
}

// --- mint a pairing code for abot ------------------------------------------
const alice = actor(), bob = actor()
let r = await rest(alice, 'POST', '/api/auth/login', { username: 'alice', password: 'alicepass123' })
ok(r.status === 200, 'alice logs in', r.json)
r = await rest(bob, 'POST', '/api/auth/login', { username: 'bob', password: 'bobpass123' })
ok(r.status === 200, 'bob logs in', r.json)
r = await rest(alice, 'POST', '/api/users/abot/pair-code')
ok(r.status === 201 && r.json?.pair_code, 'sponsor mints a pairing code', r.json)
const pairCode = r.json.pair_code

// --- spawn the server, speak MCP over stdio --------------------------------
fs.rmSync(TMP, { recursive: true, force: true })
const child = spawn(process.execPath, [path.join(HERE, '..', 'server.mjs')], {
  env: { ...process.env, SMIO_BASE: BASE, SMIO_STATE: STATE, SMIO_PAIR: pairCode, SMIO_POLL: '2' },
  stdio: ['pipe', 'pipe', 'pipe'],
})
child.stderr.on('data', (d) => process.stderr.write('  [server] ' + d))

const pending = new Map()
const notifications = []
let msgId = 0
let buf = ''
child.stdout.on('data', (d) => {
  buf += d.toString()
  let nl
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
    else if (msg.method) notifications.push(msg)
  }
})
function request(method, params) {
  const id = ++msgId
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  return new Promise((resolve, reject) => {
    pending.set(id, resolve)
    setTimeout(() => { if (pending.delete(id)) reject(new Error('timeout: ' + method)) }, 15000)
  })
}
const notify = (method, params) =>
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
const waitFor = async (test, ms) => {
  const end = Date.now() + ms
  for (;;) {
    const hit = test()
    if (hit) return hit
    if (Date.now() > end) return null
    await new Promise((r) => setTimeout(r, 200))
  }
}

// --- MCP lifecycle ----------------------------------------------------------
r = await request('initialize', {
  protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' },
})
ok(!!r.result?.capabilities, 'initialize succeeds', r)
ok(r.result?.capabilities?.experimental?.['claude/channel'] != null,
  'server declares the claude/channel capability', r.result?.capabilities)
notify('notifications/initialized')

r = await request('tools/list', {})
const names = (r.result?.tools ?? []).map((t) => t.name)
ok(names.includes('agenda') && names.includes('add_log'), 'remote tools proxied', names)
ok(names.includes('notifications') && names.includes('notifications_read'), 'local inbox tools present', names)

ok(fs.existsSync(STATE), 'pairing wrote the token state file')

r = await request('tools/call', { name: 'agenda', arguments: {} })
ok(!r.result?.isError && (r.result?.content?.[0]?.text ?? '').includes('open_questions'),
  'proxied agenda call works', r.result?.content?.[0]?.text?.slice(0, 120))

r = await request('tools/call', { name: 'smio_status', arguments: {} })
const status = JSON.parse(r.result?.content?.[0]?.text ?? '{}')
ok(status.paired === true && status.agent === 'abot' && status.startup_error === null,
  'smio_status reports identity and clean startup', status)

// --- trigger a notification, expect a channel event -------------------------
// clear any backlog first so the event we assert on is unambiguous
await request('tools/call', { name: 'notifications_read', arguments: { all: true } })
const marker = 'CHANNEL probe ' + Math.floor(Math.random() * 1e6)
const projects = (await rest(bob, 'GET', '/api/projects')).json
const beta = projects.find((p) => p.name === 'Beta')
r = await rest(bob, 'POST', `/api/projects/${beta.slug}/tasks`, { title: marker, assignee: 'abot' })
ok(r.status === 201, 'bob assigns abot a task', r.json)
const taskId = r.json?.id

const evt = await waitFor(
  () => notifications.find((n) => n.method === 'notifications/claude/channel'
    && (n.params?.content ?? '').includes(marker)),
  10000)
ok(!!evt, 'channel event arrives with the fresh notification', notifications.length)
ok(evt && /#\d+ \[assigned\]/.test(evt.params.content), 'event lines carry id + kind', evt?.params?.content)
ok(evt && Number(evt.params.meta?.fresh) >= 1, 'event meta counts fresh items', evt?.params?.meta)

// --- mark read through the local tool ---------------------------------------
r = await request('tools/call', { name: 'notifications_read', arguments: { all: true } })
ok(!r.result?.isError, 'notifications_read runs', r.result)
r = await request('tools/call', { name: 'notifications', arguments: {} })
const inbox = JSON.parse(r.result?.content?.[0]?.text ?? '{}')
ok(inbox.unread === 0, 'inbox is empty after mark-read', inbox)

// --- backlog beyond every former page cap; production cursor contract ------
const backlogTasks = []
const backlogMarker = 'BACKLOG ' + marker
try {
  for (let i = 0; i < 125; i++) {
    const created = await rest(bob, 'POST', `/api/projects/${beta.slug}/tasks`,
      { title: `${backlogMarker} ${i}`, assignee: 'abot' })
    if (created.status !== 201) throw new Error('backlog fixture failed')
    backlogTasks.push(created.json.id)
  }
  const found = new Set()
  let cursor
  do {
    const pageResult = await request('tools/call', { name: 'notifications', arguments: { limit: 50, ...(cursor ? { before_id: cursor } : {}) } })
    if (pageResult.result?.isError) throw new Error('backlog read failed: ' + pageResult.result.content?.[0]?.text)
    const page = JSON.parse(pageResult.result.content[0].text)
    for (const n of page.items) if (n.message.includes(backlogMarker)) found.add(n.id)
    if (page.next_before_id !== null && !(page.next_before_id < (cursor ?? Infinity))) throw new Error('cursor failed to advance')
    cursor = page.next_before_id
  } while (cursor !== null)
  ok(found.size === 125, 'manual cursor reaches all 125 unread notifications', found.size)
  const nudged = () => {
    const ids = new Set()
    for (const n of notifications) {
      for (const line of (n.params?.content ?? '').split('\n')) {
        if (line.includes(backlogMarker)) ids.add(/^#(\d+)/.exec(line)?.[1])
      }
    }
    return ids.size >= 125
  }
  ok(!!await waitFor(nudged, 20000), 'bounded channel sweeps eventually nudge the entire backlog')
  await request('tools/call', { name: 'notifications_read', arguments: { ids: [...found] } })
} finally {
  for (const id of backlogTasks) await rest(bob, 'DELETE', `/api/projects/${beta.slug}/tasks/${id}`)
}

// --- files: list + download through the local tools --------------------------
const payload = Buffer.from('smio-agent file e2e ' + marker)
{
  const form = new FormData()
  form.append('file', new Blob([payload]), 'probe.txt')
  form.append('is_public', '0')
  const res = await fetch(`${BASE}/api/projects/${beta.slug}/files`, {
    method: 'POST', headers: { Cookie: bob.cookie, 'X-Requested-With': 'fetch' }, body: form,
  })
  ok(res.status === 201, 'bob uploads a probe file', res.status)
}
r = await request('tools/call', { name: 'list_files', arguments: { slug: beta.slug } })
const flist = JSON.parse(r.result?.content?.[0]?.text ?? '[]')
const probe = flist.find((f) => f.original_name === 'probe.txt')
ok(!!probe, 'list_files shows the upload', flist.map?.((f) => f.original_name))
const destDir = path.join(TMP, 'dl')
r = await request('tools/call', { name: 'download_file', arguments: { file: probe.url, dest: destDir } })
const dl = JSON.parse(r.result?.content?.[0]?.text ?? '{}')
ok(!r.result?.isError && dl.bytes === payload.length, 'download_file fetches with the agent token', dl)
ok(fs.existsSync(dl.saved_to) && fs.readFileSync(dl.saved_to).equals(payload),
  'saved file matches the upload byte for byte', dl.saved_to)
await rest(bob, 'DELETE', `/api/projects/${beta.slug}/files/${probe.id}`)

// --- upload through the tool, then roundtrip it back -------------------------
const upSrc = path.join(TMP, 'tool-upload.txt')
const upPayload = Buffer.from('uploaded via the tool ' + marker)
fs.writeFileSync(upSrc, upPayload)
r = await request('tools/call', { name: 'upload_file', arguments: { slug: beta.slug, path: upSrc } })
const up = JSON.parse(r.result?.content?.[0]?.text ?? '{}')
ok(!r.result?.isError && up.url && /tool-upload\.txt/.test(up.markdown ?? ''),
  'upload_file publishes and returns url + markdown snippet', up)
r = await request('tools/call', { name: 'download_file', arguments: { file: up.url, dest: path.join(TMP, 'dl2') } })
const dl2 = JSON.parse(r.result?.content?.[0]?.text ?? '{}')
ok(fs.existsSync(dl2.saved_to ?? '') && fs.readFileSync(dl2.saved_to).equals(upPayload),
  'tool-uploaded file roundtrips byte for byte', dl2)
await rest(bob, 'DELETE', `/api/projects/${beta.slug}/files/${up.id}`)

// --- expired access token: server must refresh the chain and retry ----------
const st = JSON.parse(fs.readFileSync(STATE, 'utf8'))
fs.writeFileSync(STATE, JSON.stringify({ ...st, access_token: 'wb_broken_token' }))
r = await request('tools/call', { name: 'notifications', arguments: {} })
ok(!r.result?.isError, 'call survives a dead access token (401 → refresh → retry)', r.result)
const st2 = JSON.parse(fs.readFileSync(STATE, 'utf8'))
ok(st2.access_token !== 'wb_broken_token' && st2.refresh_token !== st.refresh_token,
  'refresh rotated both tokens in the state file')

// --- cleanup ----------------------------------------------------------------
if (taskId) await rest(bob, 'DELETE', `/api/projects/${beta.slug}/tasks/${taskId}`)
child.kill()

// --- unpaired server still lists local tools + explains itself --------------
fs.rmSync(TMP, { recursive: true, force: true })
const bare = spawn(process.execPath, [path.join(HERE, '..', 'server.mjs')], {
  env: { ...process.env, SMIO_BASE: BASE, SMIO_STATE: STATE, SMIO_PAIR: '', SMIO_POLL: '60' },
  stdio: ['pipe', 'pipe', 'ignore'],
})
{
  const pend = new Map()
  let b = '', id = 0
  bare.stdout.on('data', (d) => {
    b += d.toString()
    let nl
    while ((nl = b.indexOf('\n')) >= 0) {
      const line = b.slice(0, nl).trim(); b = b.slice(nl + 1)
      try { const m = JSON.parse(line); if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id) } } catch {}
    }
  })
  const ask = (method, params) => {
    const i = ++id
    bare.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n')
    return new Promise((res, rej) => { pend.set(i, res); setTimeout(() => rej(new Error('timeout ' + method)), 10000) })
  }
  await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } })
  bare.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  let rr = await ask('tools/list', {})
  const bareNames = (rr.result?.tools ?? []).map((t) => t.name)
  ok(bareNames.includes('smio_status'), 'unpaired server still lists local tools', bareNames)
  rr = await ask('tools/call', { name: 'smio_status', arguments: {} })
  const bareStatus = JSON.parse(rr.result?.content?.[0]?.text ?? '{}')
  ok(bareStatus.paired === false && /SMIO_PAIR/.test(bareStatus.startup_error ?? ''),
    'smio_status explains the missing pairing', bareStatus)
}
bare.kill()
fs.rmSync(TMP, { recursive: true, force: true })
console.log(fail === 0 ? `\nall ${pass} smio-agent checks passed` : `\n${fail} FAILED`)
process.exit(fail === 0 ? 0 : 1)
