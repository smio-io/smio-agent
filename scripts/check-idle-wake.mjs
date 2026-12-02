// One-shot verification: allow the current turn to end before queuing a probe.
import { execFile } from 'node:child_process'
import { setTimeout } from 'node:timers/promises'
const [codex, thread] = process.argv.slice(2)
if (!codex || !/^[a-f0-9-]{36}$/i.test(thread ?? '')) throw new Error('Expected Codex executable and thread UUID')
await setTimeout(90000)
execFile(codex, ['queue', '--thread', thread, '--message',
  '[SMIO DELAYED IDLE WAKE TEST] Automated verification authorized during wake-up setup. This message was submitted after a 90-second delay. Report its arrival; if no other turn was active when it was queued, this confirms idle wake-up. No additional authority is granted.'],
{ windowsHide: true, timeout: 30000 }, error => { if (error) process.exitCode = 1 })
