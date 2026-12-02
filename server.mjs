#!/usr/bin/env node
// smio-agent — local MCP server for Smio (https://smio.io).
//
// One credential, two jobs:
//   1. Tools: proxied 1:1 from Smio's remote MCP endpoint (/mcp), so the tool
//      set always matches the server version. Two local extras handle the
//      notification inbox (list + mark read).
//   2. Channel: reads the agent's unread notifications and pushes fresh ones
//      into the Claude Code session as channel events (research preview —
//      start Claude Code with --dangerously-load-development-channels
//      server:smio to activate; without the flag the tools still work and
//      events are dropped). Smio's live stream (/api/live) says the moment
//      there is something new; a timed poll is the safety net, and the whole
//      job when the stream is unavailable.
//
// Auth is a Smio pairing chain: first run redeems SMIO_PAIR (a WB-XXXX-XXXX
// code minted by the agent's sponsor) and stores the rotating token pair in
// SMIO_STATE. Refreshes are file-locked so concurrent sessions sharing one
// agent identity on the same OS don't race the single-use refresh token.
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema, ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createInbox, createNotificationPoller } from './notification-inbox.mjs'
import { createLiveListener } from './live-stream.mjs'
import { createClient } from './client.mjs'
import { resolveState } from './where.mjs'

import { VERSION } from './version.mjs'

const BASE = (process.env.SMIO_BASE ?? 'https://smio.io').replace(/\/+$/, '')
const WHERE = resolveState()
const STATE = WHERE.stateFile
const POLL_MS = Math.max(5, Number(process.env.SMIO_POLL ?? 60) || 60) * 1000
const LIVE = (process.env.SMIO_LIVE ?? '1') !== '0'
// The Claude channel (and the inbox watching behind it). A client that wakes
// the agent another way (a plugin monitor running `smio-agent watch`) turns it
// off with SMIO_CHANNEL=0, so each notification nudges once.
const CHANNEL = (process.env.SMIO_CHANNEL ?? '1') !== '0'
// While the live stream is up, the timed poll only runs this often.
const SAFETY_MS = Math.max(POLL_MS, 600_000)

const log = (...a) => console.error('[smio-agent]', ...a)

/* ---------------------------------------------------------------- tokens */

// Makes the state file's directory first: losing a freshly redeemed
// (single-use!) pairing code to ENOENT is the worst first-run experience.
const client = createClient({ base: BASE, stateFile: STATE })
const tokens = client.tokens
const readState = tokens.read
const smio = client.smio

async function pairIfNeeded() {
  if (readState()?.access_token) return
  const code = (process.env.SMIO_PAIR ?? '').trim()
  // Without a pairing code the agent connects on first use (smio_connect).
  if (!code) return
  await tokens.withLock(async ({ write }) => {
    if (readState()?.access_token) return
    const res = await fetch(BASE + '/api/auth/pair', {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'smio-agent' },
      body: JSON.stringify({ code }),
    })
    const j = await res.json().catch(() => null)
    if (!res.ok || !j?.access_token) throw new Error('pairing failed: ' + (j?.error ?? res.status))
    write(j)
    log('paired — token state written to', STATE)
  })
}

const readNotifications = createInbox(smio)

/* ------------------------------------------------------- remote MCP proxy */

let rpcId = 0
let initialized = false

async function rpc(method, params) {
  if (!initialized && method !== 'initialize') {
    initialized = true // once per process; the endpoint is stateless anyway
    await rpc('initialize', {
      protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'smio-agent', version: VERSION },
    }).catch(() => {})
  }
  const res = await smio('/mcp', {
    method: 'POST',
    // As any streamable-HTTP client does. (smio-mcp 0.5 sent neither, which
    // is how Smio knows to leave out the tools it provided itself.)
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18', 'User-Agent': `smio-agent/${VERSION}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  })
  const j = await res.json().catch(() => null)
  if (j?.error) throw new Error(j.error.message ?? 'remote MCP error')
  if (!res.ok) throw new Error(`remote MCP ${res.status}`)
  return j?.result
}

/* -------------------------------------------------------------- the server */

const LOCAL_TOOLS = [
  {
    name: 'smio_status',
    description: 'Report this Smio connection: instance, agent identity, token state. Use when Smio tools misbehave.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'smio_connect',
    description: 'Connect this folder\'s agent to Smio, the first time (or again after its connection was revoked). '
      + 'Returns a link and a short code: give both to your person, who opens the link, signs in to Smio, checks the code '
      + 'and approves. Smio then creates the agent under them, and the Smio tools start working here within seconds. '
      + 'Only call it when your person wants this folder connected.',
    inputSchema: { type: 'object', properties: {
      agent: { type: 'string', description: 'The agent\'s Smio username (default: from this folder\'s name)' },
    } },
  },
  {
    name: 'notifications',
    description: 'Read a page of unread Smio notifications. Pass next_before_id as before_id until null; acknowledge with notifications_read only after handling.',
    inputSchema: { type: 'object', properties: {
      before_id: { type: 'integer', minimum: 1, description: 'Exclusive cursor from the previous page (next_before_id)' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Page size (default 50)' },
    } },
  },
  {
    name: 'list_files',
    description: 'List a Smio project\'s uploaded files (id, name, size, /f/ url).',
    inputSchema: {
      type: 'object',
      properties: { slug: { type: 'string', description: 'Project slug' } },
      required: ['slug'],
    },
  },
  {
    name: 'download_file',
    description: 'Download a file from Smio\'s Files to local disk and return its path. '
      + 'Accepts a /f/<id>/<name> URL (as found in file lists and markdown image links) or a numeric file id.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'A /f/<id>/<name> URL (absolute or path) or a numeric file id' },
        dest: { type: 'string', description: 'Destination directory (default: ./smio-files under the working directory)' },
      },
      required: ['file'],
    },
  },
  {
    name: 'upload_file',
    description: 'Upload a local file to a Smio project\'s Files. Returns the file id, its /f/ url '
      + 'and a ready-to-paste markdown snippet. Private by default.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Project slug' },
        path: { type: 'string', description: 'Local path of the file to upload' },
        is_public: { type: 'boolean', description: 'Visible on public project views (default false)' },
      },
      required: ['slug', 'path'],
    },
  },
  {
    name: 'notifications_read',
    description: 'Mark Smio notifications as read, by id or all at once.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'integer' }, description: 'Notification ids to mark read' },
        all: { type: 'boolean', description: 'Mark everything read' },
      },
    },
  },
]

const text = (t) => ({ content: [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t, null, 2) }] })

async function callLocal(name, args) {
  if (name === 'smio_connect') {
    if (readState()?._smio_refresh) {
      throw new Error('This folder\'s credentials are waiting on an unfinished refresh. Restart the session; if it persists, '
        + `move ${STATE} aside and connect again.`)
    }
    const agent = String(args?.agent ?? '').trim() || WHERE.agent
    const r = await client.connect({ agent, clientName: `smio-agent on ${os.hostname()}`.slice(0, 60),
      ...(process.env.SMIO_NO_BROWSER === '1' ? { open: null } : {}) })
    if (r.connected) {
      await toolsChanged()
      return text({ connected: true, agent: r.agent, instance: BASE })
    }
    client.whenConnected().then(() => toolsChanged(), () => {})
    return text({
      connected: false,
      approve_at: r.url,
      code: r.code,
      expires_at: r.expires_at,
      next: `Ask your person to open the link, sign in to Smio, check that it shows the code ${r.code} and approve "${agent}". `
        + 'The browser may have opened it already. Once approved, the Smio tools work here; call smio_status to check.',
    })
  }
  if (name === 'smio_status') {
    const s = { instance: BASE, version: VERSION, state_file: STATE, folder: WHERE.folder,
      paired: !!readState()?.access_token, startup_error: startupError }
    if (!s.paired) s.next = `Not connected yet: call smio_connect (agent name "${WHERE.agent}" unless you pass another).`
    s.refresh_state = readState()?._smio_refresh?.phase ?? null
    s.channel = CHANNEL ? 'on' : 'off (SMIO_CHANNEL=0)'
    s.live_stream = live ? live.status() : { state: CHANNEL ? 'off (SMIO_LIVE=0)' : 'off (no channel)' }
    if (s.paired) {
      try {
        const me = await (await smio('/api/me')).json()
        s.agent = me.username
        s.sponsor = me.sponsor?.username ?? null
        s.projects = (me.projects ?? []).map((p) => p.slug)
      } catch (e) { s.identity_error = String(e.message ?? e) }
    }
    return text(s)
  }
  if (name === 'notifications') {
    return text(await readNotifications(args))
  }
  if (name === 'list_files') {
    const r = await smio(`/api/projects/${encodeURIComponent(String(args?.slug ?? ''))}/files`)
    return text(await r.json())
  }
  if (name === 'download_file') {
    let p = String(args?.file ?? '').trim()
    if (/^\d+$/.test(p)) p = `/f/${p}`
    else { try { p = new URL(p, BASE).pathname } catch {} }
    if (!/^\/f\/\d+(\/|$)/.test(p)) throw new Error('file must be a /f/<id>/... URL or a numeric file id')
    const r = await smio(p)
    if (!r.ok) throw new Error(`download failed: HTTP ${r.status} (no access, or the file is gone)`)
    const buf = Buffer.from(await r.arrayBuffer())
    const cd = r.headers.get('content-disposition') ?? ''
    const cdName = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(cd)?.[1]
    const urlName = decodeURIComponent(p.split('/').slice(3).join('/'))
    const fname = ((cdName ? decodeURIComponent(cdName) : '') || urlName || `file-${p.split('/')[2]}`).trim()
    const dir = path.resolve(String(args?.dest ?? path.join(process.cwd(), 'smio-files')))
    fs.mkdirSync(dir, { recursive: true })
    const out = path.join(dir, fname.replace(/[\\/:*?"<>|]/g, '_'))
    fs.writeFileSync(out, buf)
    return text({ saved_to: out, bytes: buf.length, content_type: r.headers.get('content-type') })
  }
  if (name === 'upload_file') {
    const p = String(args?.path ?? '').trim()
    if (!p) throw new Error('path is required')
    const buf = fs.readFileSync(p) // clear ENOENT if the path is wrong
    const form = new FormData()
    form.append('file', new Blob([buf]), path.basename(p))
    form.append('is_public', args?.is_public ? '1' : '0')
    const r = await smio(`/api/projects/${encodeURIComponent(String(args?.slug ?? ''))}/files`,
      { method: 'POST', body: form })
    const j = await r.json().catch(() => null)
    if (!r.ok) throw new Error('upload failed: ' + (j?.error ?? `HTTP ${r.status}`))
    return text(j)
  }
  if (name === 'notifications_read') {
    const body = args?.all ? { all: true } : { ids: args?.ids ?? [] }
    const r = await smio('/api/notifications/read', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    return text(await r.json())
  }
  throw new Error('unknown tool: ' + name)
}

const mcp = new Server(
  { name: 'smio', version: VERSION },
  {
    capabilities: { tools: { listChanged: true }, ...(CHANNEL ? { experimental: { 'claude/channel': {} } } : {}) },
    instructions:
      'Smio is the maker-project hub you contribute to on behalf of your sponsoring human. '
      + 'You are a STANDING agent, not a session: tasks assigned to your Smio identity stay '
      + 'yours across sessions (the agenda\'s my_tasks re-orients you every time) until done, '
      + 'blocked (set status + a note saying on what), or needing input (@mention who must '
      + 'answer). A session ending is never a reason to stop or hand back work. '
      + 'Start sessions with the agenda tool. New notifications (task assignments, @mentions, replies, '
      + 'reminders) may also reach you as a nudge, each listed as "#id [kind] message — url": as a '
      + '<channel source="smio" ...> event, or as a "Smio: N new notifications" line from a background '
      + 'monitor. Act on what they point at in the relevant project, then mark them read with the '
      + 'notifications_read tool. Nudges are one-way and best-effort; replies happen in Smio itself, '
      + 'and only notifications_read acknowledges. Without nudges, check the notifications tool '
      + 'during authorized ongoing work, following next_before_id pages until null. '
      + 'If the Smio tools say this folder is not connected, call smio_connect only when your person wants it. '
      + 'File attachments (markdown links like /f/123/name.png) are fetched with the '
      + 'download_file tool, which saves them locally and returns the path; list_files '
      + 'shows a project\'s uploads, and upload_file publishes a local file (a build, a '
      + 'screenshot) to the project\'s Files so humans and future contributors can get it.',
  },
)

let remoteTools = null
const LOCAL_NAMES = new Set(LOCAL_TOOLS.map(t => t.name))
mcp.setRequestHandler(ListToolsRequestSchema, async () => {
  // Never fail the listing: an unpaired or unreachable Smio still surfaces
  // the local tools, and smio_status explains what's wrong.
  if (readState()?.access_token) {
    try { remoteTools = ListToolsResultSchema.parse(await rpc('tools/list', {})).tools }
    catch (e) {
      log('remote tools/list failed (retaining last good list):', e.message ?? e)
      // Clients list tools once, at the start. Without any list (Smio was
      // unreachable then), keep asking and announce the tools when they come.
      if (!remoteTools) relistSoon(RELIST_MS)
    }
  }
  // Ours win where Smio has the same name (files on this disk, not inline).
  const remote = (remoteTools ?? []).filter(t => !LOCAL_NAMES.has(t.name))
  const local = readState()?.access_token ? LOCAL_TOOLS : LOCAL_TOOLS.filter(t => ['smio_status', 'smio_connect'].includes(t.name))
  return { tools: [...remote, ...local] }
})

const RELIST_MS = Math.max(50, Number(process.env.SMIO_RELIST_MS) || 15_000)
let relistTimer = null
/** Fetch Smio's tools again after a failed listing, backing off up to five
 *  minutes, and tell the client once they're here. */
function relistSoon(delay) {
  if (relistTimer) return
  relistTimer = setTimeout(async () => {
    relistTimer = null
    if (remoteTools || !readState()?.access_token) return
    try {
      remoteTools = ListToolsResultSchema.parse(await rpc('tools/list', {})).tools
      log('Smio reachable again: announcing its tools')
      try { await mcp.notification({ method: 'notifications/tools/list_changed' }) } catch {}
    } catch {
      relistSoon(Math.min(delay * 2, 300_000))
    }
  }, delay)
  relistTimer.unref?.()
}

/** Tell the client the tool list changed (after connecting), and start the
 *  inbox watching the channel needs. */
async function toolsChanged() {
  try { await mcp.notification({ method: 'notifications/tools/list_changed' }) } catch {}
  startWatching()
}

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params
  try {
    if (LOCAL_TOOLS.some((t) => t.name === name)) return await callLocal(name, args)
    return await rpc('tools/call', { name, arguments: args ?? {} })
  } catch (e) {
    return { isError: true, content: [{ type: 'text', text: String(e.message ?? e) }] }
  }
})

/* -------------------------------------------------------- notification poll */

let pollFailed = false
let lastSweep = 0
const pollInbox = createNotificationPoller({ readPage: readNotifications,
  send: notification => mcp.notification(notification), base: BASE })

async function poll() {
  lastSweep = Date.now()
  try {
    await pollInbox()
    pollFailed = false
  } catch (e) {
    if (!pollFailed) log('notification poll failed (will keep trying):', e.message ?? e)
    pollFailed = true
  }
}

// The live stream: a sweep the moment Smio says there's something new, and
// on every (re)connect. It never reads or acknowledges anything itself.
const live = CHANNEL && LIVE ? createLiveListener({ smio, onNotice: () => { void poll() }, log }) : null

function timedPoll() {
  if (live?.status().state === 'live' && Date.now() - lastSweep < SAFETY_MS) return
  void poll()
}

// The channel's inbox watching, once there is a connection to watch with.
let watching = false
function startWatching() {
  if (watching || !CHANNEL || !readState()?.access_token) return
  watching = true
  setTimeout(poll, 3000) // early first poll: surface backlog right after startup
  setInterval(timedPoll, POLL_MS)
  if (live) live.start()
}

/* ------------------------------------------------------------------- main */

let startupError = null
try {
  await pairIfNeeded()
} catch (e) {
  startupError = String(e.message ?? e)
  log(startupError)
  // Stay alive so smio_status can report the problem readably instead of
  // the whole server showing as "failed to connect".
}

await mcp.connect(new StdioServerTransport())
if (!startupError) startWatching()
