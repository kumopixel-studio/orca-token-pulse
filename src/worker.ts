// Out-of-process trusted-worker for Token Pulse v2.1.
// Separates disk scanning (cached with TTL) from range aggregation (<1ms in memory),
// so switching top-bar ranges (今日 / 7天 / 30天 / 全部) is instantaneous and race-free.

import type { Activate, Disposable, OrcaWorkerApi } from 'orca/worker'
import {
  buildStatusBarPayload,
  formatCompactTokens,
  formatRangeLabel,
  formatTokPerSec
} from './format'
import type {
  ExecutionEnvironment,
  PulseSettingsConfig,
  PulseSnapshot,
  PulseSnapshotBundle,
  SourceAuditItem,
  TimeRangeKey,
  UsageTurnRecord
} from './protocol'
import {
  buildPulseSnapshotBundle,
  formatSnapshotCsv,
  type OrcaHistorySessionInput
} from './scanner/aggregator'
import { formatAgentLabel } from './scanner/compliance'
import {
  DEFAULT_PULSE_SETTINGS,
  TokenPulseScanner,
  type ScannerRootOverrides
} from './scanner/engine'

export const STORAGE_PEAK_RESET_KEY = 'pulse.peakResetAtMs'
export const STORAGE_MOCK_SNAPSHOT_KEY = 'pulse.mockSnapshot'
export const STORAGE_HISTORY_LEDGER_KEY = 'pulse.historyLedger.v1'
export const STORAGE_PARSED_FILE_CACHE_KEY = 'pulse.parsedFileCache.v1'

const SCAN_CACHE_TTL_MS = 25_000
const MAX_LEDGER_SESSIONS = 25_000
const UUID_EXTRACT_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

type ArchivedSessionLedgerEntry = {
  agent: string
  environment: ExecutionEnvironment
  sessionId: string
  project: string | null
  isSubagent: boolean
  model: string
  timestampMs: number
  turnCount: number
  timedDurationMs: number
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  activeTokens: number
  totalTokens: number
  maxContextTokens: number
}

type StoredHistoryLedger = {
  version: 1
  entries: Record<string, ArchivedSessionLedgerEntry>
}

export type WorkerDeps = {
  scannerOverrides?: ScannerRootOverrides
  now?: () => number
  disableBackgroundTimer?: boolean
}

type CachedRawDataset = {
  scannedAtMs: number
  configSignature: string
  records: UsageTurnRecord[]
  sources: SourceAuditItem[]
  orcaSessions: OrcaHistorySessionInput[]
  scanDurationMs: number
  dataFingerprint: string
}

let activeStopHook: (() => void) | null = null

function parseSettings(raw: Record<string, unknown> | null | undefined): PulseSettingsConfig {
  const s = raw ?? {}
  const rangeVal = s.defaultRange
  const defaultRange: TimeRangeKey =
    rangeVal === 'today' || rangeVal === '7d' || rangeVal === '30d' || rangeVal === 'all'
      ? rangeVal
      : DEFAULT_PULSE_SETTINGS.defaultRange

  const modeVal = s.statusBarMode
  const statusBarMode: PulseSettingsConfig['statusBarMode'] =
    modeVal === 'both' || modeVal === 'tokPerSec' || modeVal === 'todayTokens'
      ? modeVal
      : DEFAULT_PULSE_SETTINGS.statusBarMode

  const intervalNum =
    typeof s.refreshIntervalSeconds === 'number' && Number.isFinite(s.refreshIntervalSeconds)
      ? Math.min(300, Math.max(10, Math.round(s.refreshIntervalSeconds)))
      : DEFAULT_PULSE_SETTINGS.refreshIntervalSeconds

  const boolOr = (val: unknown, fallback: boolean) =>
    typeof val === 'boolean' ? val : fallback

  return {
    defaultRange,
    refreshIntervalSeconds: intervalNum,
    statusBarMode,
    enableClaudeCode: boolOr(s.enableClaudeCode, true),
    enableCodex: boolOr(s.enableCodex, true),
    enableGeminiAntigravity: boolOr(s.enableGeminiAntigravity, true),
    enableOpenCode: boolOr(s.enableOpenCode, true),
    enablePi: boolOr(s.enablePi, true),
    enableVsCodeAgents: boolOr(s.enableVsCodeAgents, true),
    enableWslScan: boolOr(s.enableWslScan, true),
    enableOrcaHistoryFallback: boolOr(s.enableOrcaHistoryFallback, true),
    customOtelJsonlDir: typeof s.customOtelJsonlDir === 'string' ? s.customOtelJsonlDir : ''
  }
}

function buildConfigSignature(c: PulseSettingsConfig): string {
  return [
    c.enableClaudeCode,
    c.enableCodex,
    c.enableGeminiAntigravity,
    c.enableOpenCode,
    c.enablePi,
    c.enableVsCodeAgents,
    c.enableWslScan,
    c.enableOrcaHistoryFallback,
    c.customOtelJsonlDir
  ].join('|')
}

function computeDataFingerprint(
  records: readonly UsageTurnRecord[],
  orcaSessions: readonly OrcaHistorySessionInput[]
): string {
  let latestTs = 0
  let sumTot = 0
  for (const r of records) {
    sumTot += r.totalTokens
    if (r.timestampMs > latestTs) latestTs = r.timestampMs
  }
  let sumOrca = 0
  for (const s of orcaSessions) {
    sumOrca += s.totalTokens
  }
  return `${records.length}:${sumTot}:${latestTs}:${orcaSessions.length}:${sumOrca}`
}

function isAgentEnabledInConfig(
  agent: string,
  environment: ExecutionEnvironment,
  config: PulseSettingsConfig
): boolean {
  if (environment === 'wsl' && !config.enableWslScan) return false
  switch (agent) {
    case 'claude':
      return config.enableClaudeCode
    case 'codex':
      return config.enableCodex
    case 'antigravity':
    case 'gemini':
    case 'qwen-code':
      return config.enableGeminiAntigravity
    case 'opencode':
      return config.enableOpenCode
    case 'pi':
    case 'omp':
    case 'dsh':
      return config.enablePi
    case 'cline':
    case 'roo-code':
    case 'kilo-code':
      return config.enableVsCodeAgents
    default:
      return config.enableOrcaHistoryFallback || Boolean(config.customOtelJsonlDir.trim())
  }
}

export function createActivate(deps: WorkerDeps = {}): Activate {
  return function activate(orca: OrcaWorkerApi): void {
    activeStopHook?.()

    const nowFn = deps.now ?? (() => Date.now())
    const scanner = new TokenPulseScanner(deps.scannerOverrides)
    const disposables: Disposable[] = []

    let activePanelRange: TimeRangeKey | null = null
    let cachedDataset: CachedRawDataset | null = null
    let cachedBundle: PulseSnapshotBundle | null = null
    let inflightBundlePromise: Promise<{
      bundle: PulseSnapshotBundle
      config: PulseSettingsConfig
      dataset: CachedRawDataset
    }> | null = null
    let heavyCacheHydrated = false
    let memoryLedger: Map<string, ArchivedSessionLedgerEntry> | null = null
    let lastBroadcastFingerprint = ''
    let pollTimer: ReturnType<typeof setInterval> | null = null
    let currentIntervalSec = DEFAULT_PULSE_SETTINGS.refreshIntervalSeconds

    const hasCap = (cap: string): boolean => orca.grantedCapabilities.includes(cap)

    async function readConfig(): Promise<PulseSettingsConfig> {
      if (!hasCap('settings:own')) return DEFAULT_PULSE_SETTINGS
      try {
        const raw = await orca.settings.get()
        return parseSettings(raw as Record<string, unknown>)
      } catch {
        return DEFAULT_PULSE_SETTINGS
      }
    }

    async function readPeakResetMs(): Promise<number> {
      if (!hasCap('storage:own')) return 0
      try {
        const val = await orca.storage.get(STORAGE_PEAK_RESET_KEY)
        return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : 0
      } catch {
        return 0
      }
    }

    async function readMockSnapshotIfSeeded(
      requestedRange: TimeRangeKey
    ): Promise<PulseSnapshot | null> {
      if (!hasCap('storage:own')) return null
      try {
        const seeded = await orca.storage.get(STORAGE_MOCK_SNAPSHOT_KEY)
        if (seeded && typeof seeded === 'object' && !Array.isArray(seeded)) {
          const snap = seeded as unknown as PulseSnapshot
          return { ...snap, range: requestedRange }
        }
      } catch {
        // ignore
      }
      return null
    }

    async function queryOrcaHistorySessions(
      enabled: boolean
    ): Promise<OrcaHistorySessionInput[]> {
      if (!enabled || !hasCap('history:read') || !orca.host.has('agent.listSessions')) {
        return []
      }
      try {
        const res = await orca.host.call('agent.listSessions', { limit: 200 })
        return res.sessions.map((s) => ({
          sessionId: s.sessionId,
          agent: s.agent,
          hostId: s.hostId,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          messageCount: s.messageCount,
          totalTokens: s.totalTokens
        }))
      } catch {
        return []
      }
    }

    async function loadHistoryLedger(): Promise<Map<string, ArchivedSessionLedgerEntry>> {
      if (memoryLedger !== null) return memoryLedger
      memoryLedger = new Map()
      if (!hasCap('storage:own')) return memoryLedger
      try {
        const raw = await orca.storage.get(STORAGE_HISTORY_LEDGER_KEY)
        if (
          raw &&
          typeof raw === 'object' &&
          !Array.isArray(raw) &&
          (raw as StoredHistoryLedger).version === 1 &&
          typeof (raw as StoredHistoryLedger).entries === 'object'
        ) {
          const entries = (raw as StoredHistoryLedger).entries
          for (const [k, v] of Object.entries(entries)) {
            if (v && typeof v === 'object' && typeof v.totalTokens === 'number' && v.totalTokens > 0) {
              memoryLedger.set(k, v)
            }
          }
        }
      } catch {
        // ignore corrupt or empty ledger
      }
      return memoryLedger
    }

    /**
     * Updates the content-free local lifetime session ledger with live scanned records,
     * and restores any historical sessions whose raw transcript files were subsequently
     * auto-pruned on disk (e.g. Claude Code's default 30-day `.last-cleanup`).
     */
    async function mergeWithHistoryLedger(
      liveRecords: readonly UsageTurnRecord[],
      config: PulseSettingsConfig
    ): Promise<UsageTurnRecord[]> {
      const ledger = await loadHistoryLedger()

      const liveBySession = new Map<string, UsageTurnRecord[]>()
      const liveSessionIds = new Set<string>()
      for (const r of liveRecords) {
        const key = `${r.agent}::${r.environment}::${r.sessionId}`
        let arr = liveBySession.get(key)
        if (!arr) {
          arr = []
          liveBySession.set(key, arr)
        }
        arr.push(r)
        liveSessionIds.add(r.sessionId.toLowerCase())
        const uuid = UUID_EXTRACT_RE.exec(r.sessionId)?.[0]?.toLowerCase()
        if (uuid) liveSessionIds.add(uuid)
      }

      let ledgerDirty = false
      for (const [key, list] of liveBySession.entries()) {
        const first = list[0]!
        let timestampMs = first.timestampMs
        let model = first.model
        let project = first.project
        let isSubagent = first.isSubagent
        let turnCount = 0
        let timedDurationMs = 0
        let inputTokens = 0
        let cachedInputTokens = 0
        let cacheWriteTokens = 0
        let outputTokens = 0
        let reasoningTokens = 0
        let activeTokens = 0
        let totalTokens = 0
        let maxContextTokens = 0

        for (const r of list) {
          turnCount += r.archivedTurnCount && r.archivedTurnCount > 0 ? r.archivedTurnCount : 1
          if (r.durationMs !== null && r.durationMs >= 150 && r.outputTokens > 0) {
            timedDurationMs += r.durationMs
          }
          inputTokens += r.inputTokens
          cachedInputTokens += r.cachedInputTokens
          cacheWriteTokens += r.cacheWriteTokens
          outputTokens += r.outputTokens
          reasoningTokens += r.reasoningTokens
          activeTokens += r.activeTokens
          totalTokens += r.totalTokens
          const ctx = r.inputTokens + r.cachedInputTokens + r.cacheWriteTokens
          if (ctx > maxContextTokens && r.source !== 'orca-history') maxContextTokens = ctx
          if (r.project && !project) project = r.project
          if (r.isSubagent) isSubagent = true
          if (r.timestampMs >= timestampMs) {
            timestampMs = r.timestampMs
            model = r.model
          }
        }

        if (totalTokens <= 0) continue

        const prev = ledger.get(key)
        if (
          !prev ||
          totalTokens > prev.totalTokens ||
          turnCount > prev.turnCount ||
          (project && !prev.project)
        ) {
          ledger.set(key, {
            agent: first.agent,
            environment: first.environment,
            sessionId: first.sessionId,
            project: project ?? prev?.project ?? null,
            isSubagent: isSubagent || Boolean(prev?.isSubagent),
            model,
            timestampMs: Math.max(timestampMs, prev?.timestampMs ?? 0),
            turnCount: Math.max(turnCount, prev?.turnCount ?? 0),
            timedDurationMs: Math.max(timedDurationMs, prev?.timedDurationMs ?? 0),
            inputTokens: Math.max(inputTokens, prev?.inputTokens ?? 0),
            cachedInputTokens: Math.max(cachedInputTokens, prev?.cachedInputTokens ?? 0),
            cacheWriteTokens: Math.max(cacheWriteTokens, prev?.cacheWriteTokens ?? 0),
            outputTokens: Math.max(outputTokens, prev?.outputTokens ?? 0),
            reasoningTokens: Math.max(reasoningTokens, prev?.reasoningTokens ?? 0),
            activeTokens: Math.max(activeTokens, prev?.activeTokens ?? 0),
            totalTokens: Math.max(totalTokens, prev?.totalTokens ?? 0),
            maxContextTokens: Math.max(maxContextTokens, prev?.maxContextTokens ?? 0)
          })
          ledgerDirty = true
        }
      }

      if (ledgerDirty && hasCap('storage:own')) {
        if (ledger.size > MAX_LEDGER_SESSIONS) {
          const sortedKeys = [...ledger.entries()]
            .sort((a, b) => b[1].timestampMs - a[1].timestampMs)
            .slice(MAX_LEDGER_SESSIONS)
          for (const [oldKey] of sortedKeys) {
            ledger.delete(oldKey)
          }
        }
        const serialized: StoredHistoryLedger = {
          version: 1,
          entries: Object.fromEntries(ledger.entries())
        }
        void orca.storage.set(STORAGE_HISTORY_LEDGER_KEY, serialized).catch(() => {})
      }

      const combined: UsageTurnRecord[] = [...liveRecords]
      for (const [key, entry] of ledger.entries()) {
        if (liveBySession.has(key)) continue
        const lowId = entry.sessionId.toLowerCase()
        const uuid = UUID_EXTRACT_RE.exec(lowId)?.[0]?.toLowerCase()
        if (liveSessionIds.has(lowId) || (uuid && liveSessionIds.has(uuid))) continue
        if (!isAgentEnabledInConfig(entry.agent, entry.environment, config)) continue

        combined.push({
          id: `ledger:${key}`,
          agent: entry.agent,
          agentLabel: formatAgentLabel(entry.agent),
          source: 'archived-ledger',
          environment: entry.environment,
          sessionId: entry.sessionId,
          project: entry.project,
          isSubagent: entry.isSubagent,
          model: entry.model,
          timestampMs: entry.timestampMs,
          durationMs: entry.timedDurationMs >= 150 ? entry.timedDurationMs : null,
          decodeDurationMs: null,
          ttftMs: null,
          inputTokens: entry.inputTokens,
          cachedInputTokens: entry.cachedInputTokens,
          cacheWriteTokens: entry.cacheWriteTokens,
          outputTokens: entry.outputTokens,
          reasoningTokens: entry.reasoningTokens,
          activeTokens: entry.activeTokens,
          totalTokens: entry.totalTokens,
          archivedTurnCount: entry.turnCount,
          archivedMaxContextTokens: entry.maxContextTokens
        })
      }

      return combined
    }

    async function syncStatusBar(
      snapshot: PulseSnapshot,
      config: PulseSettingsConfig
    ): Promise<void> {
      if (!orca.host.has('statusBar.update')) return
      try {
        await orca.host.call(
          'statusBar.update',
          buildStatusBarPayload(snapshot, config.statusBarMode)
        )
      } catch {
        // ignore in headless mode
      }
    }

    async function ensureDataset(
      config: PulseSettingsConfig,
      options: { forceDiskScan?: boolean; clearFileCache?: boolean } = {}
    ): Promise<CachedRawDataset> {
      const nowMs = nowFn()
      const sig = buildConfigSignature(config)

      if (options.clearFileCache) {
        scanner.clearCache()
      }

      // Never trigger a disk scan when a valid in-memory dataset already exists unless forceDiskScan is true!
      if (
        !options.forceDiskScan &&
        !options.clearFileCache &&
        cachedDataset !== null &&
        cachedDataset.configSignature === sig
      ) {
        return cachedDataset
      }

      if (!heavyCacheHydrated) {
        heavyCacheHydrated = true
        if (hasCap('storage:own')) {
          try {
            const persisted = await orca.storage.get(STORAGE_PARSED_FILE_CACHE_KEY)
            if (persisted) scanner.importHeavyFileCache(persisted)
          } catch {
            // ignore
          }
        }
      }

      const [orcaSessions, scanRes] = await Promise.all([
        queryOrcaHistorySessions(config.enableOrcaHistoryFallback),
        Promise.resolve().then(() => scanner.scan(config))
      ])

      if (scanner.isHeavyCacheDirty() && hasCap('storage:own')) {
        void orca.storage
          .set(STORAGE_PARSED_FILE_CACHE_KEY, scanner.exportHeavyFileCache())
          .catch(() => {})
      }

      const mergedRecords = await mergeWithHistoryLedger(scanRes.records, config)

      const dataset: CachedRawDataset = {
        scannedAtMs: nowMs,
        configSignature: sig,
        records: mergedRecords,
        sources: scanRes.sources,
        orcaSessions,
        scanDurationMs: scanRes.scanDurationMs,
        dataFingerprint: computeDataFingerprint(mergedRecords, orcaSessions)
      }
      cachedDataset = dataset
      return dataset
    }

    function ensurePollTimer(intervalSec: number): void {
      if (deps.disableBackgroundTimer) return
      if (pollTimer !== null && currentIntervalSec === intervalSec) return
      if (pollTimer !== null) clearInterval(pollTimer)
      currentIntervalSec = intervalSec
      pollTimer = setInterval(() => {
        void runBackgroundRefresh()
      }, intervalSec * 1000)
      ;(pollTimer as unknown as { unref?: () => void }).unref?.()
    }

    async function ensureSnapshotBundle(
      options: { forceDiskScan?: boolean; clearFileCache?: boolean } = {}
    ): Promise<{
      bundle: PulseSnapshotBundle
      config: PulseSettingsConfig
      dataset: CachedRawDataset
    }> {
      // Fast path: return pre-built 4-range bundle directly from memory in ~0.02ms!
      if (!options.forceDiskScan && !options.clearFileCache && cachedBundle && cachedDataset) {
        const config = await readConfig()
        if (cachedDataset.configSignature === buildConfigSignature(config)) {
          return { bundle: cachedBundle, config, dataset: cachedDataset }
        }
      }

      if (!options.forceDiskScan && inflightBundlePromise) {
        return inflightBundlePromise
      }

      const run = async () => {
        const config = await readConfig()
        ensurePollTimer(config.refreshIntervalSeconds)

        const seeded = await readMockSnapshotIfSeeded('7d')
        if (seeded) {
          const mockBundle: PulseSnapshotBundle = {
            today: { ...seeded, range: 'today' },
            '7d': { ...seeded, range: '7d' },
            '30d': { ...seeded, range: '30d' },
            all: { ...seeded, range: 'all' }
          }
          await syncStatusBar(mockBundle.today, config)
          return {
            bundle: mockBundle,
            config,
            dataset: {
              scannedAtMs: nowFn(),
              configSignature: '',
              records: [],
              sources: seeded.sources,
              orcaSessions: [],
              scanDurationMs: seeded.scanDurationMs,
              dataFingerprint: 'mock'
            }
          }
        }

        const [peakResetAtMs, dataset] = await Promise.all([
          readPeakResetMs(),
          ensureDataset(config, options)
        ])

        const bundle = buildPulseSnapshotBundle({
          records: dataset.records,
          orcaSessions: dataset.orcaSessions,
          enableOrcaHistoryFallback: config.enableOrcaHistoryFallback,
          sources: dataset.sources,
          nowMs: nowFn(),
          peakResetAtMs,
          scanDurationMs: dataset.scanDurationMs
        })

        cachedBundle = bundle
        await syncStatusBar(bundle.today, config)
        return { bundle, config, dataset }
      }

      const p = run()
      inflightBundlePromise = p
      try {
        return await p
      } finally {
        if (inflightBundlePromise === p) {
          inflightBundlePromise = null
        }
      }
    }

    async function buildSnapshotForRange(
      range: TimeRangeKey,
      options: { forceDiskScan?: boolean; clearFileCache?: boolean } = {}
    ): Promise<{
      snapshot: PulseSnapshot
      bundle: PulseSnapshotBundle
      config: PulseSettingsConfig
      dataset: CachedRawDataset
    }> {
      const { bundle, config, dataset } = await ensureSnapshotBundle(options)
      return { snapshot: bundle[range], bundle, config, dataset }
    }

    async function runBackgroundRefresh(): Promise<void> {
      const config = await readConfig()
      ensurePollTimer(config.refreshIntervalSeconds)
      const targetRange = activePanelRange ?? config.defaultRange
      const { snapshot, bundle, dataset } = await buildSnapshotForRange(targetRange, {
        forceDiskScan: true
      })
      // Only push to open panels when underlying usage records actually changed on disk
      if (dataset.dataFingerprint !== lastBroadcastFingerprint) {
        lastBroadcastFingerprint = dataset.dataFingerprint
        orca.panels.post('pulse.updated', {
          range: targetRange,
          snapshot,
          snapshots: bundle
        })
      }
    }

    // RPC Handlers
    disposables.push(
      orca.panels.handle('pulse.getSnapshot', async (input) => {
        const isForce = Boolean(input?.forceRescan)
        // Ultra-fast synchronous memory hit when switching ranges
        if (!isForce && cachedBundle !== null) {
          const r = input?.range ?? activePanelRange ?? '7d'
          activePanelRange = r
          return cachedBundle[r]
        }
        const config = await readConfig()
        const targetRange = input?.range ?? activePanelRange ?? config.defaultRange
        activePanelRange = targetRange
        const { snapshot, dataset } = await buildSnapshotForRange(targetRange, {
          forceDiskScan: isForce
        })
        lastBroadcastFingerprint = dataset.dataFingerprint
        return snapshot
      })
    )

    disposables.push(
      orca.panels.handle('pulse.getAllSnapshots', async (input) => {
        const isForce = Boolean(input?.forceRescan)
        if (!isForce && cachedBundle !== null) {
          return { snapshots: cachedBundle }
        }
        const { bundle, dataset } = await ensureSnapshotBundle({ forceDiskScan: isForce })
        lastBroadcastFingerprint = dataset.dataFingerprint
        return { snapshots: bundle }
      })
    )

    disposables.push(
      orca.panels.handle('pulse.setSourceEnabled', async ({ settingKey, enabled, range }) => {
        if (hasCap('settings:own')) {
          await orca.settings.set(settingKey, enabled)
        }
        cachedDataset = null
        cachedBundle = null
        const config = await readConfig()
        const targetRange = range ?? activePanelRange ?? config.defaultRange
        activePanelRange = targetRange
        const { snapshot, bundle, dataset } = await buildSnapshotForRange(targetRange, {
          forceDiskScan: true
        })
        lastBroadcastFingerprint = dataset.dataFingerprint
        orca.panels.post('pulse.updated', {
          range: targetRange,
          snapshot,
          snapshots: bundle
        })
        return snapshot
      })
    )

    disposables.push(
      orca.panels.handle('pulse.resetPeak', async (input) => {
        const ts = nowFn()
        if (hasCap('storage:own')) {
          await orca.storage.set(STORAGE_PEAK_RESET_KEY, ts)
        }
        cachedBundle = null
        const config = await readConfig()
        const targetRange = input?.range ?? activePanelRange ?? config.defaultRange
        activePanelRange = targetRange
        const { snapshot, bundle } = await buildSnapshotForRange(targetRange)
        orca.panels.post('pulse.updated', {
          range: targetRange,
          snapshot,
          snapshots: bundle
        })
        return snapshot
      })
    )

    disposables.push(
      orca.panels.handle('pulse.exportCsv', async ({ range }) => {
        const { snapshot } = await buildSnapshotForRange(range)
        const dateTag = new Date(snapshot.generatedAtMs).toISOString().slice(0, 10)
        return {
          filename: `token-pulse-${range}-${dateTag}.csv`,
          csv: formatSnapshotCsv(snapshot)
        }
      })
    )

    // Commands
    disposables.push(
      orca.commands.register('token-pulse.showSummary', async () => {
        const config = await readConfig()
        const targetRange = activePanelRange ?? config.defaultRange
        const { snapshot } = await buildSnapshotForRange(targetRange)
        orca.panels.post('pulse.command', { commandId: 'token-pulse.showSummary' })
        return `${formatTokPerSec(snapshot.throughput.avgOutputTokPerSec)}（中位 ${snapshot.throughput.p50OutputTokPerSec.toFixed(1)} · P95 ${snapshot.throughput.p95OutputTokPerSec.toFixed(1)}）｜ 今日总消耗 ${formatCompactTokens(snapshot.todayTotals.totalTokens)} · ${formatRangeLabel(snapshot.range)}总消耗 ${formatCompactTokens(snapshot.totals.totalTokens)}（含缓存复用 ${formatCompactTokens(snapshot.totals.cachedInputTokens)}）`
      })
    )

    disposables.push(
      orca.commands.register('token-pulse.refresh', async () => {
        const config = await readConfig()
        const targetRange = activePanelRange ?? config.defaultRange
        const { snapshot, bundle, dataset } = await buildSnapshotForRange(targetRange, {
          forceDiskScan: true
        })
        lastBroadcastFingerprint = dataset.dataFingerprint
        orca.panels.post('pulse.updated', {
          range: targetRange,
          snapshot,
          snapshots: bundle
        })
        return `已刷新全机 Agent 用量（${snapshot.scanDurationMs}ms）：${formatRangeLabel(snapshot.range)}总消耗 ${formatCompactTokens(snapshot.totals.totalTokens)}，均值 ${snapshot.throughput.avgOutputTokPerSec.toFixed(1)} tok/s。`
      })
    )

    disposables.push(
      orca.commands.register('token-pulse.resetPeak', async () => {
        const ts = nowFn()
        if (hasCap('storage:own')) {
          await orca.storage.set(STORAGE_PEAK_RESET_KEY, ts)
        }
        cachedBundle = null
        const config = await readConfig()
        const targetRange = activePanelRange ?? config.defaultRange
        const { snapshot, bundle } = await buildSnapshotForRange(targetRange)
        orca.panels.post('pulse.updated', {
          range: targetRange,
          snapshot,
          snapshots: bundle
        })
        return '已重置峰值 tok/s 记录。'
      })
    )

    if (hasCap('settings:own')) {
      disposables.push(
        orca.settings.onDidChange(() => {
          cachedDataset = null
          cachedBundle = null
          void runBackgroundRefresh()
        })
      )
    }

    if (!deps.disableBackgroundTimer) {
      void runBackgroundRefresh()
    }

    activeStopHook = () => {
      if (pollTimer !== null) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      for (const d of disposables) {
        try {
          d.dispose()
        } catch {
          // ignore
        }
      }
      disposables.length = 0
    }
  }
}

export async function deactivate(): Promise<void> {
  activeStopHook?.()
  activeStopHook = null
}

export default createActivate()
