// Unit tests for compliance guard, multi-agent parsers, deduplicating aggregator, and incremental scanner.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { buildPulseSnapshot } from './scanner/aggregator'
import { isCompliantPath, redactDisplayPath } from './scanner/compliance'
import { DEFAULT_PULSE_SETTINGS, TokenPulseScanner } from './scanner/engine'
import {
  parseAntigravityTranscriptJsonl,
  parseClaudeJsonl,
  parseClineUiMessagesJson,
  parseCodexJsonl,
  parseOpenCodeMessageRow,
  parseOtelOrGenericJsonl,
  parsePiSessionJsonl
} from './scanner/parsers'

test('compliance guard blocks every credential, secret, cookie, and auth file', () => {
  assert.equal(isCompliantPath('C:\\Users\\me\\.claude\\.credentials.json'), false)
  assert.equal(isCompliantPath('C:\\Users\\me\\.codex\\auth.json'), false)
  assert.equal(isCompliantPath('C:\\Users\\me\\.codex\\auth.json.lock'), false)
  assert.equal(isCompliantPath('C:\\Users\\me\\.codex\\.sandbox-secrets\\key.txt'), false)
  assert.equal(isCompliantPath('C:\\Users\\me\\AppData\\Roaming\\Code\\User\\globalStorage\\state.vscdb'), false)
  assert.equal(isCompliantPath('C:\\Users\\me\\.orca\\deepseek-api-key.enc'), false)
  assert.equal(isCompliantPath('C:\\Users\\me\\AppData\\Roaming\\orca\\mcp-server-set-key.sealed'), false)
  assert.equal(isCompliantPath('C:\\Users\\me\\AppData\\Roaming\\Antigravity\\Local State'), false)

  // User-owned plain session logs & token-named project folders are allowed
  assert.equal(isCompliantPath('C:\\Users\\me\\workspace\\orca-token-pulse\\sample.jsonl'), true)
  assert.equal(isCompliantPath('C:\\Users\\me\\.claude\\projects\\demo\\session-1.jsonl'), true)
  assert.equal(isCompliantPath('C:\\Users\\me\\.codex\\sessions\\2026\\12\\30\\rollout-1.jsonl'), true)
  assert.equal(isCompliantPath('C:\\Users\\me\\.local\\share\\opencode\\opencode.db'), true)

  assert.equal(
    redactDisplayPath('C:\\Users\\Alice\\.claude\\projects', 'C:\\Users\\Alice'),
    '~/.claude/projects'
  )
})

test('parseClaudeJsonl deduplicates multi-chunk streaming entries and computes accurate tok/s', () => {
  const jsonl = [
    JSON.stringify({
      type: 'user',
      sessionId: 'claude-sess-1',
      timestamp: '2026-12-30T01:00:00.000Z',
      message: { role: 'user', content: 'sensitive prompt ignored' }
    }),
    JSON.stringify({
      type: 'assistant',
      sessionId: 'claude-sess-1',
      requestId: 'req_1',
      timestamp: '2026-12-30T01:00:01.000Z',
      message: {
        id: 'msg_1',
        model: 'claude-opus-5-5',
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 500,
          cache_read_input_tokens: 2000,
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
          cache_read_input_tokens: 2000,
          output_tokens: 160,
          output_tokens_details: { thinking_tokens: 50 }
        }
      }
    })
  ].join('\n')

  const records = parseClaudeJsonl(jsonl, 'fallback-id', 'local')
  assert.equal(records.length, 1)
  const r = records[0]!
  assert.equal(r.sessionId, 'claude-sess-1')
  assert.equal(r.inputTokens, 100)
  assert.equal(r.cacheWriteTokens, 500)
  assert.equal(r.cachedInputTokens, 2000)
  assert.equal(r.outputTokens, 160)
  assert.equal(r.reasoningTokens, 50)
  assert.equal(r.totalTokens, 2760)
  assert.equal(r.durationMs, 2000) // 01:00:00 -> 01:00:02 = 2.0s => 80 tok/s
  assert.equal(r.decodeDurationMs, 1000) // 01:00:01 -> 01:00:02
})

test('parseCodexJsonl isolates LLM generation time from tool execution and normalizes cached input', () => {
  const jsonl = [
    JSON.stringify({
      timestamp: '2026-12-30T01:10:00.000Z',
      type: 'session_meta',
      payload: { id: '01a2bcd2-b3b6-7ed0-8c28-8dbeb275f124' }
    }),
    JSON.stringify({
      timestamp: '2026-12-30T01:10:00.000Z',
      type: 'turn_context',
      payload: { model: 'gpt-6.3-astra' }
    }),
    // LLM finishes generating tool call at +4.0s (200 output tokens => 50 tok/s)
    JSON.stringify({
      timestamp: '2026-12-30T01:10:04.000Z',
      type: 'token_usage_record',
      payload: {
        session_id: '01a2bcd2-b3b6-7ed0-8c28-8dbeb275f124',
        response_id: 'resp_1',
        model: 'gpt-6.3-astra',
        usage: {
          input_tokens: 18000,
          cached_input_tokens: 12000,
          cache_write_input_tokens: 0,
          output_tokens: 200,
          reasoning_output_tokens: 80,
          total_tokens: 18200
        }
      }
    }),
    // 25s shell command runs here and emits token_count afterwards at +29s
    JSON.stringify({
      timestamp: '2026-12-30T01:10:29.000Z',
      type: 'response_item',
      payload: { type: 'custom_tool_call_output' }
    }),
    JSON.stringify({
      timestamp: '2026-12-30T01:10:29.010Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 18000,
            cached_input_tokens: 12000,
            output_tokens: 200,
            total_tokens: 18200
          }
        }
      }
    })
  ].join('\n')

  const records = parseCodexJsonl(jsonl, 'codex-file', 'local')
  assert.equal(records.length, 1)
  const r = records[0]!
  assert.equal(r.inputTokens, 6000) // 18000 - 12000 disjoint uncached input
  assert.equal(r.cachedInputTokens, 12000)
  assert.equal(r.outputTokens, 200)
  assert.equal(r.totalTokens, 18200)
  assert.equal(r.durationMs, 4000) // Excludes the 25s tool runtime!
})

test('parseAntigravityTranscriptJsonl uses next non-user step timestamp for step generation duration', () => {
  const jsonl = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-12-30T02:00:00Z'
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-30T02:00:00Z',
      model: 'gemini-carbon-high',
      input_tokens: 4000,
      cache_read_tokens: 20000,
      output_tokens: 800
    }),
    JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      created_at: '2026-12-30T02:00:04Z'
    }),
    JSON.stringify({
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-30T02:00:05Z',
      model: 'gemini-carbon-high',
      input_tokens: 1000,
      cache_read_tokens: 24800,
      output_tokens: 300
    }),
    // Followed by USER_INPUT 10 minutes later — must NOT count 10m human idle time!
    JSON.stringify({
      step_index: 4,
      type: 'USER_INPUT',
      created_at: '2026-12-30T02:10:05Z'
    })
  ].join('\n')

  const records = parseAntigravityTranscriptJsonl(jsonl, 'conv-agy-1', 'local')
  assert.equal(records.length, 2)
  assert.equal(records[0]!.durationMs, 4000) // 800 / 4s = 200 tok/s
  assert.equal(records[0]!.totalTokens, 24800)
  assert.equal(records[1]!.durationMs, null) // Human idle gap excluded!
})

test('parseOpenCodeMessageRow, Pi, Cline, and OTEL parsers normalize tokens and TTFT', () => {
  const oc = parseOpenCodeMessageRow({
    id: 'm1',
    session_id: 'oc-sess-1',
    time_created: 1_767_050_000_000,
    time_updated: 1_767_050_003_000,
    data: JSON.stringify({
      model: { id: 'deepseek-v4.1-flash-free' },
      tokens: { input: 5000, output: 120, reasoning: 80, cache: { read: 2000, write: 0 } },
      time: {
        created: 1_767_050_000_000,
        firstToken: 1_767_050_001_000,
        completed: 1_767_050_003_000
      }
    })
  })
  assert.ok(oc)
  assert.equal(oc.outputTokens, 200) // 120 + 80
  assert.equal(oc.totalTokens, 7200)
  assert.equal(oc.ttftMs, 1000)
  assert.equal(oc.decodeDurationMs, 2000) // 200 / 2s = 100 tok/s pure decode
  assert.equal(oc.durationMs, 3000)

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
  assert.equal(piRecords.length, 1)
  assert.equal(piRecords[0]!.totalTokens, 4200)
  assert.equal(piRecords[0]!.durationMs, 2000)

  const clineRecords = parseClineUiMessagesJson(
    JSON.stringify([
      {
        ts: 1_767_050_010_000,
        say: 'api_req_started',
        text: JSON.stringify({ tokensIn: 1200, tokensOut: 300, cacheReads: 4000, cacheWrites: 0, cost: 0.012 })
      },
      { ts: 1_767_050_013_000, say: 'text', text: 'ignored' }
    ]),
    'cline',
    'task-1'
  )
  assert.equal(clineRecords.length, 1)
  assert.equal(clineRecords[0]!.totalTokens, 5500)
  assert.equal(clineRecords[0]!.durationMs, 3000)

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
  assert.equal(otelRecords.length, 1)
  assert.equal(otelRecords[0]!.agent, 'copilot')
  assert.equal(otelRecords[0]!.totalTokens, 920)
  assert.equal(otelRecords[0]!.durationMs, 1500)
})

test('TokenPulseScanner scans hermetic fixtures incrementally, blocks credentials, and deduplicates Orca history', () => {
  const root = join(tmpdir(), `orca-token-pulse-test-${Date.now()}`)
  const home = join(root, 'home')
  const roaming = join(root, 'roaming')

  try {
    mkdirSync(join(home, '.claude', 'projects', 'projA'), { recursive: true })
    mkdirSync(join(home, '.codex', 'sessions', '2026', '12', '30'), { recursive: true })

    // Plant forbidden credential files to verify compliance guard blocks them untouched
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
            usage: { input_tokens: 500, cache_read_input_tokens: 2500, output_tokens: 200 }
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
          payload: { model: 'gpt-6.3-astra' }
        }),
        JSON.stringify({
          timestamp: '2026-12-30T04:00:08.000Z',
          type: 'token_usage_record',
          payload: {
            session_id: '01a2bcd2-b3b6-7ed0-8c28-8dbeb275f124',
            response_id: 'resp_live',
            model: 'gpt-6.3-astra',
            usage: { input_tokens: 4000, cached_input_tokens: 3000, output_tokens: 400, total_tokens: 4400 }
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
    assert.equal(scan1.records.length, 2)
    assert.ok(scan1.credentialFilesBlocked >= 1) // secret-cookie.jsonl inside sessions dir blocked

    // Second scan hits mtime/size cache cleanly with identical results
    const scan2 = scanner.scan(DEFAULT_PULSE_SETTINGS)
    assert.equal(scan2.records.length, 2)

    const snap = buildPulseSnapshot({
      records: scan2.records,
      orcaSessions: [
        // Same UUID as Codex local rollout -> must NOT double-count!
        {
          sessionId: '01a2bcd2-b3b6-7ed0-8c28-8dbeb275f124',
          agent: 'codex',
          hostId: 'local',
          createdAt: nowMs - 10_000,
          updatedAt: nowMs - 2_000,
          messageCount: 2,
          totalTokens: 4400,
          running: true
        },
        // Uncovered agent (GitHub Copilot CLI) -> MUST be added via fallback!
        {
          sessionId: 'copilot-unique-session-99',
          agent: 'copilot',
          hostId: 'local',
          createdAt: nowMs - 20_000,
          updatedAt: nowMs - 5_000,
          messageCount: 4,
          totalTokens: 2400,
          running: false
        }
      ],
      enableOrcaHistoryFallback: true,
      orcaLiveAgents: {
        working: 1,
        waiting: 0,
        total: 1,
        focusedWorkspace: 'orca-token-pulse',
        workingByAgent: { codex: 1 }
      },
      liveDeltaSamples: [],
      sources: scan2.sources,
      credentialFilesBlocked: scan2.credentialFilesBlocked,
      range: 'today',
      nowMs,
      peakResetAtMs: 0,
      scanDurationMs: scan2.scanDurationMs
    })

    // Total = Claude (3200) + Codex (4400, not doubled!) + Copilot fallback (2400) = 10000
    assert.equal(snap.totals.totalTokens, 10_000)
    assert.equal(snap.agents.length, 3)
    // Weighted output tok/s = (200 + 400) / (2s + 4s) = 600 / 6 = 100.0 tok/s
    assert.equal(snap.throughput.avgOutputTokPerSec, 100)
    assert.equal(snap.throughput.liveOutputTokPerSec, 100)
    assert.equal(snap.throughput.isLiveGenerating, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
