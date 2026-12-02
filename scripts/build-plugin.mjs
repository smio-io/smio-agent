// Bundles smio-agent into one file for the plugin (plugin/smio-agent.mjs), so an
// install needs Node and nothing else: no npm install, no node_modules.
//   node scripts/build-plugin.mjs
import { build } from 'esbuild'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const out = path.join(root, 'plugin', 'smio-agent.mjs')
const { VERSION } = await import(new URL('../version.mjs', import.meta.url))

await build({
  entryPoints: [path.join(root, 'smio-agent.mjs')],
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node18',
  legalComments: 'eof',
  // Some dependencies are CommonJS and call require(); give the ESM bundle one.
  banner: { js: `// smio-agent ${VERSION}, bundled (built from the smio-agent sources by scripts/build-plugin.mjs).\nimport { createRequire as __smioRequire } from 'node:module';\nconst require = __smioRequire(import.meta.url);` },
  logLevel: 'warning',
})
// The plugin's own version follows the program's.
for (const f of ['plugin/.claude-plugin/plugin.json', 'wake/.claude-plugin/plugin.json', '.claude-plugin/marketplace.json']) {
  const p = path.join(root, f)
  if (!fs.existsSync(p)) continue
  const j = JSON.parse(fs.readFileSync(p, 'utf8'))
  if (j.version) j.version = VERSION
  for (const pl of j.plugins ?? []) if (pl.version) pl.version = VERSION
  fs.writeFileSync(p, JSON.stringify(j, null, 2) + '\n')
}
console.log(`built ${path.relative(root, out)} (${fs.statSync(out).size} bytes), version ${VERSION}`)
