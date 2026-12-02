// A page is also the manual tool's unit of work: never return an unbounded inbox.
export function createInbox(smio) {
  return async function readPage({ before_id, limit = 50 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('limit must be an integer from 1 to 100')
    if (before_id !== undefined && (!Number.isSafeInteger(before_id) || before_id < 1)) {
      throw new Error('before_id must be a positive integer')
    }
    const query = new URLSearchParams({ unread: '1', limit: String(limit) })
    if (before_id !== undefined) query.set('before_id', String(before_id))
    const res = await smio('/api/notifications?' + query, { signal: AbortSignal.timeout(30_000) })
    if (!res.ok) throw new Error(`notification fetch failed: HTTP ${res.status}`)
    const page = await res.json()
    if (!Array.isArray(page?.items)) throw new Error('invalid notification page')
    let previous = before_id ?? Infinity
    for (const item of page.items) {
      if (!Number.isSafeInteger(item.id) || item.id < 1 || item.id >= previous) {
        throw new Error('notification pagination did not advance; the backend must support exclusive before_id')
      }
      previous = item.id
    }
    // Older backends omit next_before_id. A full page warrants another fetch;
    // reject non-advancing results above rather than silently losing backlog.
    const next = page.next_before_id === undefined
      ? (page.items.length === limit ? page.items.at(-1).id : null)
      : page.next_before_id
    if (next !== null && (!Number.isSafeInteger(next) || next < 1 || !page.items.length || next !== previous)) {
      throw new Error('invalid notification next_before_id')
    }
    return { ...page, next_before_id: next }
  }
}

export function createNotificationPoller({ readPage, send, base, maxPages = 5, deliverBatch }) {
  if (maxPages < 2) throw new Error('maxPages must allow both the head and backlog')
  const emitted = new Set()
  let active = null
  let resume = null

  async function deliver(page) {
    const fresh = page.items.filter(n => !emitted.has(n.id))
    if (!fresh.length) return
    if (deliverBatch) {
      await deliverBatch(fresh, page.unread)
      fresh.forEach(n => emitted.add(n.id))
      return
    }
    const lines = fresh.map(n => `#${n.id} [${n.kind}] ${n.message}${n.path ? ' — ' + base + n.path : ''}`)
    await send({
      method: 'notifications/claude/channel',
      params: {
        content: `${fresh.length} new Smio notification${fresh.length > 1 ? 's' : ''} (${page.unread} unread total):\n` + lines.join('\n'),
        meta: { unread: String(page.unread), fresh: String(fresh.length) },
      },
    })
    // A successful send is only a nudge, never a read/processing acknowledgement.
    fresh.forEach(n => emitted.add(n.id))
  }

  async function sweep() {
    // Always look for new work at the head, but reserve the remaining budget
    // for the interrupted tail so a busy head cannot starve old unread items.
    const head = await readPage({ limit: 20 })
    await deliver(head)
    resume ??= head.next_before_id
    for (let pages = 1; resume !== null && pages < maxPages; pages++) {
      const page = await readPage({ limit: 20, before_id: resume })
      await deliver(page)
      resume = page.next_before_id
    }
  }

  return function poll() {
    if (!active) active = sweep().finally(() => { active = null })
    return active
  }
}
