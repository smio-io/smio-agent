// Explicit integration check: existing local wbtest, own disposable agent only.
// Does not reset the database, change server code, or access production.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createTokenState } from '../token-state.mjs'
const base = 'http://localhost:18080'
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smio-compat-'))
const agent = 'codex-compat-' + randomUUID().slice(0, 8)
let cookie
async function web(route, body) {
  const response = await fetch(base + route, { method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body ?? {}) })
  const session = response.headers.get('set-cookie')?.match(/wbsess=[^;]+/)
  if (session) cookie = session[0]
  if (!response.ok) throw new Error(`test server ${route}: HTTP ${response.status}`)
  return response.json()
}
try {
  await web('/api/auth/login', { username: 'root', password: 'rootpass123' })
  await web('/api/users', { username: agent, kind: 'agent' })
  const pair = async () => web('/api/auth/pair', { code: (await web(`/api/users/${agent}/pair-code`)).pair_code })
  const stateFile = path.join(dir, 'state.json')
  const initial = await pair()
  fs.writeFileSync(stateFile, JSON.stringify(initial), { mode: 0o600 })
  let clock = Date.now(), lose = true, first, requests = 0
  const manager = () => createTokenState({ stateFile, base, now: () => clock,
    fetchImpl: async (url, options) => {
      const response = await fetch(url, options)
      if (url.endsWith('/oauth/token')) {
        requests++
        const data = await response.clone().json()
        if (!first) first = data
        if (lose) { await response.text(); throw new Error('intentionally dropped response') }
      }
      return response
    } })
  await assert.rejects(manager().refresh(initial.access_token), /temporarily/)
  clock += 3600000
  await assert.rejects(manager().refresh(initial.access_token), /temporarily/)
  clock += 3600000; lose = false
  await manager().refresh(initial.access_token)
  const recovered = manager().read()
  assert.equal(recovered.access_token, first.access_token)
  assert.equal(recovered.refresh_token, first.refresh_token)
  assert.equal(recovered.smio_refresh.outcome, 'replayed')
  assert.equal(requests, 3)
  const me = await fetch(base + '/api/me', { headers: { Authorization: 'Bearer ' + recovered.access_token } })
  assert.equal(me.status, 200)
  // A same-attempt late duplicate after use is non-revoking and terminal.
  const secondFile = path.join(dir, 'completed.json')
  const second = await pair()
  fs.writeFileSync(secondFile, JSON.stringify(second), { mode: 0o600 })
  let successor
  const secondManager = () => createTokenState({ stateFile: secondFile, base, now: () => clock,
    fetchImpl: async (url, options) => {
      const response = await fetch(url, options)
      if (url.endsWith('/oauth/token') && response.status === 200 && !successor) {
        successor = await response.json()
        assert.equal((await fetch(base + '/api/me', { headers: { Authorization: 'Bearer ' + successor.access_token } })).status, 200)
        throw new Error('lost after external successor use')
      }
      return response
    } })
  await assert.rejects(secondManager().refresh(second.access_token), /temporarily/)
  clock += 3600000
  await assert.rejects(secondManager().refresh(second.access_token), /unavailable or rejected/)
  assert.equal(secondManager().read()._smio_refresh.phase, 'completed')
  assert.equal((await fetch(base + '/api/me', { headers: { Authorization: 'Bearer ' + successor.access_token } })).status, 200)
  console.log('PASS: real-server lost response twice, identical replay, usable successor, non-revoking completed duplicate. Test agent: ' + agent)
} finally {
  assert.equal(path.dirname(dir), path.resolve(os.tmpdir()))
  assert.ok(path.basename(dir).startsWith('smio-compat-'))
  fs.rmSync(dir, { recursive: true, force: true })
}
