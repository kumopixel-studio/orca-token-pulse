// Policy & Terms-of-Service compliance guard, path redaction, and public pricing metadata.
// Enforces strict boundaries:
// 1. Read-only access to user-owned local transcript/telemetry logs only.
// 2. Hard blocklist against all credential, OAuth token, cookie, keyring, and secret files.
// 3. Zero external network calls and zero prompt/conversation text retention.

const BLOCKED_SEGMENT_PATTERNS: readonly RegExp[] = [
  /^\.credentials/i,
  /^credentials?(\..+)?$/i,
  /^auth([._-].*)?\.json(\.lock|\.bak)?$/i,
  /^auth\.lock$/i,
  /secret/i,
  /cookie/i,
  /keyring/i,
  /keychain/i,
  /^local state$/i,
  /^login data$/i,
  /^web data$/i,
  /^state\.vscdb(\.backup)?$/i,
  /^mcp-oauth-locks$/i,
  /^bot-tool-credentials$/i,
  /^linear-tokens$/i,
  /^\.sandbox-secrets$/i,
  /^credential-user-scope$/i,
  /\.(enc|sealed|pem|key|pfx|p12|kdbx)$/i
]

const SKIPPED_TRAVERSAL_DIRS = new Set([
  'node_modules',
  '.git',
  'cache',
  'code cache',
  'gpucache',
  'gpupersistentcache',
  'dawngraphitecache',
  'dawnwebgpucache',
  'grshadercache',
  'shadercache',
  'blob_storage',
  'crashpad',
  'network',
  'partitions',
  'dictionaries',
  'packages',
  'vendor_imports',
  'releases',
  'install',
  'shell-snapshots',
  'shell_snapshots',
  'file-history',
  'generated_images',
  'downloads',
  'backups'
])

/**
 * Checks every path segment against the hard credential & secret blocklist
 * before any `statSync`, `openSync`, or `readFileSync` is permitted.
 */
export function isCompliantPath(filePath: string): boolean {
  if (!filePath || typeof filePath !== 'string') return false
  const normalized = filePath.replace(/\\/g, '/')
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0) return false

  for (const seg of segments) {
    for (const pattern of BLOCKED_SEGMENT_PATTERNS) {
      if (pattern.test(seg)) {
        return false
      }
    }
  }
  return true
}

/** Whether directory traversal should skip an irrelevant cache/binary directory for performance & hygiene. */
export function shouldSkipDirectory(dirName: string): boolean {
  if (!dirName) return true
  const lower = dirName.toLowerCase()
  if (SKIPPED_TRAVERSAL_DIRS.has(lower)) return true
  return !isCompliantPath(dirName)
}

/** Replaces the local user home directory prefix with `~` so UI/exports never leak OS usernames. */
export function redactDisplayPath(rawPath: string, homeDir: string): string {
  if (!rawPath) return ''
  const normRaw = rawPath.replace(/\\/g, '/')
  const normHome = homeDir.replace(/\\/g, '/').replace(/\/+$/, '')
  if (normHome && normRaw.toLowerCase().startsWith(normHome.toLowerCase())) {
    return '~' + normRaw.slice(normHome.length)
  }
  return normRaw.replace(/\/home\/[^/]+/i, '/home/~').replace(/\/Users\/[^/]+/i, '/Users/~')
}

const KNOWN_AGENT_LABELS: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  antigravity: 'Antigravity',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  opencode2: 'OpenCode',
  pi: 'Pi Agent',
  omp: 'Oh-My-Pi',
  cline: 'Cline',
  'roo-code': 'Roo Code',
  'kilo-code': 'Kilo Code',
  continue: 'Continue',
  copilot: 'GitHub Copilot',
  cursor: 'Cursor Agent',
  grok: 'Grok CLI',
  'qwen-code': 'Qwen Code',
  kimi: 'Kimi CLI',
  droid: 'Factory Droid',
  devin: 'Devin CLI',
  muse: 'Muse',
  kiro: 'Kiro',
  codebuddy: 'CodeBuddy',
  qoder: 'Qoder',
  'qoder-cn': 'Qoder CN',
  'mimo-code': 'MiMo Code',
  zcode: 'ZCode',
  dsh: 'DSH Agent',
  jcode: 'JCode',
  hermes: 'Hermes',
  otel: 'OpenTelemetry / JSONL'
}

export function formatAgentLabel(agent: string): string {
  const key = (agent || 'unknown').trim().toLowerCase()
  return KNOWN_AGENT_LABELS[key] ?? (agent || 'Unknown Agent')
}

type ModelPricingPerMillion = {
  input: number
  cachedInput: number
  cacheWrite: number
  output: number
}

/**
 * Local-only fallback USD estimation per 1M tokens based on public API list pricing,
 * used strictly when the local log entry does not already carry an explicit `cost` value.
 */
export function estimatePublicModelCostUsd(
  model: string,
  inputTokens: number,
  cachedInputTokens: number,
  cacheWriteTokens: number,
  outputTokens: number
): number {
  const m = (model || '').toLowerCase()
  let rate: ModelPricingPerMillion = { input: 2.5, cachedInput: 0.25, cacheWrite: 3.0, output: 10.0 }

  if (m.includes('free')) {
    return 0
  } else if (m.includes('opus')) {
    rate = { input: 5.0, cachedInput: 0.5, cacheWrite: 6.25, output: 25.0 }
  } else if (m.includes('sonnet')) {
    rate = { input: 3.0, cachedInput: 0.3, cacheWrite: 3.75, output: 15.0 }
  } else if (m.includes('haiku')) {
    rate = { input: 0.8, cachedInput: 0.08, cacheWrite: 1.0, output: 4.0 }
  } else if (m.includes('gpt-5') || m.includes('gpt-6') || m.includes('codex')) {
    rate = { input: 2.0, cachedInput: 0.5, cacheWrite: 2.0, output: 8.0 }
  } else if (m.includes('o3') || m.includes('o4-mini') || m.includes('gpt-4.1-mini')) {
    rate = { input: 1.1, cachedInput: 0.275, cacheWrite: 1.1, output: 4.4 }
  } else if (m.includes('flash')) {
    rate = { input: 0.3, cachedInput: 0.03, cacheWrite: 0.3, output: 2.5 }
  } else if (m.includes('gemini') || m.includes('carbon') || m.includes('neon') || m.includes('helium')) {
    rate = { input: 1.25, cachedInput: 0.125, cacheWrite: 1.25, output: 10.0 }
  } else if (m.includes('deepseek')) {
    rate = { input: 0.28, cachedInput: 0.028, cacheWrite: 0.28, output: 0.42 }
  } else if (m.includes('qwen') || m.includes('kimi') || m.includes('glm')) {
    rate = { input: 0.6, cachedInput: 0.06, cacheWrite: 0.6, output: 2.4 }
  }

  const usd =
    (inputTokens * rate.input +
      cachedInputTokens * rate.cachedInput +
      cacheWriteTokens * rate.cacheWrite +
      outputTokens * rate.output) /
    1_000_000
  return Math.round(usd * 1_000_000) / 1_000_000
}
