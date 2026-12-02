// Where an agent's credentials live, and what it is called by default.
//
// One agent per working folder: each folder you run an agent in gets its own
// Smio identity and its own credentials file under ~/.smio/folders/, named
// after the folder. SMIO_STATE (an explicit file) wins, as it always has, so
// existing setups keep their files. SMIO_FOLDER names the folder when the
// client doesn't start us in it.
import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

/** A Smio username from a folder's name: 2-32 lowercase letters, digits,
 *  - and _, starting with a letter or digit. */
export function agentNameFor(folder) {
  const base = path.basename(path.resolve(folder)).toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[-_]+|[-_]+$/g, '')
  const name = base.slice(0, 32).replace(/[-_]+$/, '')
  return name.length >= 2 ? name : 'agent'
}

export function resolveState({ env = process.env, cwd = process.cwd(), home = os.homedir() } = {}) {
  const given = (env.SMIO_FOLDER ?? '').trim()
  // A client that doesn't expand ${CLAUDE_PROJECT_DIR} passes it through as is.
  const folder = path.resolve(given && !given.includes('${') ? given : cwd)
  const agent = (env.SMIO_AGENT ?? '').trim() || agentNameFor(folder)
  if (env.SMIO_STATE) return { stateFile: path.resolve(env.SMIO_STATE), folder, agent, explicit: true }
  // Windows paths are case-insensitive: one folder, one file.
  const key = process.platform === 'win32' ? folder.toLowerCase() : folder
  const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 10)
  return { stateFile: path.join(home, '.smio', 'folders', `${agentNameFor(folder)}-${hash}.json`), folder, agent, explicit: false }
}
