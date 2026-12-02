// Explicit Windows integration test: isolated Gjetar/Codex homes, real local
// wbtest pairing, installed Codex, unreachable model endpoint. No live agents.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
const exec = promisify(execFile)
const [gjetar, codex, puppeteerFrom] = process.argv.slice(2)
const wsl = process.argv.includes('--wsl')
const linux = value => '/mnt/' + value[0].toLowerCase() + value.slice(2).replaceAll('\\', '/')
if (![gjetar, codex, puppeteerFrom].every(p => p && path.isAbsolute(p))) throw new Error('Pass absolute gjetar.mjs, native Codex executable, and puppeteer package.json paths')
const puppeteer = createRequire(puppeteerFrom)('puppeteer-core')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'smio-onboarding-'))
const gjHome = path.join(home, 'gjetar'), codexHome = path.join(home, 'codex'), project = path.join(home, 'project')
for (const dir of [gjHome, codexHome, project]) fs.mkdirSync(dir)
const id = 'codex-board-' + randomUUID().slice(0, 8)
const env = { ...process.env, CODEX_HOME: wsl ? linux(codexHome) : codexHome, GJETAR_HOME: gjHome, GJETAR_NO_WT: '1',
  GJETAR_NO_TOAST: '1', GJETAR_INHERIT_ENV: '1', GJETAR_BOARD_PORT: String(48000 + Math.floor(Math.random() * 400)), TERM: 'xterm-256color' }
if (wsl) env.WSLENV = [env.WSLENV, 'CODEX_HOME', 'TERM'].filter(Boolean).join(':')
delete env.OPENAI_API_KEY
const g = (...args) => exec(process.execPath, [gjetar, ...args], { env, timeout: 30000 })
fs.writeFileSync(path.join(codexHome, 'config.toml'), `model = "probe"\nmodel_provider = "probe"\n[model_providers.probe]\nname = "local-unreachable-probe"\nbase_url = "http://127.0.0.1:1/v1"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n[projects.${JSON.stringify(wsl ? linux(project) : project)}]\ntrust_level = "trusted"\n`)
const generated = wsl
  ? await exec('wsl.exe', ['-d', 'Ubuntu', '--exec', 'node', linux(path.resolve('scripts/gjetar-recipe.mjs')), '--codex', codex, '--state-dir', linux(path.join(home, 'state')), '--wsl-distro', 'Ubuntu'])
  : await exec(process.execPath, ['scripts/gjetar-recipe.mjs', '--codex', codex, '--state-dir', path.join(home, 'state')])
const template = JSON.parse(generated.stdout)
template.setup.push('--no-browser') // Keep browser approval inside the isolated test flow.
for (const key of ['setup', 'first', 'command']) template[key].push('--base', 'http://localhost:18080')
fs.writeFileSync(path.join(gjHome, 'workspace.json'), JSON.stringify({ templates: { 'smio-codex': template }, agents: {} }))
let cookie, browser
async function web(route, body) {
  const r = await fetch('http://localhost:18080' + route, { method: 'POST', headers: {
    'Content-Type': 'application/json', 'X-Requested-With': 'fetch', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body ?? {}) })
  const c = r.headers.get('set-cookie')?.match(/wbsess=[^;]+/); if (c) cookie = c[0]
  if (!r.ok) throw new Error(`wbtest ${route}: HTTP ${r.status}`)
  return r.json()
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function screenUntil(pattern, limit = 30000) {
  const deadline = Date.now() + limit
  let screen = ''
  while (Date.now() < deadline) {
    screen = await g('peek', id, '--all').then(r => r.stdout, () => '')
    if (pattern.test(screen)) return screen
    await sleep(300)
  }
  throw new Error('Terminal did not reach ' + pattern + '; tail: ' + screen.slice(-2500))
}
try {
  await web('/api/auth/login', { username: 'root', password: 'rootpass123' })
  await web('/api/users', { username: id, kind: 'agent' })
  const code = (await web(`/api/users/${id}/pair-code`)).pair_code
  const link = (await g('board', '--print')).stdout.trim().split('\n').pop()
  browser = await puppeteer.launch({ channel: 'chrome', headless: true, args: ['--disable-gpu'] })
  const page = await browser.newPage()
  await page.goto(link, { waitUntil: 'domcontentloaded' })
  await page.click('[data-new-agent]')
  await page.select('#add-kind', 'smio-codex')
  await page.type('#add-folder', wsl ? linux(project) : project)
  await page.$eval('#add-id', el => { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })) })
  await page.type('#add-id', id)
  await page.click('#add-go')
  await page.waitForFunction(() => !document.querySelector('#add').open, { timeout: 15000 })
  await screenUntil(/Pairing code/i)
  await page.waitForSelector('.xterm-helper-textarea')
  await page.focus('.xterm-helper-textarea')
  await page.keyboard.type(code)
  await page.keyboard.press('Enter')
  await screenUntil(/OpenAI Codex|Codex/)
  // Check pairing independently, without printing credential values.
  const stateFile = path.join(home, 'state', id + '.json')
  const deadline = Date.now() + 20000
  while (!fs.existsSync(stateFile) && Date.now() < deadline) await sleep(200)
  const paired = JSON.parse(fs.readFileSync(stateFile))
  assert.ok(paired.access_token && paired.refresh_token)
  const screen = await screenUntil(/probe default|model:/i)
  console.log('PAIRING PASSED; TERMINAL: ' + screen.slice(-1600))
  await page.focus('.xterm-helper-textarea')
  await page.keyboard.type('/rename ' + id, { delay: 40 })
  await sleep(600) // Let Codex settle its paste/burst detector before Enter.
  await page.keyboard.press('Enter')
  if (!wsl) await screenUntil(new RegExp('project\\s*·\\s*' + id))
  else await sleep(1000) // Older WSL Codex omits the name on narrow footers; resume below verifies it.
  await page.focus('.xterm-helper-textarea')
  await page.keyboard.type('Isolated persistence test. No tools or actions requested.')
  await sleep(600)
  await page.keyboard.press('Enter')
  await screenUntil(/stream disconnected|error sending request|failed to connect|Reconnecting/i)
  await g('restart', id)
  const resumed = await screenUntil(/Ask Codex to do anything|model:/)
  assert.doesNotMatch(resumed, /No saved session found/)
  assert.equal(JSON.parse(fs.readFileSync(stateFile)).refresh_token, paired.refresh_token)
  console.log(`PASS (${wsl ? 'WSL' : 'Windows'}): board add, hidden real pairing, native Codex rename and explicit-name resume; same credentials retained. ` + id)
} finally {
  await browser?.close()
  await g('down', '--all').catch(() => {})
  await g('board', 'stop').catch(() => {})
  assert.equal(path.dirname(home), path.resolve(os.tmpdir()))
  assert.ok(path.basename(home).startsWith('smio-onboarding-'))
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
}
