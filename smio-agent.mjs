#!/usr/bin/env node
// smio-agent: one program, several jobs.
//
//   smio-agent                 the MCP server (stdio), for Claude Code, Codex,
//                            GitHub Copilot or any MCP client
//   smio-agent watch           prints one line whenever there are new Smio
//                            notifications (a Claude Code plugin monitor)
//   smio-agent connect         connects this folder's agent in a terminal
//                            (browser approval), instead of smio_connect
//   smio-agent codex-wake      hands new notifications to a running Codex
//                            session (codex queue)
//   smio-agent --version
//
// Credentials: one agent per working folder, in ~/.smio/folders/ (or the
// file SMIO_STATE names). See README.md.
import path from 'node:path'
import { VERSION } from './version.mjs'
import { resolveState } from './where.mjs'

const [cmd, ...rest] = process.argv.slice(2)

if (cmd === '--version' || cmd === 'version') {
  console.log(VERSION)
} else if (cmd === 'watch') {
  // --folder: the project folder, when the client starts us elsewhere.
  const i = rest.indexOf('--folder')
  if (i >= 0 && rest[i + 1]) process.env.SMIO_FOLDER = rest[i + 1]
  const { watch } = await import('./watch.mjs')
  await watch()
} else if (cmd === 'connect') {
  const { main, safeSetupMessage } = await import('./setup.mjs')
  const where = resolveState()
  const has = flag => rest.some(a => a === flag || a.startsWith(flag + '='))
  const args = [...rest]
  if (!has('--agent')) args.push('--agent', where.agent)
  if (!has('--state')) args.push('--state', where.stateFile)
  if (!has('--base') && process.env.SMIO_BASE) args.push('--base', process.env.SMIO_BASE)
  process.argv = [process.argv[0], path.resolve(process.argv[1]), ...args]
  await main().catch(e => { console.error(`Smio connect: ${safeSetupMessage(e)}`); process.exitCode = 1 })
} else if (cmd === 'codex-wake') {
  process.argv = [process.argv[0], path.resolve(process.argv[1]), ...rest]
  const { main } = await import('./codex-wake.mjs')
  await main().catch(error => { console.error('[smio-codex-wake]', error.message); process.exitCode = 1 })
} else if (cmd === undefined || cmd === 'serve') {
  await import('./server.mjs')
} else {
  console.error(`smio-agent ${VERSION}: unknown command "${cmd}". Commands: (none) | watch | connect | codex-wake | --version`)
  process.exitCode = 2
}
