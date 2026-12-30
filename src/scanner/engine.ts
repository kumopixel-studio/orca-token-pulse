// Incremental, read-only local & WSL multi-agent usage scanner.
// Uses mtimeMs + size watermarks so recurring live tok/s ticks only parse newly modified files.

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
import { isCompliantPath, redactDisplayPath, shouldSkipDirectory } from './compliance'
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

type ScanTarget = {
  id: string
  settingKey: keyof PulseSettingsConfig
  label: string
  enabled: boolean
  environment: ExecutionEnvironment
  rootPath: string
  policyNote: string
  kind:
    | 'claude-jsonl'
    | 'codex-jsonl'
    | 'antigravity-jsonl'
    | 'gemini-cli-json'
    | 'opencode-sqlite'
    | 'opencode-json'
    | 'pi-jsonl'
    | 'cline-json'
    | 'roo-json'
    | 'kilo-json'
    | 'otel-jsonl'
}

const MAX_READ_BYTES = 24 * 1024 * 1024 // Cap single transcript read at 24 MiB for worker responsiveness

export const DEFAULT_PULSE_SETTINGS: PulseSettingsConfig = {
  defaultRange: '7d',
  refreshIntervalSeconds: 5,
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

/**
 * Opens an SQLite database strictly in read-only mode using either Bun's built-in `bun:sqlite`
 * (Orca's native bun-aot worker runtime) or Node 22.5+'s built-in `node:sqlite` (`orca plugin test`).
 * Never opens writable connections and never queries credential tables.
 */
function openReadOnlySqlite(dbPath: string): MinimalSqliteDb | null {
  if (!isCompliantPath(dbPath)) return null
  let runtimeRequire: ((id: string) => Record<string, unknown>) | null = null
  try {
    runtimeRequire = createRequire(import.meta.url)
  } catch {
    runtimeRequire = null
  }
  const dynamicImportOrRequire = (specifier: string): Record<string, unknown> | null => {
    try {
      if (runtimeRequire) return runtimeRequire(specifier)
    } catch {
      // try next runtime
    }
    return null
  }

  const bunSqlite = dynamicImportOrRequire('bun:sqlite')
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

  const nodeSqlite = dynamicImportOrRequire('node:sqlite')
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
  private discoveredWslHomes: string[] | null = null
  private blockedCredentialCount = 0
  private readonly overrides: ScannerRootOverrides

  constructor(overrides: ScannerRootOverrides = {}) {
    this.overrides = overrides
  }

  public clearCache(): void {
    this.fileCache.clear()
    this.sqliteCache.clear()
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
          policyNote: '仅只读解析用户本地 projects/*.jsonl 中的 usage 数值与时间戳，跳过 .credentials.json',
          kind: 'claude-jsonl'
        },
        {
          id: `codex-sessions-${suffix}`,
          settingKey: 'enableCodex',
          label: env === 'wsl' ? 'OpenAI Codex (WSL)' : 'OpenAI Codex',
          enabled: config.enableCodex && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.codex', 'sessions'),
          policyNote: '仅只读解析本地 rollout JSONL 的 token_usage_record / token_count，跳过 auth.json',
          kind: 'codex-jsonl'
        },
        {
          id: `codex-archived-${suffix}`,
          settingKey: 'enableCodex',
          label: env === 'wsl' ? 'OpenAI Codex 归档 (WSL)' : 'OpenAI Codex (Archived)',
          enabled: config.enableCodex && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.codex', 'archived_sessions'),
          policyNote: '仅只读解析用户本地归档会话中的 token 统计记录',
          kind: 'codex-jsonl'
        },
        {
          id: `antigravity-home-${suffix}`,
          settingKey: 'enableGeminiAntigravity',
          label: env === 'wsl' ? 'Antigravity (WSL)' : 'Google Antigravity IDE',
          enabled: config.enableGeminiAntigravity && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.gemini', 'antigravity', 'brain'),
          policyNote: '仅只读解析本地 transcript.jsonl 的 PLANNER_RESPONSE token 计数与步骤耗时',
          kind: 'antigravity-jsonl'
        },
        {
          id: `gemini-cli-${suffix}`,
          settingKey: 'enableGeminiAntigravity',
          label: env === 'wsl' ? 'Gemini CLI (WSL)' : 'Google Gemini CLI',
          enabled: config.enableGeminiAntigravity && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.gemini', 'tmp'),
          policyNote: '仅只读解析本地 chats/session-*.json 中的 tokens 统计字段',
          kind: 'gemini-cli-json'
        },
        {
          id: `opencode-db-${suffix}`,
          settingKey: 'enableOpenCode',
          label: env === 'wsl' ? 'OpenCode (WSL)' : 'OpenCode (SQLite)',
          enabled: config.enableOpenCode && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.local', 'share', 'opencode', 'opencode.db'),
          policyNote: '以只读模式查询 session_message 表中的 tokens 与 firstToken/completed 时间，绝不访问 account/credential 表',
          kind: 'opencode-sqlite'
        },
        {
          id: `opencode-storage-${suffix}`,
          settingKey: 'enableOpenCode',
          label: env === 'wsl' ? 'OpenCode Storage (WSL)' : 'OpenCode (JSON Storage)',
          enabled: config.enableOpenCode && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.local', 'share', 'opencode', 'storage', 'message'),
          policyNote: '仅只读解析旧版 OpenCode 本地 message JSON 中的 tokens 计数',
          kind: 'opencode-json'
        },
        {
          id: `pi-agent-${suffix}`,
          settingKey: 'enablePi',
          label: env === 'wsl' ? 'Pi Agent (WSL)' : 'Pi / Oh-My-Pi Agent',
          enabled: config.enablePi && (env !== 'wsl' || config.enableWslScan),
          environment: env,
          rootPath: join(rootHome, '.pi', 'agent', 'sessions'),
          policyNote: '仅只读解析本地 sessions/**/*.jsonl 中的 assistant usage 与时间戳',
          kind: 'pi-jsonl'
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
          policyNote: '由用户环境变量 CLAUDE_CONFIG_DIR 指定的本地项目会话日志目录',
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
          label: 'OpenAI Codex ($CODEX_HOME)',
          enabled: config.enableCodex,
          environment: 'local',
          rootPath: customCodex,
          policyNote: '由用户环境变量 CODEX_HOME 指定的本地会话目录',
          kind: 'codex-jsonl'
        })
      }
    }

    // Orca-managed Antigravity sessions folder on local host
    targets.push({
      id: 'orca-antigravity-sessions',
      settingKey: 'enableGeminiAntigravity',
      label: 'Antigravity (Orca Sessions)',
      enabled: config.enableGeminiAntigravity,
      environment: 'local',
      rootPath: join(roaming, 'orca', 'agy-sessions'),
      policyNote: '仅只读解析本地 brain/**/.system_generated/logs/transcript.jsonl 中的步骤 token 计数',
      kind: 'antigravity-jsonl'
    })

    // VS Code / Cursor / Windsurf local extension task logs (strictly skipping state.vscdb!)
    for (const ideName of ['Code', 'Cursor', 'Windsurf']) {
      const gsRoot = join(roaming, ideName, 'User', 'globalStorage')
      targets.push(
        {
          id: `cline-${ideName.toLowerCase()}`,
          settingKey: 'enableVsCodeAgents',
          label: `Cline (${ideName})`,
          enabled: config.enableVsCodeAgents,
          environment: 'local',
          rootPath: join(gsRoot, 'saoudrizwan.claude-dev', 'tasks'),
          policyNote: '仅只读解析 tasks/*/ui_messages.json 中的 api_req_started token 计数，严格跳过 state.vscdb',
          kind: 'cline-json'
        },
        {
          id: `roo-${ideName.toLowerCase()}`,
          settingKey: 'enableVsCodeAgents',
          label: `Roo Code (${ideName})`,
          enabled: config.enableVsCodeAgents,
          environment: 'local',
          rootPath: join(gsRoot, 'rooveterinaryinc.roo-cline', 'tasks'),
          policyNote: '仅只读解析 tasks/*/ui_messages.json 中的 api_req_started token 计数，严格跳过 state.vscdb',
          kind: 'roo-json'
        },
        {
          id: `kilo-${ideName.toLowerCase()}`,
          settingKey: 'enableVsCodeAgents',
          label: `Kilo Code (${ideName})`,
          enabled: config.enableVsCodeAgents,
          environment: 'local',
          rootPath: join(gsRoot, 'kilocode.kilo-code', 'tasks'),
          policyNote: '仅只读解析 tasks/*/ui_messages.json 中的 api_req_started token 计数，严格跳过 state.vscdb',
          kind: 'kilo-json'
        }
      )
    }

    if (config.customOtelJsonlDir && config.customOtelJsonlDir.trim()) {
      targets.push({
        id: 'custom-otel-jsonl',
        settingKey: 'customOtelJsonlDir',
        label: '自定义 OpenTelemetry / JSONL 目录',
        enabled: true,
        environment: 'local',
        rootPath: config.customOtelJsonlDir.trim(),
        policyNote: '读取用户显式配置的官方 OpenTelemetry (gen_ai.usage.*) 或 JSONL 导出目录',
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

    // Check WAL file mtime too because SQLite in WAL mode updates `.db-wal` before checkpointing `.db`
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
      // Strictly query ONLY session_message; never touch account, control_account, credential, or env_secret!
      const rows = db
        .prepare(
          'SELECT id, session_id, time_created, time_updated, data FROM session_message WHERE type = ? AND time_updated >= ? ORDER BY time_updated ASC LIMIT 10000'
        )
        .all('assistant', state.maxTimeUpdated)

      for (const r of rows) {
        const row: OpenCodeMessageRow = {
          id: typeof r.id === 'string' ? r.id : String(r.id ?? ''),
          session_id: typeof r.session_id === 'string' ? r.session_id : 'opencode',
          time_created: typeof r.time_created === 'number' ? r.time_created : 0,
          time_updated: typeof r.time_updated === 'number' ? r.time_updated : 0,
          data: typeof r.data === 'string' ? r.data : ''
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
      // Schema variation or transient SQLite busy lock — keep last good snapshot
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
            recordCount: targetRecords.length,
            accessMode: 'read-only-metadata',
            policyNote: target.policyNote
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
            4
          )
          for (const f of files) {
            const hint = basename(f, '.jsonl')
            targetRecords.push(
              ...this.parseCachedFile(f, (c) => parseClaudeJsonl(c, hint, target.environment))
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
            // Path ends with <conversation-id>/.system_generated/logs/transcript.jsonl
            const convDir = basename(dirname(dirname(dirname(f))))
            targetRecords.push(
              ...this.parseCachedFile(f, (c) =>
                parseAntigravityTranscriptJsonl(c, convDir || 'agy', target.environment)
              )
            )
          }
        } else if (target.kind === 'gemini-cli-json') {
          files = this.collectMatchingFiles(
            target.rootPath,
            (f, name) => name.endsWith('.json') && f.replace(/\\/g, '/').includes('/chats/'),
            4
          )
          for (const f of files) {
            const hint = basename(f, '.json')
            targetRecords.push(
              ...this.parseCachedFile(f, (c) =>
                parseGeminiCliChatJson(c, hint, target.environment)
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
        } else if (target.kind === 'pi-jsonl') {
          files = this.collectMatchingFiles(
            target.rootPath,
            (_f, name) => name.endsWith('.jsonl'),
            4
          )
          for (const f of files) {
            const hint = basename(f, '.jsonl')
            targetRecords.push(
              ...this.parseCachedFile(f, (c) => parsePiSessionJsonl(c, hint, target.environment))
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

      // Only list optional secondary/archived/WSL targets when detected so the compliance list stays crisp
      const isPrimaryLocal =
        target.environment === 'local' &&
        !target.id.includes('archived') &&
        !target.id.includes('storage') &&
        !target.id.includes('-cursor') &&
        !target.id.includes('-windsurf') &&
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
          recordCount: targetRecords.length,
          accessMode: 'read-only-metadata',
          policyNote: target.policyNote
        })
      }
    }

    // Append official Orca Agent Session History source entry (populated during aggregation)
    sources.push({
      id: 'orca-history',
      settingKey: 'enableOrcaHistoryFallback',
      label: 'Orca 官方 Agent Session History API',
      enabled: config.enableOrcaHistoryFallback,
      detected: false,
      environment: 'orca',
      displayPath: 'orca.host.call("agent.listSessions")',
      fileCount: 0,
      recordCount: 0,
      accessMode: 'read-only-metadata',
      policyNote: '通过 Orca 官方 history:read 能力补充尚未被本地明细日志覆盖的其他 Agent 总 Token（按 sessionId 自动去重，绝不读取对话内容）'
    })

    // Deduplicate identical turn IDs (e.g., if a symlink or shared mount overlaps)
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
