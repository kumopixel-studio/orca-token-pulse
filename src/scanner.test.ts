// Unit tests for compliance guard, multi-agent parsers, active vs cache token separation, and incremental scanner.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { assert, test } from 'orca/testing'
import { formatCompactTokens } from './format'
import { buildPulseSnapshot, formatSnapshotCsv } from './scanner/aggregator'
import { extractProjectName, isCompliantPath, redactDisplayPath } from './scanner/compliance'
import { DEFAULT_PULSE_SETTINGS, TokenPulseScanner } from './scanner/engine'
import {
  parseAntigravityTranscriptJsonl,
  parseClaudeJsonl,
  parseClineUiMessagesJson,
  parseCodexJsonl,
  parseDshSessionJsonl,
  parseOpenCodeMessageRow,
  parseOtelOrGenericJsonl,
  parsePiSessionJsonl
} from './scanner/parsers'

test('compliance guard blocks every credential, secret, cookie, and auth file', () => {
  assert.equal(isCompliantPath('C:\\Users\\me\\.claude\\.credentials.json'), false)
  assert.equal(isCompliantPath('C:\\Users\\me\\.codex\\auth.json'), false)
  assert.equal(isCompliantPath('C:\\Users\\me\\.codex\\auth.json.lock'), false)
  assert.equal(isCompliantPath('C:\\Users\\me\\.codex\\.sandbox-secrets\\key.txt'), false)
  assert.equal(
    isCompliantPath('C:\\Users\\me\\AppData\\Roaming\\Code\\User\\globalStorage\\state.vscdb'),
    false
  )
  assert.equal(isCompliantPath('C:\\Users\\me\\.orca\\deepseek-api-key.enc'), false)
  assert.equal(
    isCompliantPath('C:\\Users\\me\\AppData\\Roaming\\orca\\mcp-server-set-key.sealed'),
    false
  )
  assert.equal(isCompliantPath('C:\\Users\\me\\AppData\\Roaming\\Antigravity\\Local State'), false)

  assert.equal(isCompliantPath('C:\\Users\\me\\workspace\\orca-token-pulse\\sample.jsonl'), true)
  assert.equal(isCompliantPath('C:\\Users\\me\\.claude\\projects\\demo\\session-1.jsonl'), true)
  assert.equal(
    isCompliantPath('C:\\Users\\me\\.codex\\sessions\\2026\\12\\30\\rollout-1.jsonl'),
    true
  )
  assert.equal(isCompliantPath('C:\\Users\\me\\.local\\share\\opencode\\opencode.db'), true)

  assert.equal(
    redactDisplayPath('C:\\Users\\Alice\\.claude\\projects', 'C:\\Users\\Alice'),
    '~/.claude/projects'
  )

  // Billions (B) threshold starts at 100M (1亿)
  assert.equal(formatCompactTokens(56_400_000), '56.4M')
  assert.equal(formatCompactTokens(100_000_000), '0.10B')
  assert.equal(formatCompactTokens(188_000_000), '0.19B')
  assert.equal(formatCompactTokens(1_870_000_000), '1.87B')

  // Privacy-safe project / worktree / bot attribution
  assert.equal(
    extractProjectName('C:\\Users\\Alice\\workspace\\orca-token-pulse\\src'),
    'orca-token-pulse'
  )
  assert.equal(
    extractProjectName('file:///c%3A/Users/Alice/repos/alpha-api'),
    'alpha-api'
  )
  assert.equal(
    extractProjectName('C:\\Users\\Alice\\.t3\\worktrees\\ev-design-t3-6449fcd9'),
    'ev-design'
  )
  assert.equal(
    extractProjectName('C--Users-Alice--t3-worktrees-ev-design-t3-6449fcd9-main'),
    'ev-design'
  )
  assert.equal(
    extractProjectName('C:\\Users\\Alice\\.orca\\bots\\daily-triage'),
    'Bot · daily-triage'
  )
  assert.equal(
    extractProjectName('--C-Users-Alice-workspace-~8C03~7814AIGC--'),
    '调研AIGC'
  )
  assert.equal(
    extractProjectName('--C-Users-Alice-.orca-bots-pull-request-review--'),
    'Bot · pull-request-review'
  )
  assert.equal(
    extractProjectName('C:\\Users\\Alice\\AppData\\Roaming\\orca\\chat-scratch\\abc'),
    null
  )
  assert.equal(extractProjectName('C:\\Users\\Alice'), null)
  assert.equal(extractProjectName('/home/alice'), null)
})

test('parseClaudeJsonl separates activeTokens from cachedInputTokens and deduplicates streaming chunks', () => {
  const jsonl = [
    JSON.stringify({
      type: 'user',
      cwd: 'C:\\Users\\Alice\\workspace\\orca-token-pulse',
      isSidechain: true,
      sessionId: 'claude-sess-1',
      timestamp: '2026-12-30T01:00:00.000Z',
      message: { role: 'user', content: 'ignored' }
    }),
    JSON.stringify({
      type: 'assistant',
      isSidechain: true,
      sessionId: 'claude-sess-1',
      requestId: 'req_1',
      timestamp: '2026-12-30T01:00:01.000Z',
      message: {
        id: 'msg_1',
        model: 'claude-opus-5-5',
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 500,
          cache_read_input_tokens: 20000,
          output_tokens: 40
        }
      }
    }),
    JSON.stringify({
      type: 'assistant',
      sessionId: 'claude-sess-1',
      requestId: 'req_1',
      timestamp: '2026-12-30T01:00:02.000Z',
      message: {
        id: 'msg_1',
        model: 'claude-opus-5-5',
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 500,
          cache_read_input_tokens: 20000,
          output_tokens: 160,
          output_tokens_details: { thinking_tokens: 50 }
        }
      }
    })
  ].join('\n')

  const records = parseClaudeJsonl(jsonl, 'fallback-id', 'local')
  assert.equal(records.length, 1)
  const r = records[0]!
  assert.equal(r.activeTokens, 760) // 100 + 500 + 160 (excludes 20,000 cache read!)
  assert.equal(r.cachedInputTokens, 20000)
  assert.equal(r.totalTokens, 20760)
  assert.equal(r.durationMs, 2000)
  assert.equal(r.project, 'orca-token-pulse')
  assert.equal(r.isSubagent, true)
  assert.equal(r.reasoningTokens, 50)
})

test('parseCodexJsonl isolates LLM generation time from tool execution and normalizes activeTokens', () => {
  const jsonl = [
    JSON.stringify({
      timestamp: '2026-12-30T01:10:00.000Z',
      type: 'session_meta',
      payload: {
        id: '01a2bcd2-b3b6-7ed0-8c28-8dbeb275f124',
        cwd: 'C:\\Users\\Alice\\workspace\\codex-core',
        source: 'subagent'
      }
    }),
    JSON.stringify({
      timestamp: '2026-12-30T01:10:00.000Z',
      type: 'turn_context',
      payload: { model: 'gpt-6.3-astra' }
    }),
    JSON.stringify({
      timestamp: '2026-12-30T01:10:04.000Z',
      type: 'token_usage_record',
      payload: {
        session_id: '01a2bcd2-b3b6-7ed0-8c28-8dbeb275f124',
        response_id: 'resp_1',
        model: 'gpt-6.3-astra',
        usage: {
          input_tokens: 18000,
          cached_input_tokens: 15000,
          cache_write_input_tokens: 0,
          output_tokens: 200,
          reasoning_output_tokens: 80,
          total_tokens: 18200
        }
      }
    })
  ].join('\n')

  const records = parseCodexJsonl(jsonl, 'codex-file', 'local')
  assert.equal(records.length, 1)
  const r = records[0]!
  assert.equal(r.inputTokens, 3000) // 18000 - 15000
  assert.equal(r.cachedInputTokens, 15000)
  assert.equal(r.activeTokens, 3200) // 3000 + 200
  assert.equal(r.totalTokens, 18200)
  assert.equal(r.durationMs, 4000)
  assert.equal(r.project, 'codex-core')
  assert.equal(r.isSubagent, true)
})

test('parseAntigravityTranscriptJsonl uses final parallel tool step instead of early-stream update_steps', () => {
  const jsonl = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-12-30T02:00:00Z'
    }),
    // Multi-tool batch: update_steps fires early at +2s while write_file finishes streaming at +20s!
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-30T02:00:00Z',
      model: 'gemini-carbon-high',
      input_tokens: 4000,
      cache_read_tokens: 50000,
      output_tokens: 3000,
      tool_calls: [{ name: 'update_steps' }, { name: 'write_file' }]
    }),
    JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      created_at: '2026-12-30T02:00:02Z'
    }),
    JSON.stringify({
      step_index: 3,
      type: 'GENERIC',
      created_at: '2026-12-30T02:00:20Z'
    })
  ].join('\n')

  const records = parseAntigravityTranscriptJsonl(jsonl, 'conv-agy-1', 'local')
  assert.equal(records.length, 1)
  // Uses +20s (3000 / 20s = 150 tok/s), NOT +2s (which would be a fake 1500 tok/s spike!)
  assert.equal(records[0]!.durationMs, 20_000)
  assert.equal(records[0]!.activeTokens, 7000)
  assert.equal(records[0]!.cachedInputTokens, 50_000)
})

test('OpenCode, Pi, Cline, and OTEL parsers populate activeTokens and TTFT accurately', () => {
  const oc = parseOpenCodeMessageRow({
    id: 'm1',
    session_id: 'oc-sess-1',
    time_created: 1_767_050_000_000,
    time_updated: 1_767_050_003_000,
    data: JSON.stringify({
      model: { id: 'deepseek-v4.1-flash-free' },
      tokens: { input: 500, output: 120, reasoning: 80, cache: { read: 9000, write: 0 } },
      time: {
        created: 1_767_050_000_000,
        firstToken: 1_767_050_001_000,
        completed: 1_767_050_003_000
      }
    })
  })
  assert.ok(oc)
  assert.equal(oc.outputTokens, 200)
  assert.equal(oc.activeTokens, 700)
  assert.equal(oc.cachedInputTokens, 9000)
  assert.equal(oc.ttftMs, 1000)
  assert.equal(oc.decodeDurationMs, 2000)

  const piRecords = parsePiSessionJsonl(
    [
      JSON.stringify({ type: 'session', id: 'pi-uuid-1' }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-30T03:00:00.000Z',
        message: { role: 'user' }
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-30T03:00:02.000Z',
        message: {
          role: 'assistant',
          model: 'deepseek-v4.1',
          usage: { input: 1000, output: 200, cacheRead: 3000, cacheWrite: 0, reasoning: 50, totalTokens: 4200 }
        }
      })
    ].join('\n'),
    'pi-hint'
  )
  assert.equal(piRecords[0]!.activeTokens, 1200)
  assert.equal(piRecords[0]!.cachedInputTokens, 3000)

  const clineRecords = parseClineUiMessagesJson(
    JSON.stringify([
      {
        ts: 1_767_050_010_000,
        say: 'api_req_started',
        text: JSON.stringify({ tokensIn: 1200, tokensOut: 300, cacheReads: 4000, cacheWrites: 0 })
      },
      { ts: 1_767_050_013_000, say: 'text', text: 'ignored' }
    ]),
    'cline',
    'task-1'
  )
  assert.equal(clineRecords[0]!.activeTokens, 1500)

  const otelRecords = parseOtelOrGenericJsonl(
    JSON.stringify({
      timeUnixNano: '1767050020000000000',
      attributes: {
        'gen_ai.agent.name': 'copilot',
        'gen_ai.response.model': 'gpt-5',
        'gen_ai.usage.input_tokens': 800,
        'gen_ai.usage.output_tokens': 120,
        duration_ms: 1500
      }
    }),
    'otel-1'
  )
  assert.equal(otelRecords[0]!.activeTokens, 920)

  const dshRecords = parseDshSessionJsonl(
    [
      JSON.stringify({
        type: 'session',
        id: 'dsh-sess-1',
        createdAt: 1_760_790_000_000,
        cwd: 'C:\\Users\\Alice\\workspace\\deepseek-lab',
        delegationDepth: 0
      }),
      JSON.stringify({
        type: 'model/selection',
        time: 1_760_790_000_100,
        data: { provider: 'deepseek', model: 'deepseek-flash' }
      }),
      JSON.stringify({
        type: 'step/start',
        seq: 5,
        time: 1_760_790_001_000,
        data: { turn: 1, step: 1 }
      }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 6,
        time: 1_760_790_003_000,
        data: {
          turn: 1,
          step: 1,
          usage: {
            inputTokens: 2000,
            outputTokens: 300,
            cacheReadTokens: 12000,
            cacheWriteTokens: 0,
            totalTokens: 14300
          }
        }
      })
    ].join('\n'),
    'dsh-hint',
    'local',
    '--C-Users-Alice-workspace-deepseek-lab--'
  )
  assert.equal(dshRecords.length, 1)
  assert.equal(dshRecords[0]!.agent, 'dsh')
  assert.equal(dshRecords[0]!.project, 'deepseek-lab')
  assert.equal(dshRecords[0]!.activeTokens, 2300)
  assert.equal(dshRecords[0]!.cachedInputTokens, 12000)
  assert.equal(dshRecords[0]!.durationMs, 2000)
})

test('TokenPulseScanner scans incrementally, blocks credentials, and ranks by activeTokens', () => {
  const root = join(tmpdir(), `orca-token-pulse-test-${Date.now()}`)
  const home = join(root, 'home')
  const roaming = join(root, 'roaming')

  try {
    mkdirSync(join(home, '.claude', 'projects', 'projA'), { recursive: true })
    mkdirSync(join(home, '.codex', 'sessions', '2026', '12', '30'), { recursive: true })
    mkdirSync(
      join(home, '.dsh', 'sessions', '--C-Users-Alice-workspace-dsh-october--', 'sess-oct'),
      { recursive: true }
    )

    // Write a >30-day-old zstd-compressed DSH archive session (October 2026)
    const zAny = zlib as unknown as { zstdCompressSync?: (b: Uint8Array) => Uint8Array }
    if (typeof zAny.zstdCompressSync === 'function') {
      const octDshJsonl = [
        JSON.stringify({
          type: 'session',
          id: 'dsh-oct-1',
          createdAt: Date.parse('2026-10-18T12:00:00.000Z'),
          cwd: 'C:\\Users\\Alice\\workspace\\dsh-october'
        }),
        JSON.stringify({
          type: 'step/start',
          seq: 1,
          time: Date.parse('2026-10-18T12:00:01.000Z'),
          data: {}
        }),
        JSON.stringify({
          type: 'assistant/message',
          seq: 2,
          time: Date.parse('2026-10-18T12:00:03.000Z'),
          data: {
            usage: { inputTokens: 5000, outputTokens: 500, cacheReadTokens: 10000 }
          }
        })
      ].join('\n')
      writeFileSync(
        join(
          home,
          '.dsh',
          'sessions',
          '--C-Users-Alice-workspace-dsh-october--',
          'sess-oct',
          'session.v4.jsonl.zstd'
        ),
        zAny.zstdCompressSync(new TextEncoder().encode(octDshJsonl))
      )
    }

    writeFileSync(join(home, '.claude', '.credentials.json'), '{"secret":"never-read"}', 'utf8')
    writeFileSync(join(home, '.codex', 'auth.json'), '{"token":"never-read"}', 'utf8')
    writeFileSync(
      join(home, '.codex', 'sessions', 'secret-cookie.jsonl'),
      '{"should":"be-blocked"}',
      'utf8'
    )

    const nowMs = Date.parse('2026-12-30T04:00:10.000Z')
    writeFileSync(
      join(home, '.claude', 'projects', 'projA', '9c14ef20-41be-4a12-901d-28ab91e04411.jsonl'),
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-30T04:00:00.000Z' }),
        JSON.stringify({
          type: 'assistant',
          requestId: 'r1',
          timestamp: '2026-12-30T04:00:02.000Z',
          message: {
            model: 'claude-opus-5-5',
            usage: { input_tokens: 500, cache_read_input_tokens: 25000, output_tokens: 200 }
          }
        })
      ].join('\n'),
      'utf8'
    )

    writeFileSync(
      join(
        home,
        '.codex',
        'sessions',
        '2026',
        '12',
        '30',
        'rollout-01a2bcd2-b3b6-7ed0-8c28-8dbeb275f124.jsonl'
      ),
      [
        JSON.stringify({
          timestamp: '2026-12-30T04:00:04.000Z',
          type: 'turn_context',
          payload: { model: 'gpt-6.3-astra', cwd: 'C:\\Users\\Alice\\workspace\\orca-token-pulse' }
        }),
        JSON.stringify({
          timestamp: '2026-12-30T04:00:08.000Z',
          type: 'token_usage_record',
          payload: {
            session_id: '01a2bcd2-b3b6-7ed0-8c28-8dbeb275f124',
            response_id: 'resp_live',
            model: 'gpt-6.3-astra',
            usage: {
              input_tokens: 4000,
              cached_input_tokens: 3000,
              output_tokens: 400,
              reasoning_output_tokens: 100,
              total_tokens: 4400
            }
          }
        })
      ].join('\n'),
      'utf8'
    )

    const scanner = new TokenPulseScanner({
      homeDir: home,
      appDataRoamingDir: roaming,
      wslHomes: [],
      disableSystemDiscovery: true
    })

    const scan1 = scanner.scan(DEFAULT_PULSE_SETTINGS)
    assert.ok(scan1.records.length >= 2)
    assert.ok(scan1.credentialFilesBlocked >= 1)

    const snap = buildPulseSnapshot({
      records: scan1.records,
      orcaSessions: [
        {
          sessionId: '01a2bcd2-b3b6-7ed0-8c28-8dbeb275f124',
          agent: 'codex',
          hostId: 'local',
          createdAt: nowMs - 10_000,
          updatedAt: nowMs - 2_000,
          messageCount: 2,
          totalTokens: 4400
        },
        {
          sessionId: 'copilot-unique-session-99',
          agent: 'copilot',
          hostId: 'local',
          createdAt: nowMs - 20_000,
          updatedAt: nowMs - 5_000,
          messageCount: 4,
          totalTokens: 900
        }
      ],
      enableOrcaHistoryFallback: true,
      sources: scan1.sources,
      range: 'today',
      nowMs,
      peakResetAtMs: 0,
      scanDurationMs: scan1.scanDurationMs
    })

    // Active tokens = Claude (500 + 200 = 700) + Codex (1000 + 400 = 1400) + Copilot (900) = 3000
    assert.equal(snap.totals.activeTokens, 3_000)
    // Cache read tracked separately = 25000 + 3000 = 28000
    assert.equal(snap.totals.cachedInputTokens, 28_000)
    assert.equal(snap.throughput.avgOutputTokPerSec, 100)
    // Context depth: Claude prompt = 25500, Codex prompt = 4000 (Orca history excluded from context depth)
    assert.equal(snap.totals.maxContextTokens, 25_500)
    assert.ok(snap.totals.avgContextTokens > 0)
    assert.equal(snap.totals.reasoningTokens, 100)
    assert.ok(snap.totals.reasoningShare > 0)

    // Project breakdown & 24h rhythm
    assert.ok(snap.projects.some((p) => p.project === 'orca-token-pulse'))
    assert.equal(snap.hourly.length, 24)
    const hourlySum = snap.hourly.reduce((acc, h) => acc + h.activeTokens, 0)
    assert.equal(hourlySum, 3_000)

    const csv = formatSnapshotCsv(snap)
    assert.ok(csv.includes('Project,orca-token-pulse'))

    // 'all' includes the >30-day-old zstd-compressed October DSH session (3000 + 5500 = 8500)
    const snapAll = buildPulseSnapshot({
      records: scan1.records,
      orcaSessions: [],
      enableOrcaHistoryFallback: false,
      sources: scan1.sources,
      range: 'all',
      nowMs,
      peakResetAtMs: 0,
      scanDurationMs: scan1.scanDurationMs
    })
    if (scan1.records.length === 3) {
      assert.equal(snapAll.totals.activeTokens, 7_600) // 700 (Claude) + 1400 (Codex) + 5500 (DSH Oct)
      assert.equal(snapAll.earliestTimestampMs, Date.parse('2026-10-18T12:00:03.000Z'))
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
