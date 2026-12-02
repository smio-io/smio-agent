// `smio-agent watch`: the wake-up for clients that run a background command
// and pass on what it prints (a Claude Code plugin monitor, and anything
// like it). It listens to Smio's live stream and prints ONE line whenever
// there are new notifications; the client hands that line to the agent,
// which wakes and reads its inbox with the ordinary tools.
//
// It prints nothing else on stdout, ever: every line wakes the agent. Until
// this folder is connected it waits silently; diagnostics go to stderr.
import { createClient, NotConnected } from './client.mjs'
import { createInbox, createNotificationPoller } from './notification-inbox.mjs'
import { createLiveListener } from './live-stream.mjs'
import { resolveState } from './where.mjs'

export function formatLine(fresh, unread, base) {
  const items = fresh.map(n => `#${n.id} [${n.kind}] ${n.message}${n.path ? ' — ' + base + n.path : ''}`)
  const one = s => String(s).replace(/[\r\n]+/g, ' ')
  return one(`Smio: ${fresh.length} new notification${fresh.length > 1 ? 's' : ''} (${unread} unread): `
    + items.join(' | ')
    + '. Read them with the notifications tool, act on what they point at, then mark them read with notifications_read.')
}

export async function watch({
  env = process.env, base = (env.SMIO_BASE ?? 'https://smio.io').replace(/\/+$/, ''),
  out = line => process.stdout.write(line + '\n'), log = (...a) => console.error('[smio watch]', ...a),
  fetchImpl = fetch, waitMs = 5_000, pollMs = 60_000, safetyMs = 600_000, signal,
} = {}) {
  const { stateFile } = resolveState({ env })
  const client = createClient({ base, stateFile, fetchImpl })
  const sleep = ms => new Promise(r => { const t = setTimeout(r, ms); signal?.addEventListener('abort', () => { clearTimeout(t); r() }, { once: true }) })

  // Not connected yet: wait quietly for the MCP server's smio_connect.
  while (!client.connected() && !signal?.aborted) await sleep(waitMs)
  if (signal?.aborted) return

  const readPage = createInbox(client.smio)
  const poller = createNotificationPoller({
    readPage, base,
    deliverBatch: async (fresh, unread) => out(formatLine(fresh, unread, base)),
  })
  let lastSweep = 0
  let failing = false
  let toldRevoked = false
  async function sweep() {
    lastSweep = Date.now()
    try {
      await poller()
      failing = false
    } catch (e) {
      if (e instanceof NotConnected || /refresh|401|revoked/i.test(String(e.message))) {
        if (!toldRevoked && !client.connected()) {
          toldRevoked = true
          out('Smio: this folder\'s connection to Smio has ended (revoked or expired). Call the smio_connect tool to connect again.')
        }
      } else if (!failing) log('inbox check failed (will keep trying):', e.message ?? e)
      failing = true
    }
  }
  const live = createLiveListener({ smio: client.smio, onNotice: () => { void sweep() }, log })
  live.start()
  void sweep()
  while (!signal?.aborted) {
    await sleep(pollMs)
    if (live.status().state === 'live' && Date.now() - lastSweep < safetyMs) continue
    if (client.connected()) toldRevoked = false
    await sweep()
  }
  live.stop?.()
}
