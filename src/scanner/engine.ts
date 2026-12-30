// Incremental, read-only local & WSL multi-agent usage scanner (v2.2).
// Enriches project/workspace attribution, subagent lineage, and cross-platform XDG/IDE coverage.

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, platform } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type {
  ExecutionEnvironment,
  PulseSettingsConfig,
  SourceAuditItem,
  UsageTurnRecord
} from '../protocol'
import {
  extractProjectName,
  isCompliantPath,
  redactDisplayPath,
  shouldSkipDirectory
} from './compliance'
import {
  parseAntigravityTranscriptJsonl,
  parseClaudeJsonl,
  parseClineUiMessagesJson,
  parseCodexJsonl,
  parseGeminiCliChatJson,
  parseOpenCodeMessageRow,
  parseOtelOrGenericJsonl,
  parsePiSessionJsonl,
  type OpenCodeMessageRow
} from './parsers'

export type ScannerRootOverrides = {
  homeDir?: string
  appDataRoamingDir?: string
  wslHomes?: readonly string[]
  disableSystemDiscovery?: boolean
}

type CachedFileRecord = {
  mtimeMs: number
  size: number
  records: UsageTurnRecord[]
}

type CachedSqliteState = {
  mtimeMs: number
  size: number
  maxTimeUpdated: number
  recordsById: Map<string, UsageTurnRecord>
}

type AgyConversationMeta = {
  project: string | null
  isSubagent: boolean
}

type CachedAgySummaryDb = {
  mtimeMs: number
  metaByConvId: Map<string, AgyConversationMeta>
}

type ScanTarget = {
  id: string
  settingKey: keyof PulseSettingsConfig
  label: string
  enabled: boolean
  environment: ExecutionEnvironment
  rootPath: string
  kind:
    | 'claude-jsonl'
    | 'codex-jsonl'
    | 'antigravity-jsonl'
    | 'gemini-cli-json'
    | 'qwen-cli-json'
    | 'opencode-sqlite'
    | 'opencode-json'
    | 'pi-jsonl'
    | 'omp-jsonl'
    | 'cline-json'
    | 'roo-json'
    | 'kilo-json'
    | 'otel-jsonl'
}

const MAX_READ_BYTES = 24 * 1024 * 1024

export const DEFAULT_PULSE_SETTINGS: PulseSettingsConfig = {
  defaultRange: '7d',
  refreshIntervalSeconds: 30,
  statusBarMode: 'both',
  enableClaudeCode: true,
  enableCodex: true,
  enableGeminiAntigravity: true,
  enableOpenCode: true,
  enablePi: true,
  enableVsCodeAgents: true,
  enableWslScan: true,
  enableOrcaHistoryFallback: true,
  customOtelJsonlDir: ''
}

type MinimalSqliteStmt = {
  all(...params: unknown[]): Record<string, unknown>[]
}
type MinimalSqliteDb = {
  prepare(sql: string): MinimalSqliteStmt
  close(): void
}

function openReadOnlySqlite(dbPath: string): MinimalSqliteDb | null {
  if (!isCompliantPath(dbPath)) return null
  let runtimeRequire: ((id: string) => Record<string, unknown>) | null = null
  try {
    runtimeRequire = createRequire(import.meta.url)
  } catch {
    runtimeRequire = null
  }
  const tryLoad = (specifier: string): Record<string, unknown> | null => {
    try {
      if (runtimeRequire) return runtimeRequire(specifier)
    } catch {
      // try next runtime
    }
    return null
  }

  const bunSqlite = tryLoad('bun:sqlite')
  if (bunSqlite && typeof bunSqlite.Database === 'function') {
    try {
      const BunDb = bunSqlite.Database as new (
        p: string,
        opts: { readonly: boolean }
      ) => { query(sql: string): MinimalSqliteStmt; close(): void }
      const db = new BunDb(dbPath, { readonly: true })
      return {
        prepare: (sql: string) => db.query(sql),
        close: () => db.close()
      }
    } catch {
      // fall through
    }
  }

  const nodeSqlite = tryLoad('node:sqlite')
  if (nodeSqlite && typeof nodeSqlite.DatabaseSync === 'function') {
    try {
      const NodeDb = nodeSqlite.DatabaseSync as new (
        p: string,
        opts: { readOnly: boolean }
      ) => MinimalSqliteDb
      return new NodeDb(dbPath, { readOnly: true })
    } catch {
      return null
    }
  }

  return null
}

export class TokenPulseScanner {
  private readonly fileCache = new Map<string, CachedFileRecord>()
  private readonly sqliteCache = new Map<string, CachedSqliteState>()
  private readonly agyMetaCache = new Map<string, CachedAgySummaryDb>()
  private discoveredWslHomes: string[] | null = null
  private blockedCredentialCount = 0
  private readonly overrides: ScannerRootOverrides

  constructor(overrides: ScannerRootOverrides = {}) {
    this.overrides = overrides
  }

  public clearCache(): void {
    this.fileCache.clear()
    this.sqliteCache.clear()
    this.agyMetaCache.clear()
    this.blockedCredentialCount = 0
  }

  private resolveHomeDir(): string {
    return this.overrides.homeDir ?? homedir()
  }

  private resolveRoamingDir(home: string): string {
    if (this.overrides.appDataRoamingDir) return this.overrides.appDataRoamingDir
    if (this.overrides.disableSystemDiscovery) return join(home, 'AppData', 'Roaming')
    if (process.env.APPDATA) return process.env.APPDATA
    if (platform() === 'darwin') return join(home, 'Library', 'Application Support')
    if (platform() === 'win32') return join(home, 'AppData', 'Roaming')
    return join(home, '.config')
  }

  private discoverWslHomeDirs(): string[] {
    if (this.overrides.wslHomes) return [...this.overrides.wslHomes]
    if (this.overrides.disableSystemDiscovery) return []
    if (this.discoveredWslHomes !== null) return this.discoveredWslHomes
    this.discoveredWslHomes = []
    if (platform() !== 'win32') return this.discoveredWslHomes

    let distros: string[] = []
    try {
      const raw = execFileSync('wsl.exe', ['-l', '-q'], {
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true
      })
      distros = raw
        .replace(/\0/g, '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !s.toLowerCase().startsWith('docker-desktop'))
    } catch {
      distros = []
    }

    const homes: string[] = []
    for (const distro of distros.slice(0, 4)) {
      for (const prefix of [`\\\\wsl.localhost\\${distro}\\home`, `\\\\wsl$\\${distro}\\home`]) {
        try {
          if (!existsSync(prefix)) continue
          const users = readdirSync(prefix, { withFileTypes: true })
          for (const u of users) {
            if (u.isDirectory() && !u.name.startsWith('.')) {
              homes.push(join(prefix, u.name))
            }
          }
          if (homes.length > 0) break
        } catch {
          // WSL distro stopped or inaccessible
        }
      }
    }
    this.discoveredWslHomes = homes
    return homes
  }

  private buildTargets(config: PulseSettingsConfig): ScanTarget[] {
    const home = this.resolveHomeDir()
    const roaming = this.resolveRoamingDir(home)
    const targets: ScanTarget[] = []

    const addHomeTargets = (rootHome: string, env: ExecutionEnvironment, suffix: string) => {
      targets.push(
        {
          id: `claude-${suffix}`,
          settingKey: 'enableClaudeCode',
          label: env === 'wsl' ? 'Claude Code (WSL)' : 'Claude Code',
          enabled: config.enableClaudeCode && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.claude', 'projects'),
          kind: 'claude-jsonl'
        },
        {
          id: `claude-xdg-${suffix}`,
          settingKey: 'enableClaudeCode',
          label: env === 'wsl' ? 'Claude XDG (WSL)' : 'Claude Code (XDG)',
          enabled: config.enableClaudeCode && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.config', 'claude', 'projects'),
          kind: 'claude-jsonl'
        },
        {
          id: `codex-sessions-${suffix}`,
          settingKey: 'enableCodex',
          label: env === 'wsl' ? 'OpenAI Codex (WSL)' : 'OpenAI Codex',
          enabled: config.enableCodex && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.codex', 'sessions'),
          kind: 'codex-jsonl'
        },
        {
          id: `codex-archived-${suffix}`,
          settingKey: 'enableCodex',
          label: env === 'wsl' ? 'Codex 归档 (WSL)' : 'Codex (归档)',
          enabled: config.enableCodex && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.codex', 'archived_sessions'),
          kind: 'codex-jsonl'
        },
        {
          id: `antigravity-home-${suffix}`,
          settingKey: 'enableGeminiAntigravity',
          label: env === 'wsl' ? 'Antigravity (WSL)' : 'Antigravity IDE',
          enabled: config.enableGeminiAntigravity && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.gemini', 'antigravity', 'brain'),
          kind: 'antigravity-jsonl'
        },
        {
          id: `gemini-cli-${suffix}`,
          settingKey: 'enableGeminiAntigravity',
          label: env === 'wsl' ? 'Gemini CLI (WSL)' : 'Gemini CLI',
          enabled: config.enableGeminiAntigravity && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.gemini', 'tmp'),
          kind: 'gemini-cli-json'
        },
        {
          id: `qwen-cli-${suffix}`,
          settingKey: 'enableGeminiAntigravity',
          label: env === 'wsl' ? 'Qwen Code (WSL)' : 'Qwen Code',
          enabled: config.enableGeminiAntigravity && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.qwen', 'tmp'),
          kind: 'qwen-cli-json'
        },
        {
          id: `opencode-db-${suffix}`,
          settingKey: 'enableOpenCode',
          label: env === 'wsl' ? 'OpenCode (WSL)' : 'OpenCode',
          enabled: config.enableOpenCode && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.local', 'share', 'opencode', 'opencode.db'),
          kind: 'opencode-sqlite'
        },
        {
          id: `opencode-storage-${suffix}`,
          settingKey: 'enableOpenCode',
          label: env === 'wsl' ? 'OpenCode Storage (WSL)' : 'OpenCode Storage',
          enabled: config.enableOpenCode && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.local', 'share', 'opencode', 'storage', 'message'),
          kind: 'opencode-json'
        },
        {
          id: `pi-agent-${suffix}`,
          settingKey: 'enablePi',
          label: env === 'wsl' ? 'Pi Agent (WSL)' : 'Pi Agent',
          enabled: config.enablePi && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.pi', 'agent', 'sessions'),
          kind: 'pi-jsonl'
        },
        {
          id: `omp-agent-${suffix}`,
          settingKey: 'enablePi',
          label: env === 'wsl' ? 'Oh-My-Pi (WSL)' : 'Oh-My-Pi',
          enabled: config.enablePi && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.omp', 'agent', 'sessions'),
          kind: 'omp-jsonl'
        }
      )
    }

    addHomeTargets(home, 'local', 'local')

    if (!this.overrides.disableSystemDiscovery && process.env.CLAUDE_CONFIG_DIR) {
      const customClaude = join(process.env.CLAUDE_CONFIG_DIR, 'projects')
      if (customClaude !== join(home, '.claude', 'projects')) {
        targets.push({
          id: 'claude-custom-env',
          settingKey: 'enableClaudeCode',
          label: 'Claude Code ($CLAUDE_CONFIG_DIR)',
          enabled: config.enableClaudeCode,
          environment: 'local',
          rootPath: customClaude,
          kind: 'claude-jsonl'
        })
      }
    }

    if (!this.overrides.disableSystemDiscovery && process.env.CODEX_HOME) {
      const customCodex = join(process.env.CODEX_HOME, 'sessions')
      if (customCodex !== join(home, '.codex', 'sessions')) {
        targets.push({
          id: 'codex-custom-env',
          settingKey: 'enableCodex',
          label: 'Codex ($CODEX_HOME)',
          enabled: config.enableCodex,
          environment: 'local',
          rootPath: customCodex,
          kind: 'codex-jsonl'
        })
      }
    }

    targets.push({
      id: 'orca-antigravity-sessions',
      settingKey: 'enableGeminiAntigravity',
      label: 'Antigravity (Orca)',
      enabled: config.enableGeminiAntigravity,
      environment: 'local',
      rootPath: join(roaming, 'orca', 'agy-sessions'),
      kind: 'antigravity-jsonl'
    })

    for (const ideName of ['Code', 'Cursor', 'Windsurf', 'VSCodium', 'Trae']) {
      const gsRoot = join(roaming, ideName, 'User', 'globalStorage')
      targets.push(
        {
          id: `cline-${ideName.toLowerCase()}`,
          settingKey: 'enableVsCodeAgents',
          label: `Cline (${ideName})`,
          enabled: config.enableVsCodeAgents,
          environment: 'local',
          rootPath: join(gsRoot, 'saoudrizwan.claude-dev', 'tasks'),
          kind: 'cline-json'
        },
        {
          id: `roo-${ideName.toLowerCase()}`,
          settingKey: 'enableVsCodeAgents',
          label: `Roo Code (${ideName})`,
          enabled: config.enableVsCodeAgents,
          environment: 'local',
          rootPath: join(gsRoot, 'rooveterinaryinc.roo-cline', 'tasks'),
          kind: 'roo-json'
        },
        {
          id: `kilo-${ideName.toLowerCase()}`,
          settingKey: 'enableVsCodeAgents',
          label: `Kilo Code (${ideName})`,
          enabled: config.enableVsCodeAgents,
          environment: 'local',
          rootPath: join(gsRoot, 'kilocode.kilo-code', 'tasks'),
          kind: 'kilo-json'
        }
      )
    }

    if (config.customOtelJsonlDir && config.customOtelJsonlDir.trim()) {
      targets.push({
        id: 'custom-otel-jsonl',
        settingKey: 'customOtelJsonlDir',
        label: 'OpenTelemetry JSONL',
        enabled: true,
        environment: 'local',
        rootPath: config.customOtelJsonlDir.trim(),
        kind: 'otel-jsonl'
      })
    }

    if (config.enableWslScan) {
      const wslHomes = this.discoverWslHomeDirs()
      wslHomes.forEach((wslHome, idx) => {
        addHomeTargets(wslHome, 'wsl', `wsl${idx}`)
      })
    }

    return targets
  }

  private collectMatchingFiles(
    rootDir: string,
    matcher: (filePath: string, fileName: string) => boolean,
    maxDepth: number
  ): string[] {
    if (!isCompliantPath(rootDir)) {
      this.blockedCredentialCount++
      return []
    }
    if (!existsSync(rootDir)) return []

    const results: string[] = []
    const walk = (dir: string, depth: number) => {
      if (depth > maxDepth || results.length >= 2500) return
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const ent of entries) {
        const full = join(dir, ent.name)
        if (!isCompliantPath(full)) {
          this.blockedCredentialCount++
          continue
        }
        if (ent.isDirectory()) {
          if (shouldSkipDirectory(ent.name)) continue
          walk(full, depth + 1)
        } else if (ent.isFile() && matcher(full, ent.name)) {
          results.push(full)
        }
      }
    }

    walk(rootDir, 0)
    return results
  }

  /**
   * Reads non-sensitive workspace URI & parent lineage metadata from Antigravity's
   * `conversation_summaries.db` (never reading `title`, `preview`, or `raw_summary`).
   */
  private readAntigravitySummaryMeta(summaryDbPath: string): Map<string, AgyConversationMeta> {
    if (!isCompliantPath(summaryDbPath) || !existsSync(summaryDbPath)) {
      return new Map()
    }
    let mtimeMs = 0
    try {
      mtimeMs = statSync(summaryDbPath).mtimeMs
      const walPath = `${summaryDbPath}-wal`
      if (existsSync(walPath)) {
        mtimeMs = Math.max(mtimeMs, statSync(walPath).mtimeMs)
      }
    } catch {
      return new Map()
    }

    const cached = this.agyMetaCache.get(summaryDbPath)
    if (cached && cached.mtimeMs === mtimeMs) {
      return cached.metaByConvId
    }

    const db = openReadOnlySqlite(summaryDbPath)
    if (!db) return cached?.metaByConvId ?? new Map()

    const rawRows: {
      id: string
      parentId: string | null
      depth: number
      project: string | null
    }[] = []

    try {
      const rows = db
        .prepare(
          'SELECT conversation_id, workspace_uris, parent_conversation_id, nesting_depth FROM conversation_summaries LIMIT 10000'
        )
        .all()
      for (const r of rows) {
        const id = typeof r.conversation_id === 'string' ? r.conversation_id : ''
        if (!id) continue
        let project: string | null = null
        if (typeof r.workspace_uris === 'string' && r.workspace_uris.startsWith('[')) {
          try {
            const uris = JSON.parse(r.workspace_uris) as unknown[]
            let fallbackThread: string | null = null
            for (const u of uris) {
              if (typeof u === 'string') {
                const candidate = extractProjectName(u)
                if (candidate && candidate !== 'Orca Thread') {
                  project = candidate
                  break
                }
                if (candidate === 'Orca Thread') {
                  fallbackThread = candidate
                }
              }
            }
            if (!project && fallbackThread) project = fallbackThread
          } catch {
            // ignore
          }
        }
        const parentId =
          typeof r.parent_conversation_id === 'string' && r.parent_conversation_id
            ? r.parent_conversation_id
            : null
        const depth = typeof r.nesting_depth === 'number' ? r.nesting_depth : 0
        rawRows.push({ id, parentId, depth, project })
      }
    } catch {
      // schema variation
    } finally {
      try {
        db.close()
      } catch {
        // ignore
      }
    }

    const byId = new Map(rawRows.map((r) => [r.id, r]))
    const metaByConvId = new Map<string, AgyConversationMeta>()
    for (const r of rawRows) {
      let proj = r.project
      let curParent = r.parentId
      let hops = 0
      while (!proj && curParent && hops < 5) {
        const pRow = byId.get(curParent)
        if (!pRow) break
        proj = pRow.project
        curParent = pRow.parentId
        hops++
      }
      metaByConvId.set(r.id, {
        project: proj,
        isSubagent: r.depth > 0 || Boolean(r.parentId)
      })
    }

    this.agyMetaCache.set(summaryDbPath, { mtimeMs, metaByConvId })
    return metaByConvId
  }

  private parseCachedFile(
    filePath: string,
    parser: (content: string) => UsageTurnRecord[]
  ): UsageTurnRecord[] {
    if (!isCompliantPath(filePath)) {
      this.blockedCredentialCount++
      return []
    }

    let st
    try {
      st = statSync(filePath)
    } catch {
      this.fileCache.delete(filePath)
      return []
    }

    if (st.size <= 0 || st.size > MAX_READ_BYTES) return []

    const cached = this.fileCache.get(filePath)
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.records
    }

    let content = ''
    try {
      content = readFileSync(filePath, 'utf8')
    } catch {
      return cached?.records ?? []
    }

    const records = parser(content)
    this.fileCache.set(filePath, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      records
    })
    return records
  }

  private scanOpenCodeSqlite(
    dbPath: string,
    environment: ExecutionEnvironment
  ): { detected: boolean; records: UsageTurnRecord[] } {
    if (!isCompliantPath(dbPath) || !existsSync(dbPath)) {
      return { detected: false, records: [] }
    }

    let effectiveMtime = 0
    let effectiveSize = 0
    try {
      const mainSt = statSync(dbPath)
      effectiveMtime = mainSt.mtimeMs
      effectiveSize = mainSt.size
      const walPath = `${dbPath}-wal`
      if (existsSync(walPath)) {
        const walSt = statSync(walPath)
        effectiveMtime = Math.max(effectiveMtime, walSt.mtimeMs)
        effectiveSize += walSt.size
      }
    } catch {
      return { detected: false, records: [] }
    }

    let state = this.sqliteCache.get(dbPath)
    if (state && state.mtimeMs === effectiveMtime && state.size === effectiveSize) {
      return { detected: true, records: [...state.recordsById.values()] }
    }

    const db = openReadOnlySqlite(dbPath)
    if (!db) {
      return {
        detected: true,
        records: state ? [...state.recordsById.values()] : []
      }
    }

    if (!state) {
      state = {
        mtimeMs: effectiveMtime,
        size: effectiveSize,
        maxTimeUpdated: 0,
        recordsById: new Map()
      }
      this.sqliteCache.set(dbPath, state)
    }

    try {
      // Strictly query ONLY session_message joined with session_v2 directory/parent_id;
      // never touch account, control_account, credential, or env_secret!
      let rows: Record<string, unknown>[]
      try {
        rows = db
          .prepare(
            'SELECT m.id, m.session_id, m.time_created, m.time_updated, m.data, s.directory, s.parent_id FROM session_message m LEFT JOIN session_v2 s ON s.id = m.session_id WHERE m.type = ? AND m.time_updated >= ? ORDER BY m.time_updated ASC LIMIT 10000'
          )
          .all('assistant', state.maxTimeUpdated)
      } catch {
        rows = db
          .prepare(
            'SELECT id, session_id, time_created, time_updated, data FROM session_message WHERE type = ? AND time_updated >= ? ORDER BY time_updated ASC LIMIT 10000'
          )
          .all('assistant', state.maxTimeUpdated)
      }

      for (const r of rows) {
        const row: OpenCodeMessageRow = {
          id: typeof r.id === 'string' ? r.id : String(r.id ?? ''),
          session_id: typeof r.session_id === 'string' ? r.session_id : 'opencode',
          time_created: typeof r.time_created === 'number' ? r.time_created : 0,
          time_updated: typeof r.time_updated === 'number' ? r.time_updated : 0,
          data: typeof r.data === 'string' ? r.data : '',
          directory: typeof r.directory === 'string' ? r.directory : null,
          parent_id: typeof r.parent_id === 'string' ? r.parent_id : null
        }
        if (row.time_updated > state.maxTimeUpdated) {
          state.maxTimeUpdated = row.time_updated
        }
        const parsed = parseOpenCodeMessageRow(row, environment, true)
        if (parsed) {
          state.recordsById.set(row.id, parsed)
        }
      }
      state.mtimeMs = effectiveMtime
      state.size = effectiveSize
    } catch {
      // Keep last good snapshot on transient SQLite lock
    } finally {
      try {
        db.close()
      } catch {
        // ignore
      }
    }

    return { detected: true, records: [...state.recordsById.values()] }
  }

  public scan(config: PulseSettingsConfig): {
    records: UsageTurnRecord[]
    sources: SourceAuditItem[]
    credentialFilesBlocked: number
    scanDurationMs: number
  } {
    const startedMs = Date.now()
    const home = this.resolveHomeDir()
    const targets = this.buildTargets(config)
    const allRecords: UsageTurnRecord[] = []
    const sources: SourceAuditItem[] = []

    for (const target of targets) {
      if (target.kind === 'opencode-sqlite') {
        const detectedOnDisk = isCompliantPath(target.rootPath) && existsSync(target.rootPath)
        let targetRecords: UsageTurnRecord[] = []
        if (target.enabled && detectedOnDisk) {
          targetRecords = this.scanOpenCodeSqlite(target.rootPath, target.environment).records
          allRecords.push(...targetRecords)
        }
        if (detectedOnDisk || target.environment === 'local') {
          sources.push({
            id: target.id,
            settingKey: String(target.settingKey),
            label: target.label,
            enabled: target.enabled,
            detected: detectedOnDisk,
            environment: target.environment,
            displayPath: redactDisplayPath(target.rootPath, home),
            fileCount: detectedOnDisk ? 1 : 0,
            recordCount: targetRecords.length
          })
        }
        continue
      }

      const detectedOnDisk = isCompliantPath(target.rootPath) && existsSync(target.rootPath)
      let files: string[] = []
      const targetRecords: UsageTurnRecord[] = []

      if (target.enabled && detectedOnDisk) {
        if (target.kind === 'claude-jsonl') {
          files = this.collectMatchingFiles(
            target.rootPath,
            (_f, name) => name.endsWith('.jsonl'),
            5
          )
          for (const f of files) {
            const norm = f.replace(/\\/g, '/')
            const isSub = norm.includes('/subagents/')
            const folderHint = isSub
              ? basename(dirname(dirname(dirname(f))))
              : basename(dirname(f))
            const hint = basename(f, '.jsonl')
            targetRecords.push(
              ...this.parseCachedFile(f, (c) =>
                parseClaudeJsonl(c, hint, target.environment, {
                  projectHint: folderHint,
                  isSubagentHint: isSub
                })
              )
            )
          }
        } else if (target.kind === 'codex-jsonl') {
          files = this.collectMatchingFiles(
            target.rootPath,
            (_f, name) => name.endsWith('.jsonl'),
            5
          )
          for (const f of files) {
            const hint = basename(f, '.jsonl')
            targetRecords.push(
              ...this.parseCachedFile(f, (c) => parseCodexJsonl(c, hint, target.environment))
            )
          }
        } else if (target.kind === 'antigravity-jsonl') {
          files = this.collectMatchingFiles(
            target.rootPath,
            (_f, name) => name === 'transcript.jsonl',
            6
          )
          for (const f of files) {
            // Path layout: <agy-session-root>/brain/<conv-id>/.system_generated/logs/transcript.jsonl
            const convDirPath = dirname(dirname(dirname(f)))
            const convId = basename(convDirPath)
            const agySessionRoot = dirname(dirname(convDirPath))
            const metaMap = this.readAntigravitySummaryMeta(
              join(agySessionRoot, 'conversation_summaries.db')
            )
            const convMeta = metaMap.get(convId)

            const records = this.parseCachedFile(f, (c) =>
              parseAntigravityTranscriptJsonl(c, convId || 'agy', target.environment, {
                projectHint: convMeta?.project ?? null,
                isSubagentHint: convMeta?.isSubagent ?? false
              })
            )
            // Keep project attribution fresh even when transcript.jsonl itself was cached
            if (convMeta && (convMeta.project || convMeta.isSubagent)) {
              for (const rec of records) {
                if (!rec.project && convMeta.project) rec.project = convMeta.project
                if (convMeta.isSubagent) rec.isSubagent = true
              }
            }
            targetRecords.push(...records)
          }
        } else if (target.kind === 'gemini-cli-json' || target.kind === 'qwen-cli-json') {
          const agentId = target.kind === 'qwen-cli-json' ? 'qwen-code' : 'gemini'
          files = this.collectMatchingFiles(
            target.rootPath,
            (f, name) => name.endsWith('.json') && f.replace(/\\/g, '/').includes('/chats/'),
            4
          )
          for (const f of files) {
            const hint = basename(f, '.json')
            targetRecords.push(
              ...this.parseCachedFile(f, (c) =>
                parseGeminiCliChatJson(c, hint, target.environment, agentId)
              )
            )
          }
        } else if (target.kind === 'opencode-json') {
          files = this.collectMatchingFiles(
            target.rootPath,
            (_f, name) => name.endsWith('.json'),
            4
          )
          for (const f of files) {
            const sessionHint = basename(dirname(f))
            const idHint = basename(f, '.json')
            targetRecords.push(
              ...this.parseCachedFile(f, (c) => {
                const rec = parseOpenCodeMessageRow(
                  {
                    id: idHint,
                    session_id: sessionHint,
                    time_created: 0,
                    time_updated: 0,
                    data: c
                  },
                  target.environment,
                  false
                )
                return rec ? [rec] : []
              })
            )
          }
        } else if (target.kind === 'pi-jsonl' || target.kind === 'omp-jsonl') {
          const agentId = target.kind === 'omp-jsonl' ? 'omp' : 'pi'
          files = this.collectMatchingFiles(
            target.rootPath,
            (_f, name) => name.endsWith('.jsonl'),
            4
          )
          for (const f of files) {
            const hint = basename(f, '.jsonl')
            const folderHint = basename(dirname(f))
            targetRecords.push(
              ...this.parseCachedFile(f, (c) =>
                parsePiSessionJsonl(c, hint, target.environment, agentId, folderHint)
              )
            )
          }
        } else if (
          target.kind === 'cline-json' ||
          target.kind === 'roo-json' ||
          target.kind === 'kilo-json'
        ) {
          const agentId =
            target.kind === 'cline-json'
              ? 'cline'
              : target.kind === 'roo-json'
                ? 'roo-code'
                : 'kilo-code'
          files = this.collectMatchingFiles(
            target.rootPath,
            (_f, name) => name === 'ui_messages.json',
            3
          )
          for (const f of files) {
            const taskId = basename(dirname(f))
            targetRecords.push(
              ...this.parseCachedFile(f, (c) =>
                parseClineUiMessagesJson(c, agentId, taskId, target.environment)
              )
            )
          }
        } else if (target.kind === 'otel-jsonl') {
          files = this.collectMatchingFiles(
            target.rootPath,
            (_f, name) => name.endsWith('.jsonl'),
            4
          )
          for (const f of files) {
            const hint = basename(f, '.jsonl')
            targetRecords.push(
              ...this.parseCachedFile(f, (c) =>
                parseOtelOrGenericJsonl(c, hint, target.environment)
              )
            )
          }
        }

        allRecords.push(...targetRecords)
      }

      const isPrimaryLocal =
        target.environment === 'local' &&
        !target.id.includes('xdg') &&
        !target.id.includes('archived') &&
        !target.id.includes('storage') &&
        !target.id.includes('qwen-') &&
        !target.id.includes('omp-') &&
        !target.id.includes('-cursor') &&
        !target.id.includes('-windsurf') &&
        !target.id.includes('-vscodium') &&
        !target.id.includes('-trae') &&
        !target.id.includes('roo-') &&
        !target.id.includes('kilo-')
      if (detectedOnDisk || isPrimaryLocal) {
        sources.push({
          id: target.id,
          settingKey: String(target.settingKey),
          label: target.label,
          enabled: target.enabled,
          detected: detectedOnDisk,
          environment: target.environment,
          displayPath: redactDisplayPath(target.rootPath, home),
          fileCount: files.length,
          recordCount: targetRecords.length
        })
      }
    }

    sources.push({
      id: 'orca-history',
      settingKey: 'enableOrcaHistoryFallback',
      label: 'Orca 会话补充',
      enabled: config.enableOrcaHistoryFallback,
      detected: false,
      environment: 'orca',
      displayPath: 'agent.listSessions',
      fileCount: 0,
      recordCount: 0
    })

    const deduped = new Map<string, UsageTurnRecord>()
    for (const r of allRecords) {
      deduped.set(r.id, r)
    }

    return {
      records: [...deduped.values()],
      sources,
      credentialFilesBlocked: this.blockedCredentialCount,
      scanDurationMs: Math.max(1, Date.now() - startedMs)
    }
  }
}
