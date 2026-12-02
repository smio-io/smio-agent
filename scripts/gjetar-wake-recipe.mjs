#!/usr/bin/env node
import { parseArgs } from 'node:util'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const usage = 'Usage: node scripts/gjetar-wake-recipe.mjs --codex ABSOLUTE_EXECUTABLE --state ABSOLUTE_FILE --thread EXACT_UUID [--wsl-distro Ubuntu] [--format json|command] [--id WORKER_ID (required for command)] [--gjetar-script ABSOLUTE_SCRIPT] [--gjetar-node ABSOLUTE_EXECUTABLE]'
function fail(message) { console.error(message); console.error(usage); process.exit(1) }
let values
try { ({ values } = parseArgs({ options: {
  codex: { type: 'string' }, state: { type: 'string' }, thread: { type: 'string' },
  'wsl-distro': { type: 'string' },
  'gjetar-script': { type: 'string' },
  'gjetar-node': { type: 'string' },
  id: { type: 'string' }, format: { type: 'string', default: 'json' },
} })) } catch { fail('Invalid command-line arguments') }
if (process.platform === 'win32' && values['wsl-distro']) fail('Run this generator inside Ubuntu/WSL when using --wsl-distro, so it uses Linux executable paths.')
if (!values.codex || !values.state || !path.isAbsolute(values.codex) || !path.isAbsolute(values.state)
    || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(values.thread ?? '')) {
  fail('Absolute executable/state paths and an exact thread UUID are required')
}
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const command = [process.execPath, path.join(root, 'codex-wake.mjs'), '--thread', values.thread, '--state', values.state, '--codex', values.codex]
if (values['gjetar-script']) {
  if (process.platform !== 'win32' && !path.isAbsolute(values['gjetar-script']) && !values['gjetar-node']) fail('Windows Gjetar scripts require --gjetar-node pointing to Windows node.exe through interop')
  if (!path.isAbsolute(values['gjetar-script']) && !path.win32.isAbsolute(values['gjetar-script'])) fail('--gjetar-script requires an absolute gjetar.mjs path')
  command.push('--gjetar-script', values['gjetar-script'])
}
if (values['gjetar-node']) {
  if (!path.isAbsolute(values['gjetar-node'])) fail('--gjetar-node requires an absolute executable path')
  command.push('--gjetar-node', values['gjetar-node'])
}
const entry = {
  cwd: root,
  command: values['wsl-distro'] ? ['wsl', '-d', values['wsl-distro'], '--', ...command] : command,
}
if (values.format === 'command') {
  if (!values.id || !/^[A-Za-z0-9_-]+$/.test(values.id)) fail('--id requires a Gjetar worker ID for --format command')
  const powershell = process.platform === 'win32' || !!values['wsl-distro']
  const quote = s => "'" + (powershell ? s.replaceAll("'", "''") : s.replaceAll("'", "'\\''")) + "'"
  console.log((powershell ? '& ' : '') + ['gjetar', 'add', values.id, '--cwd', entry.cwd, '--no-start', '--', ...entry.command].map(quote).join(' '))
} else if (values.format === 'json') console.log(JSON.stringify(entry, null, 2))
else fail('--format must be json or command')
