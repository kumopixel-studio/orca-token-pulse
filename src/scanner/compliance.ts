// Policy & Terms-of-Service compliance guard, path redaction, and agent display labels.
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
  otel: 'OpenTelemetry'
}

export function formatAgentLabel(agent: string): string {
  const key = (agent || 'unknown').trim().toLowerCase()
  return KNOWN_AGENT_LABELS[key] ?? (agent || 'Unknown Agent')
}

const IGNORED_SCRATCH_MARKERS = [
  '/chat-scratch/',
  '/acp-temp/',
  '/acp-tool-free/',
  '/acp-text-task-homes/',
  '/acp-listing-sessions/'
]

const WORKSPACE_CONTAINERS = new Set([
  'workspace',
  'workspaces',
  'repos',
  'repositories',
  'projects',
  'code',
  'dev',
  'git'
])

/**
 * Extracts a clean, privacy-safe repository / project folder name from a local path,
 * `file://` URI, or Claude/Pi encoded folder name (without ever retaining user home usernames).
 */
export function extractProjectName(rawPathOrUri: string | null | undefined): string | null {
  if (!rawPathOrUri || typeof rawPathOrUri !== 'string') return null
  let cleaned = rawPathOrUri.trim()
  if (!cleaned) return null

  if (cleaned.startsWith('file://')) {
    try {
      cleaned = decodeURIComponent(cleaned.replace(/^file:\/\/\/?/, ''))
    } catch {
      cleaned = cleaned.replace(/^file:\/\/\/?/, '')
    }
  }

  // Decode DSH ~XXXX UTF-16 hex escapes in encoded folder names (e.g. ~8C03~7814 -> 调研)
  if (cleaned.includes('~')) {
    cleaned = cleaned.replace(/~([0-9a-fA-F]{4})/g, (_m, hex: string) =>
      String.fromCharCode(parseInt(hex, 16))
    )
  }

  const norm = cleaned.replace(/\\/g, '/').replace(/^--+| --+$|--+$/g, '').replace(/\/+$/, '')
  const lower = norm.toLowerCase()

  for (const marker of IGNORED_SCRATCH_MARKERS) {
    if (lower.includes(marker)) return null
  }

  // Encoded DSH / Claude Orca bot folder names: "C-Users-Name-.orca-bots-pull-request-review"
  const encodedBotMatch = /[._-]orca-bots-([a-z0-9._-]+)/i.exec(norm)
  if (!norm.includes('/') && encodedBotMatch && encodedBotMatch[1]) {
    return `Bot · ${encodedBotMatch[1]}`
  }

  // Encoded Claude/Pi/DSH folder names, e.g. "C--Users-Name--t3-worktrees-ev-design-t3-6449fcd9-..."
  const t3EncodedMatch = /t3-worktrees-([a-z0-9._-]+?)-t3-[0-9a-f]{6,}/i.exec(norm)
  if (t3EncodedMatch && t3EncodedMatch[1]) {
    return t3EncodedMatch[1]
  }
  const encodedWorkspaceMatch = /-(?:workspace|workspaces|repos|projects)-([^/\\]+)$/i.exec(norm)
  if (!norm.includes('/') && encodedWorkspaceMatch && encodedWorkspaceMatch[1]) {
    const candidate = encodedWorkspaceMatch[1].replace(/^-+|-+$/g, '')
    if (candidate) return candidate
  }

  // Orca worktrees: /.t3/worktrees/<project>-t3-<hash>
  const t3PathMatch = /\/\.t3\/worktrees\/([a-z0-9._-]+?)-t3-[0-9a-f]{6,}/i.exec(norm)
  if (t3PathMatch && t3PathMatch[1]) {
    return t3PathMatch[1]
  }

  // Orca bots: /.orca/bots/<bot-name>
  const botMatch = /\/\.orca\/bots\/([^/]+)/i.exec(norm)
  if (botMatch && botMatch[1]) {
    return `Bot · ${botMatch[1]}`
  }

  if (lower.includes('/.orca/threads/')) {
    return 'Orca Thread'
  }

  const parts = norm.split('/').filter(Boolean)
  if (parts.length === 0) return null

  // Ignore bare user home directory (e.g., C:/Users/Alice or /home/alice)
  if (
    (parts.length === 3 && /^[a-z]:$/i.test(parts[0]!) && parts[1]!.toLowerCase() === 'users') ||
    (parts.length === 2 && (parts[0]!.toLowerCase() === 'home' || parts[0]!.toLowerCase() === 'users'))
  ) {
    return null
  }

  // Group subfolders/worktrees under top-level project inside workspace/repos/projects
  for (let i = 0; i < parts.length - 1; i++) {
    if (WORKSPACE_CONTAINERS.has(parts[i]!.toLowerCase())) {
      const candidate = parts[i + 1]!
      if (candidate && !candidate.startsWith('.')) {
        return candidate
      }
    }
  }

  const leaf = parts[parts.length - 1]!
  if (!leaf || leaf.startsWith('.') || /^[a-z]:$/i.test(leaf)) return null
  return leaf
}
