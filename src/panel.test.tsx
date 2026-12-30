// Components panel UI tests using Orca's official testing harness.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'
import type { PulseSnapshot } from './protocol'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

const sampleSnapshot: PulseSnapshot = {
  generatedAtMs: 1_767_056_400_000,
  scanDurationMs: 8,
  range: '7d',
  totals: {
    inputTokens: 500_000,
    cachedInputTokens: 4_000_000,
    cacheWriteTokens: 100_000,
    outputTokens: 180_000,
    reasoningTokens: 40_000,
    totalTokens: 4_780_000,
    cacheHitRate: 0.87,
    estimatedCostUsd: 6.4,
    turnCount: 92,
    sessionCount: 11
  },
  todayTotals: {
    inputTokens: 120_000,
    cachedInputTokens: 980_000,
    cacheWriteTokens: 20_000,
    outputTokens: 45_000,
    reasoningTokens: 10_000,
    totalTokens: 1_165_000,
    cacheHitRate: 0.875,
    estimatedCostUsd: 1.5,
    turnCount: 21,
    sessionCount: 3
  },
  throughput: {
    liveOutputTokPerSec: 104.2,
    liveTotalTokPerSec: 11_200,
    avgOutputTokPerSec: 84.5,
    avgDecodeTokPerSec: 122.0,
    p50OutputTokPerSec: 80.1,
    p95OutputTokPerSec: 156.0,
    peakOutputTokPerSec: 210.4,
    avgTotalTokPerSec: 9_100,
    medianTtftMs: 980,
    timedTurnCount: 88,
    lastActiveAtMs: 1_767_056_395_000,
    isLiveGenerating: true
  },
  agents: [
    {
      agent: 'codex',
      label: 'OpenAI Codex',
      totals: {
        inputTokens: 300_000,
        cachedInputTokens: 2_500_000,
        cacheWriteTokens: 0,
        outputTokens: 110_000,
        reasoningTokens: 30_000,
        totalTokens: 2_910_000,
        cacheHitRate: 0.893,
        estimatedCostUsd: 3.1,
        turnCount: 54,
        sessionCount: 6
      },
      avgOutputTokPerSec: 88.4,
      peakOutputTokPerSec: 175.0,
      shareRatio: 0.609,
      lastActiveAtMs: 1_767_056_395_000,
      activeInOrca: 1
    },
    {
      agent: 'claude',
      label: 'Claude Code',
      totals: {
        inputTokens: 200_000,
        cachedInputTokens: 1_500_000,
        cacheWriteTokens: 100_000,
        outputTokens: 70_000,
        reasoningTokens: 10_000,
        totalTokens: 1_870_000,
        cacheHitRate: 0.833,
        estimatedCostUsd: 3.3,
        turnCount: 38,
        sessionCount: 5
      },
      avgOutputTokPerSec: 78.2,
      peakOutputTokPerSec: 210.4,
      shareRatio: 0.391,
      lastActiveAtMs: 1_767_056_100_000,
      activeInOrca: 0
    }
  ],
  models: [
    {
      model: 'gpt-6.3-astra',
      agents: ['OpenAI Codex'],
      totals: {
        inputTokens: 300_000,
        cachedInputTokens: 2_500_000,
        cacheWriteTokens: 0,
        outputTokens: 110_000,
        reasoningTokens: 30_000,
        totalTokens: 2_910_000,
        cacheHitRate: 0.893,
        estimatedCostUsd: 3.1,
        turnCount: 54,
        sessionCount: 6
      },
      avgOutputTokPerSec: 88.4,
      p95OutputTokPerSec: 145.0,
      peakOutputTokPerSec: 175.0,
      shareRatio: 0.609
    }
  ],
  daily: [
    {
      date: '2026-12-30',
      totalTokens: 1_165_000,
      outputTokens: 45_000,
      inputTokens: 120_000,
      cachedInputTokens: 980_000,
      cacheWriteTokens: 20_000,
      avgOutputTokPerSec: 88.0,
      turnCount: 21,
      byAgent: { codex: 800_000, claude: 365_000 }
    }
  ],
  environments: [
    {
      environment: 'local',
      label: '本机原生环境 (Host OS)',
      totalTokens: 4_780_000,
      outputTokens: 180_000,
      avgOutputTokPerSec: 84.5,
      sessionCount: 11,
      turnCount: 92
    }
  ],
  recentSessions: [
    {
      key: 'codex::local::s1',
      sessionId: 's1',
      agent: 'codex',
      agentLabel: 'OpenAI Codex',
      environment: 'local',
      source: 'local-jsonl',
      model: 'gpt-6.3-astra',
      updatedAtMs: 1_767_056_395_000,
      turnCount: 12,
      totalTokens: 800_000,
      outputTokens: 28_000,
      cachedInputTokens: 690_000,
      avgOutputTokPerSec: 104.2,
      running: true
    }
  ],
  recentSeries: [
    {
      timestampMs: 1_767_056_380_000,
      outputTokPerSec: 88.4,
      totalTokPerSec: 9400,
      outputTokens: 320,
      totalTokens: 34000,
      agent: 'codex',
      agentLabel: 'OpenAI Codex',
      model: 'gpt-6.3-astra'
    },
    {
      timestampMs: 1_767_056_395_000,
      outputTokPerSec: 104.2,
      totalTokPerSec: 11200,
      outputTokens: 410,
      totalTokens: 42000,
      agent: 'codex',
      agentLabel: 'OpenAI Codex',
      model: 'gpt-6.3-astra'
    }
  ],
  orcaLiveAgents: {
    working: 1,
    waiting: 0,
    total: 1,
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
      fileCount: 12,
      recordCount: 54,
      accessMode: 'read-only-metadata',
      policyNote: '仅只读解析本地 rollout JSONL'
    }
  ],
  complianceSummary: {
    networkRequestsMade: 0,
    credentialFilesBlocked: 4,
    contentFieldsRetained: 0,
    readOnlyMode: true
  }
}

test('renders live tok/s hero metrics, multi-agent shares, and switches tabs cleanly', async () => {
  const host = mockHost({
    capabilities: [
      'storage:own',
      'settings:own',
      'agent:read',
      'workspace:read',
      'history:read'
    ],
    requests: {
      'pulse.getSnapshot': () => sampleSnapshot,
      'pulse.resetPeak': () => ({
        ...sampleSnapshot,
        throughput: { ...sampleSnapshot.throughput, peakOutputTokPerSec: 104.2 }
      })
    }
  })

  panel = await mount(panelModule, { host })

  assert.ok(panel.find({ text: /104\.2 tok\/s/ }))
  assert.ok(panel.find({ text: /4\.78M Tokens/ }))
  assert.ok(panel.find({ text: /OpenAI Codex/ }))
  assert.ok(panel.find({ text: /Claude Code/ }))

  // Switch across Tabs using Orca's `panel.select` verb on the Tabs control
  await panel.select({ label: 'Token Pulse 视图切换' }, 'breakdown')
  assert.ok(panel.find({ label: '多维算力与 Token 排行表' }))

  await panel.select({ label: 'Token Pulse 视图切换' }, 'sessions')
  assert.ok(panel.find({ label: '近期本机 Agent 会话列表' }))

  await panel.select({ label: 'Token Pulse 视图切换' }, 'compliance')
  assert.ok(panel.find({ text: /零外部网络请求/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})
