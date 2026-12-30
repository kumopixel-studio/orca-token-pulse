import { existsSync, readFileSync } from 'node:fs'

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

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

for (const file of [
  'panel/index.html',
  'panel/panel.css',
  'panel/panel.js',
  manifest.icon,
  manifest.cover?.path,
  ...(manifest.screenshots ?? []).map((s) => s.path)
]) {
  assert(file && existsSync(file), `missing required asset: ${file}`)
}
console.log('Manifest & panel assets OK:', manifest.id, manifest.version)

const nodeImportRe = /(?:from\s+['"]node:|require\(\s*['"]node:)/
for (const file of ['src/protocol.ts', 'src/format.ts', 'panel/panel.js']) {
  const content = readFileSync(file, 'utf8')
  assert(!nodeImportRe.test(content), `UI/shared file must not import node:* modules: ${file}`)
}
console.log('Module boundaries OK')
