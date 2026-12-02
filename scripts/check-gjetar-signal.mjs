// Isolated Windows/WSL transport probe. No live holder or workspace is touched.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
const exec = promisify(execFile)
if (process.platform !== 'win32') throw new Error('Run on Windows to verify both native and WSL interop')
const script = process.argv[2]
if (!script || !path.isAbsolute(script)) throw new Error('Pass absolute gjetar.mjs path')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'smio-signal-probe-'))
const pipe = '\\\\.\\pipe\\smio-signal-probe-' + randomUUID()
const seen = []
const server = net.createServer(socket => {
  let buffer = ''
  socket.on('data', chunk => {
    buffer += chunk
    let end
    while ((end = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1)
      if (message.t === 'hello') socket.write('{"t":"hello"}\n')
      else { seen.push(message); socket.write('{"ok":true}\n') }
    }
  })
})
try {
  await new Promise(resolve => server.listen(pipe, resolve))
  fs.mkdirSync(path.join(home, 'run'))
  fs.writeFileSync(path.join(home, 'run', 'probe.json'), JSON.stringify({ pipe, secret: 'test-only' }))
  const env = { ...process.env, GJETAR_HOME: home, GJETAR_ID: 'probe' }
  await exec(process.execPath, [script, 'signal', 'waiting', 'isolated native test'], { env, timeout: 10000 })
  const linuxNode = '/mnt/' + process.execPath[0].toLowerCase() + process.execPath.slice(2).replaceAll('\\', '/')
  await exec('wsl.exe', ['-d', 'Ubuntu', '--exec', 'env', `GJETAR_HOME=${home}`, 'GJETAR_ID=probe',
    'WSLENV=GJETAR_HOME:GJETAR_ID', linuxNode, script, 'signal', 'idle', 'isolated WSL test'], { env, timeout: 15000 })
  assert.deepEqual(seen.map(message => message.state), ['waiting', 'idle'])
  console.log('PASS: native Windows and WSL interop reach only the isolated Gjetar worker pipe')
} finally {
  await new Promise(resolve => server.close(resolve))
  assert.equal(path.dirname(home), path.resolve(os.tmpdir()))
  assert.ok(path.basename(home).startsWith('smio-signal-probe-'))
  fs.rmSync(home, { recursive: true, force: true })
}
