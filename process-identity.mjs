import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

// Start identity distinguishes a recycled PID from the original owner.
// Unknown/inaccessible identities never authorize lock reclamation.
export function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  try {
    if (process.platform === 'win32') {
      const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const value = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`],
      { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      return /^\d+$/.test(value) ? `windows:${value}` : null
    }
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
      const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
      const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
      return /^\d+$/.test(start) ? `linux:${boot}:${start}` : null
    }
  } catch {}
  return null
}
