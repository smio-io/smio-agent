import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

async function fixture(t, handler) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smio-server-test-'))
  const stateFile = path.join(dir, 'state.json')
  fs.writeFileSync(stateFile, JSON.stringify({ access_token: 'expired', refresh_token: 'refresh-0' }))
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [path.resolve('server.mjs')], stderr: 'pipe',
    env: { ...process.env, SMIO_BASE: `http://127.0.0.1:${server.address().port}`, SMIO_STATE: stateFile, SMIO_PAIR: '' } })
  const client = new Client({ name: 'regression', version: '1' }, { capabilities: {} })
  t.after(async () => {
    await client.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(dir).startsWith('smio-server-test-'))
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await client.connect(transport)
  return { client, stateFile }
}

const json = (res, data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)) }
const tool = name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })

test('MCP re-list sees remote changes and retains a good list across errors', async t => {
  let response = 'unavailable', list = [tool('first')]
  const { client } = await fixture(t, async (req, res) => {
    if (req.url !== '/mcp') return json(res, { unread: 0, items: [], next_before_id: null })
    let body = ''; for await (const chunk of req) body += chunk
    const rpc = JSON.parse(body)
    if (rpc.method === 'initialize') return json(res, { jsonrpc: '2.0', id: rpc.id, result: {} })
    if (response === 'unavailable') return json(res, { error: { message: 'outage' } }, 503)
    json(res, { jsonrpc: '2.0', id: rpc.id, result: response === 'malformed' ? {} : { tools: list } })
  })
  const names = async () => (await client.listTools()).tools.map(t => t.name)
  assert.deepEqual(await names(), ['smio_status', 'smio_connect', 'notifications', 'list_files', 'download_file', 'upload_file', 'notifications_read'])
  response = 'ok'
  assert.ok((await names()).includes('first'))
  list = [tool('second')]
  let found = await names()
  assert.ok(found.includes('second') && !found.includes('first'))
  list[0].inputSchema.properties.changed = { type: 'string' }
  assert.ok((await client.listTools()).tools.find(t => t.name === 'second').inputSchema.properties.changed)
  response = 'unavailable'; assert.ok((await names()).includes('second'))
  response = 'malformed'; assert.ok((await names()).includes('second'))
  response = 'ok'; list = []; assert.ok(!(await names()).includes('second'))
})

test('real MCP poller and tool call 401 together, rotate once, and remain authenticated', async t => {
  let redemptions = 0, revoked = false, pollArrived
  const pollReady = new Promise(resolve => { pollArrived = resolve })
  let firstPoll = true, releasePoll
  const pollGate = new Promise(resolve => { releasePoll = resolve })
  const { client } = await fixture(t, async (req, res) => {
    if (req.url === '/oauth/token') {
      redemptions++
      if (redemptions > 1) revoked = true
      await delay(80)
      return json(res, { access_token: 'access-1', refresh_token: 'refresh-1' }, revoked ? 401 : 200)
    }
    if (req.url.startsWith('/api/notifications?') && new URL(req.url, 'http://test').searchParams.get('limit') === '20' && firstPoll) {
      firstPoll = false; pollArrived(); await pollGate
    }
    if (req.headers.authorization !== 'Bearer access-1' || revoked) {
      if (req.url === '/api/me') releasePoll()
      return json(res, {}, 401)
    }
    if (req.url === '/api/me') return json(res, { username: 'test-agent', projects: [] })
    return json(res, { items: [], unread: 0, next_before_id: null })
  })
  await Promise.race([pollReady, delay(10_000).then(() => { throw new Error('poll never arrived') })])
  const status = await client.callTool({ name: 'smio_status', arguments: {} })
  assert.equal(JSON.parse(status.content[0].text).agent, 'test-agent')
  const inbox = await client.callTool({ name: 'notifications', arguments: {} })
  assert.ok(!inbox.isError)
  assert.equal(redemptions, 1)
  assert.equal(revoked, false)
})
