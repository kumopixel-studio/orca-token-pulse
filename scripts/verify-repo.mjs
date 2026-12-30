import { existsSync, readFileSync } from 'node:fs'

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

// 1. Validate orca-plugin.json manifest
const manifest = JSON.parse(readFileSync('orca-plugin.json', 'utf8'))
assert(manifest.manifestVersion === 2, 'manifestVersion must be 2')
assert(manifest.id === 'token-pulse', 'plugin id must be token-pulse')
assert(!('publisher' in manifest), 'publisher must be omitted in Manifest v2')
assert(manifest.license === 'MIT', 'license must be MIT')
assert(
  typeof manifest.version === 'string' && /^\d+\.\d+\.\d+(-[\w.]+)?$/.test(manifest.version),
  `invalid semver version: ${manifest.version}`
)
assert(manifest.engines && typeof manifest.engines.orca === 'string', 'engines.orca required')

for (const asset of [
  manifest.icon,
  manifest.cover?.path,
  ...(manifest.screenshots ?? []).map((s) => s.path)
]) {
  assert(asset && existsSync(asset), `missing referenced image asset: ${asset}`)
}
console.log('Manifest & visual assets OK:', manifest.id, manifest.version)

// 2. Validate custom editor template
const tpl = JSON.parse(readFileSync('templates/default.token-pulse.json', 'utf8'))
assert(tpl.schemaVersion === 1, 'invalid .token-pulse.json template')
console.log('Dashboard template OK')

// 3. Ensure panel-runtime files never import node:* modules
const panelRuntimeFiles = ['src/panel.tsx', 'src/protocol.ts', 'src/format.ts']
const nodeImportRe = /(?:from\s+['"]node:|require\(\s*['"]node:)/
for (const file of panelRuntimeFiles) {
  const content = readFileSync(file, 'utf8')
  assert(!nodeImportRe.test(content), `Panel-runtime file must not import node:* modules: ${file}`)
}
console.log(`Panel boundary OK: checked ${panelRuntimeFiles.length} files`)
