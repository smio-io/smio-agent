#!/usr/bin/env node
// Run once on the agent's OS. Prints a template, never edits user configuration.
import { parseArgs } from 'node:util'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const { values } = parseArgs({ options: {
  codex: { type: 'string' }, 'state-dir': { type: 'string' },
  'wsl-distro': { type: 'string' },
} })
if (process.platform === 'win32' && values['wsl-distro']) {
  console.error('Run this generator inside Ubuntu/WSL when using --wsl-distro, so it uses Linux executable paths.')
  process.exit(1)
}
if (!values.codex || !values['state-dir'] || !path.isAbsolute(values.codex) || !path.isAbsolute(values['state-dir'])) {
  console.error('Usage: node scripts/gjetar-recipe.mjs --codex ABSOLUTE_EXECUTABLE --state-dir ABSOLUTE_DIRECTORY [--wsl-distro Ubuntu]')
  process.exit(1)
}
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const state = path.join(values['state-dir'], '{id}.json')
const wrap = args => values['wsl-distro'] ? ['wsl', '-d', values['wsl-distro'], '--cd', '{cwd}', '--', ...args] : args
const launch = [process.execPath, path.join(root, 'launch-codex.mjs'), '--codex', values.codex, '--agent', '{id}', '--state', state]
console.log(JSON.stringify({
  note: 'First time: enter the Smio pairing code, then /rename to this agent name and send your first request before restarting. Codex does not save empty sessions.',
  setup: wrap([process.execPath, path.join(root, 'setup.mjs'), '--agent', '{id}', '--state', state]),
  first: wrap([...launch, '--first']),
  command: wrap([...launch, '--session', '{id}']),
  attention: ['Would you like to (run the following command|make the following edits)'],
}, null, 2))
