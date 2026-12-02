import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setup } from '../setup.mjs'

// Approving a new agent in the browser (the device flow, Smio 4.20+).
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smio-approval-'))
  t.after(() => {
    assert.equal(path.dirname(dir), os.tmpdir())
    assert.ok(path.basename(dir).startsWith('smio-approval-'))
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return path.join(dir, 'agent.json')
}
const base = 'https://smio.test'
const pair = { access_token: 'access', refresh_token: 'refresh', username: 'agent', sponsor: { username: 'mbu', display_name: 'Mbu' } }
const json = (body, status = 200) => new Response(JSON.stringify(body), { status })
const started = (over = {}) => json({ device_code: 'wbd_secret', user_code: 'ABCD-EFGH',
  verification_uri: base + '/oauth/connect', verification_uri_complete: base + '/oauth/connect?code=ABCD-EFGH',
  expires_in: 600, interval: 3, ...over })
const instant = async (ms, signal) => { if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' }) }

function server({ polls = ['authorization_pending'], start = started(), me = 'agent', pairCode } = {}) {
  const seen = { posts: [], polls: 0, deviceBodies: [] }
  const fetchImpl = async (url, opts = {}) => {
    const route = url.slice(base.length)
    if (route === '/oauth/device_authorization') { seen.deviceBodies.push(Object.fromEntries(opts.body)); return typeof start === 'function' ? start() : start.clone() }
    if (route === '/oauth/token') {
      const body = Object.fromEntries(opts.body)
      assert.equal(body.grant_type, 'urn:ietf:params:oauth:grant-type:device_code')
      assert.equal(body.device_code, 'wbd_secret')
      const next = polls[Math.min(seen.polls++, polls.length - 1)]
      return next === 'ok' ? json(pair) : json({ error: next }, 400)
    }
    if (route === '/api/auth/pair') { seen.posts.push(JSON.parse(opts.body).code); return pairCode ? json(pair, 201) : json({ error: 'no' }, 401) }
    if (route === '/api/me') return json({ username: me })
    throw new Error('unexpected ' + route)
  }
  return { fetchImpl, seen }
}

test('approval in the browser saves the pair, verifies it and opens only the instance page', async t => {
  const stateFile = fixture(t)
  const { fetchImpl, seen } = server({ polls: ['authorization_pending', 'authorization_pending', 'ok'] })
  const opened = [], said = []
  const me = await setup({ stateFile, agent: 'agent', base, fetchImpl, device: true, sleep: instant,
    open: async url => { opened.push(url); return true }, report: s => said.push(s), clientName: 'Gjetar on test' })
  assert.equal(me.username, 'agent')
  assert.deepEqual(opened, [base + '/oauth/connect?code=ABCD-EFGH'])
  assert.deepEqual(seen.deviceBodies, [{ agent: 'agent', client_name: 'Gjetar on test' }])
  assert.equal(seen.polls, 3)
  assert.ok(said.some(s => s.includes('ABCD-EFGH')))
  assert.ok(said.some(s => s.includes('sponsored by mbu')), 'it says who sponsors the agent')
  assert.ok(!said.join('\n').includes('wbd_secret'), 'the device code is never printed')
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(saved.access_token, 'access')
  assert.equal(saved.refresh_token, 'refresh')
})

test('slow_down stretches the poll interval', async t => {
  const stateFile = fixture(t)
  const { fetchImpl } = server({ polls: ['slow_down', 'ok'] })
  const waits = []
  await setup({ stateFile, agent: 'agent', base, fetchImpl, device: true, sleep: async ms => { waits.push(ms) } })
  assert.deepEqual(waits, [3000, 8000])
})

for (const [error, re] of [['access_denied', /declined/], ['expired_token', /expired/], ['invalid_grant', /no longer knows/]]) {
  test(`${error} stops with a clear message and saves nothing`, async t => {
    const stateFile = fixture(t)
    const { fetchImpl } = server({ polls: ['authorization_pending', error] })
    await assert.rejects(setup({ stateFile, agent: 'agent', base, fetchImpl, device: true, sleep: instant }), re)
    assert.equal(fs.existsSync(stateFile), false)
  })
}

test('a pasted pairing code wins over a pending approval, and polling stops', async t => {
  const stateFile = fixture(t)
  const { fetchImpl, seen } = server({ polls: ['authorization_pending'], pairCode: true })
  let release
  const gate = new Promise(r => { release = r })
  const sleep = async (ms, signal) => { await gate; if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' }) }
  const me = await setup({ stateFile, agent: 'agent', base, fetchImpl, device: true, sleep,
    prompt: async ({ label }) => { assert.match(label, /instead/); return 'wb-abcd-efgh' } })
  release()
  await new Promise(r => setTimeout(r, 20))
  assert.equal(me.username, 'agent')
  assert.deepEqual(seen.posts, ['WB-ABCD-EFGH'])
  assert.equal(seen.polls, 0)
})

test('an instance without the device flow falls back to the pairing-code prompt', async t => {
  const stateFile = fixture(t)
  const { fetchImpl, seen } = server({ start: () => json({ error: 'invalid_request', error_description: 'Unknown OAuth endpoint.' }, 404), pairCode: true })
  let asked = 0
  await setup({ stateFile, agent: 'agent', base, fetchImpl, device: true, sleep: instant, prompt: async () => { asked++; return 'WB-ABCD-EFGH' } })
  assert.equal(asked, 1)
  assert.equal(seen.polls, 0)
})

test('a link to another origin is never opened or followed', async t => {
  const stateFile = fixture(t)
  const { fetchImpl, seen } = server({ start: started({ verification_uri_complete: 'https://evil.test/oauth/connect?code=ABCD-EFGH' }), pairCode: true })
  const opened = []
  await setup({ stateFile, agent: 'agent', base, fetchImpl, device: true, sleep: instant,
    open: async url => { opened.push(url); return true }, prompt: async () => 'WB-ABCD-EFGH' })
  assert.deepEqual(opened, [])
  assert.equal(seen.polls, 0)
})

test('without a terminal, approval alone is enough', async t => {
  const stateFile = fixture(t)
  const { fetchImpl } = server({ polls: ['ok'] })
  const me = await setup({ stateFile, agent: 'agent', base, fetchImpl, device: true, sleep: instant })
  assert.equal(me.username, 'agent')
})

test('existing credentials are verified without starting an approval', async t => {
  const stateFile = fixture(t)
  fs.writeFileSync(stateFile, JSON.stringify(pair))
  const { fetchImpl, seen } = server()
  await setup({ stateFile, agent: 'agent', base, fetchImpl, device: true, sleep: instant })
  assert.equal(seen.deviceBodies.length, 0)
})

test('a name Smio cannot hold is refused before anything is sent', async t => {
  const stateFile = fixture(t)
  let sent = 0
  await assert.rejects(setup({ stateFile, agent: 'My.Agent', base, device: true, fetchImpl: async () => { sent++; return json({}) } }), /can't be a Smio username/)
  assert.equal(sent, 0)
})

test('an empty or wrong paste keeps waiting for the approval', async t => {
  const stateFile = fixture(t)
  const { fetchImpl } = server({ polls: ['authorization_pending', 'ok'] })
  const answers = ['', 'nonsense']
  const said = []
  let release
  const gate = new Promise(r => { release = r })
  const sleep = async (ms, signal) => { await gate; if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' }) }
  const run = setup({ stateFile, agent: 'agent', base, fetchImpl, device: true, sleep, report: s => said.push(s),
    prompt: async ({ signal }) => answers.length ? answers.shift() : new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))) })
  await new Promise(r => setTimeout(r, 20))
  release()
  const me = await run
  assert.equal(me.username, 'agent')
  assert.equal(said.filter(s => s.includes("isn't a pairing code")).length, 2)
})
