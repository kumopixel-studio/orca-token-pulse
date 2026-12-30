// Integration tests for Token Pulse v2.1 trusted-worker over Orca's mockHost.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createActivate, deactivate } from './worker'

test('worker switches ranges instantaneously from memory cache with distinct tok/s & series and zero live-agent calls', async () => {
  const root = join(tmpdir(), `orca-token-pulse-worker-${Date.now()}`)
  const home = join(root, 'home')
  const fixedNow = Date.parse('2026-12-30T12:00:00.000Z')

  try {
    mkdirSync(join(home, '.codex', 'sessions'), { recursive: true })
    mkdirSync(join(home, '.claude', 'projects', 'oldProj'), { recursive: true })
    const oldClaudeFile = join(home, '.claude', 'projects', 'oldProj', 'october-session.jsonl')
    // Older than 30 days (Oct 20, 2026): included in 'all', excluded from '30d'
    writeFileSync(
      oldClaudeFile,
      [
        JSON.stringify({
          type: 'user',
          cwd: 'C:\\Users\\Alice\\workspace\\legacy-october',
          sessionId: 'claude-oct-20',
          timestamp: '2026-10-20T08:00:00.000Z'
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'claude-oct-20',
          requestId: 'req-oct-1',
          timestamp: '2026-10-20T08:00:05.000Z',
          message: {
            model: 'claude-opus-5-5',
            usage: { input_tokens: 2500, cache_read_input_tokens: 15000, output_tokens: 500 }
          }
        })
      ].join('\n'),
      'utf8'
    )
    writeFileSync(
      join(home, '.codex', 'sessions', 'rollout-1.jsonl'),
      [
        // Turn 1: 3 days ago (included in 7d, excluded from today) -> 200 tok / 4s = 50 tok/s
        JSON.stringify({
          timestamp: '2026-12-27T06:00:00.000Z',
          type: 'turn_context',
          payload: { model: 'gpt-6.3-astra' }
        }),
        JSON.stringify({
          timestamp: '2026-12-27T06:00:04.000Z',
          type: 'token_usage_record',
          payload: {
            session_id: 'sess-codex-old',
            response_id: 'resp-old',
            model: 'gpt-6.3-astra',
            usage: {
              input_tokens: 5000,
              cached_input_tokens: 4000,
              output_tokens: 200,
              total_tokens: 5200
            }
          }
        }),
        // Turn 2: Today -> 450 tok / 5s = 90 tok/s
        JSON.stringify({
          timestamp: '2026-12-30T06:00:00.000Z',
          type: 'turn_context',
          payload: {
            model: 'gpt-6.3-astra',
            cwd: 'C:\\Users\\Alice\\workspace\\orca-token-pulse'
          }
        }),
        JSON.stringify({
          timestamp: '2026-12-30T06:00:05.000Z',
          type: 'token_usage_record',
          payload: {
            session_id: 'sess-codex-today',
            response_id: 'resp-today',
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
      capabilities: ['storage:own', 'settings:own', 'history:read'],
      results: {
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

    // 1. Query 'today': Codex today (2000 + 450 = 2450) + Copilot today (1550) = 4000; 450/5s = 90 tok/s
    const snapToday = await worker.request('pulse.getSnapshot', {
      range: 'today',
      forceRescan: false
    })
    assert.equal(snapToday.range, 'today')
    assert.equal(snapToday.totals.totalTokens, 12_000)
    assert.equal(snapToday.totals.activeTokens, 4_000)
    assert.equal(snapToday.throughput.avgOutputTokPerSec, 90)
    assert.equal(snapToday.rangeSeries.length, 1)
    assert.equal(snapToday.projects.length, 1)
    assert.equal(snapToday.projects[0]?.project, 'orca-token-pulse')
    assert.equal(snapToday.hourly.length, 24)
    assert.equal(snapToday.totals.maxContextTokens, 10_000)

    // 2. Switch to '7d' without rescanning: reuses cached dataset (agent.listSessions still called only once!)
    const snap7d = await worker.request('pulse.getSnapshot', {
      range: '7d',
      forceRescan: false
    })
    assert.equal(snap7d.range, '7d')
    // 4000 (today) + 1200 (3 days ago: 1000 uncached + 200 output) = 5200
    assert.equal(snap7d.totals.activeTokens, 5_200)
    // Weighted 7d tok/s = (200 + 450) / (4s + 5s) = 650 / 9 = 72.2 tok/s
    assert.equal(snap7d.throughput.avgOutputTokPerSec, 72.2)
    assert.equal(snap7d.rangeSeries.length, 2)
    assert.equal(host.callsOf('agent.listSessions').length, 1)

    // Zero calls to agents.list or workspace.readContext
    assert.equal(host.callsOf('agents.list').length, 0)
    assert.equal(host.callsOf('workspace.readContext').length, 0)

    const sbCalls = host.callsOf('statusBar.update')
    assert.ok(sbCalls.length >= 1)
    assert.equal((sbCalls[0] as unknown as { text?: string })?.text, '90 tok/s · 12.0K')

    const afterDisable = await worker.request('pulse.setSourceEnabled', {
      settingKey: 'enableCodex',
      enabled: false,
      range: 'today'
    })
    assert.equal(afterDisable.totals.activeTokens, 1_550)

    // 3. Verify '30d' vs 'all', and verify permanent lifetime ledger survives 30-day raw file deletion!
    const snap30d = await worker.request('pulse.getSnapshot', { range: '30d', forceRescan: false })
    const snapAllBeforeDelete = await worker.request('pulse.getSnapshot', {
      range: 'all',
      forceRescan: false
    })
    assert.ok(snapAllBeforeDelete.totals.activeTokens > snap30d.totals.activeTokens)
    assert.equal(
      snapAllBeforeDelete.totals.activeTokens - snap30d.totals.activeTokens,
      3_000 // Oct 20 Claude session: 2500 + 500 = 3000 active tokens
    )
    assert.equal(
      snapAllBeforeDelete.earliestTimestampMs,
      Date.parse('2026-10-20T08:00:05.000Z')
    )

    // Simulate Claude Code's 30-day `.last-cleanup` deleting the old raw .jsonl file from disk!
    rmSync(oldClaudeFile, { force: true })
    const snapAllAfterCleanup = await worker.request('pulse.getSnapshot', {
      range: 'all',
      forceRescan: true
    })
    // Local lifetime ledger permanently preserves the pruned >30d session!
    assert.equal(
      snapAllAfterCleanup.totals.activeTokens,
      snapAllBeforeDelete.totals.activeTokens
    )
    assert.ok(snapAllAfterCleanup.projects.some((p) => p.project === 'legacy-october'))

    // 4. Verify pulse.getAllSnapshots returns all 4 pre-computed ranges in one zero-scan bundle
    const bundleRes = await worker.request('pulse.getAllSnapshots', { forceRescan: false })
    assert.ok(bundleRes.snapshots.today)
    assert.ok(bundleRes.snapshots['7d'])
    assert.ok(bundleRes.snapshots['30d'])
    assert.ok(bundleRes.snapshots.all)
    assert.equal(bundleRes.snapshots.all.totals.activeTokens, snapAllAfterCleanup.totals.activeTokens)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
