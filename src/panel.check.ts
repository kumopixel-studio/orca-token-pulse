// Scenarios rendered by `orca plugin check` and `orca plugin shot --scenario <name>`.
import { defineCheck } from 'orca/testing'
import type { PulseSnapshot } from './protocol'
import { STORAGE_MOCK_SNAPSHOT_KEY } from './worker'

const NOW = 1_767_056_400_000

const emptySnapshot: PulseSnapshot = {
  generatedAtMs: NOW,
  scanDurationMs: 4,
  range: '7d',
  totals: {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    cacheHitRate: 0,
    estimatedCostUsd: 0,
    turnCount: 0,
    sessionCount: 0
  },
  todayTotals: {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    cacheHitRate: 0,
    estimatedCostUsd: 0,
    turnCount: 0,
    sessionCount: 0
  },
  throughput: {
    liveOutputTokPerSec: 0,
    liveTotalTokPerSec: 0,
    avgOutputTokPerSec: 0,
    avgDecodeTokPerSec: null,
    p50OutputTokPerSec: 0,
    p95OutputTokPerSec: 0,
    peakOutputTokPerSec: 0,
    avgTotalTokPerSec: 0,
    medianTtftMs: null,
    timedTurnCount: 0,
    lastActiveAtMs: null,
    isLiveGenerating: false
  },
  agents: [],
  models: [],
  daily: [],
  environments: [
    {
      environment: 'local',
      label: '本机原生环境 (Host OS)',
      totalTokens: 0,
      outputTokens: 0,
      avgOutputTokPerSec: 0,
      sessionCount: 0,
      turnCount: 0
    }
  ],
  recentSessions: [],
  recentSeries: [],
  orcaLiveAgents: { working: 0, waiting: 0, total: 0, focusedWorkspace: null },
  sources: [
    {
      id: 'claude-local',
      settingKey: 'enableClaudeCode',
      label: 'Claude Code',
      enabled: true,
      detected: false,
      environment: 'local',
      displayPath: '~/.claude/projects',
      fileCount: 0,
      recordCount: 0,
      accessMode: 'read-only-metadata',
      policyNote: '仅只读解析用户本地 projects/*.jsonl 中的 usage 数值与时间戳'
    }
  ],
  complianceSummary: {
    networkRequestsMade: 0,
    credentialFilesBlocked: 3,
    contentFieldsRetained: 0,
    readOnlyMode: true
  }
}

const activeMultiAgentSnapshot: PulseSnapshot = {
  generatedAtMs: NOW,
  scanDurationMs: 12,
  range: '7d',
  totals: {
    inputTokens: 1_840_200,
    cachedInputTokens: 14_620_000,
    cacheWriteTokens: 920_400,
    outputTokens: 486_500,
    reasoningTokens: 142_300,
    totalTokens: 17_867_100,
    cacheHitRate: 0.841,
    estimatedCostUsd: 24.68,
    turnCount: 418,
    sessionCount: 34
  },
  todayTotals: {
    inputTokens: 312_000,
    cachedInputTokens: 2_890_000,
    cacheWriteTokens: 145_000,
    outputTokens: 94_200,
    reasoningTokens: 28_400,
    totalTokens: 3_441_200,
    cacheHitRate: 0.863,
    estimatedCostUsd: 4.52,
    turnCount: 76,
    sessionCount: 8
  },
  throughput: {
    liveOutputTokPerSec: 96.4,
    liveTotalTokPerSec: 12_840.0,
    avgOutputTokPerSec: 78.6,
    avgDecodeTokPerSec: 118.2,
    p50OutputTokPerSec: 74.5,
    p95OutputTokPerSec: 164.8,
    peakOutputTokPerSec: 238.5,
    avgTotalTokPerSec: 9_620.4,
    medianTtftMs: 1240,
    timedTurnCount: 392,
    lastActiveAtMs: NOW - 4_000,
    isLiveGenerating: true
  },
  agents: [
    {
      agent: 'codex',
      label: 'OpenAI Codex',
      totals: {
        inputTokens: 820_000,
        cachedInputTokens: 6_450_000,
        cacheWriteTokens: 0,
        outputTokens: 198_000,
        reasoningTokens: 74_000,
        totalTokens: 7_468_000,
        cacheHitRate: 0.887,
        estimatedCostUsd: 6.45,
        turnCount: 165,
        sessionCount: 14
      },
      avgOutputTokPerSec: 82.4,
      peakOutputTokPerSec: 176.2,
      shareRatio: 0.418,
      lastActiveAtMs: NOW - 4_000,
      activeInOrca: 1
    },
    {
      agent: 'claude',
      label: 'Claude Code',
      totals: {
        inputTokens: 410_200,
        cachedInputTokens: 5_120_000,
        cacheWriteTokens: 780_400,
        outputTokens: 142_500,
        reasoningTokens: 38_300,
        totalTokens: 6_453_100,
        cacheHitRate: 0.811,
        estimatedCostUsd: 13.02,
        turnCount: 128,
        sessionCount: 9
      },
      avgOutputTokPerSec: 64.8,
      peakOutputTokPerSec: 112.5,
      shareRatio: 0.361,
      lastActiveAtMs: NOW - 180_000,
      activeInOrca: 1
    },
    {
      agent: 'antigravity',
      label: 'Antigravity',
      totals: {
        inputTokens: 420_000,
        cachedInputTokens: 2_310_000,
        cacheWriteTokens: 0,
        outputTokens: 98_000,
        reasoningTokens: 0,
        totalTokens: 2_828_000,
        cacheHitRate: 0.846,
        estimatedCostUsd: 3.84,
        turnCount: 74,
        sessionCount: 6
      },
      avgOutputTokPerSec: 128.6,
      peakOutputTokPerSec: 238.5,
      shareRatio: 0.158,
      lastActiveAtMs: NOW - 45_000,
      activeInOrca: 0
    },
    {
      agent: 'opencode',
      label: 'OpenCode',
      totals: {
        inputTokens: 190_000,
        cachedInputTokens: 740_000,
        cacheWriteTokens: 140_000,
        outputTokens: 48_000,
        reasoningTokens: 30_000,
        totalTokens: 1_118_000,
        cacheHitRate: 0.692,
        estimatedCostUsd: 1.37,
        turnCount: 51,
        sessionCount: 5
      },
      avgOutputTokPerSec: 118.2,
      peakOutputTokPerSec: 196.0,
      shareRatio: 0.063,
      lastActiveAtMs: NOW - 600_000,
      activeInOrca: 0
    }
  ],
  models: [
    {
      model: 'gpt-6.3-astra',
      agents: ['OpenAI Codex'],
      totals: {
        inputTokens: 820_000,
        cachedInputTokens: 6_450_000,
        cacheWriteTokens: 0,
        outputTokens: 198_000,
        reasoningTokens: 74_000,
        totalTokens: 7_468_000,
        cacheHitRate: 0.887,
        estimatedCostUsd: 6.45,
        turnCount: 165,
        sessionCount: 14
      },
      avgOutputTokPerSec: 82.4,
      p95OutputTokPerSec: 148.0,
      peakOutputTokPerSec: 176.2,
      shareRatio: 0.418
    },
    {
      model: 'claude-opus-5-5',
      agents: ['Claude Code'],
      totals: {
        inputTokens: 410_200,
        cachedInputTokens: 5_120_000,
        cacheWriteTokens: 780_400,
        outputTokens: 142_500,
        reasoningTokens: 38_300,
        totalTokens: 6_453_100,
        cacheHitRate: 0.811,
        estimatedCostUsd: 13.02,
        turnCount: 128,
        sessionCount: 9
      },
      avgOutputTokPerSec: 64.8,
      p95OutputTokPerSec: 96.4,
      peakOutputTokPerSec: 112.5,
      shareRatio: 0.361
    }
  ],
  daily: [
    {
      date: '2026-12-28',
      totalTokens: 5_820_000,
      outputTokens: 162_000,
      inputTokens: 610_000,
      cachedInputTokens: 4_748_000,
      cacheWriteTokens: 300_000,
      avgOutputTokPerSec: 74.2,
      turnCount: 142,
      byAgent: { codex: 2_600_000, claude: 2_200_000, antigravity: 1_020_000 }
    },
    {
      date: '2026-12-29',
      totalTokens: 8_605_900,
      outputTokens: 230_300,
      inputTokens: 918_200,
      cachedInputTokens: 6_982_000,
      cacheWriteTokens: 475_400,
      avgOutputTokPerSec: 81.5,
      turnCount: 200,
      byAgent: { codex: 3_520_000, claude: 3_150_000, antigravity: 1_217_900, opencode: 718_000 }
    },
    {
      date: '2026-12-30',
      totalTokens: 3_441_200,
      outputTokens: 94_200,
      inputTokens: 312_000,
      cachedInputTokens: 2_890_000,
      cacheWriteTokens: 145_000,
      avgOutputTokPerSec: 88.9,
      turnCount: 76,
      byAgent: { codex: 1_348_000, claude: 1_103_100, antigravity: 590_100, opencode: 400_000 }
    }
  ],
  environments: [
    {
      environment: 'local',
      label: '本机原生环境 (Host OS)',
      totalTokens: 15_947_100,
      outputTokens: 432_500,
      avgOutputTokPerSec: 79.4,
      sessionCount: 29,
      turnCount: 368
    },
    {
      environment: 'wsl',
      label: 'WSL 虚拟机子系统 (WSL)',
      totalTokens: 1_920_000,
      outputTokens: 54_000,
      avgOutputTokPerSec: 73.1,
      sessionCount: 5,
      turnCount: 50
    }
  ],
  recentSessions: [
    {
      key: 'codex::local::01a2bcd2',
      sessionId: '01a2bcd2-b3b6-7ed0-8c28-8dbeb275f124',
      agent: 'codex',
      agentLabel: 'OpenAI Codex',
      environment: 'local',
      source: 'local-jsonl',
      model: 'gpt-6.3-astra',
      updatedAtMs: NOW - 4_000,
      turnCount: 24,
      totalTokens: 1_348_000,
      outputTokens: 38_400,
      cachedInputTokens: 1_180_000,
      avgOutputTokPerSec: 96.4,
      running: true
    },
    {
      key: 'claude::local::9c14ef20',
      sessionId: '9c14ef20-41be-4a12-901d-28ab91e04411',
      agent: 'claude',
      agentLabel: 'Claude Code',
      environment: 'local',
      source: 'local-jsonl',
      model: 'claude-opus-5-5',
      updatedAtMs: NOW - 180_000,
      turnCount: 19,
      totalTokens: 1_103_100,
      outputTokens: 29_800,
      cachedInputTokens: 912_000,
      avgOutputTokPerSec: 66.2,
      running: true
    }
  ],
  recentSeries: [48, 62, 59, 74, 88, 95, 71, 84, 112, 136, 98, 124, 158, 142, 89, 96.4].map(
    (rate, idx) => ({
      timestampMs: NOW - (16 - idx) * 15_000,
      outputTokPerSec: rate,
      totalTokPerSec: rate * 110,
      outputTokens: Math.round(rate * 3.5),
      totalTokens: Math.round(rate * 380),
      agent: idx % 2 === 0 ? 'codex' : 'antigravity',
      agentLabel: idx % 2 === 0 ? 'OpenAI Codex' : 'Antigravity',
      model: idx % 2 === 0 ? 'gpt-6.3-astra' : 'gemini-carbon-high'
    })
  ),
  orcaLiveAgents: {
    working: 2,
    waiting: 0,
    total: 3,
    focusedWorkspace: 'orca-token-pulse'
  },
  sources: [
    {
      id: 'codex-sessions-local',
      settingKey: 'enableCodex',
      label: 'OpenAI Codex',
      enabled: true,
      detected: true,
      environment: 'local',
      displayPath: '~/.codex/sessions',
      fileCount: 181,
      recordCount: 165,
      accessMode: 'read-only-metadata',
      policyNote: '仅只读解析本地 rollout JSONL 的 token_usage_record / token_count，跳过 auth.json'
    },
    {
      id: 'claude-local',
      settingKey: 'enableClaudeCode',
      label: 'Claude Code',
      enabled: true,
      detected: true,
      environment: 'local',
      displayPath: '~/.claude/projects',
      fileCount: 14,
      recordCount: 128,
      accessMode: 'read-only-metadata',
      policyNote: '仅只读解析用户本地 projects/*.jsonl 中的 usage 数值与时间戳，跳过 .credentials.json'
    }
  ],
  complianceSummary: {
    networkRequestsMade: 0,
    credentialFilesBlocked: 7,
    contentFieldsRetained: 0,
    readOnlyMode: true
  }
}

export default defineCheck({
  empty: {
    storage: {
      [STORAGE_MOCK_SNAPSHOT_KEY]: emptySnapshot as unknown as Record<string, never>
    }
  },
  active: {
    storage: {
      [STORAGE_MOCK_SNAPSHOT_KEY]: activeMultiAgentSnapshot as unknown as Record<string, never>
    }
  }
})
