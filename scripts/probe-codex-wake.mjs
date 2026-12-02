// Opt-in capability probe, not a production bridge. Requires Node 22+ and Codex.
// Uses isolated state and an unreachable local model endpoint: no model billing.
import { spawn } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import net from 'node:net'
import assert from 'node:assert/strict'

const executable = process.argv[2] || 'codex'
const home = await mkdtemp(path.join(tmpdir(), 'smio-wake-probe-'))
const env = { ...process.env, CODEX_HOME: home }
delete env.OPENAI_API_KEY
const reservation = net.createServer()
await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve))
const endpoint = `ws://127.0.0.1:${reservation.address().port}`
await new Promise(resolve => reservation.close(resolve))
let server, socket
const children = []
const events = []
const pending = new Map()
let nextId = 0
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
function request(method, params) {
  const id = ++nextId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)) }, 15000)
    pending.set(id, { resolve, reject, timer })
    socket.send(JSON.stringify({ id, method, params }))
  })
}
try {
  await writeFile(path.join(home, 'config.toml'), `model = "probe"\nmodel_provider = "probe"\n[model_providers.probe]\nname = "local-unreachable-probe"\nbase_url = "http://127.0.0.1:1/v1"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n`)
  server = spawn(executable, ['app-server', '--listen', endpoint], { env, stdio: ['ignore', 'ignore', 'pipe'] })
  children.push(server)
  let serverError = ''
  server.stderr.on('data', b => { serverError = (serverError + b).slice(-4000) })
  server.on('error', e => { serverError = e.message })
  for (let tries = 0; tries < 60; tries++) {
    const candidate = new WebSocket(endpoint)
    const opened = await new Promise(resolve => {
      candidate.addEventListener('open', () => resolve(true), { once: true })
      candidate.addEventListener('error', () => resolve(false), { once: true })
    })
    if (opened) { socket = candidate; break }
    if (server.exitCode !== null) throw new Error(serverError)
    await pause(100)
  }
  if (!socket) throw new Error(`App Server unavailable: ${serverError}`)
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    if (message.id !== undefined && pending.has(message.id)) {
      const call = pending.get(message.id)
      pending.delete(message.id)
      clearTimeout(call.timer)
      if (message.error) call.reject(new Error(JSON.stringify(message.error)))
      else call.resolve(message.result)
    } else events.push(message)
  })
  await request('initialize', { clientInfo: { name: 'smio_wake_probe', version: '0.1.0' }, capabilities: { experimentalApi: true } })
  socket.send(JSON.stringify({ method: 'initialized', params: {} }))
  const { thread } = await request('thread/start', { cwd: home, model: 'probe', modelProvider: 'probe', approvalPolicy: 'never', sandbox: 'read-only' })
  const before = await request('thread/read', { threadId: thread.id })
  const queue = spawn(executable, ['queue', '--remote', endpoint, '--thread', thread.id, '--message', '[SMIO AUTOMATED NOTIFICATION PROBE] No tools or actions requested.'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(queue)
  let output = ''
  queue.stdout.on('data', b => { output += b })
  queue.stderr.on('data', b => { output += b })
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { queue.kill(); reject(new Error('queue timed out')) }, 20000)
    queue.once('error', e => { clearTimeout(timer); reject(e) })
    queue.once('exit', c => { clearTimeout(timer); resolve(c) })
  })
  for (let i = 0; i < 50 && !events.some(e => e.method === 'turn/started'); i++) await pause(100)
  const started = events.filter(e => e.method === 'turn/started')
  console.log(JSON.stringify({ before: before.thread.status, queueExit: code, queueOutput: output.trim(), started: started.map(e => ({ threadId: e.params.threadId, turnId: e.params.turn.id })), methods: [...new Set(events.map(e => e.method))] }, null, 2))
  assert.equal(code, 0, 'queue must accept delivery')
  assert.ok(started.some(e => e.params.threadId === thread.id), 'queue must start a turn on the same idle thread')
  if (process.argv.includes('--inactive')) {
    for (let i = 0; i < 100 && !events.some(e => e.method === 'turn/completed'); i++) await pause(100)
    socket.close()
    server.kill()
    await Promise.race([new Promise(resolve => server.once('exit', resolve)), pause(2000)])
    if (server.exitCode === null && server.signalCode === null) {
      server.kill('SIGKILL')
      await new Promise(resolve => server.once('exit', resolve))
    }
    const inactive = spawn(executable, ['queue', '--thread', thread.id, '--message',
      '[ISOLATED INACTIVE THREAD PROBE] No actions requested.'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(inactive)
    let inactiveOutput = ''
    inactive.stdout.on('data', b => { inactiveOutput += b })
    inactive.stderr.on('data', b => { inactiveOutput += b })
    const inactiveExit = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { inactive.kill(); reject(new Error('inactive queue timed out')) }, 20000)
      inactive.once('error', e => { clearTimeout(timer); reject(e) })
      inactive.once('exit', code => { clearTimeout(timer); resolve(code) })
    })
    console.log(JSON.stringify({ inactiveExit, inactiveOutput: inactiveOutput.trim(),
      note: 'Original isolated app server stopped; no resume requested.' }))
    assert.equal(inactiveExit, 0, 'saved inactive thread accepts a queue message without confirming consumption')
  }
} finally {
  socket?.close()
  for (const call of pending.values()) clearTimeout(call.timer)
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), pause(2000)])
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
  }
  assert.equal(path.dirname(home), path.resolve(tmpdir()))
  assert.ok(path.basename(home).startsWith('smio-wake-probe-'))
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
}
