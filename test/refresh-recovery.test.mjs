import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createTokenState } from '../token-state.mjs'

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smio-recovery-test-'))
  const stateFile = path.join(dir, 'state.json')
  fs.writeFileSync(stateFile, JSON.stringify({ access_token: 'old', refresh_token: 'R' }))
  t.after(() => {
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir()))
    assert.ok(path.basename(dir).startsWith('smio-recovery-test-'))
    fs.rmSync(dir, { recursive: true, force: true })
  })
  let time = 1_000_000, capable = true, mode = 'lost', posts = 0
  const attempts = []
  const manager = () => createTokenState({ stateFile, base: 'https://test.invalid', now: () => time,
    fetchImpl: async (url, options) => {
      if (url.endsWith('oauth-authorization-server')) {
        if (capable === 'offline') throw new Error('metadata unavailable')
        return Response.json(capable ? { smio_refresh_recovery: ['attempt-v1'], smio_refresh_replay_window_s: 604800 } : {})
      }
      posts++
      const attempt = options.body.get('smio_attempt')
      attempts.push(attempt)
      const persisted = JSON.parse(fs.readFileSync(stateFile))._smio_refresh
      assert.equal(persisted.attempt, attempt)
      if (mode !== 'refused') assert.equal(persisted.tries, posts)
      if (mode === 'refused') throw new TypeError('offline', { cause: { code: 'ECONNREFUSED' } })
      if (mode === 'lost') throw new Error('response lost')
      if (typeof mode === 'number') return new Response(null, { status: mode })
      if (mode === 'malformed') return Response.json({ access_token: 'A1', refresh_token: 'R1' })
      return Response.json({ access_token: 'A1', refresh_token: 'R1', expires_in: 0,
        smio_refresh: { v: 1, outcome: 'replayed', replay_until: new Date(time + 60000).toISOString() } })
    } })
  return { manager, stateFile, attempts, posts: () => posts, advance: (ms = 3600000) => { time += ms },
    mode: value => { mode = value }, capable: value => { capable = value } }
}

test('lost responses recover with one persisted attempt across restarts and bounded backoff', async t => {
  const f = fixture(t)
  await assert.rejects(f.manager().refresh('old'), /temporarily/)
  const first = f.manager().read()._smio_refresh
  assert.match(first.attempt, /^[A-Za-z0-9_-]{21}[AQgw]$/)
  await assert.rejects(f.manager().refresh('old'), /temporarily/)
  assert.equal(f.posts(), 1)
  f.advance()
  await assert.rejects(f.manager().refresh('old'), /temporarily/)
  f.advance(); f.mode('success')
  await f.manager().refresh('old')
  assert.equal(new Set(f.attempts).size, 1)
  assert.equal(f.manager().read().access_token, 'A1')
  assert.equal(f.manager().read().expires_in, 0)
  assert.equal(f.manager().read()._smio_refresh, undefined)
  await f.manager().refresh('old') // Late 401 for replaced access token.
  assert.equal(f.posts(), 3)
})

test('capability disappearance preserves attempt and never sends a recovery to legacy server', async t => {
  const f = fixture(t)
  await assert.rejects(f.manager().refresh('old'))
  const marker = f.manager().read()._smio_refresh
  f.advance(); f.capable(false)
  await assert.rejects(f.manager().refresh('old'), /temporarily/)
  assert.equal(f.posts(), 1)
  assert.deepEqual(f.manager().read()._smio_refresh, marker)
})

for (const status of [400, 401, 409]) test(`empty ${status} is terminal before body parsing`, async t => {
  const f = fixture(t); f.mode(status)
  await assert.rejects(f.manager().refresh('old'), /unavailable or rejected/)
  assert.equal(f.manager().read()._smio_refresh.phase, status === 409 ? 'completed' : 'rejected')
  f.advance(); f.mode('success')
  await assert.rejects(f.manager().refresh('old'), /unavailable or rejected/)
  assert.equal(f.posts(), 1)
})

for (const mode of [429, 503, 'malformed']) test(`${mode} remains recoverable with same attempt`, async t => {
  const f = fixture(t); f.mode(mode)
  await assert.rejects(f.manager().refresh('old'), /temporarily/)
  assert.equal(f.manager().read()._smio_refresh.phase, 'uncertain')
  f.advance(); f.mode('success')
  await f.manager().refresh('old')
  assert.equal(new Set(f.attempts).size, 1)
})

test('deadline persists and stops without redeeming again', async t => {
  const f = fixture(t)
  await assert.rejects(f.manager().refresh('old'))
  f.advance(604800001)
  await assert.rejects(f.manager().refresh('old'), /unavailable or rejected/)
  assert.equal(f.posts(), 1)
})

test('persisted attempt budget stops after 32 sends across fresh managers', async t => {
  const f = fixture(t)
  for (let i = 0; i < 32; i++) {
    await assert.rejects(f.manager().refresh('old'), /temporarily/)
    f.advance()
  }
  assert.equal(f.posts(), 32)
  await assert.rejects(f.manager().refresh('old'), /unavailable or rejected/)
  assert.equal(f.posts(), 32)
})

test('inflight attempt left by interruption is reused, never assigned a new key', async t => {
  const f = fixture(t)
  await assert.rejects(f.manager().refresh('old'))
  const state = f.manager().read()
  state._smio_refresh.phase = 'inflight'
  fs.writeFileSync(f.stateFile, JSON.stringify(state))
  f.advance(); f.mode('success')
  await f.manager().refresh('old')
  assert.equal(new Set(f.attempts).size, 1)
})

test('failure to persist successor keeps the attempt recoverable', async t => {
  const f = fixture(t); f.mode('success')
  const originalRename = fs.renameSync
  let writes = 0
  fs.renameSync = (...args) => {
    if (args[1] === f.stateFile && ++writes === 2) throw Object.assign(new Error('test write failure'), { code: 'EIO' })
    return originalRename(...args)
  }
  try { await assert.rejects(f.manager().refresh('old'), /temporarily/) }
  finally { fs.renameSync = originalRename }
  assert.equal(f.manager().read()._smio_refresh.phase, 'uncertain')
  f.advance()
  await f.manager().refresh('old')
  assert.equal(new Set(f.attempts).size, 1)
  assert.equal(f.manager().read().access_token, 'A1')
})

test('previously confirmed recovery never silently degrades on discovery outage', async t => {
  const f = fixture(t)
  fs.writeFileSync(f.stateFile, JSON.stringify({ access_token: 'old', refresh_token: 'R', smio_refresh: { v: 1 } }))
  f.capable('offline')
  await assert.rejects(f.manager().refresh('old'), /temporarily/)
  assert.equal(f.posts(), 0)
  assert.equal(f.manager().read()._smio_refresh, undefined)
})

test('proven pre-connect failures retain backoff but do not spend ambiguous retry budget', async t => {
  const f = fixture(t); f.mode('refused')
  for (let i = 0; i < 34; i++) {
    await assert.rejects(f.manager().refresh('old'), /temporarily/)
    assert.equal(f.manager().read()._smio_refresh.tries, 0)
    await assert.rejects(f.manager().refresh('old'), /temporarily/)
    assert.equal(f.posts(), i + 1)
    f.advance()
  }
  assert.equal(new Set(f.attempts).size, 1)
})
