// Calm, static Orca-native formatting helpers for status bar and worker commands.

import type { PulseSettingsConfig, PulseSnapshot, TimeRangeKey } from './protocol'

export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  // Switch to Billion (B) once reaching 100M (1亿 = 1e8), e.g. 1.33亿 -> 0.13B, 18.7亿 -> 1.87B
  if (value >= 100_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`
  if (value >= 100_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`
  if (value >= 10_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (value >= 100_000) return `${Math.round(value / 1_000)}K`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`
  return String(Math.round(value))
}

export function formatTokPerSec(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '0 tok/s'
  if (value >= 1000) return `${(value / 1000).toFixed(1)}K tok/s`
  if (value >= 10) return `${Math.round(value)} tok/s`
  return `${value.toFixed(1)} tok/s`
}

export function formatRangeLabel(range: TimeRangeKey): string {
  switch (range) {
    case 'today':
      return '今日'
    case '7d':
      return '7天'
    case '30d':
      return '30天'
    case 'all':
      return '全部'
  }
}

export function buildStatusBarPayload(
  snapshot: PulseSnapshot,
  mode: PulseSettingsConfig['statusBarMode']
): {
  id: string
  text: string
  icon: 'activity'
  tone: 'neutral'
  tooltip: string
  visible: true
} {
  const tp = snapshot.throughput
  const rateText = formatTokPerSec(tp.avgOutputTokPerSec)

  const todayActive = snapshot.todayTotals.activeTokens
  const activeCount = todayActive > 0 ? todayActive : snapshot.totals.activeTokens
  const tokenText = formatCompactTokens(activeCount)

  let text = `${rateText} · ${tokenText}`
  if (mode === 'tokPerSec') text = rateText
  else if (mode === 'todayTokens') text = `${tokenText} tok`
  if (text.length > 62) text = text.slice(0, 62)

  const todayCache = snapshot.todayTotals.cachedInputTokens
  const todayGross = snapshot.todayTotals.totalTokens
  const tooltip = [
    `均值 ${tp.avgOutputTokPerSec.toFixed(1)} tok/s · P95 ${tp.p95OutputTokPerSec.toFixed(1)} tok/s`,
    `今日实际 ${formatCompactTokens(todayActive)} · 总吞吐 ${formatCompactTokens(todayGross)}`,
    todayCache > 0 ? `缓存复用 ${formatCompactTokens(todayCache)}` : `${snapshot.agents.length} Agents`
  ]
    .join(' · ')
    .slice(0, 250)

  return {
    id: 'token-pulse-meter',
    text,
    icon: 'activity',
    tone: 'neutral',
    tooltip,
    visible: true
  }
}
