import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createLiveListener } from '../live-stream.mjs'

// A stand-in Smio: each connection to /api/live is handed to `script(res, n)`,
// where n counts connections from 1.
async function server(script) {
  let connections = 0
  const headers = []
  const srv = http.createServer((req, res) => {
    if (req.url !== '/api/live') { res.writeHead(404).end(); return }
    connections++
    headers.push(req.headers)
    script(res, connections)
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  return {
    smio: (path, opts) => fetch(base + path, opts),
    connections: () => connections,
    headers,
    close: () => new Promise(r => { srv.closeAllConnections(); srv.close(r) }),
  }
}

// Headers go out at once, as Smio's own stream does (Node would otherwise hold
// them until the first event).
const open = res => { res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); res.flushHeaders() }
const until = async (check, ms = 3000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise(r => setTimeout(r, 10))
  }
}

test('a notice sweeps the inbox at once; changes, presence and keep-alives do not', async () => {
  const s = await server((res) => {
    open(res)
    res.write(': keep-alive\n\n')
    res.write('id: 41\nevent: change\ndata: {"type":"task","number":7}\n\n')
    res.write('event: presence\ndata: {"page":"/p/~2"}\n\n')
    setTimeout(() => res.write('event: notice\r\ndata: {"unread":1}\r\n\r\n'), 30)
  })
  const calls = []
  const live = createLiveListener({ smio: s.smio, onNotice: why => calls.push(why), debounceMs: 20 }).start()
  await until(() => calls.includes('notice'))
  await new Promise(r => setTimeout(r, 60))
  assert.deepEqual(calls, ['connect', 'notice'])
  assert.equal(live.status().state, 'live')
  assert.equal(s.headers[0].accept, 'text/event-stream')
  await live.stop()
  await s.close()
})

test('a burst of notices is one sweep', async () => {
  const s = await server((res) => {
    open(res)
    for (let i = 0; i < 5; i++) res.write(`event: notice\ndata: {"unread":${i + 1}}\n\n`)
  })
  const calls = []
  const live = createLiveListener({ smio: s.smio, onNotice: why => calls.push(why), debounceMs: 40 }).start()
  await until(() => calls.includes('notice'))
  await new Promise(r => setTimeout(r, 100))
  assert.deepEqual(calls, ['connect', 'notice'])
  await live.stop()
  await s.close()
})

test('a notice split across reads still counts', async () => {
  const s = await server((res) => {
    open(res)
    res.write('event: no')
    setTimeout(() => res.write('tice\ndata: {"unread"'), 20)
    setTimeout(() => res.write(':2}\n'), 40)
    setTimeout(() => res.write('\n'), 60)
  })
  const calls = []
  const live = createLiveListener({ smio: s.smio, onNotice: why => calls.push(why), debounceMs: 10 }).start()
  await until(() => calls.includes('notice'))
  await live.stop()
  await s.close()
})

test('when the stream ends it reconnects, and each connect catches up on the inbox', async () => {
  const s = await server((res, n) => {
    open(res)
    if (n === 1) res.end() // e.g. the token's hour ran out
  })
  const calls = []
  const live = createLiveListener({ smio: s.smio, onNotice: why => calls.push(why), retryMs: [20] }).start()
  await until(() => s.connections() >= 2 && calls.filter(c => c === 'connect').length >= 2)
  assert.equal(live.status().state, 'live')
  await live.stop()
  await s.close()
})

test('a refused connection backs off and tries again', async () => {
  const s = await server((res, n) => {
    if (n < 3) { res.writeHead(503).end(); return }
    open(res)
  })
  const calls = [], logs = []
  const live = createLiveListener({ smio: s.smio, onNotice: why => calls.push(why), retryMs: [10, 20],
    log: (...a) => logs.push(a.join(' ')) }).start()
  await until(() => calls.includes('connect'))
  assert.equal(s.connections(), 3)
  assert.equal(logs.length, 1, 'one log line per run of failures, not one per try')
  await live.stop()
  await s.close()
})

test('a server without the stream means polling only, checked again much later', async () => {
  const s = await server((res) => { res.writeHead(404).end() })
  const calls = [], logs = []
  const live = createLiveListener({ smio: s.smio, onNotice: why => calls.push(why), unsupportedMs: 60_000,
    log: (...a) => logs.push(a.join(' ')) }).start()
  await until(() => live.status().state === 'unsupported')
  await new Promise(r => setTimeout(r, 100))
  assert.equal(s.connections(), 1)
  assert.deepEqual(calls, [])
  assert.match(logs.join('\n'), /polling only/)
  await live.stop()
  await s.close()
})

test('an answer that is not an event stream counts as no stream', async () => {
  const s = await server((res) => { res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html>') })
  const live = createLiveListener({ smio: s.smio, onNotice: () => {}, unsupportedMs: 60_000 }).start()
  await until(() => live.status().state === 'unsupported')
  await live.stop()
  await s.close()
})

test('a stream that goes silent is dropped and reopened', async () => {
  const s = await server((res) => { open(res); res.write(': hello\n\n') }) // then nothing, ever
  const calls = []
  const live = createLiveListener({ smio: s.smio, onNotice: why => calls.push(why), idleMs: 80, retryMs: [10] }).start()
  await until(() => s.connections() >= 2)
  await until(() => calls.filter(c => c === 'connect').length >= 2)
  await live.stop()
  await s.close()
})

test('stop ends it for good', async () => {
  const s = await server((res) => { open(res) })
  const live = createLiveListener({ smio: s.smio, onNotice: () => {}, retryMs: [10] }).start()
  await until(() => live.status().state === 'live')
  await live.stop()
  const seen = s.connections()
  await new Promise(r => setTimeout(r, 100))
  assert.equal(s.connections(), seen)
  assert.equal(live.status().state, 'stopped')
  await s.close()
})

test('a failing sweep does not take the stream down', async () => {
  const s = await server((res) => { open(res); res.write('event: notice\ndata: {}\n\n') })
  let n = 0
  const live = createLiveListener({ smio: s.smio, debounceMs: 10, onNotice: () => { n++; throw new Error('boom') } }).start()
  await until(() => n >= 2)
  assert.equal(live.status().state, 'live')
  assert.equal(s.connections(), 1)
  await live.stop()
  await s.close()
})
