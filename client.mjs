// An authenticated connection to Smio, shared by the MCP server and the
// watcher: one credentials file, refreshed under its lock.
import fs from 'node:fs'
import path from 'node:path'
import { createTokenState } from './token-state.mjs'
import { setup, openInBrowser, safeSetupMessage } from './setup.mjs'

export class NotConnected extends Error {}

export function createClient({ base, stateFile, fetchImpl = fetch }) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true })
  const tokens = createTokenState({ stateFile, base, fetchImpl })
  const connected = () => !!tokens.read()?.access_token

  /** Authenticated fetch with one 401-triggered refresh and retry. */
  async function smio(pathname, opts = {}) {
    for (let attempt = 1; ; attempt++) {
      const token = tokens.read()?.access_token
      if (!token) throw new NotConnected('Not connected to Smio yet: call the smio_connect tool (it gives your person a link to approve).')
      const res = await fetchImpl(base + pathname, {
        ...opts,
        headers: { Authorization: 'Bearer ' + token, ...(opts.headers ?? {}) },
      })
      if (res.status === 401 && attempt === 1) { await tokens.refresh(token); continue }
      return res
    }
  }

  let connecting = null
  /** Starts the browser approval (once at a time). Resolves as soon as there
   *  is a link to show ({url, code}) or the agent turns out to be connected
   *  already ({connected, agent}); `done` settles when it is all over. */
  function connect({ agent, open = openInBrowser, clientName }) {
    if (connecting) return connecting.started
    let resolveStarted, rejectStarted
    const started = new Promise((resolve, reject) => { resolveStarted = resolve; rejectStarted = reject })
    const done = setup({
      stateFile, agent, base, fetchImpl, device: true, open, clientName,
      onApproval: a => resolveStarted({ url: a.url, code: a.code, expires_at: new Date(a.expiresAt).toISOString() }),
    })
    connecting = { started, done }
    done.then(
      me => resolveStarted({ connected: true, agent: me?.username ?? agent }),
      e => rejectStarted(new Error(safeSetupMessage(e))),
    ).finally(() => { connecting = null })
    return started
  }
  const whenConnected = () => connecting?.done ?? Promise.resolve()

  return { tokens, smio, connected, connect, whenConnected }
}
