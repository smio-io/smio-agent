#!/usr/bin/env node
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { createTokenState } from './token-state.mjs'

// Only messages constructed here are safe for terminal output. Network/JSON
// errors can contain response snippets, including credentials.
class SetupError extends Error {}

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'

export function smioOrigin(base) {
  let url
  try { url = new URL(base) } catch { throw new SetupError('Invalid Smio instance URL') }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new SetupError('Use a plain Smio instance origin')
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) throw new SetupError('Smio requires HTTPS (HTTP is allowed only on loopback)')
  return url.origin
}

/** Open a link in the person's browser, without a shell. Resolves false when
 *  nothing could be started (the link is printed either way). */
export function openInBrowser(url) {
  const wsl = process.platform === 'linux' && (!!process.env.WSL_DISTRO_NAME
    || (() => { try { return /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8')) } catch { return false } })())
  const [cmd, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]]
      : wsl ? ['explorer.exe', [url]] : ['xdg-open', [url]]
  return new Promise(resolve => {
    try {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true })
      child.once('error', () => resolve(false))
      child.once('spawn', () => { child.unref(); resolve(true) })
    } catch { resolve(false) }
  })
}

const settle = p => p.then(value => ({ value }), error => ({ error }))

/** Ask Smio for an approval request under this agent's name (the OAuth
 *  device flow, Smio 4.20+). null when the instance doesn't offer it. */
async function startApproval(request, base, agent, clientName) {
  let r
  try {
    r = await request('/oauth/device_authorization', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ agent, client_name: clientName }),
    })
  } catch { return null }
  if (!r.ok) return null
  let d
  try { d = await r.json() } catch { return null }
  if (typeof d?.device_code !== 'string' || !d.device_code || typeof d.user_code !== 'string'
    || !/^[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(d.user_code) || typeof d.verification_uri_complete !== 'string') return null
  let url
  try { url = new URL(d.verification_uri_complete) } catch { return null }
  // Only ever open a page of the instance being connected to.
  if (url.origin !== base || url.pathname !== '/oauth/connect') return null
  const expiresIn = Math.min(Math.max(Number(d.expires_in) || 600, 60), 1800)
  return { device: d.device_code, code: d.user_code, url: url.href,
    interval: Math.max(3, Math.min(Number(d.interval) || 3, 30)) * 1000, expiresAt: Date.now() + expiresIn * 1000 }
}

async function waitForApproval(request, approval, signal, sleep) {
  let interval = approval.interval
  for (let last = false; ;) {
    await sleep(interval, signal)
    // One more look after the deadline: an approval in the last seconds is
    // still handed out for a little while.
    if (last) throw new SetupError('The approval link expired before it was approved. Run setup again (or restart the agent) for a new one.')
    last = Date.now() >= approval.expiresAt
    let r
    try {
      r = await request('/oauth/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: DEVICE_GRANT, device_code: approval.device }), signal,
      })
    } catch (e) { if (signal?.aborted) throw e; continue } // a network hiccup: keep waiting until the link expires
    let body = null
    try { body = await r.json() } catch {}
    if (r.ok) {
      if (typeof body?.access_token === 'string' && body.access_token && typeof body.refresh_token === 'string' && body.refresh_token) return body
      throw new SetupError('Invalid response after approval; run setup again')
    }
    const error = body?.error
    if (error === 'authorization_pending') continue
    if (error === 'slow_down') { interval += 5000; continue }
    if (error === 'access_denied') throw new SetupError('The request was declined in Smio. Nothing was saved; run setup again to retry.')
    if (error === 'expired_token') throw new SetupError('The approval link expired before it was approved. Run setup again (or restart the agent) for a new one.')
    if (error === 'invalid_grant') throw new SetupError('Smio no longer knows this request (it may have been completed already). Run setup again.')
    if (r.status === 429 || r.status >= 500) continue
    throw new SetupError(`Waiting for approval failed (HTTP ${r.status}); run setup again`)
  }
}

export async function setup({ stateFile, agent, base = 'https://smio.io',
  fetchImpl = fetch, prompt, report = () => {}, device = false, open = null, onApproval = null,
  clientName = `${process.env.GJETAR_ID ? 'Gjetar' : 'Smio setup'} on ${os.hostname()}`.slice(0, 60),
  sleep = (ms, signal) => delay(ms, undefined, { signal }) }) {
  if (!stateFile || !agent) throw new SetupError('--state and --agent are required')
  if (!path.isAbsolute(stateFile)) throw new SetupError('--state must be an absolute path on this operating system')
  if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(agent)) throw new SetupError(`"${String(agent).slice(0, 40)}" can't be a Smio username: use 2-32 lowercase letters, digits, - and _, starting with a letter or digit. Rename the agent and run setup again.`)
  base = smioOrigin(base)
  const tokens = createTokenState({ stateFile: path.resolve(stateFile), base, fetchImpl })
  let createdPair = null
  const pending = tokens.read()?._smio_refresh
  if (pending) throw new SetupError(pending.cap === 'attempt-v1' && ['inflight', 'uncertain'].includes(pending.phase)
    ? 'Saved state has a recoverable refresh attempt. Let the updated MCP server or wake worker retry it with its saved attempt; do not overwrite the state or remove the marker.'
    : 'Saved state has an unresolved refresh attempt. Resolve that connection before setup; do not overwrite or retry its old token.')
  // Every request times out after 15 s; one can also be stopped early (an
  // approval check once a pasted code has won). By hand: no AbortSignal.any in Node 18.
  const request = (route, { signal, ...opts } = {}) => {
    const stop = new AbortController()
    const timer = setTimeout(() => stop.abort(), 15_000)
    timer.unref?.()
    const onAbort = () => stop.abort()
    if (signal?.aborted) stop.abort(); else signal?.addEventListener('abort', onAbort, { once: true })
    return fetchImpl(base + route, { ...opts, redirect: 'error', signal: stop.signal })
      .finally(() => signal?.removeEventListener('abort', onAbort))
  }
  const redeem = async (code) => {
    code = code.trim().toUpperCase()
    if (!/^WB-[A-Z0-9]+-[A-Z0-9]+$/.test(code)) throw new SetupError('Invalid pairing-code format; no request sent')
    await tokens.withLock(async ({ write }) => {
      if (tokens.read()?.access_token) return
      const r = await request('/api/auth/pair', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'smio-agent' },
        body: JSON.stringify({ code }),
      })
      if (!r.ok) throw new SetupError(`Pairing failed (HTTP ${r.status}); obtain a valid code and run setup again`)
      const pair = await r.json()
      if (typeof pair.access_token !== 'string' || !pair.access_token || typeof pair.refresh_token !== 'string' || !pair.refresh_token) throw new SetupError('Invalid pairing response; setup is not ready')
      // Persist immediately: a code is single-use. A later verification outage
      // must not discard its successfully redeemed credential.
      write(pair)
      createdPair = pair
    })
  }
  if (!tokens.read()?.access_token) {
    const approval = device ? await startApproval(request, base, agent, clientName) : null
    if (approval) {
      onApproval?.({ url: approval.url, code: approval.code, expiresAt: approval.expiresAt })
      report(`Connect ${agent} to ${base}: approve it in your browser.`)
      report(`  ${approval.url}`)
      report(`  Code ${approval.code}: check that the page shows the same code. The link works for 10 minutes.`)
      if (open && await open(approval.url)) report('  Your browser should have opened the page. If it didn\'t, open the link above.')
      if (prompt) report(`  Or paste a pairing code from ${base}/agents below instead.`)
      const stop = new AbortController()
      const viaApproval = settle(waitForApproval(request, approval, stop.signal, sleep).then(pair => ({ pair })))
      const askForCode = async () => {
        for (;;) {
          const code = (await prompt({ signal: stop.signal, label: 'Pairing code instead (hidden): ' })).trim().toUpperCase()
          if (/^WB-[A-Z0-9]+-[A-Z0-9]+$/.test(code)) return code
          report('  That isn\'t a pairing code (WB-XXXX-XXXX). Still waiting for the approval.')
        }
      }
      const viaCode = prompt ? settle(askForCode().then(code => ({ code }))) : new Promise(() => {})
      let first
      try { first = await Promise.race([viaApproval, viaCode]) } finally { stop.abort() }
      if (first.error) throw first.error
      if (first.value.code !== undefined) {
        await redeem(first.value.code)
      } else {
        const pair = first.value.pair
        await tokens.withLock(async ({ write }) => {
          if (tokens.read()?.access_token) throw new SetupError('Another setup connected this state file meanwhile. Approved connection not saved; its sponsor can revoke the extra connection on the Agents page.')
          delete pair._smio_refresh
          write(pair)
          createdPair = pair
        })
        const sponsor = typeof pair.sponsor?.username === 'string' && /^[a-z0-9_-]{1,80}$/i.test(pair.sponsor.username) ? pair.sponsor.username : null
        report(`Approved in Smio${sponsor ? `: ${agent}, sponsored by ${sponsor}` : ''}.`)
      }
    } else {
      report(`Connect ${agent} to ${base}. Open ${base}/agents → New agent → Create and show pairing code. To reconnect an existing agent, open it on the Agents page → Connection → New pairing code.`)
      if (!prompt) throw new SetupError('Setup needs an interactive terminal. Open the agent terminal and run setup again.')
      await redeem(await prompt({}))
    }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = tokens.read()?.access_token
    const r = await request('/api/me', { headers: { Authorization: `Bearer ${token}` } })
    if (r.status === 401 && attempt === 0) { await tokens.refresh(token); continue }
    if (!r.ok) throw new SetupError(`Identity verification failed (HTTP ${r.status}); saved credentials retained, setup is not ready`)
    const me = await r.json()
    if (me.username !== agent) {
      let quarantined = null
      const actual = typeof me.username === 'string' && /^[a-z0-9_-]{1,80}$/i.test(me.username) ? me.username : 'unknown-agent'
      if (createdPair && token === createdPair.access_token) await tokens.withLock(async () => {
        const current = tokens.read()
        // Never move an existing credential or another process's replacement.
        if (current?.access_token !== createdPair.access_token || current?.refresh_token !== createdPair.refresh_token || current?._smio_refresh) return
        const source = path.join(fs.realpathSync(path.dirname(stateFile)), path.basename(stateFile))
        quarantined = `${source}.wrong-${actual}-${randomUUID()}.json`
        fs.renameSync(source, quarantined)
      })
      if (quarantined) throw new SetupError(`That code belongs to ${actual}, not ${agent}. Its credentials were moved to ${quarantined}. Run setup again with ${agent}'s code. The sponsor can revoke the extra connection on ${base}/agents → ${actual} → Connection.`)
      throw new SetupError(`Identity mismatch: expected ${agent}, received ${actual}; saved credentials retained. Use the correct agent/state path; do not overwrite another agent's state.`)
    }
    report(`Connected and verified as ${agent}.`)
    return me
  }
  throw new SetupError('Identity verification failed')
}

const USAGE = 'Usage: node setup.mjs --agent NAME --state ABSOLUTE_PATH [--base https://smio.io] [--code] [--no-browser]\n'
  + '  Without --code, a new agent is approved in the browser (Smio 4.20+); a pairing code can still be pasted.'

export async function main() {
  let values
  try {
    ({ values } = parseArgs({ args: process.argv.slice(2), options: {
      state: { type: 'string' }, agent: { type: 'string' }, base: { type: 'string' },
      code: { type: 'boolean' }, 'no-browser': { type: 'boolean' },
    } }))
  } catch { throw new SetupError(USAGE) }
  if (!values.state || !values.agent) throw new SetupError(USAGE)
  const opts = { stateFile: values.state, agent: values.agent, ...(values.base ? { base: values.base } : {}),
    device: !values.code, open: values['no-browser'] ? null : openInBrowser }
  opts.report = message => console.log(message)
  if (process.stdin.isTTY && process.stdout.isTTY) opts.prompt = async ({ signal, label = 'Pairing code (hidden): ' } = {}) => {
    // Suppress readline echo, including pasted codes. No argv/env/config secret.
    const output = new Writable({ write(chunk, encoding, done) { done() } })
    const rl = createInterface({ input: process.stdin, output, terminal: true })
    const cancellation = new AbortController()
    let byPerson = false
    const superseded = () => cancellation.abort()
    signal?.addEventListener('abort', superseded)
    rl.on('SIGINT', () => { byPerson = true; cancellation.abort() })
    rl.on('close', () => { if (!signal?.aborted) byPerson = true; cancellation.abort() })
    process.stdout.write(label)
    try { return await rl.question('', { signal: cancellation.signal }) }
    catch (e) {
      if (e.name === 'AbortError' && byPerson) throw new SetupError('Cancelled; nothing was saved.')
      throw e
    }
    finally { signal?.removeEventListener('abort', superseded); rl.close(); process.stdout.write('\n') }
  }
  await setup(opts)
  // An approval wins over an unanswered prompt; nothing else keeps us alive.
  process.stdin.pause()
}
// Run as a script only by its own name: inside the bundled smio-agent.mjs every
// module shares one import.meta.url.
if (process.argv[1] && path.basename(process.argv[1]) === 'setup.mjs'
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(e => { console.error(`Smio setup: ${safeSetupMessage(e)}`); process.exitCode = 1 })
}

export function safeSetupMessage(error) {
  return error instanceof SetupError ? error.message : 'Setup did not complete. Check connectivity and credential state; credentials and server responses are not printed.'
}
