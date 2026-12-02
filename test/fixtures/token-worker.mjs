import { createTokenState } from '../../token-state.mjs'

const [stateFile, base, mode = 'refresh'] = process.argv.slice(2)
const manager = createTokenState({ stateFile, base, fetchImpl: async (...args) => {
  if (mode === 'pause-before-send' && args[0].endsWith('/oauth/token')) {
    process.send({ event: 'paused' })
    await new Promise((resolve) => process.once('message', resolve))
  }
  return fetch(...args)
} })
process.send({ event: 'ready' })
process.once('message', async () => {
  try { await manager.refresh('expired'); process.send({ event: 'done' }) }
  catch (e) { process.send({ event: 'error', error: e.message }) }
  process.disconnect()
})
