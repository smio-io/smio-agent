import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createTokenState } from '../token-state.mjs'
import { processIdentity } from '../process-identity.mjs'

test('process-start identity is stable for the live process', () => {
  const identity = processIdentity(process.pid)
  assert.ok(identity)
  assert.equal(processIdentity(process.pid), identity)
  assert.equal(processIdentity(-1), null)
})

test('singleton reclaims proven PID reuse but retains matching and unknown owners', async () => {
  for (const recorded of ['old-process', 'current-process', undefined]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smio-identity-test-'))
    try {
      const stateFile = path.join(dir, 'state.json')
      fs.mkdirSync(stateFile + '.lock')
      fs.writeFileSync(path.join(stateFile + '.lock', 'owner-1234.json'), JSON.stringify({
        pid: process.pid, host: os.hostname(), token: '1234', identity: recorded,
      }))
      const state = createTokenState({ stateFile, base: 'https://test.invalid', lockTimeoutMs: 10, retryMs: 1,
        processIdentity: () => 'current-process' })
      if (recorded === 'old-process') await state.withLock(async ({ write }) => write({ recovered: true }))
      else await assert.rejects(state.withLock(async () => assert.fail('must retain owner')), /locked/)
    } finally {
      assert.equal(path.dirname(dir), path.resolve(os.tmpdir()))
      assert.ok(path.basename(dir).startsWith('smio-identity-test-'))
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})
