#!/usr/bin/env node
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import fs from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import { promisify, parseArgs } from 'node:util'
import { smioOrigin } from './setup.mjs'

const exec = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
export function isSmio(server, base = 'https://smio.io') {
  const t = server.transport ?? {}
  return /smio/i.test(server.name) || Object.keys(t.env ?? {}).some(k => k.startsWith('SMIO_'))
    || [t.command, ...(t.args ?? [])].some(v => typeof v === 'string' && /smio-(mcp|agent)/i.test(v))
    || (() => { try { return ['smio.io', new URL(base).hostname].includes(new URL(t.url).hostname) } catch { return false } })()
}
export function launchOverrides({ servers, state, base = 'https://smio.io', node = process.execPath, server = path.join(here, 'server.mjs'), disable = [], key = 'gjetar_smio' }) {
  if (servers.some(s => s.name === key)) throw new Error('Reserved MCP name collision')
  const names = new Set([...servers.filter(s => isSmio(s, base)).map(s => s.name), ...disable])
  const args = []
  for (const name of names) {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error('Unsupported MCP alias; rename it before using this launcher')
    args.push('-c', `mcp_servers.${name}.enabled=false`)
  }
  const q = JSON.stringify
  args.push('-c', `mcp_servers.${key}={command=${q(node)},args=[${q(server)}],enabled=true,startup_timeout_sec=30,tool_timeout_sec=60,env={SMIO_STATE=${q(state)},SMIO_BASE=${q(base)},SMIO_PAIR=""}}`)
  return { key, args, disabled: [...names] }
}

export async function preflight({ codex, state, base = 'https://smio.io', disable = [], cwd = process.cwd(), env = process.env }) {
  base = smioOrigin(base)
  if (!path.isAbsolute(codex) || /\.(cmd|bat)$/i.test(codex)) throw new Error('--codex requires an absolute native executable path (not a shell shim)')
  if (!path.isAbsolute(state)) throw new Error('--state requires an absolute path')
  const read = async args => {
    try { return JSON.parse((await exec(codex, args, { cwd, env, windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 })).stdout) }
    catch { throw new Error('Codex MCP preflight failed; check configuration with codex mcp list --json in this project') }
  }
  const servers = await read(['mcp', 'list', '--json'])
  if (!Array.isArray(servers)) throw new Error('Unsupported Codex MCP list response')
  const launch = launchOverrides({ servers, state, base, disable })
  const effective = await read([...launch.args, 'mcp', 'list', '--json'])
  const selected = effective.find(s => s.name === launch.key)
  if (!selected?.enabled || selected.transport?.type !== 'stdio'
      || selected.transport.command !== process.execPath
      || JSON.stringify(selected.transport.args) !== JSON.stringify([path.join(here, 'server.mjs')])
      || selected.transport.env?.SMIO_STATE !== state
      || selected.transport.env?.SMIO_BASE !== base
      || selected.transport.env?.SMIO_PAIR !== ''
      || effective.some(s => s.enabled && s.name !== launch.key && (isSmio(s, base) || launch.disabled.includes(s.name)))) throw new Error('Codex did not apply the isolated MCP configuration; launch stopped')
  return launch
}

export function requireLocalCredentials(state) {
  let saved
  try { saved = JSON.parse(fs.readFileSync(state, 'utf8')) } catch {}
  if (typeof saved?.access_token !== 'string' || !saved.access_token || typeof saved?.refresh_token !== 'string' || !saved.refresh_token) {
    throw new Error('Missing or unreadable Smio credentials. Run the setup step first.')
  }
  // Identity was verified by setup. Outages and refresh errors are reported by
  // the MCP server; they must not prevent offline work in the interactive CLI.
}

async function main() {
  const { values } = parseArgs({ options: {
    codex: { type: 'string' }, state: { type: 'string' }, agent: { type: 'string' },
    base: { type: 'string', default: 'https://smio.io' }, session: { type: 'string' },
    first: { type: 'boolean' }, check: { type: 'boolean' }, disable: { type: 'string', multiple: true },
  } })
  if (!values.codex || !values.state || !values.agent) throw new Error('--codex, --state and --agent are required')
  if (!values.check && !values.first && !values.session) throw new Error('Specify --first or an explicit --session name/UUID; no implicit latest session')
  if (values.first && values.session) throw new Error('Use --first or --session, not both')
  const launch = await preflight(values)
  console.log(`Smio launch isolation verified; ${launch.disabled.length} conflicting registration(s) disabled for this launch only.`)
  if (values.check) return
  requireLocalCredentials(values.state)
  if (values.first) console.log(`First launch: run /rename ${values.agent}, then send your first request before restarting. Codex does not save an empty named session.`)
  const args = [...launch.args, ...(values.first ? [] : ['resume', values.session])]
  const child = spawn(values.codex, args, { stdio: 'inherit', shell: false, env: { ...process.env, SMIO_PAIR: '' } })
  child.on('error', () => { console.error('Codex launch failed'); process.exitCode = 1 })
  child.on('exit', (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0)
    if (code && !values.first) console.error('If the named session does not exist, explicitly run gjetar fresh <agent-id>, then /rename and send your first request before restarting. No automatic fallback was used.')
  })
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch(e => { console.error(e.message); process.exitCode = 1 })
