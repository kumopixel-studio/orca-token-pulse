// Pure multi-agent token & tok/s aggregation, deduplication, and export formatters.

import type {
  AgentBreakdownRow,
  DailyPoint,
  EnvironmentBreakdownRow,
  LiveSeriesPoint,
  ModelBreakdownRow,
  PulseSnapshot,
  PulseThroughputMetrics,
  SessionSummaryRow,
  SourceAuditItem,
  TimeRangeKey,
  TokenTotals,
  UsageTurnRecord
} from '../protocol'
import { estimatePublicModelCostUsd, formatAgentLabel } from './compliance'

export type OrcaHistorySessionInput = {
  sessionId: string
  agent: string
  hostId: string
  createdAt: number | null
  updatedAt: number
  messageCount: number
  totalTokens: number
  running: boolean
}

export type LiveTokenDeltaSample = {
  timestampMs: number
  deltaTokens: number
  deltaDurationMs: number
}

export type BuildSnapshotParams = {
  records: readonly UsageTurnRecord[]
  orcaSessions: readonly OrcaHistorySessionInput[]
  enableOrcaHistoryFallback: boolean
  orcaLiveAgents: {
    working: number
    waiting: number
    total: number
    focusedWorkspace: string | null
    workingByAgent: Record<string, number>
  }
  liveDeltaSamples: readonly LiveTokenDeltaSample[]
  sources: readonly SourceAuditItem[]
  credentialFilesBlocked: number
  range: TimeRangeKey
  nowMs: number
  peakResetAtMs: number
  scanDurationMs: number
}

const UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const MAX_PLAUSIBLE_OUTPUT_TOK_PER_SEC = 1000
const LIVE_WINDOW_MS = 60_000
const ACTIVE_RECENT_MS = 20_000

function round1(val: number): number {
  if (!Number.isFinite(val) || val <= 0) return 0
  return Math.round(val * 10) / 10
}

function round3(val: number): number {
  if (!Number.isFinite(val) || val <= 0) return 0
  return Math.round(val * 1000) / 1000
}

function extractUuid(text: string): string | null {
  const m = UUID_REGEX.exec(text)
  return m ? m[0].toLowerCase() : null
}

function localDateKey(timestampMs: number): string {
  const d = new Date(timestampMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function getRangeStartMs(range: TimeRangeKey, nowMs: number): number {
  if (range === 'all') return 0
  const startOfToday = new Date(nowMs)
  startOfToday.setHours(0, 0, 0, 0)
  const todayMs = startOfToday.getTime()
  if (range === 'today') return todayMs
  if (range === '7d') return todayMs - 6 * 86_400_000
  return todayMs - 29 * 86_400_000
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  if (sorted.length === 1) return sorted[0]!
  const idx = Math.min(sorted.length - 1, Math.max(0, (sorted.length - 1) * p))
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  const weight = idx - lo
  return sorted[lo]! * (1 - weight) + sorted[hi]! * weight
}

function computeTotals(records: readonly UsageTurnRecord[]): TokenTotals {
  let inputTokens = 0
  let cachedInputTokens = 0
  let cacheWriteTokens = 0
  let outputTokens = 0
  let reasoningTokens = 0
  let totalTokens = 0
  let estimatedCostUsd = 0
  const sessions = new Set<string>()

  for (const r of records) {
    inputTokens += r.inputTokens
    cachedInputTokens += r.cachedInputTokens
    cacheWriteTokens += r.cacheWriteTokens
    outputTokens += r.outputTokens
    reasoningTokens += r.reasoningTokens
    totalTokens += r.totalTokens
    estimatedCostUsd +=
      r.costUsd ??
      estimatePublicModelCostUsd(
        r.model,
        r.inputTokens,
        r.cachedInputTokens,
        r.cacheWriteTokens,
        r.outputTokens
      )
    sessions.add(`${r.agent}:${r.sessionId}`)
  }

  const promptPool = inputTokens + cachedInputTokens + cacheWriteTokens
  const cacheHitRate = promptPool > 0 ? round3(cachedInputTokens / promptPool) : 0

  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    cacheHitRate,
    estimatedCostUsd: Math.round(estimatedCostUsd * 10_000) / 10_000,
    turnCount: records.length,
    sessionCount: sessions.size
  }
}

type TimedTurnSample = {
  record: UsageTurnRecord
  durationSec: number
  outputTokPerSec: number
  totalTokPerSec: number
}

function extractTimedSamples(records: readonly UsageTurnRecord[]): TimedTurnSample[] {
  const samples: TimedTurnSample[] = []
  for (const r of records) {
    if (r.durationMs === null || r.durationMs < 150 || r.outputTokens <= 0) continue
    const durationSec = r.durationMs / 1000
    const outRate = r.outputTokens / durationSec
    if (!Number.isFinite(outRate) || outRate <= 0 || outRate > MAX_PLAUSIBLE_OUTPUT_TOK_PER_SEC) {
      continue
    }
    samples.push({
      record: r,
      durationSec,
      outputTokPerSec: outRate,
      totalTokPerSec: r.totalTokens / durationSec
    })
  }
  return samples
}

function computeWeightedOutputTokPerSec(records: readonly UsageTurnRecord[]): {
  avg: number
  p95: number
  peak: number
} {
  const samples = extractTimedSamples(records)
  if (samples.length === 0) return { avg: 0, p95: 0, peak: 0 }

  let sumOut = 0
  let sumSec = 0
  const rates: number[] = []
  for (const s of samples) {
    sumOut += s.record.outputTokens
    sumSec += s.durationSec
    rates.push(s.outputTokPerSec)
  }
  rates.sort((a, b) => a - b)
  return {
    avg: sumSec > 0 ? round1(sumOut / sumSec) : 0,
    p95: round1(percentile(rates, 0.95)),
    peak: round1(rates[rates.length - 1] ?? 0)
  }
}

export function buildPulseSnapshot(params: BuildSnapshotParams): PulseSnapshot {
  const {
    records: localRecords,
    orcaSessions,
    enableOrcaHistoryFallback,
    orcaLiveAgents,
    liveDeltaSamples,
    sources,
    credentialFilesBlocked,
    range,
    nowMs,
    peakResetAtMs,
    scanDurationMs
  } = params

  // Index local sessions by exact sessionId and embedded UUID to prevent double counting with Orca history
  const knownSessionKeys = new Set<string>()
  const runningSessionKeys = new Set<string>()

  for (const r of localRecords) {
    knownSessionKeys.add(r.sessionId.toLowerCase())
    const uuid = extractUuid(r.sessionId)
    if (uuid) knownSessionKeys.add(uuid)
  }

  const mergedRecords: UsageTurnRecord[] = [...localRecords]
  let orcaFallbackAdded = 0

  for (const os of orcaSessions) {
    const rawId = (os.sessionId || '').toLowerCase()
    const uuid = extractUuid(rawId)
    if (os.running) {
      if (rawId) runningSessionKeys.add(rawId)
      if (uuid) runningSessionKeys.add(uuid)
    }

    const alreadyParsedLocally =
      (rawId && knownSessionKeys.has(rawId)) || (uuid !== null && knownSessionKeys.has(uuid))
    if (alreadyParsedLocally || !enableOrcaHistoryFallback || os.totalTokens <= 0) {
      continue
    }

    const isWsl = typeof os.hostId === 'string' && os.hostId.toLowerCase().includes('wsl')
    const agent = (os.agent || 'unknown').toLowerCase()
    orcaFallbackAdded++
    mergedRecords.push({
      id: `orca-history:${agent}:${os.sessionId}`,
      agent,
      agentLabel: formatAgentLabel(agent),
      source: 'orca-history',
      environment: isWsl ? 'wsl' : 'local',
      sessionId: os.sessionId,
      model: `${agent} (orca-session)`,
      timestampMs: os.updatedAt || os.createdAt || nowMs,
      durationMs: null,
      decodeDurationMs: null,
      ttftMs: null,
      inputTokens: os.totalTokens,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: os.totalTokens,
      costUsd: null
    })
  }

  const enrichedSources: SourceAuditItem[] = sources.map((s) =>
    s.id === 'orca-history'
      ? {
          ...s,
          detected: orcaSessions.length > 0,
          fileCount: orcaSessions.length,
          recordCount: orcaFallbackAdded
        }
      : s
  )

  const rangeStartMs = getRangeStartMs(range, nowMs)
  const todayStartMs = getRangeStartMs('today', nowMs)

  const rangeRecords = mergedRecords.filter((r) => r.timestampMs >= rangeStartMs)
  const todayRecords = mergedRecords.filter((r) => r.timestampMs >= todayStartMs)

  const totals = computeTotals(rangeRecords)
  const todayTotals = computeTotals(todayRecords)

  // Throughput metrics on selected range + live 60s window across all records
  const rangeSamples = extractTimedSamples(rangeRecords)
  let sumOut = 0
  let sumTotal = 0
  let sumSec = 0
  let decodeOut = 0
  let decodeSec = 0
  const rates: number[] = []
  const peakCandidates: number[] = []
  const ttfts: number[] = []

  for (const s of rangeSamples) {
    sumOut += s.record.outputTokens
    sumTotal += s.record.totalTokens
    sumSec += s.durationSec
    rates.push(s.outputTokPerSec)
    if (peakResetAtMs <= 0 || s.record.timestampMs >= peakResetAtMs) {
      peakCandidates.push(s.outputTokPerSec)
    }
    if (s.record.decodeDurationMs !== null && s.record.decodeDurationMs >= 100) {
      const decRate = s.record.outputTokens / (s.record.decodeDurationMs / 1000)
      if (decRate > 0 && decRate <= MAX_PLAUSIBLE_OUTPUT_TOK_PER_SEC) {
        decodeOut += s.record.outputTokens
        decodeSec += s.record.decodeDurationMs / 1000
      }
    }
    if (s.record.ttftMs !== null && s.record.ttftMs > 0) {
      ttfts.push(s.record.ttftMs)
    }
  }
  rates.sort((a, b) => a - b)
  peakCandidates.sort((a, b) => a - b)
  ttfts.sort((a, b) => a - b)

  // Live 60s sliding window across all merged records
  const allSamples = extractTimedSamples(mergedRecords)
  const liveTurnSamples = allSamples.filter(
    (s) => s.record.timestampMs >= nowMs - LIVE_WINDOW_MS && s.record.timestampMs <= nowMs + 10_000
  )
  let liveOutputTokPerSec = 0
  let liveTotalTokPerSec = 0
  if (liveTurnSamples.length > 0) {
    let lOut = 0
    let lTot = 0
    let lSec = 0
    for (const s of liveTurnSamples) {
      lOut += s.record.outputTokens
      lTot += s.record.totalTokens
      lSec += s.durationSec
    }
    if (lSec > 0) {
      liveOutputTokPerSec = round1(lOut / lSec)
      liveTotalTokPerSec = round1(lTot / lSec)
    }
  } else {
    // Fallback to live token delta samples from running Orca sessions
    const activeDeltas = liveDeltaSamples.filter(
      (d) => d.timestampMs >= nowMs - LIVE_WINDOW_MS && d.deltaTokens > 0 && d.deltaDurationMs >= 500
    )
    if (activeDeltas.length > 0) {
      let dTok = 0
      let dSec = 0
      for (const d of activeDeltas) {
        dTok += d.deltaTokens
        dSec += d.deltaDurationMs / 1000
      }
      if (dSec > 0) {
        liveTotalTokPerSec = round1(dTok / dSec)
      }
    }
  }

  let lastActiveAtMs: number | null = null
  for (const r of mergedRecords) {
    if (lastActiveAtMs === null || r.timestampMs > lastActiveAtMs) {
      lastActiveAtMs = r.timestampMs
    }
  }

  const isLiveGenerating =
    orcaLiveAgents.working > 0 ||
    liveTurnSamples.some((s) => nowMs - s.record.timestampMs <= ACTIVE_RECENT_MS) ||
    (lastActiveAtMs !== null && nowMs - lastActiveAtMs <= ACTIVE_RECENT_MS)

  const throughput: PulseThroughputMetrics = {
    liveOutputTokPerSec,
    liveTotalTokPerSec,
    avgOutputTokPerSec: sumSec > 0 ? round1(sumOut / sumSec) : 0,
    avgDecodeTokPerSec: decodeSec > 0 ? round1(decodeOut / decodeSec) : null,
    p50OutputTokPerSec: round1(percentile(rates, 0.5)),
    p95OutputTokPerSec: round1(percentile(rates, 0.95)),
    peakOutputTokPerSec: round1(
      peakCandidates.length > 0 ? peakCandidates[peakCandidates.length - 1]! : 0
    ),
    avgTotalTokPerSec: sumSec > 0 ? round1(sumTotal / sumSec) : 0,
    medianTtftMs: ttfts.length > 0 ? Math.round(percentile(ttfts, 0.5)) : null,
    timedTurnCount: rangeSamples.length,
    lastActiveAtMs,
    isLiveGenerating
  }

  // Per-Agent breakdown
  const byAgentMap = new Map<string, UsageTurnRecord[]>()
  for (const r of rangeRecords) {
    let arr = byAgentMap.get(r.agent)
    if (!arr) {
      arr = []
      byAgentMap.set(r.agent, arr)
    }
    arr.push(r)
  }

  const agents: AgentBreakdownRow[] = []
  for (const [agent, list] of byAgentMap.entries()) {
    const agentTotals = computeTotals(list)
    const speed = computeWeightedOutputTokPerSec(list)
    let agentLast: number | null = null
    for (const item of list) {
      if (agentLast === null || item.timestampMs > agentLast) agentLast = item.timestampMs
    }
    agents.push({
      agent,
      label: formatAgentLabel(agent),
      totals: agentTotals,
      avgOutputTokPerSec: speed.avg,
      peakOutputTokPerSec: speed.peak,
      shareRatio: totals.totalTokens > 0 ? round3(agentTotals.totalTokens / totals.totalTokens) : 0,
      lastActiveAtMs: agentLast,
      activeInOrca: orcaLiveAgents.workingByAgent[agent] ?? 0
    })
  }
  agents.sort((a, b) => b.totals.totalTokens - a.totals.totalTokens)

  // Per-Model breakdown
  const byModelMap = new Map<string, UsageTurnRecord[]>()
  for (const r of rangeRecords) {
    const key = r.model || 'unknown'
    let arr = byModelMap.get(key)
    if (!arr) {
      arr = []
      byModelMap.set(key, arr)
    }
    arr.push(r)
  }

  const models: ModelBreakdownRow[] = []
  for (const [model, list] of byModelMap.entries()) {
    const modelTotals = computeTotals(list)
    const speed = computeWeightedOutputTokPerSec(list)
    const agentSet = new Set<string>()
    for (const item of list) agentSet.add(item.agentLabel)
    models.push({
      model,
      agents: [...agentSet],
      totals: modelTotals,
      avgOutputTokPerSec: speed.avg,
      p95OutputTokPerSec: speed.p95,
      peakOutputTokPerSec: speed.peak,
      shareRatio: totals.totalTokens > 0 ? round3(modelTotals.totalTokens / totals.totalTokens) : 0
    })
  }
  models.sort((a, b) => b.totals.totalTokens - a.totals.totalTokens)

  // Daily series (always cover up to last 30 days or selected range for charts)
  const byDateMap = new Map<string, UsageTurnRecord[]>()
  for (const r of rangeRecords) {
    const dKey = localDateKey(r.timestampMs)
    let arr = byDateMap.get(dKey)
    if (!arr) {
      arr = []
      byDateMap.set(dKey, arr)
    }
    arr.push(r)
  }

  const daily: DailyPoint[] = []
  for (const [date, list] of byDateMap.entries()) {
    const dTotals = computeTotals(list)
    const speed = computeWeightedOutputTokPerSec(list)
    const byAgent: Record<string, number> = {}
    for (const item of list) {
      byAgent[item.agent] = (byAgent[item.agent] ?? 0) + item.totalTokens
    }
    daily.push({
      date,
      totalTokens: dTotals.totalTokens,
      outputTokens: dTotals.outputTokens,
      inputTokens: dTotals.inputTokens,
      cachedInputTokens: dTotals.cachedInputTokens,
      cacheWriteTokens: dTotals.cacheWriteTokens,
      avgOutputTokPerSec: speed.avg,
      turnCount: list.length,
      byAgent
    })
  }
  daily.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))

  // Environment breakdown (Host OS vs WSL)
  const environments: EnvironmentBreakdownRow[] = (['local', 'wsl'] as const)
    .map((env) => {
      const list = rangeRecords.filter((r) => r.environment === env)
      const envTotals = computeTotals(list)
      const speed = computeWeightedOutputTokPerSec(list)
      return {
        environment: env,
        label: env === 'local' ? '本机原生环境 (Host OS)' : 'WSL 虚拟机子系统 (WSL)',
        totalTokens: envTotals.totalTokens,
        outputTokens: envTotals.outputTokens,
        avgOutputTokPerSec: speed.avg,
        sessionCount: envTotals.sessionCount,
        turnCount: envTotals.turnCount
      }
    })
    .filter((e) => e.turnCount > 0 || e.environment === 'local')

  // Recent sessions table (top 80 newest in range)
  const bySessionMap = new Map<string, UsageTurnRecord[]>()
  for (const r of rangeRecords) {
    const sKey = `${r.agent}::${r.environment}::${r.sessionId}`
    let arr = bySessionMap.get(sKey)
    if (!arr) {
      arr = []
      bySessionMap.set(sKey, arr)
    }
    arr.push(r)
  }

  const recentSessions: SessionSummaryRow[] = []
  for (const [sKey, list] of bySessionMap.entries()) {
    const first = list[0]!
    let updatedAtMs = first.timestampMs
    let latestModel = first.model
    let totalTokens = 0
    let outputTokens = 0
    let cachedInputTokens = 0
    for (const item of list) {
      totalTokens += item.totalTokens
      outputTokens += item.outputTokens
      cachedInputTokens += item.cachedInputTokens
      if (item.timestampMs >= updatedAtMs) {
        updatedAtMs = item.timestampMs
        latestModel = item.model
      }
    }
    const speed = computeWeightedOutputTokPerSec(list)
    const lowerSid = first.sessionId.toLowerCase()
    const uuid = extractUuid(lowerSid)
    const running =
      runningSessionKeys.has(lowerSid) || (uuid !== null && runningSessionKeys.has(uuid))

    recentSessions.push({
      key: sKey,
      sessionId: first.sessionId,
      agent: first.agent,
      agentLabel: first.agentLabel,
      environment: first.environment,
      source: first.source,
      model: latestModel,
      updatedAtMs,
      turnCount: list.length,
      totalTokens,
      outputTokens,
      cachedInputTokens,
      avgOutputTokPerSec: speed.avg,
      running
    })
  }
  recentSessions.sort((a, b) => b.updatedAtMs - a.updatedAtMs)
  const cappedSessions = recentSessions.slice(0, 80)

  // Recent 48 timed turns chronologically for sparklines & throughput curve
  const sortedSamples = [...allSamples].sort(
    (a, b) => a.record.timestampMs - b.record.timestampMs
  )
  const recentSeries: LiveSeriesPoint[] = sortedSamples.slice(-48).map((s) => ({
    timestampMs: s.record.timestampMs,
    outputTokPerSec: round1(s.outputTokPerSec),
    totalTokPerSec: round1(s.totalTokPerSec),
    outputTokens: s.record.outputTokens,
    totalTokens: s.record.totalTokens,
    agent: s.record.agent,
    agentLabel: s.record.agentLabel,
    model: s.record.model
  }))

  return {
    generatedAtMs: nowMs,
    scanDurationMs,
    range,
    totals,
    todayTotals,
    throughput,
    agents,
    models: models.slice(0, 50),
    daily,
    environments,
    recentSessions: cappedSessions,
    recentSeries,
    orcaLiveAgents: {
      working: orcaLiveAgents.working,
      waiting: orcaLiveAgents.waiting,
      total: orcaLiveAgents.total,
      focusedWorkspace: orcaLiveAgents.focusedWorkspace
    },
    sources: enrichedSources,
    complianceSummary: {
      networkRequestsMade: 0,
      credentialFilesBlocked,
      contentFieldsRetained: 0,
      readOnlyMode: true
    }
  }
}

function escapeCsvCell(value: string | number): string {
  const s = String(value)
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`
  }
  return s
}

export function formatSnapshotCsv(snapshot: PulseSnapshot): string {
  const header = [
    'Type',
    'Name',
    'Agent',
    'Environment',
    'AvgOutputTokPerSec',
    'PeakOutputTokPerSec',
    'OutputTokens',
    'InputTokens',
    'CachedInputTokens',
    'CacheWriteTokens',
    'ReasoningTokens',
    'TotalTokens',
    'CacheHitRate',
    'Turns',
    'Sessions',
    'EstimatedCostUSD'
  ].join(',')

  const rows: string[] = [header]
  for (const a of snapshot.agents) {
    rows.push(
      [
        'Agent',
        a.label,
        a.agent,
        'all',
        a.avgOutputTokPerSec,
        a.peakOutputTokPerSec,
        a.totals.outputTokens,
        a.totals.inputTokens,
        a.totals.cachedInputTokens,
        a.totals.cacheWriteTokens,
        a.totals.reasoningTokens,
        a.totals.totalTokens,
        a.totals.cacheHitRate,
        a.totals.turnCount,
        a.totals.sessionCount,
        a.totals.estimatedCostUsd
      ]
        .map(escapeCsvCell)
        .join(',')
    )
  }

  for (const m of snapshot.models) {
    rows.push(
      [
        'Model',
        m.model,
        m.agents.join('+'),
        'all',
        m.avgOutputTokPerSec,
        m.peakOutputTokPerSec,
        m.totals.outputTokens,
        m.totals.inputTokens,
        m.totals.cachedInputTokens,
        m.totals.cacheWriteTokens,
        m.totals.reasoningTokens,
        m.totals.totalTokens,
        m.totals.cacheHitRate,
        m.totals.turnCount,
        m.totals.sessionCount,
        m.totals.estimatedCostUsd
      ]
        .map(escapeCsvCell)
        .join(',')
    )
  }

  for (const d of snapshot.daily) {
    rows.push(
      [
        'Daily',
        d.date,
        'all',
        'all',
        d.avgOutputTokPerSec,
        0,
        d.outputTokens,
        d.inputTokens,
        d.cachedInputTokens,
        d.cacheWriteTokens,
        0,
        d.totalTokens,
        0,
        d.turnCount,
        0,
        0
      ]
        .map(escapeCsvCell)
        .join(',')
    )
  }

  return rows.join('\n') + '\n'
}
