import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID, randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

// Every writer must use this protocol, on the same OS and local filesystem.
// Time alone NEVER establishes that a lock owner is dead.
export function createTokenState({ stateFile, base, fetchImpl = fetch,
  lockTimeoutMs = 15_000, refreshTimeoutMs = 10_000, retryMs = 100, processIdentity, now = Date.now }) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true })
  const state = path.join(fs.realpathSync(path.dirname(stateFile)), path.basename(stateFile))
  const lock = state + '.lock'
  let refreshing = null

  function read() {
    try { return JSON.parse(fs.readFileSync(state, 'utf8')) }
    catch (e) { if (e.code === 'ENOENT') return null; throw e }
  }

  function write(value) {
    const tmp = state + '.tmp-' + randomUUID()
    try {
      fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
      fs.renameSync(tmp, state)
    } finally { try { fs.unlinkSync(tmp) } catch {} }
  }

  function dead(owner) {
    if (owner?.host !== os.hostname() || !Number.isSafeInteger(owner?.pid) || owner.pid <= 0) return false
    try {
      process.kill(owner.pid, 0)
      if (processIdentity && owner.identity) {
        const current = processIdentity(owner.pid)
        return typeof current === 'string' && current.length > 0 && current !== owner.identity
      }
      return false
    }
    catch (e) { return e.code === 'ESRCH' } // EPERM, PID reuse, etc. are NOT proof.
  }

  function lockOwner() {
    try {
      const names = fs.readdirSync(lock)
      if (names.length !== 1 || !/^owner-[\da-f-]+\.json$/.test(names[0])) return null
      const file = path.join(lock, names[0])
      const owner = JSON.parse(fs.readFileSync(file, 'utf8'))
      return { file, owner }
    } catch { return null } // Incomplete/legacy lock: wait, then explain recovery.
  }

  async function withLock(fn) {
    const owner = { pid: process.pid, host: os.hostname(), token: randomUUID() }
    if (processIdentity) {
      owner.identity = processIdentity(process.pid)
      if (!owner.identity) throw new Error('Cannot establish process identity for singleton lock')
    }
    const file = path.join(lock, `owner-${owner.token}.json`)
    const deadline = Date.now() + lockTimeoutMs
    for (;;) {
      try { fs.mkdirSync(lock); break }
      catch (e) { if (e.code !== 'EEXIST') throw e }
      const held = lockOwner()
      if (held && dead(held.owner)) {
        // Only the winner of unlinking this exact, dead owner's unique file
        // may remove the empty directory. Losers must not rmdir a new lock.
        try {
          fs.unlinkSync(held.file)
          fs.rmdirSync(lock)
          continue
        } catch (e) {
          if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`token state locked at ${lock} (owner PID ${held?.owner?.pid ?? 'unknown'}); `
          + 'owner is alive or cannot be verified. Stop all processes using this state before manual recovery; do not remove a live lock.')
      }
      await delay(retryMs)
    }
    try { fs.writeFileSync(file, JSON.stringify(owner), { flag: 'wx', mode: 0o600 }) }
    catch (e) { try { fs.rmdirSync(lock) } catch {}; throw e }
    const owns = () => {
      const held = lockOwner()
      return held?.file === file && held.owner.token === owner.token
    }
    const guardedWrite = (value) => {
      if (!owns()) throw new Error('token lock ownership lost; stop and inspect state before retrying')
      write(value)
    }
    try { return await fn({ owner, write: guardedWrite }) }
    finally {
      if (owns()) {
        fs.unlinkSync(file)
        fs.rmdirSync(lock)
      }
    }
  }

  const recoveryError = () => new Error(`token refresh outcome is uncertain or the chain is revoked; `
    + `stop all processes using ${state}, then re-pair with a fresh SMIO_PAIR and a new SMIO_STATE. Do not retry the old refresh token.`)

  const beforeConnect = cause => {
    if (!cause) return false
    if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(cause.code)) return true
    return Array.isArray(cause.errors) && cause.errors.length > 0 && cause.errors.every(beforeConnect)
  }

  async function discoverRecovery() {
    try {
      const response = await fetchImpl(base + '/.well-known/oauth-authorization-server', {
        redirect: 'error', signal: AbortSignal.timeout(refreshTimeoutMs),
      })
      if (!response.ok) return undefined
      const metadata = await response.json()
      const seconds = metadata.smio_refresh_replay_window_s
      return Array.isArray(metadata.smio_refresh_recovery)
        && metadata.smio_refresh_recovery.includes('attempt-v1')
        && Number.isSafeInteger(seconds) && seconds > 0
        ? Math.min(seconds, 604800) * 1000 : null
    } catch { return undefined }
  }

  const retryError = () => new Error('Token refresh recovery is temporarily unavailable; keep the state file and retry later. Do not re-pair or delete its attempt marker.')
  const stoppedError = () => new Error('Token refresh recovery is unavailable or rejected; stop this credential chain and re-pair using a new state file. This does not establish theft or revocation.')

  async function rotateRecoverable(current, pending, windowMs, owner, save) {
    let marker = pending ?? { cap: 'attempt-v1', attempt: randomBytes(16).toString('base64url'),
      deadline: now() + windowMs, tries: 0, nextTry: 0 }
    if (!['inflight', 'uncertain', undefined].includes(marker.phase)
      || !/^[A-Za-z0-9_-]{21}[AQgw]$/.test(marker.attempt ?? '')
      || !Number.isFinite(marker.deadline) || !Number.isSafeInteger(marker.tries)
      || marker.tries < 0 || marker.tries >= 32 || now() >= marker.deadline) throw stoppedError()
    if (!Number.isFinite(marker.nextTry) || now() < marker.nextTry) throw retryError()
    const priorTries = marker.tries
    marker = { ...marker, owner, phase: 'inflight', tries: marker.tries + 1,
      nextTry: now() + Math.min(60_000 * 2 ** marker.tries, 3_600_000) }
    // Persist the attempt AND retry budget before any request can be delivered.
    save({ ...current, _smio_refresh: marker })
    let response
    try {
      response = await fetchImpl(base + '/oauth/token', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(refreshTimeoutMs),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: current.refresh_token, smio_attempt: marker.attempt }),
      })
    } catch (error) {
      // A proven pre-connect failure cannot have consumed R. Keep backoff but
      // restore the ambiguity budget, preserving the same attempt and deadline.
      save({ ...current, _smio_refresh: { ...marker, phase: 'uncertain',
        tries: beforeConnect(error.cause) ? priorTries : marker.tries } })
      throw retryError()
    }
    // Classify status before touching a potentially absent or malformed body.
    if ([400, 401, 409].includes(response.status)) {
      const latest = read()
      if (latest?.access_token && latest.access_token !== current.access_token) return
      save({ ...current, _smio_refresh: { ...marker, phase: response.status === 409 ? 'completed' : 'rejected' } })
      throw stoppedError()
    }
    try {
      if (response.status !== 200) throw retryError()
      const next = await response.json()
      const confirmation = next?.smio_refresh
      if (typeof next?.access_token !== 'string' || !next.access_token
        || typeof next.refresh_token !== 'string' || !next.refresh_token
        || confirmation?.v !== 1 || !['rotated', 'replayed'].includes(confirmation.outcome)
        || typeof confirmation.replay_until !== 'string' || !confirmation.replay_until.endsWith('Z')
        || !Number.isFinite(Date.parse(confirmation.replay_until))) throw retryError()
      // Never accept a remote attempt marker as local recovery state.
      delete next._smio_refresh
      save(next)
    } catch {
      save({ ...current, _smio_refresh: { ...marker, phase: 'uncertain' } })
      throw retryError()
    }
  }

  async function rotate(failedToken) {
    await withLock(async ({ owner, write: save }) => {
      const current = read()
      if (current?.access_token && current.access_token !== failedToken) return
      if (!current?.refresh_token) throw recoveryError()
      const pending = current._smio_refresh
      if (pending?.cap === 'attempt-v1') {
        if (!['inflight', 'uncertain'].includes(pending.phase)) throw stoppedError()
        // A downgrade must never send an old token into legacy reuse detection.
        if (!await discoverRecovery()) throw retryError()
        return rotateRecoverable(current, pending, null, owner, save)
      }
      if (!pending) {
        const windowMs = await discoverRecovery()
        if (windowMs === undefined && current.smio_refresh?.v === 1) throw retryError()
        if (windowMs) return rotateRecoverable(current, null, windowMs, owner, save)
      }
      // A known ambiguous outcome survives restart. An interrupted first
      // attempt by a proven-dead owner permits ONE bounded recovery attempt.
      if (pending && (pending.phase !== 'inflight' || pending.recovery || !dead(pending.owner))) {
        throw recoveryError()
      }
      const marker = { owner, phase: 'inflight', recovery: !!pending }
      save({ ...current, _smio_refresh: marker })
      let res
      try {
        res = await fetchImpl(base + '/oauth/token', {
          method: 'POST', signal: AbortSignal.timeout(refreshTimeoutMs),
          redirect: 'error', // Never classify a failed redirect as pre-delivery.
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: current.refresh_token }),
        })
      } catch (e) {
        if (beforeConnect(e.cause)) {
          save(current) // No request delivered; preserve any prior recovery marker.
          throw new Error('token refresh could not connect; retry when Smio is reachable')
        }
        save({ ...current, _smio_refresh: { ...marker, phase: 'uncertain' } })
        throw recoveryError()
      }
      let phase = 'uncertain'
      try {
        if (res.status === 400 || res.status === 401) phase = 'rejected'
        const next = await res.json()
        if (!res.ok) {
          if (res.status === 400 || res.status === 401) phase = 'rejected'
          throw recoveryError()
        }
        if (!next?.access_token || !next?.refresh_token) throw recoveryError()
        save(next)
      } catch {
        // Includes timeout, unreadable response, and failure to persist a
        // successful rotation. Never automatically redeem that token again.
        save({ ...current, _smio_refresh: { ...marker, phase } })
        throw recoveryError()
      }
    })
  }

  function refresh(failedToken) {
    if (!refreshing) refreshing = rotate(failedToken).finally(() => { refreshing = null })
    return refreshing
  }

  return { read, withLock, refresh }
}
