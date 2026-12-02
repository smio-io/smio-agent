import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
const args = ['--codex', process.execPath, '--state', path.resolve('example.json'), '--thread', '11111111-1111-1111-1111-111111111111']
const run = (script, args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
test('wake generator usage errors are concise and mention command requirements', () => {
  for (const extra of [['--format', 'command'], ['--format', 'bad'], ['--unknown']]) {
    const r = run('scripts/gjetar-wake-recipe.mjs', [...args, ...extra])
    assert.equal(r.status, 1)
    assert.equal(r.stdout, '')
    assert.match(r.stderr, /--id/)
    assert.match(r.stderr, /--format/)
    assert.doesNotMatch(r.stderr, /\n\s+at /)
  }
})
test('Windows rejects WSL generation; Linux emits Linux paths in WSL wrapper', () => {
  for (const [script, options] of [
    ['scripts/gjetar-wake-recipe.mjs', args],
    ['scripts/gjetar-recipe.mjs', ['--codex', process.execPath, '--state-dir', path.resolve('.')]],
  ]) {
    const r = run(script, [...options, '--wsl-distro', 'Ubuntu'])
    if (process.platform === 'win32') {
      assert.equal(r.status, 1); assert.match(r.stderr, /inside Ubuntu\/WSL/); assert.equal(r.stdout, '')
    } else {
      assert.equal(r.status, 0)
      const command = JSON.parse(r.stdout).command
      assert.deepEqual(command.slice(0, 3), ['wsl', '-d', 'Ubuntu'])
      assert.equal(command[command.indexOf('--') + 1], process.execPath)
    }
  }
})
