// Integration tests for Token Pulse v2 trusted-worker over Orca's mockHost.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createActivate, deactivate } from './worker'

test('worker computes activeTokens & live tok/s, updates restrained status bar, and records zero refusals', async () => {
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
    // Active tokens: Codex (2000 uncached + 450 output = 2450) + Copilot (1550) = 4000
    assert.equal(snap.totals.activeTokens, 4_000)
    assert.equal(snap.totals.cachedInputTokens, 8_000)
    assert.equal(snap.throughput.avgOutputTokPerSec, 90)
    assert.equal(snap.throughput.liveOutputTokPerSec, 90)

    const sbCalls = host.callsOf('statusBar.update')
    assert.ok(sbCalls.length >= 1)
    assert.equal((sbCalls[0] as unknown as { text?: string })?.text, '90 tok/s · 4.0K')

    const summaryText = await worker.command('token-pulse.showSummary')
    assert.ok(typeof summaryText === 'string' && summaryText.includes('90 tok/s'))

    const afterReset = await worker.request('pulse.resetPeak', { range: 'today' })
    assert.equal(afterReset.throughput.peakOutputTokPerSec, 0)

    const afterDisable = await worker.request('pulse.setSourceEnabled', {
      settingKey: 'enableCodex',
      enabled: false,
      range: 'today'
    })
    assert.equal(afterDisable.totals.activeTokens, 1_550)

    const csvOut = await worker.request('pulse.exportCsv', { range: 'today' })
    assert.ok(csvOut.csv.includes('ActiveTokens'))

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
