// Pure multi-agent token & tok/s aggregation, project attribution, context depth, 24h rhythm, and CSV export.

import type {
  AgentBreakdownRow,
  DailyPoint,
  EnvironmentBreakdownRow,
  HourlyBucket,
  ModelBreakdownRow,
  ProjectBreakdownRow,
  PulseSnapshot,
  PulseSnapshotBundle,
  PulseThroughputMetrics,
  RangeSeriesPoint,
  SessionSummaryRow,
  SourceAuditItem,
  TimeRangeKey,
  TokenTotals,
  UsageTurnRecord
} from '../protocol'
import { formatAgentLabel } from './compliance'

export type OrcaHistorySessionInput = {
  sessionId: string
  agent: string
  hostId: string
  createdAt: number | null
  updatedAt: number
  messageCount: number
  totalTokens: number
}

export type BuildSnapshotParams = {
  records: readonly UsageTurnRecord[]
  orcaSessions: readonly OrcaHistorySessionInput[]
  enableOrcaHistoryFallback: boolean
  sources: readonly SourceAuditItem[]
  range: TimeRangeKey
  nowMs: number
  peakResetAtMs: number
  scanDurationMs: number
}

const UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const MAX_PLAUSIBLE_OUTPUT_TOK_PER_SEC = 650
const MAX_CHART_POINTS = 40

function round1(val: number): number {
  if (!Number.isFinite(val) || val <= 0) return 0
  return Math.round(val * 10) / 10
}

function round3(val: number): number {
  if (!Number.isFinite(val) || val <= 0) return 0
  return Math.round(val * 1000) / 1000
}

const uuidMemo = new Map<string, string | null>()
function extractUuid(text: string): string | null {
  let cached = uuidMemo.get(text)
  if (cached !== undefined) return cached
  const m = UUID_REGEX.exec(text)
  cached = m ? m[0].toLowerCase() : null
  if (uuidMemo.size < 20_000) uuidMemo.set(text, cached)
  return cached
}

const quarterHourDateCache = new Map<number, { dateKey: string; hour: number }>()
function getLocalDateAndHour(timestampMs: number): { dateKey: string; hour: number } {
  const bucket = Math.floor(timestampMs / 900_000)
  let hit = quarterHourDateCache.get(bucket)
  if (hit !== undefined) return hit
  const d = new Date(timestampMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  hit = { dateKey: `${y}-${m}-${day}`, hour: d.getHours() }
  if (quarterHourDateCache.size < 30_000) quarterHourDateCache.set(bucket, hit)
  return hit
}

function shortTimeLabel(timestampMs: number, includeDate: boolean): string {
  const d = new Date(timestampMs)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  if (!includeDate) return `${hh}:${mm}`
  const mo = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${mo}-${day} ${hh}:${mm}`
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
  let activeTokens = 0
  let subagentActiveTokens = 0
  let totalTokens = 0
  let subagentTotalTokens = 0
  let maxContextTokens = 0
  let contextTurnCount = 0
  let turnCount = 0
  const sessions = new Set<string>()

  for (const r of records) {
    const recTurns = r.archivedTurnCount && r.archivedTurnCount > 0 ? r.archivedTurnCount : 1
    turnCount += recTurns
    inputTokens += r.inputTokens
    cachedInputTokens += r.cachedInputTokens
    cacheWriteTokens += r.cacheWriteTokens
    outputTokens += r.outputTokens
    reasoningTokens += r.reasoningTokens
    activeTokens += r.activeTokens
    totalTokens += r.totalTokens
    if (r.isSubagent) {
      subagentActiveTokens += r.activeTokens
      subagentTotalTokens += r.totalTokens
    }

    if (r.archivedMaxContextTokens !== undefined) {
      const peakCtx = r.archivedMaxContextTokens
      if (peakCtx > 0) {
        contextTurnCount += recTurns
        if (peakCtx > maxContextTokens) maxContextTokens = peakCtx
      }
    } else if (r.source !== 'orca-history') {
      const turnContext = r.inputTokens + r.cachedInputTokens + r.cacheWriteTokens
      if (turnContext > 0) {
        contextTurnCount++
        if (turnContext > maxContextTokens) maxContextTokens = turnContext
      }
    }

    sessions.add(`${r.agent}:${r.sessionId}`)
  }

  const promptPool = inputTokens + cachedInputTokens + cacheWriteTokens
  const cacheHitRate = promptPool > 0 ? round3(cachedInputTokens / promptPool) : 0
  const reasoningShare = outputTokens > 0 ? round3(Math.min(1, reasoningTokens / outputTokens)) : 0
  const avgContextTokens = contextTurnCount > 0 ? Math.round(promptPool / contextTurnCount) : 0

  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    reasoningShare,
    activeTokens,
    subagentActiveTokens,
    totalTokens,
    subagentTotalTokens,
    cacheHitRate,
    avgContextTokens,
    maxContextTokens,
    turnCount,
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

/** Fast zero-allocation weighted average output tok/s when p95/peak are not needed. */
function computeAvgOnlyOutputTokPerSec(records: readonly UsageTurnRecord[]): number {
  let sumOut = 0
  let sumSec = 0
  for (const r of records) {
    if (r.durationMs === null || r.durationMs < 150 || r.outputTokens <= 0) continue
    const durationSec = r.durationMs / 1000
    const outRate = r.outputTokens / durationSec
    if (outRate > 0 && outRate <= MAX_PLAUSIBLE_OUTPUT_TOK_PER_SEC) {
      sumOut += r.outputTokens
      sumSec += durationSec
    }
  }
  return sumSec > 0 ? round1(sumOut / sumSec) : 0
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

function buildRangeSeries(
  rangeSamples: readonly TimedTurnSample[],
  range: TimeRangeKey
): RangeSeriesPoint[] {
  if (rangeSamples.length === 0) return []
  const sorted = [...rangeSamples].sort((a, b) => a.record.timestampMs - b.record.timestampMs)
  const includeDate = range !== 'today'

  if (sorted.length <= MAX_CHART_POINTS) {
    return sorted.map((s) => ({
      timestampMs: s.record.timestampMs,
      outputTokPerSec: round1(s.outputTokPerSec),
      outputTokens: s.record.outputTokens,
      turnCount: 1,
      label: `${shortTimeLabel(s.record.timestampMs, includeDate)} · ${s.record.agentLabel}`
    }))
  }

  const points: RangeSeriesPoint[] = []
  const bucketSize = sorted.length / MAX_CHART_POINTS
  for (let b = 0; b < MAX_CHART_POINTS; b++) {
    const startIdx = Math.floor(b * bucketSize)
    const endIdx = Math.min(sorted.length, Math.floor((b + 1) * bucketSize))
    if (endIdx <= startIdx) continue

    let sumOut = 0
    let sumSec = 0
    for (let i = startIdx; i < endIdx; i++) {
      const item = sorted[i]!
      sumOut += item.record.outputTokens
      sumSec += item.durationSec
    }
    const mid = sorted[Math.floor((startIdx + endIdx - 1) / 2)]!
    const count = endIdx - startIdx
    if (sumSec > 0) {
      points.push({
        timestampMs: mid.record.timestampMs,
        outputTokPerSec: round1(sumOut / sumSec),
        outputTokens: sumOut,
        turnCount: count,
        label: `${shortTimeLabel(mid.record.timestampMs, includeDate)} (${count}轮均值)`
      })
    }
  }
  return points
}

function lowerBoundTimestamp(records: readonly UsageTurnRecord[], minTs: number): number {
  if (minTs <= 0) return 0
  let lo = 0
  let hi = records.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (records[mid]!.timestampMs < minTs) lo = mid + 1
    else hi = mid
  }
  return lo
}

function prepareMergedSortedRecords(params: {
  records: readonly UsageTurnRecord[]
  orcaSessions: readonly OrcaHistorySessionInput[]
  enableOrcaHistoryFallback: boolean
  sources: readonly SourceAuditItem[]
  nowMs: number
}): {
  sortedRecords: UsageTurnRecord[]
  enrichedSources: SourceAuditItem[]
  todayTotals: TokenTotals
} {
  const { records: localRecords, orcaSessions, enableOrcaHistoryFallback, sources, nowMs } = params

  const knownSessionKeys = new Set<string>()
  for (const r of localRecords) {
    const low = r.sessionId.toLowerCase()
    knownSessionKeys.add(low)
    const uuid = extractUuid(low)
    if (uuid) knownSessionKeys.add(uuid)
  }

  const mergedRecords: UsageTurnRecord[] = localRecords.slice()
  let orcaFallbackAdded = 0

  for (const os of orcaSessions) {
    const rawId = (os.sessionId || '').toLowerCase()
    const uuid = extractUuid(rawId)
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
      project: null,
      isSubagent: false,
      model: agent,
      timestampMs: os.updatedAt || os.createdAt || nowMs,
      durationMs: null,
      decodeDurationMs: null,
      ttftMs: null,
      inputTokens: os.totalTokens,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      activeTokens: os.totalTokens,
      totalTokens: os.totalTokens
    })
  }

  mergedRecords.sort((a, b) => a.timestampMs - b.timestampMs)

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

  const todayStartMs = getRangeStartMs('today', nowMs)
  const todayIdx = lowerBoundTimestamp(mergedRecords, todayStartMs)
  const todayTotals = computeTotals(
    todayIdx === 0 ? mergedRecords : mergedRecords.slice(todayIdx)
  )

  return { sortedRecords: mergedRecords, enrichedSources, todayTotals }
}

function buildSnapshotFromSorted(params: {
  sortedRecords: readonly UsageTurnRecord[]
  enrichedSources: SourceAuditItem[]
  todayTotals: TokenTotals
  range: TimeRangeKey
  nowMs: number
  peakResetAtMs: number
  scanDurationMs: number
}): PulseSnapshot {
  const {
    sortedRecords,
    enrichedSources,
    todayTotals,
    range,
    nowMs,
    peakResetAtMs,
    scanDurationMs
  } = params

  const rangeStartMs = getRangeStartMs(range, nowMs)
  const startIdx = lowerBoundTimestamp(sortedRecords, rangeStartMs)
  const rangeRecords = startIdx === 0 ? sortedRecords : sortedRecords.slice(startIdx)

  const earliestTimestampMs =
    rangeRecords.length > 0 && rangeRecords[0]!.timestampMs > 0
      ? rangeRecords[0]!.timestampMs
      : null

  const totals = range === 'today' ? todayTotals : computeTotals(rangeRecords)

  const rangeSamples = extractTimedSamples(rangeRecords)
  let sumOut = 0
  let sumTotal = 0
  let sumSec = 0
  let decodeOut = 0
  let decodeSec = 0
  let timedTurnCount = 0
  let peakRate = 0
  const rates: number[] = []
  const ttfts: number[] = []

  for (const s of rangeSamples) {
    const recTurns =
      s.record.archivedTurnCount && s.record.archivedTurnCount > 0 ? s.record.archivedTurnCount : 1
    timedTurnCount += recTurns
    sumOut += s.record.outputTokens
    sumTotal += s.record.totalTokens
    sumSec += s.durationSec
    rates.push(s.outputTokPerSec)
    if (peakResetAtMs <= 0 || s.record.timestampMs >= peakResetAtMs) {
      if (s.outputTokPerSec > peakRate) peakRate = s.outputTokPerSec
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
  ttfts.sort((a, b) => a - b)

  const throughput: PulseThroughputMetrics = {
    avgOutputTokPerSec: sumSec > 0 ? round1(sumOut / sumSec) : 0,
    avgDecodeTokPerSec: decodeSec > 0 ? round1(decodeOut / decodeSec) : null,
    p50OutputTokPerSec: round1(percentile(rates, 0.5)),
    p95OutputTokPerSec: round1(percentile(rates, 0.95)),
    peakOutputTokPerSec: round1(peakRate),
    avgTotalTokPerSec: sumSec > 0 ? round1(sumTotal / sumSec) : 0,
    medianTtftMs: ttfts.length > 0 ? Math.round(percentile(ttfts, 0.5)) : null,
    timedTurnCount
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
    agents.push({
      agent,
      label: formatAgentLabel(agent),
      totals: agentTotals,
      avgOutputTokPerSec: speed.avg,
      p95OutputTokPerSec: speed.p95,
      peakOutputTokPerSec: speed.peak,
      shareRatio:
        totals.totalTokens > 0 ? round3(agentTotals.totalTokens / totals.totalTokens) : 0
    })
  }
  agents.sort((a, b) => b.totals.totalTokens - a.totals.totalTokens)

  // Per-Project breakdown
  const byProjectMap = new Map<string, UsageTurnRecord[]>()
  for (const r of rangeRecords) {
    if (!r.project) continue
    let arr = byProjectMap.get(r.project)
    if (!arr) {
      arr = []
      byProjectMap.set(r.project, arr)
    }
    arr.push(r)
  }

  const projects: ProjectBreakdownRow[] = []
  for (const [project, list] of byProjectMap.entries()) {
    const projTotals = computeTotals(list)
    const avgSpeed = computeAvgOnlyOutputTokPerSec(list)
    const agentSet = new Set<string>()
    for (const item of list) agentSet.add(item.agentLabel)
    projects.push({
      project,
      agents: [...agentSet],
      totals: projTotals,
      avgOutputTokPerSec: avgSpeed,
      shareRatio:
        totals.totalTokens > 0 ? round3(projTotals.totalTokens / totals.totalTokens) : 0
    })
  }
  projects.sort((a, b) => b.totals.totalTokens - a.totals.totalTokens)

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
      shareRatio:
        totals.totalTokens > 0 ? round3(modelTotals.totalTokens / totals.totalTokens) : 0
    })
  }
  models.sort((a, b) => b.totals.totalTokens - a.totals.totalTokens)

  // Daily series & 24-hour local rhythm buckets (single pass with cached local date/hour!)
  const hourly: HourlyBucket[] = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    activeTokens: 0,
    totalTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    turnCount: 0
  }))

  const byDateMap = new Map<string, UsageTurnRecord[]>()
  for (const r of rangeRecords) {
    const { dateKey: dKey, hour: hr } = getLocalDateAndHour(r.timestampMs)
    let arr = byDateMap.get(dKey)
    if (!arr) {
      arr = []
      byDateMap.set(dKey, arr)
    }
    arr.push(r)

    const bucket = hourly[hr]
    if (bucket) {
      bucket.activeTokens += r.activeTokens
      bucket.totalTokens += r.totalTokens
      bucket.cachedInputTokens += r.cachedInputTokens
      bucket.outputTokens += r.outputTokens
      bucket.turnCount += r.archivedTurnCount && r.archivedTurnCount > 0 ? r.archivedTurnCount : 1
    }
  }

  const daily: DailyPoint[] = []
  for (const [date, list] of byDateMap.entries()) {
    const dTotals = computeTotals(list)
    const avgSpeed = computeAvgOnlyOutputTokPerSec(list)
    const byAgent: Record<string, number> = {}
    for (const item of list) {
      byAgent[item.agent] = (byAgent[item.agent] ?? 0) + item.totalTokens
    }
    daily.push({
      date,
      activeTokens: dTotals.activeTokens,
      totalTokens: dTotals.totalTokens,
      outputTokens: dTotals.outputTokens,
      inputTokens: dTotals.inputTokens,
      cachedInputTokens: dTotals.cachedInputTokens,
      cacheWriteTokens: dTotals.cacheWriteTokens,
      avgOutputTokPerSec: avgSpeed,
      turnCount: dTotals.turnCount,
      byAgent
    })
  }
  daily.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))

  const environments: EnvironmentBreakdownRow[] = (['local', 'wsl'] as const)
    .map((env) => {
      const list = rangeRecords.filter((r) => r.environment === env)
      const envTotals = computeTotals(list)
      const avgSpeed = computeAvgOnlyOutputTokPerSec(list)
      return {
        environment: env,
        label: env === 'local' ? '本机原生' : 'WSL 子系统',
        activeTokens: envTotals.activeTokens,
        totalTokens: envTotals.totalTokens,
        outputTokens: envTotals.outputTokens,
        avgOutputTokPerSec: avgSpeed,
        sessionCount: envTotals.sessionCount,
        turnCount: envTotals.turnCount
      }
    })
    .filter((e) => e.turnCount > 0 || e.environment === 'local')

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
    let sessionProject = first.project
    let activeTokens = 0
    let totalTokens = 0
    let outputTokens = 0
    let cachedInputTokens = 0
    let maxContextTokens = 0
    let sessionTurnCount = 0
    for (const item of list) {
      sessionTurnCount +=
        item.archivedTurnCount && item.archivedTurnCount > 0 ? item.archivedTurnCount : 1
      activeTokens += item.activeTokens
      totalTokens += item.totalTokens
      outputTokens += item.outputTokens
      cachedInputTokens += item.cachedInputTokens
      if (item.archivedMaxContextTokens !== undefined) {
        const peakCtx = item.archivedMaxContextTokens
        if (peakCtx > maxContextTokens) maxContextTokens = peakCtx
      } else if (item.source !== 'orca-history') {
        const ctx = item.inputTokens + item.cachedInputTokens + item.cacheWriteTokens
        if (ctx > maxContextTokens) maxContextTokens = ctx
      }
      if (item.project && !sessionProject) sessionProject = item.project
      if (item.timestampMs >= updatedAtMs) {
        updatedAtMs = item.timestampMs
        latestModel = item.model
      }
    }
    const avgSpeed = computeAvgOnlyOutputTokPerSec(list)
    recentSessions.push({
      key: sKey,
      sessionId: first.sessionId,
      agent: first.agent,
      agentLabel: first.agentLabel,
      environment: first.environment,
      source: first.source,
      project: sessionProject,
      model: latestModel,
      updatedAtMs,
      turnCount: sessionTurnCount,
      activeTokens,
      totalTokens,
      outputTokens,
      cachedInputTokens,
      maxContextTokens,
      avgOutputTokPerSec: avgSpeed
    })
  }
  recentSessions.sort((a, b) => b.updatedAtMs - a.updatedAtMs)

  const rangeSeries = buildRangeSeries(rangeSamples, range)

  return {
    generatedAtMs: nowMs,
    scanDurationMs,
    range,
    earliestTimestampMs,
    totals,
    todayTotals,
    throughput,
    agents,
    projects: projects.slice(0, 30),
    models: models.slice(0, 35),
    daily,
    hourly,
    environments,
    recentSessions: recentSessions.slice(0, 50),
    rangeSeries,
    sources: enrichedSources
  }
}

export function buildPulseSnapshot(params: BuildSnapshotParams): PulseSnapshot {
  const prep = prepareMergedSortedRecords(params)
  return buildSnapshotFromSorted({
    sortedRecords: prep.sortedRecords,
    enrichedSources: prep.enrichedSources,
    todayTotals: prep.todayTotals,
    range: params.range,
    nowMs: params.nowMs,
    peakResetAtMs: params.peakResetAtMs,
    scanDurationMs: params.scanDurationMs
  })
}

export function buildPulseSnapshotBundle(
  params: Omit<BuildSnapshotParams, 'range'>
): PulseSnapshotBundle {
  const prep = prepareMergedSortedRecords(params)
  const common = {
    sortedRecords: prep.sortedRecords,
    enrichedSources: prep.enrichedSources,
    todayTotals: prep.todayTotals,
    nowMs: params.nowMs,
    peakResetAtMs: params.peakResetAtMs,
    scanDurationMs: params.scanDurationMs
  }
  return {
    today: buildSnapshotFromSorted({ ...common, range: 'today' }),
    '7d': buildSnapshotFromSorted({ ...common, range: '7d' }),
    '30d': buildSnapshotFromSorted({ ...common, range: '30d' }),
    all: buildSnapshotFromSorted({ ...common, range: 'all' })
  }
}

function escapeCsvCell(value: string | number): string {
  const s = String(value)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function formatSnapshotCsv(snapshot: PulseSnapshot): string {
  const header = [
    'Category',
    'Name',
    'Agent',
    'AvgOutputTokPerSec',
    'P95OutputTokPerSec',
    'PeakOutputTokPerSec',
    'TotalTokens',
    'OutputTokens',
    'NewInputTokens',
    'CacheWriteTokens',
    'CacheReadTokens',
    'CacheHitRate',
    'AvgContextTokens',
    'MaxContextTokens',
    'Turns',
    'Sessions'
  ].join(',')

  const rows: string[] = [header]
  for (const a of snapshot.agents) {
    rows.push(
      [
        'Agent',
        a.label,
        a.agent,
        a.avgOutputTokPerSec,
        a.p95OutputTokPerSec,
        a.peakOutputTokPerSec,
        a.totals.totalTokens,
        a.totals.outputTokens,
        a.totals.inputTokens,
        a.totals.cacheWriteTokens,
        a.totals.cachedInputTokens,
        a.totals.cacheHitRate,
        a.totals.avgContextTokens,
        a.totals.maxContextTokens,
        a.totals.turnCount,
        a.totals.sessionCount
      ]
        .map(escapeCsvCell)
        .join(',')
    )
  }

  for (const p of snapshot.projects) {
    rows.push(
      [
        'Project',
        p.project,
        p.agents.join('+'),
        p.avgOutputTokPerSec,
        0,
        0,
        p.totals.totalTokens,
        p.totals.outputTokens,
        p.totals.inputTokens,
        p.totals.cacheWriteTokens,
        p.totals.cachedInputTokens,
        p.totals.cacheHitRate,
        p.totals.avgContextTokens,
        p.totals.maxContextTokens,
        p.totals.turnCount,
        p.totals.sessionCount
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
        m.avgOutputTokPerSec,
        m.p95OutputTokPerSec,
        m.peakOutputTokPerSec,
        m.totals.totalTokens,
        m.totals.outputTokens,
        m.totals.inputTokens,
        m.totals.cacheWriteTokens,
        m.totals.cachedInputTokens,
        m.totals.cacheHitRate,
        m.totals.avgContextTokens,
        m.totals.maxContextTokens,
        m.totals.turnCount,
        m.totals.sessionCount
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
        d.avgOutputTokPerSec,
        0,
        0,
        d.totalTokens,
        d.outputTokens,
        d.inputTokens,
        d.cacheWriteTokens,
        d.cachedInputTokens,
        0,
        0,
        0,
        d.turnCount,
        0
      ]
        .map(escapeCsvCell)
        .join(',')
    )
  }

  return rows.join('\n') + '\n'
}
