import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createWakeHealth, wakeRecoveryMessage } from '../wake-health.mjs'

test('startup grace, persistent unread anchor, acknowledgement and bounded tracking', () => {
  let time = 0
  const health = createWakeHealth({ now: () => time, graceMs: 100, unreadMs: 100 })
  health.queued([10, 9])
  time = 99
  health.queued([8, 7])
  assert.deepEqual(health.anchor(), { id: 9, since: 0 })
  assert.equal(health.attention(), null)
  time = 100
  health.observed(true)
  assert.match(health.attention(), /remains unread/)
  health.success() // Successful queue/poll is not an acknowledgement.
  assert.match(health.attention(), /remains unread/)
  health.observed(false)
  assert.equal(health.attention(), null)
  health.queued([11])
  assert.deepEqual(health.anchor(), { id: 11, since: 100 })
})

test('repeated failures need grace and successful polling clears failure attention', () => {
  let time = 0
  const health = createWakeHealth({ now: () => time, graceMs: 100 })
  for (let i = 0; i < 3; i++) health.failure()
  assert.equal(health.attention(), null)
  time = 100
  assert.match(health.attention(), /failures/)
  health.success()
  assert.equal(health.attention(), null)
})

test('restart retains unread age with startup grace, recovery text does not claim stale identity', () => {
  let time = 200
  const health = createWakeHealth({ now: () => time, graceMs: 100, unreadMs: 100, previous: { id: 4, since: 0 } })
  assert.equal(health.attention(), null)
  time = 300
  assert.match(health.attention(), /unread/)
  const message = wakeRecoveryMessage('thread-uuid', health.attention())
  assert.match(message, /thread-uuid/)
  assert.match(message, /does not confirm processing/)
  assert.match(message, /No automatic rebind or resume/)
})
