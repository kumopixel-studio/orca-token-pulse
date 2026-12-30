// Integration tests for Token Pulse trusted-worker over Orca's mockHost.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createActivate, deactivate } from './worker'

test('worker computes live tok/s, updates status bar, handles source toggles, and records zero refusals', async () => {
  const root = join(tmpdir(), `orca-token-pulse-worker-${Date.now()}`)
  const home = join(root, 'home')
  const fixedNow = Date.parse('2026-12-30T06:00:10.000Z')

  try {
    mkdirSync(join(home, '.codex', 'sessions'), { recursive: true })
    writeFileSync(
      join(home, '.codex', 'sessions', 'rollout-1.jsonl'),
      [
        JSON.stringify({
          timestamp: '2026-12-30T06:00:00.000Z',
          type: 'turn_context',
          payload: { model: 'gpt-6.3-astra' }
        }),
        JSON.stringify({
          timestamp: '2026-12-30T06:00:05.000Z',
          type: 'token_usage_record',
          payload: {
            session_id: 'sess-codex-1',
            response_id: 'resp-1',
            model: 'gpt-6.3-astra',
            usage: {
              input_tokens: 10000,
              cached_input_tokens: 8000,
              output_tokens: 450,
              total_tokens: 10450
            }
          }
        })
      ].join('\n'),
      'utf8'
    )

    const host = mockHost({
      capabilities: [
        'storage:own',
        'settings:own',
        'agent:read',
        'workspace:read',
        'history:read'
      ],
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-1',
          branch: 'main',
          displayName: 'orca-token-pulse',
          terminals: []
        },
        'agents.list': {
          agents: [
            {
              terminalId: 't-1',
              title: 'Codex',
              agent: 'codex',
              state: 'working',
              stateStartedAt: fixedNow - 5000,
              sessionId: 'sess-codex-1'
            }
          ]
        },
        'agent.listSessions': {
          sessions: [
            {
              sessionId: 'copilot-sess-2',
              agent: 'copilot',
              title: 'Fix tests',
              workspaceId: 'ws-1',
              hostId: 'local',
              branch: 'main',
              createdAt: fixedNow - 30000,
              updatedAt: fixedNow - 2000,
              messageCount: 3,
              totalTokens: 1550,
              running: false
            }
          ],
          truncated: false
        }
      }
    })

    const workerModule = {
      default: createActivate({
        scannerOverrides: {
          homeDir: home,
          appDataRoamingDir: join(root, 'roaming'),
          wslHomes: [],
          disableSystemDiscovery: true
        },
        now: () => fixedNow,
        disableBackgroundTimer: true
      }),
      deactivate
    }

    const worker = await mountWorker(workerModule, { host })

    const snap = await worker.request('pulse.getSnapshot', { range: 'today' })
    // 10450 (Codex) + 1550 (Copilot via Orca history) = 12000
    assert.equal(snap.totals.totalTokens, 12_000)
    // 450 output tokens / 5.0s = 90.0 tok/s
    assert.equal(snap.throughput.avgOutputTokPerSec, 90)
    assert.equal(snap.throughput.liveOutputTokPerSec, 90)
    assert.equal(snap.throughput.peakOutputTokPerSec, 90)

    // Verify status bar updated with live tok/s
    const sbCalls = host.callsOf('statusBar.update')
    assert.ok(sbCalls.length >= 1)

    // Command summary string
    const summaryText = await worker.command('token-pulse.showSummary')
    assert.ok(typeof summaryText === 'string' && summaryText.includes('90.0 tok/s'))

    // Reset peak sets peakResetAtMs to fixedNow (after 06:00:05Z), clearing historical peak
    const afterReset = await worker.request('pulse.resetPeak', { range: 'today' })
    assert.equal(afterReset.throughput.peakOutputTokPerSec, 0)

    // Toggle Codex source off -> leaves only Copilot fallback (1550 tokens)
    const afterDisable = await worker.request('pulse.setSourceEnabled', {
      settingKey: 'enableCodex',
      enabled: false,
      range: 'today'
    })
    assert.equal(afterDisable.totals.totalTokens, 1_550)

    // CSV export
    const csvOut = await worker.request('pulse.exportCsv', { range: 'today' })
    assert.ok(csvOut.csv.includes('GitHub Copilot'))

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
