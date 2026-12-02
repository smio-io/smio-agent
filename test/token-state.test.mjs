import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { createTokenState } from '../token-state.mjs'

async function fixture(t, { responseDelay = 60, consumeDelay = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smio-token-test-'))
  const stateFile = path.join(dir, 'state.json')
  fs.writeFileSync(stateFile, JSON.stringify({ access_token: 'expired', refresh_token: 'refresh-0' }))
  let current = 0, revoked = false, redemptions = 0
  const server = http.createServer(async (req, res) => {
    if (req.url === '/oauth/token') {
      let body = ''; for await (const chunk of req) body += chunk
      redemptions++
      await delay(consumeDelay)
      const valid = new URLSearchParams(body).get('refresh_token') === `refresh-${current}` && !revoked
      if (!valid) revoked = true
      else current++
      const pair = { access_token: `access-${current}`, refresh_token: `refresh-${current}` }
      await delay(responseDelay)
      res.writeHead(valid ? 200 : 401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(valid ? pair : { error: 'revoked' }))
    } else {
      const valid = !revoked && req.headers.authorization === `Bearer access-${current}` && current > 0
      res.writeHead(valid ? 200 : 401); res.end()
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    const target = path.resolve(dir)
    assert.equal(path.dirname(target), path.resolve(os.tmpdir()))
    assert.ok(path.basename(target).startsWith('smio-token-test-'))
    fs.rmSync(target, { recursive: true, force: true })
  })
  const manager = (options = {}) => createTokenState({ stateFile, base, retryMs: 5, ...options })
  return { dir, stateFile, base, manager, count: () => redemptions,
    async usable() { return (await fetch(base + '/me', { headers: { Authorization: 'Bearer ' + manager().read().access_token } })).status === 200 } }
}

async function worker(t, f, mode) {
  const child = fork(new URL('./fixtures/token-worker.mjs', import.meta.url), [f.stateFile, f.base, mode ?? 'refresh'], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  const messages = []
  child.on('message', m => messages.push(m))
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit') }
  })
  const wait = async (event) => {
    for (let i = 0; i < 500; i++) {
      const m = messages.find(m => m.event === event || m.event === 'error')
      if (m) return m
      await delay(10)
    }
    throw new Error(`worker timeout: ${event}`)
  }
  await wait('ready')
  return { child, wait, start() { child.send('start') } }
}

test('many simultaneous 401 handlers share one redemption and preserve the chain', async t => {
  const f = await fixture(t)
  const m = f.manager()
  await Promise.all(Array.from({ length: 12 }, () => m.refresh('expired')))
  assert.equal(f.count(), 1)
  assert.equal(await f.usable(), true)
  await m.refresh('expired') // late 401 for a token a sibling already replaced
  assert.equal(f.count(), 1)
})

test('two real processes share one rotation', async t => {
  const f = await fixture(t, { responseDelay: 200 })
  const a = await worker(t, f), b = await worker(t, f)
  a.start(); b.start()
  assert.equal((await a.wait('done')).event, 'done')
  assert.equal((await b.wait('done')).event, 'done')
  assert.equal(f.count(), 1)
  assert.equal(await f.usable(), true)
})

test('a paused live owner is never stolen, and async waiting lets it resume', async t => {
  const f = await fixture(t)
  const a = await worker(t, f, 'pause-before-send'); a.start()
  await a.wait('paused')
  fs.utimesSync(f.stateFile + '.lock', new Date(0), new Date(0))
  await assert.rejects(f.manager({ lockTimeoutMs: 80 }).refresh('expired'), /owner PID.*alive/)
  assert.equal(f.count(), 0)
  a.child.send('resume')
  assert.equal((await a.wait('done')).event, 'done')
  assert.equal(await f.usable(), true)
})

test('proven-dead owner before sending permits bounded recovery', async t => {
  const f = await fixture(t)
  const a = await worker(t, f, 'pause-before-send'); a.start(); await a.wait('paused')
  a.child.kill(); await once(a.child, 'exit')
  await f.manager().refresh('expired')
  assert.equal(f.count(), 1)
  assert.equal(await f.usable(), true)
})

test('a failed connection preserves recovery history and a crashed recovery is not repeated', async t => {
  const f = await fixture(t)
  const a = await worker(t, f, 'pause-before-send'); a.start(); await a.wait('paused')
  a.child.kill(); await once(a.child, 'exit')
  const original = f.manager().read()._smio_refresh
  const unavailable = f.manager({ fetchImpl: async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }) } })
  await assert.rejects(unavailable.refresh('expired'), /retry when Smio is reachable/)
  assert.deepEqual(f.manager().read()._smio_refresh, original)
  const b = await worker(t, f, 'pause-before-send'); b.start(); await b.wait('paused')
  assert.equal(f.manager().read()._smio_refresh.recovery, true)
  b.child.kill(); await once(b.child, 'exit')
  await assert.rejects(f.manager().refresh('expired'), /Do not retry/)
  assert.equal(f.count(), 0)
})

test('death after redemption but before persistence surfaces revocation and stops retries', async t => {
  const f = await fixture(t, { responseDelay: 400 })
  const a = await worker(t, f); a.start()
  while (!f.count()) await delay(5)
  await delay(30)
  a.child.kill(); await once(a.child, 'exit')
  await assert.rejects(f.manager().refresh('expired'), /uncertain or the chain is revoked/)
  assert.equal(f.count(), 2)
  await assert.rejects(f.manager().refresh('expired'), /Do not retry/)
  assert.equal(f.count(), 2)
  assert.equal(await f.usable(), false)
})

test('a late request from a dead process has a bounded explicit recovery outcome', async t => {
  const f = await fixture(t, { responseDelay: 10, consumeDelay: 160 })
  const a = await worker(t, f); a.start()
  while (!f.count()) await delay(5)
  a.child.kill(); await once(a.child, 'exit')
  await assert.rejects(f.manager().refresh('expired'), /uncertain or the chain is revoked/)
  assert.equal(f.count(), 2)
  assert.equal(await f.usable(), false)
})

test('timeout is remembered on disk, including in a fresh manager', async t => {
  const f = await fixture(t, { responseDelay: 200 })
  await assert.rejects(f.manager({ refreshTimeoutMs: 30 }).refresh('expired'), /Do not retry/)
  await assert.rejects(f.manager().refresh('expired'), /Do not retry/)
  assert.equal(f.count(), 1)
  assert.equal(f.manager().read()._smio_refresh.phase, 'uncertain')
})

test('pre-connect failures are retryable without consuming the token', async t => {
  const f = await fixture(t)
  for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']) {
    const m = f.manager({ fetchImpl: async () => { throw new TypeError('fetch failed', { cause: { code } }) } })
    await assert.rejects(m.refresh('expired'), /retry when Smio is reachable/)
    assert.equal(m.read()._smio_refresh, undefined)
  }
  await f.manager().refresh('expired')
  assert.equal(f.count(), 1)
  assert.equal(await f.usable(), true)
})

test('connection reset and malformed responses remain uncertain', async t => {
  const f = await fixture(t)
  const m = f.manager({ fetchImpl: async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }) } })
  await assert.rejects(m.refresh('expired'), /Do not retry/)
  await assert.rejects(f.manager().refresh('expired'), /Do not retry/)
  assert.equal(f.count(), 0)
  const second = path.join(f.dir, 'second.json')
  fs.copyFileSync(f.stateFile, second)
  const clean = JSON.parse(fs.readFileSync(second)); delete clean._smio_refresh
  fs.writeFileSync(second, JSON.stringify(clean))
  const malformed = createTokenState({ stateFile: second, base: f.base, fetchImpl: async () => new Response('{') })
  await assert.rejects(malformed.refresh('expired'), /Do not retry/)
  assert.equal(malformed.read()._smio_refresh.phase, 'uncertain')
})

test('unknown, foreign-host and reused/live PID owners cannot be recovered by age', async t => {
  const f = await fixture(t)
  const lock = f.stateFile + '.lock'
  fs.mkdirSync(lock)
  await assert.rejects(f.manager({ lockTimeoutMs: 30 }).refresh('expired'), /owner PID unknown/)
  const file = path.join(lock, 'owner-abc.json')
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, host: 'another-machine', token: 'abc' }))
  await assert.rejects(f.manager({ lockTimeoutMs: 30 }).refresh('expired'), /owner PID/)
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'abc' }))
  await assert.rejects(f.manager({ lockTimeoutMs: 30 }).refresh('expired'), /owner PID/)
  assert.equal(f.count(), 0)
})

test('lost ownership cannot overwrite state or release the replacement lock', async t => {
  const f = await fixture(t)
  const m = f.manager()
  const lock = f.stateFile + '.lock'
  await m.withLock(async ({ write }) => {
    fs.unlinkSync(path.join(lock, fs.readdirSync(lock)[0]))
    fs.writeFileSync(path.join(lock, 'owner-abc.json'), JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'abc' }))
    assert.throws(() => write({ access_token: 'wrong' }), /ownership lost/)
  })
  assert.ok(fs.existsSync(path.join(lock, 'owner-abc.json')))
  assert.equal(m.read().access_token, 'expired')
})
