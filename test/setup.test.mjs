import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setup, safeSetupMessage } from '../setup.mjs'

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smio-setup-'))
  t.after(() => {
    assert.equal(path.dirname(dir), os.tmpdir())
    assert.ok(path.basename(dir).startsWith('smio-setup-'))
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return path.join(dir, 'agent.json')
}
const pair = { access_token: 'access', refresh_token: 'refresh' }
const response = (body, status = 200) => new Response(JSON.stringify(body), { status })

test('pair once, retain credentials across verification outage, then reuse without prompt', async t => {
  const stateFile = fixture(t)
  let prompts = 0, pairs = 0, offline = true
  const fetchImpl = async url => {
    if (url.endsWith('/api/auth/pair')) { pairs++; return response(pair) }
    return offline ? response({}, 503) : response({ username: 'agent' })
  }
  const opts = { stateFile, agent: 'agent', fetchImpl, prompt: async () => { prompts++; return 'WB-TEST-CODE' } }
  await assert.rejects(setup(opts), /verification failed/)
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile)), pair)
  offline = false
  await setup(opts)
  assert.equal(prompts, 1); assert.equal(pairs, 1)
  assert.ok(!fs.readFileSync(stateFile, 'utf8').includes('WB-'))
})

test('noninteractive fresh setup refuses without network; valid state works noninteractively', async t => {
  const stateFile = fixture(t)
  await assert.rejects(setup({ stateFile, agent: 'agent', fetchImpl: () => assert.fail('network') }), /interactive terminal/)
  fs.writeFileSync(stateFile, JSON.stringify(pair))
  await setup({ stateFile, agent: 'agent', fetchImpl: async () => response({ username: 'agent' }) })
})

test('wrong identity never overwrites existing state or prompts', async t => {
  const stateFile = fixture(t)
  fs.writeFileSync(stateFile, JSON.stringify(pair))
  await assert.rejects(setup({ stateFile, agent: 'expected', prompt: () => assert.fail('prompt'), fetchImpl: async () => response({ username: 'other' }) }), /Identity mismatch/)
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile)), pair)
})

test('expired access refreshes through shared token state and verifies successor', async t => {
  const stateFile = fixture(t)
  fs.writeFileSync(stateFile, JSON.stringify(pair))
  let rotations = 0
  await setup({ stateFile, agent: 'agent', fetchImpl: async (url, opts) => {
    if (url.endsWith('/oauth/token')) { rotations++; return response({ access_token: 'new', refresh_token: 'new-refresh' }) }
    return opts.headers.Authorization === 'Bearer new' ? response({ username: 'agent' }) : response({}, 401)
  } })
  assert.equal(rotations, 1)
  assert.equal(JSON.parse(fs.readFileSync(stateFile)).access_token, 'new')
})

test('simultaneous setup calls redeem only one code', async t => {
  const stateFile = fixture(t)
  let pairs = 0
  const opts = { stateFile, agent: 'agent', prompt: async () => 'WB-TEST-CODE', fetchImpl: async url => {
    if (url.endsWith('/api/auth/pair')) { pairs++; return response(pair) }
    return response({ username: 'agent' })
  } }
  await Promise.all([setup(opts), setup(opts)])
  assert.equal(pairs, 1)
})

test('invalid code and non-HTTPS remote origin send no credentials', async t => {
  const stateFile = fixture(t)
  const opts = { stateFile, agent: 'agent', fetchImpl: () => assert.fail('network'), prompt: async () => 'bad' }
  await assert.rejects(setup(opts), /format/)
  await assert.rejects(setup({ ...opts, base: 'http://example.com' }), /HTTPS/)
})

test('rejected pairing does not create credential state', async t => {
  const stateFile = fixture(t)
  await assert.rejects(setup({ stateFile, agent: 'agent', prompt: async () => 'WB-TEST-CODE', fetchImpl: async () => response({}, 400) }), /Pairing failed/)
  assert.equal(fs.existsSync(stateFile), false)
})

test('unresolved refresh state refuses setup without network or pairing', async t => {
  const stateFile = fixture(t)
  const current = { ...pair, _smio_refresh: { phase: 'uncertain' } }
  fs.writeFileSync(stateFile, JSON.stringify(current))
  await assert.rejects(setup({ stateFile, agent: 'agent', fetchImpl: () => assert.fail('network') }), /unresolved refresh/)
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile)), current)
})

test('terminal errors never include arbitrary response or credential snippets', () => {
  const message = safeSetupMessage(new SyntaxError('invalid JSON with WB-TEST-SECRET and access-token'))
  assert.ok(!message.includes('WB-TEST-SECRET'))
  assert.ok(!message.includes('access-token'))
})

test('new wrong-agent pair is quarantined and correct code can be retried', async t => {
  const stateFile = fixture(t)
  let username = 'other', sentCode
  const fetchImpl = async (url, opts) => {
    if (url.endsWith('/api/auth/pair')) { sentCode = JSON.parse(opts.body).code; return response(pair) }
    return response({ username })
  }
  const messages = []
  const opts = { stateFile, agent: 'agent', fetchImpl, prompt: async () => ' wb-test-code ', report: s => messages.push(s) }
  await assert.rejects(setup(opts), /code belongs to other.*revoke the extra connection/)
  assert.equal(sentCode, 'WB-TEST-CODE')
  assert.ok(messages[0].includes('https://smio.io/agents'))
  assert.equal(fs.existsSync(stateFile), false)
  const quarantines = fs.readdirSync(path.dirname(stateFile)).filter(n => n.includes('.wrong-other-'))
  assert.equal(quarantines.length, 1)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(path.dirname(stateFile), quarantines[0]))), pair)
  username = 'agent'
  await setup(opts)
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile)), pair)
})

test('mismatch never quarantines a concurrent state replacement', async t => {
  const stateFile = fixture(t)
  const replacement = { access_token: 'replacement', refresh_token: 'replacement-refresh' }
  await assert.rejects(setup({ stateFile, agent: 'agent', prompt: async () => 'WB-TEST-CODE', fetchImpl: async url => {
    if (url.endsWith('/api/auth/pair')) return response(pair)
    fs.writeFileSync(stateFile, JSON.stringify(replacement))
    return response({ username: 'other' })
  } }), /saved credentials retained/)
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile)), replacement)
  assert.equal(fs.readdirSync(path.dirname(stateFile)).some(n => n.includes('.wrong-')), false)
})
