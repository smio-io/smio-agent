import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createInbox, createNotificationPoller } from '../notification-inbox.mjs'

function fixture(count = 125) {
  let items = Array.from({ length: count }, (_, i) => ({ id: count - i, kind: 'mention', message: 'test' }))
  const queries = [], sent = []
  const readPage = createInbox(async pathname => {
    const q = new URL(pathname, 'https://test').searchParams
    queries.push(Object.fromEntries(q))
    const page = items.filter(n => n.id < Number(q.get('before_id') ?? Infinity)).slice(0, Number(q.get('limit')))
    return Response.json({ items: page, unread: items.length,
      next_before_id: page.length === Number(q.get('limit')) ? page.at(-1).id : null })
  })
  const send = async n => sent.push(...[...n.params.content.matchAll(/#(\d+) \[/g)].map(m => Number(m[1])))
  return { queries, sent, readPage, send, setItems(fn) { items = fn(items) }, count: () => items.length }
}

test('manual pages reach every unread item beyond the old 50 and 100 caps', async () => {
  const f = fixture(155)
  const ids = []
  let before_id
  do {
    const page = await f.readPage({ before_id })
    assert.ok(page.items.length <= 50)
    ids.push(...page.items.map(n => n.id))
    before_id = page.next_before_id
  } while (before_id !== null)
  assert.equal(ids.length, 155)
  assert.equal(new Set(ids).size, 155)
  assert.equal(f.count(), 155) // retrieval never acknowledges
})

test('failed send stays retryable and concurrent polls share one sweep', async () => {
  const f = fixture(45)
  let fail = true
  const poll = createNotificationPoller({ readPage: f.readPage, base: 'https://test', send: async n => {
    if (fail) { fail = false; throw new Error('transport disconnected') }
    await f.send(n)
  } })
  await assert.rejects(poll(), /disconnected/)
  assert.deepEqual(f.sent, [])
  await Promise.all([poll(), poll(), poll()])
  assert.equal(f.sent.length, 45)
  assert.equal(new Set(f.sent).size, 45)
  assert.equal(f.count(), 45)
})

test('bounded sweeps keep draining old pages despite an already-emitted or busy head', async () => {
  const f = fixture(155)
  const poll = createNotificationPoller({ ...f, base: 'https://test', maxPages: 2 })
  await poll()
  assert.equal(f.queries.length, 2)
  for (let i = 0; i < 8; i++) {
    f.setItems(items => [{ id: 200 + i, kind: 'assigned', message: 'new' }, ...items])
    await poll()
  }
  assert.ok(f.sent.includes(1))
  assert.ok(f.sent.includes(207))
  assert.equal(new Set(f.sent).size, 163)
  assert.equal(f.sent.length, 163)
})

test('failed tail fetch resumes instead of repeatedly starting the backlog over', async () => {
  const f = fixture(120)
  let fail = true
  const poll = createNotificationPoller({ base: 'https://test', send: f.send, readPage: async args => {
    if (args.before_id === 81 && fail) { fail = false; throw new Error('temporary outage') }
    return f.readPage(args)
  } })
  await assert.rejects(poll(), /outage/)
  await poll()
  assert.equal(f.sent.length, 120)
  assert.equal(new Set(f.sent).size, 120)
})

test('concurrent mark-reads do not skip remaining old ids; next head catches inserts', async () => {
  const f = fixture(75)
  let changed = false
  const poll = createNotificationPoller({ base: 'https://test', readPage: f.readPage, send: async n => {
    await f.send(n)
    if (!changed) {
      changed = true
      f.setItems(items => [{ id: 100, kind: 'mention', message: 'new' }, ...items.filter(x => x.id !== 50)])
    }
  } })
  await poll(); await poll()
  assert.ok(f.sent.includes(1) && f.sent.includes(100))
  assert.ok(!f.sent.includes(50))
  assert.equal(new Set(f.sent).size, 75)
})

test('HTTP errors, invalid arguments, and a backend ignoring the cursor are explicit', async () => {
  const bad = createInbox(async () => new Response('', { status: 503 }))
  await assert.rejects(bad(), /503/)
  await assert.rejects(bad({ limit: 101 }), /limit/)
  await assert.rejects(bad({ before_id: -1 }), /before_id/)
  const old = createInbox(async () => Response.json({ unread: 1, items: [{ id: 20 }] }))
  await assert.rejects(old({ before_id: 20 }), /did not advance/)
})
