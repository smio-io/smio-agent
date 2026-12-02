// Smio's live stream (GET /api/live, Server-Sent Events): a nudge the moment
// something leaves this agent a notification, so the inbox is read within a
// second instead of at the next poll.
//
// The stream carries no content and never replaces the inbox. A `notice`
// event only triggers an ordinary inbox sweep (onNotice('notice')), and so
// does every (re)connect (onNotice('connect')), which covers anything said
// while the stream was down. `change` and `presence` events, and keep-alive
// comments, only count as signs of life.
//
// The server closes the stream when the access token it was opened with
// expires; the reconnect goes through `smio()`, whose 401 handling refreshes
// the pair. A server without the stream (404, or not an event stream) means
// polling only, checked again every `unsupportedMs`.

export function createLiveListener({
  smio,
  onNotice,
  log = () => {},
  idleMs = 70_000, // the server sends a keep-alive every 25 s
  retryMs = [1_000, 2_000, 5_000, 15_000, 60_000],
  unsupportedMs = 600_000,
  healthyMs = 30_000, // a stream up this long that then ends is a normal end
  debounceMs = 250,
}) {
  let state = 'off' // off | connecting | live | retrying | unsupported | stopped
  let since = null
  let stopped = false
  let failures = 0
  let current = null
  let wake = null
  let burst = null
  let running = null

  const pause = ms => new Promise(resolve => {
    const t = setTimeout(() => { wake = null; resolve() }, ms)
    wake = () => { clearTimeout(t); wake = null; resolve() }
  })

  function nudge(why) {
    try { onNotice(why) } catch (e) { log('live stream: inbox sweep failed to start:', e.message ?? e) }
  }

  // A burst of notices (a busy thread) is one sweep.
  function notice() {
    if (burst) return
    burst = setTimeout(() => { burst = null; if (!stopped) nudge('notice') }, debounceMs)
  }

  async function once() {
    const ctrl = new AbortController()
    current = ctrl
    let watchdog
    const arm = () => {
      clearTimeout(watchdog)
      watchdog = setTimeout(() => ctrl.abort(new Error('live stream went silent')), idleMs)
    }
    arm()
    try {
      const res = await smio('/api/live', { headers: { Accept: 'text/event-stream' }, signal: ctrl.signal })
      const type = res.headers.get('content-type') ?? ''
      if (res.status === 404 || (res.ok && !type.includes('text/event-stream'))) {
        await res.body?.cancel().catch(() => {})
        return 'unsupported'
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        throw new Error(`HTTP ${res.status}`)
      }
      state = 'live'
      since = Date.now()
      nudge('connect')
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let event = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) return 'ended'
        arm()
        buffer += decoder.decode(value, { stream: true })
        let end
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end).replace(/\r$/, '')
          buffer = buffer.slice(end + 1)
          if (line === '') {
            if (event === 'notice') notice()
            event = ''
          } else if (line.startsWith('event:')) {
            event = line.slice(6).trim()
          }
        }
      }
    } finally {
      clearTimeout(watchdog)
      current = null
    }
  }

  async function run() {
    while (!stopped) {
      state = state === 'unsupported' ? state : 'connecting'
      let outcome
      let error = null
      try {
        outcome = await once()
      } catch (e) {
        outcome = 'failed'
        error = e
      }
      if (stopped) break
      const upFor = since ? Date.now() - since : 0
      since = null
      if (outcome === 'unsupported') {
        if (state !== 'unsupported') log('this Smio has no live stream: polling only')
        state = 'unsupported'
        await pause(unsupportedMs)
        continue
      }
      // A stream that was up a while had a normal life: start the backoff over.
      if (upFor >= healthyMs) failures = 0
      if (error && failures === 0) log('live stream dropped (polling covers it; reconnecting):', error.message ?? error)
      state = 'retrying'
      await pause(retryMs[Math.min(failures, retryMs.length - 1)])
      failures++
    }
    state = 'stopped'
  }

  return {
    start() {
      if (!running) { stopped = false; running = run() }
      return this
    },
    async stop() {
      stopped = true
      clearTimeout(burst)
      burst = null
      current?.abort(new Error('stopped'))
      wake?.()
      await running
      running = null
    },
    status() {
      return { state, since: since ? new Date(since).toISOString() : null }
    },
  }
}
