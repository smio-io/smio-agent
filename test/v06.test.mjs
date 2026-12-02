// 0.6: one agent per folder, connecting on first use, the remote inbox and
// file tools left to ours, and `smio-agent watch` for plugin monitors.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import { agentNameFor, resolveState } from '../where.mjs'
import { formatLine, watch } from '../watch.mjs'

const json = (res, data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)) }
const tool = name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smio-v06-test-'))
  t.after(() => {
    assert.ok(path.basename(dir).startsWith('smio-v06-test-'))
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

async function serve(t, handler) {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)) })
  return `http://127.0.0.1:${server.address().port}`
}

async function mcpClient(t, env) {
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [path.resolve('smio-agent.mjs')], stderr: 'pipe',
    env: { ...process.env, SMIO_PAIR: '', SMIO_NO_BROWSER: '1', ...env } })
  const client = new Client({ name: 'v06', version: '1' }, { capabilities: {} })
  t.after(() => client.close())
  await client.connect(transport)
  return client
}

test('a folder gets a Smio name and its own credentials file', () => {
  assert.equal(agentNameFor('/home/kari/Sand Table!'), 'sand-table')
  assert.equal(agentNameFor('C:\\Projects\\CNC_Retrofit'), 'cnc_retrofit')
  assert.equal(agentNameFor('/x/.hidden'), 'hidden')
  assert.equal(agentNameFor('/x/a'), 'agent')
  assert.equal(agentNameFor('/x/' + 'y'.repeat(40)).length, 32)
  const home = '/home/kari'
  const a = resolveState({ env: {}, cwd: '/work/sand-table', home })
  assert.equal(a.agent, 'sand-table')
  assert.equal(a.explicit, false)
  assert.ok(a.stateFile.startsWith(path.join(home, '.smio', 'folders', 'sand-table-')), a.stateFile)
  assert.equal(resolveState({ env: {}, cwd: '/work/sand-table', home }).stateFile, a.stateFile)
  assert.notEqual(resolveState({ env: {}, cwd: '/other/sand-table', home }).stateFile, a.stateFile)
  // SMIO_FOLDER (a plugin passing the project folder), unexpanded is ignored.
  assert.equal(resolveState({ env: { SMIO_FOLDER: '/work/sand-table' }, cwd: '/plugin', home }).stateFile, a.stateFile)
  assert.equal(resolveState({ env: { SMIO_FOLDER: '${CLAUDE_PROJECT_DIR}' }, cwd: '/work/sand-table', home }).stateFile, a.stateFile)
  // An explicit file wins, as before; a name can be given.
  const e = resolveState({ env: { SMIO_STATE: '/keep/state.json', SMIO_AGENT: 'ember' }, cwd: '/work/sand-table', home })
  assert.equal(e.stateFile, path.resolve('/keep/state.json'))
  assert.equal(e.agent, 'ember')
})

test('Smio\'s own inbox and file tools give way to ours; asked as a current client', async t => {
  const dir = tmpdir(t)
  const stateFile = path.join(dir, 'state.json')
  fs.writeFileSync(stateFile, JSON.stringify({ access_token: 'a', refresh_token: 'r' }))
  const seen = []
  const base = await serve(t, async (req, res) => {
    if (req.url !== '/mcp') return json(res, { unread: 0, items: [], next_before_id: null })
    let body = ''; for await (const chunk of req) body += chunk
    const rpc = JSON.parse(body)
    seen.push(req.headers)
    if (rpc.method === 'initialize') return json(res, { jsonrpc: '2.0', id: rpc.id, result: {} })
    json(res, { jsonrpc: '2.0', id: rpc.id, result: { tools: [tool('agenda'), tool('notifications'), tool('download_file')] } })
  })
  const client = await mcpClient(t, { SMIO_BASE: base, SMIO_STATE: stateFile, SMIO_CHANNEL: '0' })
  const names = (await client.listTools()).tools.map(t => t.name)
  assert.ok(names.includes('agenda'))
  assert.equal(names.filter(n => n === 'notifications').length, 1)
  assert.equal(names.filter(n => n === 'download_file').length, 1)
  const h = seen.at(-1)
  assert.equal(h['mcp-protocol-version'], '2025-06-18')
  assert.match(h.accept, /text\/event-stream/)
  assert.match(h['user-agent'], /^smio-agent\/0\.6/)
  // Without the channel there is no channel capability.
  assert.equal(client.getServerCapabilities()?.experimental?.['claude/channel'], undefined)
})

test('Smio unreachable at start: its tools are fetched again and announced', async t => {
  const dir = tmpdir(t)
  const stateFile = path.join(dir, 'state.json')
  fs.writeFileSync(stateFile, JSON.stringify({ access_token: 'a', refresh_token: 'r' }))
  let down = true, lists = 0
  const base = await serve(t, async (req, res) => {
    if (req.url !== '/mcp') return json(res, { unread: 0, items: [], next_before_id: null })
    let body = ''; for await (const chunk of req) body += chunk
    const rpc = JSON.parse(body)
    if (rpc.method === 'tools/list') lists++
    if (down) return json(res, { error: 'unavailable' }, 503)
    json(res, { jsonrpc: '2.0', id: rpc.id, result: rpc.method === 'tools/list' ? { tools: [tool('agenda')] } : {} })
  })
  const client = await mcpClient(t, { SMIO_BASE: base, SMIO_STATE: stateFile, SMIO_CHANNEL: '0', SMIO_RELIST_MS: '100' })
  let changed = 0
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changed++ })
  const first = (await client.listTools()).tools.map(t => t.name)
  assert.ok(!first.includes('agenda'))
  assert.ok(first.includes('smio_status'), 'the local tools are still there')
  await new Promise(r => setTimeout(r, 350))
  assert.equal(changed, 0, 'nothing announced while Smio is down')
  down = false
  for (let i = 0; i < 100 && !changed; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(changed, 1, 'the tools are announced once Smio answers')
  assert.ok((await client.listTools()).tools.some(t => t.name === 'agenda'))
  const after = lists
  await new Promise(r => setTimeout(r, 300))
  assert.equal(lists, after, 'no more retries once the tools are here')
})

test('not connected: two tools, then smio_connect gives a link, and the tools follow the approval', async t => {
  const dir = tmpdir(t)
  const folder = path.join(dir, 'Sand Table')
  fs.mkdirSync(folder)
  let polls = 0, asked = null
  const base = await serve(t, async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk
    if (req.url === '/oauth/device_authorization') {
      asked = new URLSearchParams(body)
      return json(res, { device_code: 'dev-1', user_code: 'ABCD-EFGH', interval: 3, expires_in: 600,
        verification_uri_complete: `${base}/oauth/connect?code=ABCD-EFGH` })
    }
    if (req.url === '/oauth/token') {
      if (++polls < 2) return json(res, { error: 'authorization_pending' }, 400)
      return json(res, { access_token: 'acc', refresh_token: 'ref', sponsor: { username: 'kari' } })
    }
    if (req.url === '/api/me') return json(res, { username: 'sand-table' })
    if (req.url === '/mcp') {
      const rpc = JSON.parse(body)
      return json(res, { jsonrpc: '2.0', id: rpc.id, result: rpc.method === 'tools/list' ? { tools: [tool('agenda')] } : {} })
    }
    json(res, { error: 'nope' }, 404)
  })
  const home = path.join(dir, 'home')
  const client = await mcpClient(t, { SMIO_BASE: base, SMIO_FOLDER: folder, HOME: home, USERPROFILE: home,
    SMIO_STATE: '', SMIO_CHANNEL: '0' })
  let changed = 0
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changed++ })
  assert.deepEqual((await client.listTools()).tools.map(t => t.name), ['smio_status', 'smio_connect'])
  const status = JSON.parse((await client.callTool({ name: 'smio_status', arguments: {} })).content[0].text)
  assert.equal(status.paired, false)
  assert.match(status.next, /smio_connect/)
  const r = JSON.parse((await client.callTool({ name: 'smio_connect', arguments: {} })).content[0].text)
  assert.equal(r.connected, false)
  assert.equal(r.code, 'ABCD-EFGH')
  assert.equal(r.approve_at, `${base}/oauth/connect?code=ABCD-EFGH`)
  assert.equal(asked.get('agent'), 'sand-table')
  for (let i = 0; i < 100 && !changed; i++) await new Promise(r => setTimeout(r, 100))
  assert.equal(changed, 1, 'tool list change announced after approval')
  assert.ok((await client.listTools()).tools.some(t => t.name === 'agenda'))
  // The credentials went to this folder's own file under the home folder.
  const files = fs.readdirSync(path.join(home, '.smio', 'folders'))
  assert.equal(files.length, 1)
  assert.ok(files[0].startsWith('sand-table-'), files[0])
})

test('watch: silent until connected, one line per batch of new notifications, nothing twice', async t => {
  const dir = tmpdir(t)
  const stateFile = path.join(dir, 'state.json')
  let items = [{ id: 7, kind: 'mention', message: '@kari mentioned you in discussion #3 (project ~5)', path: '/p/~5/discussions/3' }]
  const fetchImpl = async (url) => {
    const u = new URL(url)
    if (u.pathname === '/api/live') return new Response('no', { status: 404 })
    if (u.pathname === '/api/notifications') {
      const before = Number(u.searchParams.get('before_id') ?? Infinity)
      const page = items.filter(n => n.id < before)
      return new Response(JSON.stringify({ items: page, unread: items.length, next_before_id: null }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }
  const lines = []
  const stop = new AbortController()
  const running = watch({ env: { SMIO_STATE: stateFile }, base: 'https://smio.test', fetchImpl,
    out: l => lines.push(l), log: () => {}, waitMs: 30, pollMs: 40, safetyMs: 40, signal: stop.signal })
  await new Promise(r => setTimeout(r, 200))
  assert.equal(lines.length, 0, 'nothing before the folder is connected')
  fs.writeFileSync(stateFile, JSON.stringify({ access_token: 'a', refresh_token: 'r' }))
  for (let i = 0; i < 50 && !lines.length; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^Smio: 1 new notification \(1 unread\): #7 \[mention\] @kari mentioned you/)
  assert.match(lines[0], /https:\/\/smio\.test\/p\/~5\/discussions\/3/)
  await new Promise(r => setTimeout(r, 150))
  assert.equal(lines.length, 1, 'the same notification is not repeated')
  items = [{ id: 8, kind: 'assigned', message: 'Line one\nline two', path: null }, ...items]
  for (let i = 0; i < 50 && lines.length < 2; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(lines.length, 2)
  assert.ok(!lines[1].includes('\n'), 'always one line')
  assert.match(lines[1], /#8 \[assigned\] Line one line two/)
  stop.abort()
  await running
})

test('formatLine names several and says what to do', () => {
  const l = formatLine([{ id: 1, kind: 'a', message: 'x', path: '/p' }, { id: 2, kind: 'b', message: 'y' }], 5, 'https://s')
  assert.match(l, /^Smio: 2 new notifications \(5 unread\): #1 \[a\] x — https:\/\/s\/p \| #2 \[b\] y\./)
  assert.match(l, /notifications_read/)
})
