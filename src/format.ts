// Restrained, Orca-native formatting helpers for status bar and worker commands.

import type { PulseSettingsConfig, PulseSnapshot, TimeRangeKey } from './protocol'

export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`
  if (value >= 10_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}K`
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

/**
 * Orca-native restrained status bar formatting:
 * - Compact `"72 tok/s · 2.4M"` using actual active tokens (not billions of repeated cache hits)
 * - Quiet neutral `activity` icon when idle; dynamically lit `accent` + `zap` when actively generating
 */
export function buildStatusBarPayload(
  snapshot: PulseSnapshot,
  mode: PulseSettingsConfig['statusBarMode']
): {
  id: string
  text: string
  icon: 'zap' | 'activity'
  tone: 'accent' | 'neutral'
  tooltip: string
  visible: true
} {
  const tp = snapshot.throughput
  const primaryRate = tp.liveOutputTokPerSec > 0 ? tp.liveOutputTokPerSec : tp.avgOutputTokPerSec
  const rateText = formatTokPerSec(primaryRate)

  const todayActive = snapshot.todayTotals.activeTokens
  const activeCount = todayActive > 0 ? todayActive : snapshot.totals.activeTokens
  const tokenText = formatCompactTokens(activeCount)

  let text = `${rateText} · ${tokenText}`
  if (mode === 'tokPerSec') text = rateText
  else if (mode === 'todayTokens') text = `${tokenText} tok`
  if (text.length > 62) text = text.slice(0, 62)

  const todayCache = snapshot.todayTotals.cachedInputTokens
  const tooltip = [
    tp.isLiveGenerating
      ? `实时 ${tp.liveOutputTokPerSec > 0 ? tp.liveOutputTokPerSec.toFixed(1) : tp.avgOutputTokPerSec.toFixed(1)} tok/s`
      : `均值 ${tp.avgOutputTokPerSec.toFixed(1)} tok/s · P95 ${tp.p95OutputTokPerSec.toFixed(1)} tok/s`,
    `今日实际消耗 ${formatCompactTokens(todayActive)} (输出 ${formatCompactTokens(snapshot.todayTotals.outputTokens)})`,
    todayCache > 0 ? `缓存复用 ${formatCompactTokens(todayCache)}` : `${snapshot.agents.length} Agents`
  ]
    .join(' · ')
    .slice(0, 250)

  return {
    id: 'token-pulse-meter',
    text,
    icon: tp.isLiveGenerating ? 'zap' : 'activity',
    tone: tp.isLiveGenerating ? 'accent' : 'neutral',
    tooltip,
    visible: true
  }
}
