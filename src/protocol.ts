// Shared panel <-> worker contract for Token Pulse.
// Strictly statistical & historical usage/throughput telemetry — no live agent process/running tracking.

export type TimeRangeKey = 'today' | '7d' | '30d' | 'all'

export type TelemetrySourceKind =
  | 'local-jsonl'
  | 'local-sqlite'
  | 'local-json'
  | 'wsl-jsonl'
  | 'wsl-sqlite'
  | 'orca-history'
  | 'otel-jsonl'

export type ExecutionEnvironment = 'local' | 'wsl'

export type UsageTurnRecord = {
  id: string
  agent: string
  agentLabel: string
  source: TelemetrySourceKind
  environment: ExecutionEnvironment
  sessionId: string
  model: string
  timestampMs: number
  /** End-to-end LLM inference duration in ms (excludes idle human wait & separable tool execution). */
  durationMs: number | null
  /** Pure streaming decode duration (completed - firstToken) when available (e.g. OpenCode). */
  decodeDurationMs: number | null
  /** Time-to-first-token in ms when available. */
  ttftMs: number | null
  /** Non-cached new input tokens. */
  inputTokens: number
  /** Cache-hit / reused context tokens (tracked separately so headline consumption is not inflated). */
  cachedInputTokens: number
  /** Cache creation / write tokens. */
  cacheWriteTokens: number
  /** Generated output tokens (normalized to include reasoning tokens across all providers). */
  outputTokens: number
  /** Thinking / reasoning subset of outputTokens when reported. */
  reasoningTokens: number
  /** Actual newly processed + generated tokens: inputTokens + cacheWriteTokens + outputTokens. */
  activeTokens: number
  /** Gross context + output tokens including cache hits: activeTokens + cachedInputTokens. */
  totalTokens: number
}

export type TokenTotals = {
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  /** Actual active consumption (inputTokens + cacheWriteTokens + outputTokens), excluding cache hits. */
  activeTokens: number
  /** Gross tokens including repeated cache hits. */
  totalTokens: number
  /** Ratio 0..1: cachedInputTokens / (inputTokens + cachedInputTokens + cacheWriteTokens). */
  cacheHitRate: number
  turnCount: number
  sessionCount: number
}

export type PulseThroughputMetrics = {
  /** Weighted average output tok/s across timed turns in selected range. */
  avgOutputTokPerSec: number
  /** Weighted average pure streaming decode tok/s when firstToken timestamps exist in selected range. */
  avgDecodeTokPerSec: number | null
  /** Median (P50) per-turn output tok/s in selected range. */
  p50OutputTokPerSec: number
  /** 95th percentile (P95) per-turn output tok/s in selected range. */
  p95OutputTokPerSec: number
  /** Highest observed single-turn output tok/s in selected range (respects peak reset watermark). */
  peakOutputTokPerSec: number
  /** Weighted average total tok/s (input + cache + output / durationSec) in selected range. */
  avgTotalTokPerSec: number
  /** Median Time-To-First-Token in ms when available in selected range. */
  medianTtftMs: number | null
  /** Count of turns with valid duration measurements in selected range. */
  timedTurnCount: number
}

export type AgentBreakdownRow = {
  agent: string
  label: string
  totals: TokenTotals
  avgOutputTokPerSec: number
  p95OutputTokPerSec: number
  peakOutputTokPerSec: number
  /** Share of activeTokens across all agents in selected range (0..1). */
  shareRatio: number
}

export type ModelBreakdownRow = {
  model: string
  agents: string[]
  totals: TokenTotals
  avgOutputTokPerSec: number
  p95OutputTokPerSec: number
  peakOutputTokPerSec: number
  shareRatio: number
}

export type DailyPoint = {
  date: string
  activeTokens: number
  totalTokens: number
  outputTokens: number
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  avgOutputTokPerSec: number
  turnCount: number
  byAgent: Record<string, number>
}

export type EnvironmentBreakdownRow = {
  environment: ExecutionEnvironment
  label: string
  activeTokens: number
  totalTokens: number
  outputTokens: number
  avgOutputTokPerSec: number
  sessionCount: number
  turnCount: number
}

export type SessionSummaryRow = {
  key: string
  sessionId: string
  agent: string
  agentLabel: string
  environment: ExecutionEnvironment
  source: TelemetrySourceKind
  model: string
  updatedAtMs: number
  turnCount: number
  activeTokens: number
  totalTokens: number
  outputTokens: number
  cachedInputTokens: number
  avgOutputTokPerSec: number
}

export type RangeSeriesPoint = {
  timestampMs: number
  outputTokPerSec: number
  outputTokens: number
  turnCount: number
  label: string
}

export type SourceAuditItem = {
  id: string
  settingKey: string
  label: string
  enabled: boolean
  detected: boolean
  environment: 'local' | 'wsl' | 'orca'
  displayPath: string
  fileCount: number
  recordCount: number
}

export type PulseSnapshot = {
  generatedAtMs: number
  scanDurationMs: number
  range: TimeRangeKey
  totals: TokenTotals
  todayTotals: TokenTotals
  throughput: PulseThroughputMetrics
  agents: AgentBreakdownRow[]
  models: ModelBreakdownRow[]
  daily: DailyPoint[]
  environments: EnvironmentBreakdownRow[]
  recentSessions: SessionSummaryRow[]
  /** Time-ordered throughput points spanning the selected `range` (bucketed smoothly when >40 turns). */
  rangeSeries: RangeSeriesPoint[]
  sources: SourceAuditItem[]
}

export type PulseSettingsConfig = {
  defaultRange: TimeRangeKey
  refreshIntervalSeconds: number
  statusBarMode: 'both' | 'tokPerSec' | 'todayTokens'
  enableClaudeCode: boolean
  enableCodex: boolean
  enableGeminiAntigravity: boolean
  enableOpenCode: boolean
  enablePi: boolean
  enableVsCodeAgents: boolean
  enableWslScan: boolean
  enableOrcaHistoryFallback: boolean
  customOtelJsonlDir: string
}

declare module 'orca' {
  interface PluginRequests {
    'pulse.getSnapshot': {
      input: { range?: TimeRangeKey; forceRescan?: boolean } | undefined
      output: PulseSnapshot
    }
    'pulse.setSourceEnabled': {
      input: { settingKey: string; enabled: boolean; range?: TimeRangeKey }
      output: PulseSnapshot
    }
    'pulse.resetPeak': {
      input: { range?: TimeRangeKey } | undefined
      output: PulseSnapshot
    }
    'pulse.exportCsv': {
      input: { range: TimeRangeKey }
      output: { filename: string; csv: string }
    }
  }
  interface PluginPanelEvents {
    'pulse.updated': { range: TimeRangeKey; snapshot: PulseSnapshot }
    'pulse.command': { commandId: string }
  }
}
