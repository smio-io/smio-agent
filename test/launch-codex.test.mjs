import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { launchOverrides, preflight, requireLocalCredentials } from '../launch-codex.mjs'

test('launch overrides isolate known aliases, retain unrelated servers and reject collisions', () => {
  const servers = [
    { name: 'smio', transport: { url: 'https://old.example/mcp' } },
    { name: 'old_alias', transport: { env: { SMIO_PAIR: 'stale' } } },
    { name: 'docs', transport: { url: 'https://example.com/mcp' } },
  ]
  const result = launchOverrides({ servers, state: '/tmp/a.json', base: 'https://smio.io', key: 'fresh', disable: ['opaque_wrapper'] })
  assert.deepEqual(result.disabled, ['smio', 'old_alias', 'opaque_wrapper'])
  assert.ok(!result.args.some(a => a.includes('mcp_servers.docs')))
  assert.ok(!result.args.join('').includes('stale'))
  assert.throws(() => launchOverrides({ servers, key: 'smio' }), /collision/)
})

test('installed Codex: stale URL/env/tool filters and two agents in same cwd', { skip: !process.env.CODEX_TEST_EXECUTABLE }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smio-launch-'))
  t.after(() => {
    assert.equal(path.dirname(dir), os.tmpdir())
    assert.ok(path.basename(dir).startsWith('smio-launch-'))
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const config = `[mcp_servers.smio]\nurl="https://obsolete.example/mcp"\nenabled_tools=["nothing"]\n[mcp_servers.old_alias]\ncommand="node"\nargs=["old.js"]\n[mcp_servers.old_alias.env]\nSMIO_PAIR="fake-stale-code"\nSMIO_STATE="wrong.json"\n[mcp_servers.docs]\nurl="https://example.com/mcp"\n`
  fs.writeFileSync(path.join(dir, 'config.toml'), config)
  const env = { ...process.env, CODEX_HOME: dir }
  const opts = { codex: process.env.CODEX_TEST_EXECUTABLE, cwd: dir, env }
  const a = await preflight({ ...opts, state: path.join(dir, 'a.json') })
  const b = await preflight({ ...opts, state: path.join(dir, 'b.json') })
  assert.equal(a.key, 'gjetar_smio')
  assert.equal(a.key, b.key)
  assert.deepEqual(a.disabled.sort(), ['old_alias', 'smio'])
  assert.equal(fs.readFileSync(path.join(dir, 'config.toml'), 'utf8'), config)
  const project = path.join(dir, 'project')
  fs.mkdirSync(path.join(project, '.codex'), { recursive: true })
  execFileSync('git', ['init', '--quiet', project], { env, stdio: 'pipe' })
  fs.writeFileSync(path.join(project, '.codex', 'config.toml'), '[mcp_servers.project_smio]\ncommand="node"\nargs=["old.js"]\n')
  fs.writeFileSync(path.join(dir, 'config.toml'), config + `\n[projects.${JSON.stringify(project)}]\ntrust_level="trusted"\n`)
  const scoped = await preflight({ ...opts, cwd: project, state: path.join(dir, 'c.json') })
  assert.ok(scoped.disabled.includes('project_smio'), 'trusted project MCP registrations must be included')
})

test('stable short key, explicit collision refusal and custom instance detection', () => {
  const options = { servers: [{ name: 'custom', transport: { url: 'https://smio.example.com/mcp' } }], state: '/tmp/a.json', base: 'https://smio.example.com' }
  const a = launchOverrides(options), b = launchOverrides(options)
  assert.deepEqual(a, b)
  assert.deepEqual(a.disabled, ['custom'])
  assert.ok(`mcp__${a.key}__update_where_we_are`.length < 64)
  assert.throws(() => launchOverrides({ ...options, servers: [{ name: a.key }] }), /collision/)
  assert.deepEqual(launchOverrides({ ...options, base: 'http://127.0.0.1:1234', servers: [{ name: 'local', transport: { url: 'http://127.0.0.1:1234/mcp' } }] }).disabled, ['local'])
})

test('launch credential check is local-only even when network is unavailable', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smio-launch-'))
  t.after(() => { assert.equal(path.dirname(dir), os.tmpdir()); fs.rmSync(dir, { recursive: true, force: true }) })
  const state = path.join(dir, 'state.json')
  const oldFetch = globalThis.fetch
  globalThis.fetch = () => assert.fail('launch must not perform network verification')
  try {
    assert.throws(() => requireLocalCredentials(state), /setup step/)
    fs.writeFileSync(state, JSON.stringify({ access_token: 'expired', refresh_token: 'refresh', _smio_refresh: { phase: 'uncertain' } }))
    requireLocalCredentials(state)
    fs.writeFileSync(state, 'secret invalid JSON')
    assert.throws(() => requireLocalCredentials(state), e => !e.message.includes('secret') && /setup step/.test(e.message))
  } finally { globalThis.fetch = oldFetch }
})
