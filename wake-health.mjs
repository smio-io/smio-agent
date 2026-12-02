// Queue acceptance is transport evidence, never a processing acknowledgement.
// Track one delivered reference, keeping memory and the extra inbox probe bounded.
export function createWakeHealth({ now = Date.now, graceMs = 15 * 60_000, unreadMs = 60 * 60_000, previous } = {}) {
  let anchor = Number.isSafeInteger(previous?.id) && previous.id > 0
    && Number.isFinite(previous.since) ? previous : null
  let failures = 0
  const started = now()
  return {
    anchor: () => anchor,
    queued(ids) { if (!anchor && ids.length) anchor = { id: Math.min(...ids), since: now() } },
    observed(unread) { if (!unread) anchor = null },
    success() { failures = 0 },
    failure() { failures++ },
    attention() {
      if (now() - started < graceMs) return null
      if (failures >= 3) return 'Repeated inbox or queue delivery failures'
      if (anchor && now() - anchor.since >= unreadMs) return 'A delivered notification remains unread (session may be busy, stopped, or replaced)'
      return null
    },
  }
}

export function wakeRecoveryMessage(thread, reason) {
  return `${reason}. Wake thread ${thread}. Queue acceptance does not confirm processing. `
    + 'Check that the intended Codex session is running and can read Smio. '
    + 'If it was replaced, stop this wake worker, update its binding to the new exact UUID, '
    + 'then restart only that worker and verify a test notification. No automatic rebind or resume was attempted.'
}
