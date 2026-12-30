// Shared human-readable formatting helpers for panel, worker status bar, and tests.

import type { PulseSettingsConfig, PulseSnapshot, TimeRangeKey } from './protocol'

export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}K`
  if (value >= 1_000) return `${(value / 1_000).toFixed(2)}K`
  return String(Math.round(value))
}

export function formatExactInt(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  return Math.round(value).toLocaleString('en-US')
}

export function formatTokPerSec(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '0.0 tok/s'
  if (value >= 1000) return `${(value / 1000).toFixed(2)}K tok/s`
  return `${value.toFixed(1)} tok/s`
}

export function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return '0.0%'
  return `${(Math.min(1, ratio) * 100).toFixed(1)}%`
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00'
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(2)}`
}

export function formatRangeLabel(range: TimeRangeKey): string {
  switch (range) {
    case 'today':
      return '今日'
    case '7d':
      return '近 7 天'
    case '30d':
      return '近 30 天'
    case 'all':
      return '全部历史'
  }
}

export function buildAsciiSparkline(values: readonly number[]): string {
  if (values.length === 0) return '—'
  const glyphs = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█']
  const slice = values.slice(-28).map((v) => (Number.isFinite(v) && v > 0 ? v : 0))
  const sorted = [...slice].sort((a, b) => a - b)
  const p90 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))] ?? 0
  const max = sorted[sorted.length - 1] ?? 0
  // Use P90 * 1.25 ceiling when a single outlier spike would otherwise flatten normal turns
  const scaleMax = p90 > 0 && max > p90 * 2.2 ? p90 * 1.25 : max
  if (scaleMax <= 0) return '▁'.repeat(slice.length)
  return slice
    .map((v) => {
      const clamped = Math.min(scaleMax, v)
      const idx = Math.min(
        glyphs.length - 1,
        Math.max(0, Math.round((clamped / scaleMax) * (glyphs.length - 1)))
      )
      return glyphs[idx]
    })
    .join('')
}

export function buildStatusBarPayload(
  snapshot: PulseSnapshot,
  mode: PulseSettingsConfig['statusBarMode']
): {
  id: string
  text: string
  icon: 'zap' | 'gauge'
  tone: 'accent' | 'neutral'
  tooltip: string
  visible: true
} {
  const tp = snapshot.throughput
  const primaryRate = tp.liveOutputTokPerSec > 0 ? tp.liveOutputTokPerSec : tp.avgOutputTokPerSec
  const rateText =
    tp.liveOutputTokPerSec > 0
      ? `${tp.liveOutputTokPerSec.toFixed(1)} tok/s`
      : primaryRate > 0
        ? `${primaryRate.toFixed(1)} tok/s`
        : '0.0 tok/s'

  const hasToday = snapshot.todayTotals.totalTokens > 0
  const tokenText = hasToday
    ? `今日 ${formatCompactTokens(snapshot.todayTotals.totalTokens)}`
    : `累计 ${formatCompactTokens(snapshot.totals.totalTokens)}`

  let text = `${rateText} · ${tokenText}`
  if (mode === 'tokPerSec') text = rateText
  else if (mode === 'todayTokens') text = tokenText
  if (text.length > 62) text = text.slice(0, 62)

  const tooltip = [
    `Token Pulse (${tp.isLiveGenerating ? '活跃生成中' : '就绪'})`,
    `实时: ${formatTokPerSec(tp.liveOutputTokPerSec)} · 均值: ${formatTokPerSec(tp.avgOutputTokPerSec)} · 峰值: ${formatTokPerSec(tp.peakOutputTokPerSec)}`,
    `今日: ${formatCompactTokens(snapshot.todayTotals.totalTokens)} Tokens · ${formatRangeLabel(snapshot.range)}: ${formatCompactTokens(snapshot.totals.totalTokens)} Tokens (${snapshot.agents.length} 个 Agent)`
  ]
    .join(' | ')
    .slice(0, 250)

  return {
    id: 'token-pulse-meter',
    text,
    icon: tp.isLiveGenerating ? 'zap' : 'gauge',
    tone: tp.isLiveGenerating ? 'accent' : 'neutral',
    tooltip,
    visible: true
  }
}

function escapeCsvField(val: string | number): string {
  const s = String(val)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function buildSnapshotCsvString(snapshot: PulseSnapshot): string {
  const lines: string[] = [
    [
      'Category',
      'Name',
      'Agent',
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
  ]

  for (const a of snapshot.agents) {
    lines.push(
      [
        'Agent',
        a.label,
        a.agent,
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
        .map(escapeCsvField)
        .join(',')
    )
  }

  for (const m of snapshot.models) {
    lines.push(
      [
        'Model',
        m.model,
        m.agents.join('+'),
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
        .map(escapeCsvField)
        .join(',')
    )
  }

  return lines.join('\n') + '\n'
}

export function buildDashboardFileString(snapshot: PulseSnapshot): string {
  return JSON.stringify(
    {
      schemaVersion: 1,
      title: 'Token Pulse 全机 AI Agent 算力遥测看板',
      defaultRange: snapshot.range,
      activeTab: 'overview',
      autoSync: true,
      exportedAt: new Date(snapshot.generatedAtMs).toISOString(),
      snapshot
    },
    null,
    2
  )
}
