// Shared panel <-> editor <-> worker contract for Token Pulse.
export type TimeRangeKey = 'today' | '7d' | '30d' | 'all'

export type BreakdownDimension = 'agent' | 'model' | 'daily' | 'environment'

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
  /** Cache-hit / cached input tokens. */
  cachedInputTokens: number
  /** Cache creation / write tokens. */
  cacheWriteTokens: number
  /** Generated output tokens (normalized to include reasoning tokens across all providers). */
  outputTokens: number
  /** Thinking / reasoning subset of outputTokens when reported. */
  reasoningTokens: number
  /** Normalized total tokens: inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens. */
  totalTokens: number
  /** Provider-reported or standard public-pricing estimated USD cost. */
  costUsd: number | null
}

export type TokenTotals = {
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
  /** Ratio 0..1: cachedInputTokens / (inputTokens + cachedInputTokens + cacheWriteTokens). */
  cacheHitRate: number
  estimatedCostUsd: number
  turnCount: number
  sessionCount: number
}

export type PulseThroughputMetrics = {
  /** Sliding-window output tok/s from live generation within last 60s or active Orca token delta. */
  liveOutputTokPerSec: number
  /** Sliding-window total tok/s (prefill + decode) within last 60s. */
  liveTotalTokPerSec: number
  /** Weighted average output tok/s across timed turns in selected range. */
  avgOutputTokPerSec: number
  /** Weighted average pure streaming decode tok/s when firstToken timestamps exist. */
  avgDecodeTokPerSec: number | null
  /** Median (P50) per-turn output tok/s. */
  p50OutputTokPerSec: number
  /** 95th percentile (P95) per-turn output tok/s. */
  p95OutputTokPerSec: number
  /** Highest observed single-turn output tok/s (respects peak reset watermark). */
  peakOutputTokPerSec: number
  /** Weighted average total tok/s (input + cache + output / durationSec). */
  avgTotalTokPerSec: number
  /** Median Time-To-First-Token in ms when available. */
  medianTtftMs: number | null
  /** Count of turns with valid duration measurements. */
  timedTurnCount: number
  /** Epoch ms of most recent token activity on this computer. */
  lastActiveAtMs: number | null
  /** True when an agent in Orca is working or token logs updated within last 20 seconds. */
  isLiveGenerating: boolean
}

export type AgentBreakdownRow = {
  agent: string
  label: string
  totals: TokenTotals
  avgOutputTokPerSec: number
  peakOutputTokPerSec: number
  shareRatio: number
  lastActiveAtMs: number | null
  activeInOrca: number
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
  totalTokens: number
  outputTokens: number
  cachedInputTokens: number
  avgOutputTokPerSec: number
  running: boolean
}

export type LiveSeriesPoint = {
  timestampMs: number
  outputTokPerSec: number
  totalTokPerSec: number
  outputTokens: number
  totalTokens: number
  agent: string
  agentLabel: string
  model: string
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
  accessMode: 'read-only-metadata'
  policyNote: string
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
  recentSeries: LiveSeriesPoint[]
  orcaLiveAgents: {
    working: number
    waiting: number
    total: number
    focusedWorkspace: string | null
  }
  sources: SourceAuditItem[]
  complianceSummary: {
    networkRequestsMade: 0
    credentialFilesBlocked: number
    contentFieldsRetained: 0
    readOnlyMode: true
  }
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
    'pulse.exportDashboardJson': {
      input: { range: TimeRangeKey }
      output: { filename: string; json: string }
    }
  }
  interface PluginPanelEvents {
    'pulse.updated': { snapshot: PulseSnapshot }
    'pulse.command': { commandId: string }
  }
}
