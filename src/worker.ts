// Out-of-process trusted-worker for Token Pulse.
// Coordinates incremental multi-agent scanning, live tok/s window tracking, status bar updates,
// and typed requests/events for both the sidebar components panel and widescreen dashboard editor.

import type { Activate, Disposable, OrcaWorkerApi } from 'orca/worker'
import {
  buildStatusBarPayload,
  formatCompactTokens,
  formatRangeLabel,
  formatTokPerSec
} from './format'
import type {
  PulseSettingsConfig,
  PulseSnapshot,
  TimeRangeKey
} from './protocol'
import {
  buildPulseSnapshot,
  formatSnapshotCsv,
  type LiveTokenDeltaSample,
  type OrcaHistorySessionInput
} from './scanner/aggregator'
import {
  DEFAULT_PULSE_SETTINGS,
  TokenPulseScanner,
  type ScannerRootOverrides
} from './scanner/engine'

export const STORAGE_PEAK_RESET_KEY = 'pulse.peakResetAtMs'
export const STORAGE_MOCK_SNAPSHOT_KEY = 'pulse.mockSnapshot'

export type WorkerDeps = {
  scannerOverrides?: ScannerRootOverrides
  now?: () => number
  disableBackgroundTimer?: boolean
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
      ? Math.min(120, Math.max(3, Math.round(s.refreshIntervalSeconds)))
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

export function createActivate(deps: WorkerDeps = {}): Activate {
  return function activate(orca: OrcaWorkerApi): void {
    activeStopHook?.()

    const nowFn = deps.now ?? (() => Date.now())
    const scanner = new TokenPulseScanner(deps.scannerOverrides)
    const disposables: Disposable[] = []

    let currentRange: TimeRangeKey | null = null
    let lastSnapshot: PulseSnapshot | null = null
    let pollTimer: ReturnType<typeof setInterval> | null = null
    let debounceTimer: ReturnType<typeof setTimeout> | null = null
    let currentIntervalSec = DEFAULT_PULSE_SETTINGS.refreshIntervalSeconds

    // Track live running session token growth across ticks for real-time Orca delta tok/s
    const prevOrcaSessionTokens = new Map<string, { tokens: number; atMs: number }>()
    const liveDeltaSamples: LiveTokenDeltaSample[] = []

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

    async function queryOrcaLiveState(nowMs: number): Promise<{
      orcaSessions: OrcaHistorySessionInput[]
      orcaLiveAgents: {
        working: number
        waiting: number
        total: number
        focusedWorkspace: string | null
        workingByAgent: Record<string, number>
      }
    }> {
      let focusedWorkspace: string | null = null
      if (hasCap('workspace:read') && orca.host.has('workspace.readContext')) {
        try {
          const ctx = await orca.host.call('workspace.readContext')
          if (ctx) {
            focusedWorkspace = ctx.displayName || ctx.branch || null
          }
        } catch {
          // ignore when no workspace is focused
        }
      }

      let working = 0
      let waiting = 0
      let total = 0
      const workingByAgent: Record<string, number> = {}
      if (hasCap('agent:read') && orca.host.has('agents.list')) {
        try {
          const res = await orca.host.call('agents.list')
          total = res.agents.length
          for (const a of res.agents) {
            const agentKey = (a.agent || 'unknown').toLowerCase()
            if (a.state === 'working') {
              working++
              workingByAgent[agentKey] = (workingByAgent[agentKey] ?? 0) + 1
            } else if (a.state === 'blocked' || a.state === 'waiting') {
              waiting++
            }
          }
        } catch {
          // ignore when no workspace is active
        }
      }

      const orcaSessions: OrcaHistorySessionInput[] = []
      if (hasCap('history:read') && orca.host.has('agent.listSessions')) {
        try {
          const res = await orca.host.call('agent.listSessions', { limit: 200 })
          for (const s of res.sessions) {
            orcaSessions.push({
              sessionId: s.sessionId,
              agent: s.agent,
              hostId: s.hostId,
              createdAt: s.createdAt,
              updatedAt: s.updatedAt,
              messageCount: s.messageCount,
              totalTokens: s.totalTokens,
              running: s.running
            })

            const prev = prevOrcaSessionTokens.get(s.sessionId)
            if (prev && s.totalTokens > prev.tokens && nowMs > prev.atMs) {
              liveDeltaSamples.push({
                timestampMs: nowMs,
                deltaTokens: s.totalTokens - prev.tokens,
                deltaDurationMs: nowMs - prev.atMs
              })
            }
            prevOrcaSessionTokens.set(s.sessionId, { tokens: s.totalTokens, atMs: nowMs })
          }
          // Prune old live delta samples beyond 90s
          while (
            liveDeltaSamples.length > 0 &&
            liveDeltaSamples[0]!.timestampMs < nowMs - 90_000
          ) {
            liveDeltaSamples.shift()
          }
        } catch {
          // ignore
        }
      }

      return {
        orcaSessions,
        orcaLiveAgents: {
          working,
          waiting,
          total,
          focusedWorkspace,
          workingByAgent
        }
      }
    }

    async function syncStatusBar(
      snapshot: PulseSnapshot,
      config: PulseSettingsConfig
    ): Promise<void> {
      if (!orca.host.has('statusBar.update')) return
      try {
        await orca.host.call('statusBar.update', buildStatusBarPayload(snapshot, config.statusBarMode))
      } catch {
        // desktop status bar may be unavailable in headless checks
      }
    }

    function ensurePollTimer(intervalSec: number): void {
      if (deps.disableBackgroundTimer) return
      if (pollTimer !== null && currentIntervalSec === intervalSec) return
      if (pollTimer !== null) clearInterval(pollTimer)
      currentIntervalSec = intervalSec
      pollTimer = setInterval(() => {
        void computeAndPublish({ broadcast: true })
      }, intervalSec * 1000)
      ;(pollTimer as unknown as { unref?: () => void }).unref?.()
    }

    async function computeAndPublish(options: {
      range?: TimeRangeKey
      forceRescan?: boolean
      broadcast?: boolean
    } = {}): Promise<PulseSnapshot> {
      const config = await readConfig()
      ensurePollTimer(config.refreshIntervalSeconds)

      const targetRange = options.range ?? currentRange ?? config.defaultRange
      currentRange = targetRange

      const seeded = await readMockSnapshotIfSeeded(targetRange)
      if (seeded) {
        lastSnapshot = seeded
        await syncStatusBar(seeded, config)
        if (options.broadcast) {
          orca.panels.post('pulse.updated', { snapshot: seeded })
        }
        return seeded
      }

      if (options.forceRescan) {
        scanner.clearCache()
      }

      const nowMs = nowFn()
      const [peakResetAtMs, orcaLive] = await Promise.all([
        readPeakResetMs(),
        queryOrcaLiveState(nowMs)
      ])
      const scanRes = scanner.scan(config)

      const snapshot = buildPulseSnapshot({
        records: scanRes.records,
        orcaSessions: orcaLive.orcaSessions,
        enableOrcaHistoryFallback: config.enableOrcaHistoryFallback,
        orcaLiveAgents: orcaLive.orcaLiveAgents,
        liveDeltaSamples,
        sources: scanRes.sources,
        credentialFilesBlocked: scanRes.credentialFilesBlocked,
        range: targetRange,
        nowMs,
        peakResetAtMs,
        scanDurationMs: scanRes.scanDurationMs
      })

      lastSnapshot = snapshot
      await syncStatusBar(snapshot, config)
      if (options.broadcast) {
        orca.panels.post('pulse.updated', { snapshot })
      }
      return snapshot
    }

    function scheduleQuickRefresh(): void {
      if (debounceTimer !== null) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => {
        debounceTimer = null
        void computeAndPublish({ broadcast: true })
      }, 350)
      ;(debounceTimer as unknown as { unref?: () => void }).unref?.()
    }

    // Panel & Custom Editor RPC handlers
    disposables.push(
      orca.panels.handle('pulse.getSnapshot', async (input) => {
        return computeAndPublish({
          range: input?.range,
          forceRescan: input?.forceRescan,
          broadcast: Boolean(input?.forceRescan)
        })
      })
    )

    disposables.push(
      orca.panels.handle('pulse.setSourceEnabled', async ({ settingKey, enabled, range }) => {
        if (hasCap('settings:own')) {
          await orca.settings.set(settingKey, enabled)
        }
        return computeAndPublish({ range, forceRescan: false, broadcast: true })
      })
    )

    disposables.push(
      orca.panels.handle('pulse.resetPeak', async (input) => {
        const ts = nowFn()
        if (hasCap('storage:own')) {
          await orca.storage.set(STORAGE_PEAK_RESET_KEY, ts)
        }
        return computeAndPublish({ range: input?.range, broadcast: true })
      })
    )

    disposables.push(
      orca.panels.handle('pulse.exportCsv', async ({ range }) => {
        const snap =
          lastSnapshot && lastSnapshot.range === range
            ? lastSnapshot
            : await computeAndPublish({ range })
        const dateTag = new Date(snap.generatedAtMs).toISOString().slice(0, 10)
        return {
          filename: `token-pulse-${range}-${dateTag}.csv`,
          csv: formatSnapshotCsv(snap)
        }
      })
    )

    disposables.push(
      orca.panels.handle('pulse.exportDashboardJson', async ({ range }) => {
        const snap =
          lastSnapshot && lastSnapshot.range === range
            ? lastSnapshot
            : await computeAndPublish({ range })
        const doc = {
          schemaVersion: 1,
          title: 'Token Pulse 全机 AI Agent 算力遥测看板',
          defaultRange: range,
          activeTab: 'overview',
          autoSync: true,
          exportedAt: new Date(snap.generatedAtMs).toISOString(),
          snapshot: snap
        }
        return {
          filename: `telemetry.token-pulse.json`,
          json: JSON.stringify(doc, null, 2)
        }
      })
    )

    // Commands
    disposables.push(
      orca.commands.register('token-pulse.showSummary', async () => {
        const snap = await computeAndPublish({ broadcast: true })
        orca.panels.post('pulse.command', { commandId: 'token-pulse.showSummary' })
        const tp = snap.throughput
        return `Token Pulse 实时脉搏：实时 ${formatTokPerSec(tp.liveOutputTokPerSec)} · 均值 ${formatTokPerSec(tp.avgOutputTokPerSec)} · 峰值 ${formatTokPerSec(tp.peakOutputTokPerSec)} ｜ 今日 ${formatCompactTokens(snap.todayTotals.totalTokens)} Tokens · ${formatRangeLabel(snap.range)} ${formatCompactTokens(snap.totals.totalTokens)} Tokens（${snap.agents.length} 个 Agent）`
      })
    )

    disposables.push(
      orca.commands.register('token-pulse.refresh', async () => {
        const snap = await computeAndPublish({ forceRescan: true, broadcast: true })
        orca.panels.post('pulse.command', { commandId: 'token-pulse.refresh' })
        return `Token Pulse 已重新扫描全机日志（耗时 ${snap.scanDurationMs}ms）：${formatRangeLabel(snap.range)}共 ${formatCompactTokens(snap.totals.totalTokens)} Tokens，均值 ${formatTokPerSec(snap.throughput.avgOutputTokPerSec)}。`
      })
    )

    disposables.push(
      orca.commands.register('token-pulse.resetPeak', async () => {
        const ts = nowFn()
        if (hasCap('storage:own')) {
          await orca.storage.set(STORAGE_PEAK_RESET_KEY, ts)
        }
        await computeAndPublish({ broadcast: true })
        return '已重置峰值 tok/s 统计窗口，后续新回合将重新记录最高生成速率。'
      })
    )

    // Event subscriptions
    if (hasCap('agent:read')) {
      disposables.push(
        orca.events.on('agent.status.changed', () => {
          scheduleQuickRefresh()
        })
      )
    }

    if (hasCap('workspace:read')) {
      disposables.push(
        orca.events.on('workspace.changed', () => {
          scheduleQuickRefresh()
        })
      )
    }

    if (hasCap('settings:own')) {
      disposables.push(
        orca.settings.onDidChange(() => {
          scheduleQuickRefresh()
        })
      )
    }

    // Kick off initial background status-bar hydration without blocking activation
    if (!deps.disableBackgroundTimer) {
      void computeAndPublish({ broadcast: false })
    }

    activeStopHook = () => {
      if (pollTimer !== null) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer)
        debounceTimer = null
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
