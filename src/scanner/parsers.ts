// Pure, content-free metadata parsers for user-owned local AI agent logs.
// Never retains prompt text, assistant prose, tool arguments, or file contents.

import type { ExecutionEnvironment, TelemetrySourceKind, UsageTurnRecord } from '../protocol'
import { estimatePublicModelCostUsd, formatAgentLabel } from './compliance'

const MIN_VALID_DURATION_MS = 120
const MAX_TURN_DURATION_MS = 300_000

function toSafeInt(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return Math.floor(val)
  }
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val)
    if (Number.isFinite(n) && n > 0) return Math.floor(n)
  }
  return 0
}

function toTimestampMs(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    if (val > 1e15) return Math.floor(val / 1_000_000) // nanoseconds (OTEL timeUnixNano)
    return val < 10_000_000_000 ? Math.floor(val * 1000) : Math.floor(val)
  }
  if (typeof val === 'string' && val.trim() !== '') {
    const asNum = Number(val)
    if (Number.isFinite(asNum) && asNum > 0) {
      if (asNum > 1e15) return Math.floor(asNum / 1_000_000)
      return asNum < 10_000_000_000 ? Math.floor(asNum * 1000) : Math.floor(asNum)
    }
    const parsed = Date.parse(val)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

function boundedDuration(deltaMs: number | null | undefined): number | null {
  if (typeof deltaMs !== 'number' || !Number.isFinite(deltaMs)) return null
  if (deltaMs < MIN_VALID_DURATION_MS || deltaMs > MAX_TURN_DURATION_MS) return null
  return Math.round(deltaMs)
}

function asObj(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null
}

function sourceFor(env: ExecutionEnvironment, base: 'jsonl' | 'sqlite' | 'json' | 'otel'): TelemetrySourceKind {
  if (base === 'otel') return 'otel-jsonl'
  if (base === 'json') return 'local-json'
  if (env === 'wsl') return base === 'sqlite' ? 'wsl-sqlite' : 'wsl-jsonl'
  return base === 'sqlite' ? 'local-sqlite' : 'local-jsonl'
}

/**
 * 1. Claude Code JSONL (`~/.claude/projects/**\/*.jsonl`)
 * Deduplicates multi-chunk streaming entries sharing `requestId || message.id`,
 * and measures exact inference time from the immediately preceding `user` / tool_result entry.
 */
export function parseClaudeJsonl(
  content: string,
  sessionHint: string,
  environment: ExecutionEnvironment = 'local'
): UsageTurnRecord[] {
  if (!content) return []
  const lines = content.split('\n')

  type PendingClaudeTurn = {
    key: string
    sessionId: string
    model: string
    startMs: number | null
    firstChunkMs: number | null
    lastChunkMs: number | null
    explicitDurationMs: number | null
    inputTokens: number
    cachedInputTokens: number
    cacheWriteTokens: number
    outputTokens: number
    reasoningTokens: number
    costUsd: number | null
  }

  const turns = new Map<string, PendingClaudeTurn>()
  let lastUserOrToolMs: number | null = null
  let autoSeq = 0

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]?.trim()
    if (!raw || raw[0] !== '{') continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(raw) as Record<string, unknown>
    } catch {
      continue
    }

    const ts = toTimestampMs(obj.timestamp)
    const entryType = typeof obj.type === 'string' ? obj.type : ''
    const msg = asObj(obj.message)
    const usage = asObj(msg?.usage) ?? asObj(obj.usage)

    if (entryType === 'user' || entryType === 'tool_result' || (msg && msg.role === 'user')) {
      if (ts !== null) lastUserOrToolMs = ts
      continue
    }

    if (!usage) {
      if (entryType !== 'assistant' && ts !== null && lastUserOrToolMs === null) {
        lastUserOrToolMs = ts
      }
      continue
    }

    const reqId =
      (typeof obj.requestId === 'string' && obj.requestId) ||
      (typeof msg?.id === 'string' && msg.id) ||
      `${sessionHint}#${++autoSeq}`

    const sessionId =
      (typeof obj.sessionId === 'string' && obj.sessionId) || sessionHint

    const model =
      (typeof msg?.model === 'string' && msg.model) ||
      (typeof obj.model === 'string' && obj.model) ||
      'claude'

    const inputTokens = toSafeInt(usage.input_tokens)
    const cachedInputTokens = toSafeInt(usage.cache_read_input_tokens)
    const cacheWriteTokens = toSafeInt(usage.cache_creation_input_tokens)
    const outputTokens = toSafeInt(usage.output_tokens)
    const outDetails = asObj(usage.output_tokens_details)
    const reasoningTokens = toSafeInt(outDetails?.thinking_tokens)
    const explicitDuration = boundedDuration(
      typeof obj.durationMs === 'number' ? obj.durationMs : null
    )
    const explicitCost =
      typeof obj.costUSD === 'number' && Number.isFinite(obj.costUSD) ? obj.costUSD : null

    const existing = turns.get(reqId)
    if (!existing) {
      turns.set(reqId, {
        key: reqId,
        sessionId,
        model,
        startMs: lastUserOrToolMs,
        firstChunkMs: ts,
        lastChunkMs: ts,
        explicitDurationMs: explicitDuration,
        inputTokens,
        cachedInputTokens,
        cacheWriteTokens,
        outputTokens,
        reasoningTokens,
        costUsd: explicitCost
      })
    } else {
      if (ts !== null) {
        if (existing.firstChunkMs === null || ts < existing.firstChunkMs) existing.firstChunkMs = ts
        if (existing.lastChunkMs === null || ts > existing.lastChunkMs) existing.lastChunkMs = ts
      }
      if (explicitDuration !== null) existing.explicitDurationMs = explicitDuration
      if (explicitCost !== null) existing.costUsd = explicitCost
      if (model && model !== 'claude') existing.model = model
      // Final streaming chunk carries cumulative token usage for that message
      if (
        outputTokens >= existing.outputTokens ||
        inputTokens + cachedInputTokens + cacheWriteTokens >
          existing.inputTokens + existing.cachedInputTokens + existing.cacheWriteTokens
      ) {
        existing.inputTokens = inputTokens
        existing.cachedInputTokens = cachedInputTokens
        existing.cacheWriteTokens = cacheWriteTokens
        existing.outputTokens = outputTokens
        existing.reasoningTokens = Math.max(existing.reasoningTokens, reasoningTokens)
      }
    }
  }

  const out: UsageTurnRecord[] = []
  for (const t of turns.values()) {
    const totalTokens =
      t.inputTokens + t.cachedInputTokens + t.cacheWriteTokens + t.outputTokens
    if (totalTokens <= 0 || t.lastChunkMs === null) continue

    const durationMs =
      t.explicitDurationMs ??
      (t.startMs !== null ? boundedDuration(t.lastChunkMs - t.startMs) : null) ??
      (t.firstChunkMs !== null ? boundedDuration(t.lastChunkMs - t.firstChunkMs) : null)

    const decodeDurationMs =
      t.firstChunkMs !== null && t.lastChunkMs > t.firstChunkMs
        ? boundedDuration(t.lastChunkMs - t.firstChunkMs)
        : null

    out.push({
      id: `claude:${t.sessionId}:${t.key}`,
      agent: 'claude',
      agentLabel: formatAgentLabel('claude'),
      source: sourceFor(environment, 'jsonl'),
      environment,
      sessionId: t.sessionId,
      model: t.model,
      timestampMs: t.lastChunkMs,
      durationMs,
      decodeDurationMs,
      ttftMs:
        t.startMs !== null && t.firstChunkMs !== null && t.firstChunkMs > t.startMs
          ? boundedDuration(t.firstChunkMs - t.startMs)
          : null,
      inputTokens: t.inputTokens,
      cachedInputTokens: t.cachedInputTokens,
      cacheWriteTokens: t.cacheWriteTokens,
      outputTokens: t.outputTokens,
      reasoningTokens: t.reasoningTokens,
      totalTokens,
      costUsd:
        t.costUsd ??
        estimatePublicModelCostUsd(
          t.model,
          t.inputTokens,
          t.cachedInputTokens,
          t.cacheWriteTokens,
          t.outputTokens
        )
    })
  }

  return out
}

/**
 * 2. OpenAI Codex JSONL (`~/.codex/sessions/**\/*.jsonl` & `archived_sessions`)
 * Primary: `token_usage_record` (logged right when LLM generation finishes, before tool runtime!).
 * Fallback: `event_msg` (`payload.type === 'token_count'`), deduplicated by monotonic `total_tokens`.
 * Normalizes OpenAI `input_tokens` (which includes `cached_input_tokens`) into disjoint `uncached + cached`.
 */
export function parseCodexJsonl(
  content: string,
  sessionHint: string,
  environment: ExecutionEnvironment = 'local'
): UsageTurnRecord[] {
  if (!content) return []
  const lines = content.split('\n')

  let sessionId = sessionHint
  let currentModel = 'codex'
  let inferenceStartMs: number | null = null

  const primaryRecords: UsageTurnRecord[] = []
  const seenResponseIds = new Set<string>()

  const fallbackRecords: UsageTurnRecord[] = []
  let prevCumulativeTotal = -1

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]?.trim()
    if (!raw || raw[0] !== '{') continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(raw) as Record<string, unknown>
    } catch {
      continue
    }

    const ts = toTimestampMs(obj.timestamp)
    const type = typeof obj.type === 'string' ? obj.type : ''
    const payload = asObj(obj.payload)
    const subType = typeof payload?.type === 'string' ? payload.type : ''

    if (type === 'session_meta' && typeof payload?.id === 'string' && payload.id) {
      sessionId = payload.id
      continue
    }

    if (type === 'turn_context') {
      if (typeof payload?.model === 'string' && payload.model) currentModel = payload.model
      if (ts !== null) inferenceStartMs = ts
      continue
    }

    if (type === 'event_msg' && subType === 'task_started') {
      if (ts !== null) inferenceStartMs = ts
      prevCumulativeTotal = -1
      continue
    }

    if (type === 'response_item') {
      // Tool output returning to the model marks the exact start of the next LLM inference call
      if (
        subType === 'function_call_output' ||
        subType === 'custom_tool_call_output' ||
        (subType === 'message' && payload?.role === 'user')
      ) {
        if (ts !== null) inferenceStartMs = ts
      }
      continue
    }

    if (type === 'token_usage_record' && payload) {
      const respId =
        (typeof payload.response_id === 'string' && payload.response_id) ||
        `${sessionId}:ord:${String(obj.ordinal ?? i)}`
      if (seenResponseIds.has(respId)) continue
      seenResponseIds.add(respId)

      if (typeof payload.session_id === 'string' && payload.session_id) {
        sessionId = payload.session_id
      }
      const model =
        (typeof payload.model === 'string' && payload.model) || currentModel
      const usage = asObj(payload.usage)
      if (!usage || ts === null) continue

      const rawInput = toSafeInt(usage.input_tokens)
      const cachedInput = Math.min(rawInput, toSafeInt(usage.cached_input_tokens))
      const uncachedInput = Math.max(0, rawInput - cachedInput)
      const cacheWrite = toSafeInt(usage.cache_write_input_tokens)
      const outputTokens = toSafeInt(usage.output_tokens)
      const reasoningTokens = toSafeInt(usage.reasoning_output_tokens)
      const totalTokens =
        uncachedInput + cachedInput + cacheWrite + outputTokens ||
        toSafeInt(usage.total_tokens)

      if (totalTokens <= 0) continue

      const durationMs =
        inferenceStartMs !== null ? boundedDuration(ts - inferenceStartMs) : null

      primaryRecords.push({
        id: `codex:${sessionId}:${respId}`,
        agent: 'codex',
        agentLabel: formatAgentLabel('codex'),
        source: sourceFor(environment, 'jsonl'),
        environment,
        sessionId,
        model,
        timestampMs: ts,
        durationMs,
        decodeDurationMs: null,
        ttftMs: null,
        inputTokens: uncachedInput,
        cachedInputTokens: cachedInput,
        cacheWriteTokens: cacheWrite,
        outputTokens,
        reasoningTokens,
        totalTokens,
        costUsd: estimatePublicModelCostUsd(
          model,
          uncachedInput,
          cachedInput,
          cacheWrite,
          outputTokens
        )
      })
      // Reset until next tool output or turn_context arrives
      inferenceStartMs = ts
      continue
    }

    if (type === 'event_msg' && subType === 'token_count' && payload) {
      const info = asObj(payload.info)
      if (!info || ts === null) continue
      const totUsage = asObj(info.total_token_usage)
      const lastUsage = asObj(info.last_token_usage)
      const cumTotal = toSafeInt(totUsage?.total_tokens)
      if (cumTotal > 0 && cumTotal === prevCumulativeTotal) {
        continue
      }
      if (cumTotal > 0) prevCumulativeTotal = cumTotal

      const u = lastUsage ?? totUsage
      if (!u) continue

      const rawInput = toSafeInt(u.input_tokens)
      const cachedInput = Math.min(rawInput, toSafeInt(u.cached_input_tokens))
      const uncachedInput = Math.max(0, rawInput - cachedInput)
      const cacheWrite = toSafeInt(u.cache_write_input_tokens)
      const includesReasoning = info.last_usage_includes_reasoning !== false
      const rawOutput = toSafeInt(u.output_tokens)
      const reasoningTokens = toSafeInt(u.reasoning_output_tokens)
      const outputTokens = includesReasoning ? rawOutput : rawOutput + reasoningTokens
      const totalTokens = uncachedInput + cachedInput + cacheWrite + outputTokens
      if (totalTokens <= 0) continue

      const durationMs =
        inferenceStartMs !== null ? boundedDuration(ts - inferenceStartMs) : null

      fallbackRecords.push({
        id: `codex:${sessionId}:tc:${i}:${cumTotal || totalTokens}`,
        agent: 'codex',
        agentLabel: formatAgentLabel('codex'),
        source: sourceFor(environment, 'jsonl'),
        environment,
        sessionId,
        model: currentModel,
        timestampMs: ts,
        durationMs,
        decodeDurationMs: null,
        ttftMs: null,
        inputTokens: uncachedInput,
        cachedInputTokens: cachedInput,
        cacheWriteTokens: cacheWrite,
        outputTokens,
        reasoningTokens,
        totalTokens,
        costUsd: estimatePublicModelCostUsd(
          currentModel,
          uncachedInput,
          cachedInput,
          cacheWrite,
          outputTokens
        )
      })
      inferenceStartMs = ts
    }
  }

  return primaryRecords.length > 0 ? primaryRecords : fallbackRecords
}

/**
 * 3. Antigravity Transcript JSONL (`transcript.jsonl`)
 * `PLANNER_RESPONSE.created_at` marks when planner generation began; when followed by a `GENERIC`
 * tool step (or `completed_at`), `nextStep.created_at - planner.created_at` gives exact generation duration.
 */
export function parseAntigravityTranscriptJsonl(
  content: string,
  sessionHint: string,
  environment: ExecutionEnvironment = 'local'
): UsageTurnRecord[] {
  if (!content) return []
  const lines = content.split('\n')

  type ParsedStep = {
    stepIndex: number
    type: string
    createdMs: number | null
    completedMs: number | null
    model: string
    inputTokens: number
    cachedInputTokens: number
    outputTokens: number
  }

  const steps: ParsedStep[] = []
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]?.trim()
    if (!raw || raw[0] !== '{') continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(raw) as Record<string, unknown>
    } catch {
      continue
    }
    steps.push({
      stepIndex: typeof obj.step_index === 'number' ? obj.step_index : i,
      type: typeof obj.type === 'string' ? obj.type : '',
      createdMs: toTimestampMs(obj.created_at ?? obj.timestamp),
      completedMs: toTimestampMs(obj.completed_at ?? obj.updated_at),
      model: typeof obj.model === 'string' && obj.model ? obj.model : 'gemini',
      inputTokens: toSafeInt(obj.input_tokens),
      cachedInputTokens: toSafeInt(obj.cache_read_tokens),
      outputTokens: toSafeInt(obj.output_tokens)
    })
  }

  const out: UsageTurnRecord[] = []
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!
    if (s.type !== 'PLANNER_RESPONSE') continue
    const totalTokens = s.inputTokens + s.cachedInputTokens + s.outputTokens
    if (totalTokens <= 0 || s.createdMs === null) continue

    let durationMs: number | null =
      s.completedMs !== null ? boundedDuration(s.completedMs - s.createdMs) : null
    let endTimestampMs = s.completedMs ?? s.createdMs

    if (durationMs === null && i + 1 < steps.length) {
      const next = steps[i + 1]!
      // Only use next step timestamp when it is an immediate non-user step (tool call / system step),
      // never a subsequent USER_INPUT after human idle time.
      // Note: Antigravity ISO timestamps often omit milliseconds (1s resolution), so 1-second boundary
      // diffs have ±1s quantization error; require >= 2s when timestamps are second-quantized.
      if (next.type !== 'USER_INPUT' && next.createdMs !== null && next.createdMs >= s.createdMs) {
        const delta = next.createdMs - s.createdMs
        const isSecondQuantized = s.createdMs % 1000 === 0 && next.createdMs % 1000 === 0
        if (!isSecondQuantized || delta >= 2000) {
          durationMs = boundedDuration(delta)
          if (durationMs !== null) {
            endTimestampMs = next.createdMs
          }
        }
      }
    }

    out.push({
      id: `antigravity:${sessionHint}:${s.stepIndex}`,
      agent: 'antigravity',
      agentLabel: formatAgentLabel('antigravity'),
      source: sourceFor(environment, 'jsonl'),
      environment,
      sessionId: sessionHint,
      model: s.model,
      timestampMs: endTimestampMs,
      durationMs,
      decodeDurationMs: null,
      ttftMs: null,
      inputTokens: s.inputTokens,
      cachedInputTokens: s.cachedInputTokens,
      cacheWriteTokens: 0,
      outputTokens: s.outputTokens,
      reasoningTokens: 0,
      totalTokens,
      costUsd: estimatePublicModelCostUsd(
        s.model,
        s.inputTokens,
        s.cachedInputTokens,
        0,
        s.outputTokens
      )
    })
  }
  return out
}

/**
 * 4. Gemini CLI JSON (`~/.gemini/tmp/<hash>/chats/session-*.json`)
 */
export function parseGeminiCliChatJson(
  content: string,
  sessionHint: string,
  environment: ExecutionEnvironment = 'local'
): UsageTurnRecord[] {
  if (!content || content.trim()[0] !== '{') return []
  let root: Record<string, unknown>
  try {
    root = JSON.parse(content) as Record<string, unknown>
  } catch {
    return []
  }
  const sessionId =
    (typeof root.sessionId === 'string' && root.sessionId) || sessionHint
  const messages = Array.isArray(root.messages) ? root.messages : []
  const out: UsageTurnRecord[] = []
  let prevNonGeminiTs: number | null = null

  for (let i = 0; i < messages.length; i++) {
    const msg = asObj(messages[i])
    if (!msg) continue
    const ts = toTimestampMs(msg.timestamp)
    const type = typeof msg.type === 'string' ? msg.type : ''
    if (type !== 'gemini' && type !== 'assistant' && msg.role !== 'model') {
      if (ts !== null) prevNonGeminiTs = ts
      continue
    }
    const tokens = asObj(msg.tokens)
    if (!tokens || ts === null) continue

    const rawInput = toSafeInt(tokens.input)
    const cached = Math.min(rawInput || Number.MAX_SAFE_INTEGER, toSafeInt(tokens.cached))
    const uncached = rawInput >= cached ? rawInput - cached : rawInput
    const reasoning = toSafeInt(tokens.thoughts)
    const rawOut = toSafeInt(tokens.output)
    const totalField = toSafeInt(tokens.total)
    const outputTokens =
      totalField > 0 && uncached + cached + rawOut + reasoning === totalField
        ? rawOut + reasoning
        : Math.max(rawOut, reasoning)
    const totalTokens = uncached + cached + outputTokens
    if (totalTokens <= 0) continue

    const model =
      (typeof msg.model === 'string' && msg.model) || 'gemini-cli'
    const durationMs =
      prevNonGeminiTs !== null ? boundedDuration(ts - prevNonGeminiTs) : null

    out.push({
      id: `gemini:${sessionId}:${typeof msg.id === 'string' ? msg.id : i}`,
      agent: 'gemini',
      agentLabel: formatAgentLabel('gemini'),
      source: sourceFor(environment, 'json'),
      environment,
      sessionId,
      model,
      timestampMs: ts,
      durationMs,
      decodeDurationMs: null,
      ttftMs: null,
      inputTokens: uncached,
      cachedInputTokens: cached,
      cacheWriteTokens: 0,
      outputTokens,
      reasoningTokens: reasoning,
      totalTokens,
      costUsd: estimatePublicModelCostUsd(model, uncached, cached, 0, outputTokens)
    })
  }
  return out
}

export type OpenCodeMessageRow = {
  id: string
  session_id: string
  time_created: number
  time_updated: number
  data: string
}

/**
 * 5. OpenCode SQLite `session_message` rows & legacy `storage/message/**\/*.json`.
 * OpenCode records exact `time.created`, `time.firstToken`, and `time.completed`,
 * enabling both pure streaming decode `tok/s` and TTFT measurement!
 */
export function parseOpenCodeMessageRow(
  row: OpenCodeMessageRow,
  environment: ExecutionEnvironment = 'local',
  fromSqlite = true
): UsageTurnRecord | null {
  if (!row.data || row.data[0] !== '{') return null
  let data: Record<string, unknown>
  try {
    data = JSON.parse(row.data) as Record<string, unknown>
  } catch {
    return null
  }

  const tokens = asObj(data.tokens)
  if (!tokens) return null

  const inputTokens = toSafeInt(tokens.input)
  const rawOutput = toSafeInt(tokens.output)
  const reasoningTokens = toSafeInt(tokens.reasoning)
  const cacheObj = asObj(tokens.cache)
  const cachedInputTokens = toSafeInt(cacheObj?.read)
  const cacheWriteTokens = toSafeInt(cacheObj?.write)
  // In OpenCode (AI SDK), output and reasoning are disjoint counts
  const outputTokens = rawOutput + reasoningTokens
  const totalTokens = inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens
  if (totalTokens <= 0) return null

  const modelField = data.model ?? data.modelID
  let model = 'opencode'
  if (typeof modelField === 'string' && modelField) {
    model = modelField
  } else {
    const modelObj = asObj(modelField)
    if (typeof modelObj?.id === 'string' && modelObj.id) {
      model = modelObj.id
    } else if (typeof modelObj?.modelID === 'string' && modelObj.modelID) {
      model = modelObj.modelID
    }
  }

  const timeObj = asObj(data.time)
  const createdMs = toTimestampMs(timeObj?.created) ?? toTimestampMs(row.time_created)
  const firstTokenMs = toTimestampMs(timeObj?.firstToken)
  const completedMs =
    toTimestampMs(timeObj?.completed) ??
    toTimestampMs(timeObj?.streamed) ??
    toTimestampMs(row.time_updated) ??
    createdMs

  if (completedMs === null) return null

  const durationMs =
    createdMs !== null ? boundedDuration(completedMs - createdMs) : null
  const decodeDurationMs =
    firstTokenMs !== null && completedMs > firstTokenMs
      ? boundedDuration(completedMs - firstTokenMs)
      : null
  const ttftMs =
    createdMs !== null && firstTokenMs !== null && firstTokenMs >= createdMs
      ? boundedDuration(firstTokenMs - createdMs)
      : null

  const explicitCost =
    typeof data.cost === 'number' && Number.isFinite(data.cost) && data.cost > 0
      ? data.cost
      : null

  return {
    id: `opencode:${row.session_id}:${row.id}`,
    agent: 'opencode',
    agentLabel: formatAgentLabel('opencode'),
    source: sourceFor(environment, fromSqlite ? 'sqlite' : 'json'),
    environment,
    sessionId: row.session_id || 'opencode-session',
    model,
    timestampMs: completedMs,
    durationMs,
    decodeDurationMs,
    ttftMs,
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    costUsd:
      explicitCost ??
      estimatePublicModelCostUsd(
        model,
        inputTokens,
        cachedInputTokens,
        cacheWriteTokens,
        outputTokens
      )
  }
}

/**
 * 6. Pi / Oh-My-Pi Agent JSONL (`~/.pi/agent/sessions/**\/*.jsonl`)
 */
export function parsePiSessionJsonl(
  content: string,
  sessionHint: string,
  environment: ExecutionEnvironment = 'local'
): UsageTurnRecord[] {
  if (!content) return []
  const lines = content.split('\n')
  const out: UsageTurnRecord[] = []
  let sessionId = sessionHint
  let lastTurnTriggerMs: number | null = null

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]?.trim()
    if (!raw || raw[0] !== '{') continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(raw) as Record<string, unknown>
    } catch {
      continue
    }

    if (obj.type === 'session' && typeof obj.id === 'string' && obj.id) {
      sessionId = obj.id
      continue
    }

    const ts = toTimestampMs(obj.timestamp)
    const msg = asObj(obj.message)
    const role = typeof msg?.role === 'string' ? msg.role : ''

    if (role === 'user' || role === 'toolResult' || role === 'tool') {
      if (ts !== null) lastTurnTriggerMs = ts
      continue
    }

    if (role !== 'assistant' || ts === null) continue
    const usage = asObj(msg?.usage) ?? asObj(obj.usage)
    if (!usage) continue

    const inputTokens = toSafeInt(usage.input ?? usage.input_tokens)
    const cachedInputTokens = toSafeInt(usage.cacheRead ?? usage.cache_read_input_tokens)
    const cacheWriteTokens = toSafeInt(usage.cacheWrite ?? usage.cache_creation_input_tokens)
    const outputTokens = toSafeInt(usage.output ?? usage.output_tokens)
    const reasoningTokens = toSafeInt(usage.reasoning ?? usage.thinking_tokens)
    const totalTokens =
      inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens ||
      toSafeInt(usage.totalTokens)
    if (totalTokens <= 0) continue

    const model =
      (typeof msg?.model === 'string' && msg.model) || 'pi-model'
    const costObj = asObj(usage.cost)
    const explicitCost =
      typeof costObj?.total === 'number' && Number.isFinite(costObj.total)
        ? costObj.total
        : null
    const durationMs =
      lastTurnTriggerMs !== null ? boundedDuration(ts - lastTurnTriggerMs) : null

    out.push({
      id: `pi:${sessionId}:${typeof obj.id === 'string' ? obj.id : i}`,
      agent: 'pi',
      agentLabel: formatAgentLabel('pi'),
      source: sourceFor(environment, 'jsonl'),
      environment,
      sessionId,
      model,
      timestampMs: ts,
      durationMs,
      decodeDurationMs: null,
      ttftMs: null,
      inputTokens,
      cachedInputTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      totalTokens,
      costUsd:
        explicitCost ??
        estimatePublicModelCostUsd(
          model,
          inputTokens,
          cachedInputTokens,
          cacheWriteTokens,
          outputTokens
        )
    })
  }
  return out
}

/**
 * 7. Cline / Roo Code / Kilo Code task `ui_messages.json`
 * Reads only numeric `api_req_started` token counters (`tokensIn`, `tokensOut`, `cacheReads`, `cacheWrites`).
 */
export function parseClineUiMessagesJson(
  content: string,
  agentId: 'cline' | 'roo-code' | 'kilo-code',
  sessionHint: string,
  environment: ExecutionEnvironment = 'local'
): UsageTurnRecord[] {
  if (!content || content.trim()[0] !== '[') return []
  let items: unknown[]
  try {
    items = JSON.parse(content) as unknown[]
  } catch {
    return []
  }

  const out: UsageTurnRecord[] = []
  for (let i = 0; i < items.length; i++) {
    const entry = asObj(items[i])
    if (!entry || entry.say !== 'api_req_started' || typeof entry.text !== 'string') continue
    const startTs = toTimestampMs(entry.ts)
    if (startTs === null) continue

    let meta: Record<string, unknown>
    try {
      meta = JSON.parse(entry.text) as Record<string, unknown>
    } catch {
      continue
    }

    const inputTokens = toSafeInt(meta.tokensIn)
    const outputTokens = toSafeInt(meta.tokensOut)
    const cachedInputTokens = toSafeInt(meta.cacheReads)
    const cacheWriteTokens = toSafeInt(meta.cacheWrites)
    const totalTokens = inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens
    if (totalTokens <= 0) continue

    let endTs = startTs
    let durationMs: number | null = null
    if (i + 1 < items.length) {
      const next = asObj(items[i + 1])
      const nextTs = toTimestampMs(next?.ts)
      if (nextTs !== null && nextTs > startTs) {
        durationMs = boundedDuration(nextTs - startTs)
        if (durationMs !== null) endTs = nextTs
      }
    }

    const model =
      (typeof meta.model === 'string' && meta.model) ||
      (typeof meta.apiProtocol === 'string' && meta.apiProtocol) ||
      agentId
    const explicitCost =
      typeof meta.cost === 'number' && Number.isFinite(meta.cost) ? meta.cost : null

    out.push({
      id: `${agentId}:${sessionHint}:${i}:${startTs}`,
      agent: agentId,
      agentLabel: formatAgentLabel(agentId),
      source: sourceFor(environment, 'json'),
      environment,
      sessionId: sessionHint,
      model,
      timestampMs: endTs,
      durationMs,
      decodeDurationMs: null,
      ttftMs: null,
      inputTokens,
      cachedInputTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens: 0,
      totalTokens,
      costUsd:
        explicitCost ??
        estimatePublicModelCostUsd(
          model,
          inputTokens,
          cachedInputTokens,
          cacheWriteTokens,
          outputTokens
        )
    })
  }
  return out
}

/**
 * 8. Official OpenTelemetry (`gen_ai.usage.*`) or generic user-configured JSONL export directory.
 */
export function parseOtelOrGenericJsonl(
  content: string,
  sessionHint: string,
  environment: ExecutionEnvironment = 'local'
): UsageTurnRecord[] {
  if (!content) return []
  const lines = content.split('\n')
  const out: UsageTurnRecord[] = []

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]?.trim()
    if (!raw || raw[0] !== '{') continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(raw) as Record<string, unknown>
    } catch {
      continue
    }

    const attrs = asObj(obj.attributes) ?? obj
    const ts =
      toTimestampMs(obj.timestamp ?? obj.timeUnixNano ?? attrs.timestamp) ?? Date.now()
    const inputTokens = toSafeInt(
      attrs['gen_ai.usage.input_tokens'] ??
        attrs['gen_ai.usage.prompt_tokens'] ??
        attrs.input_tokens ??
        attrs.prompt_tokens
    )
    const outputTokens = toSafeInt(
      attrs['gen_ai.usage.output_tokens'] ??
        attrs['gen_ai.usage.completion_tokens'] ??
        attrs.output_tokens ??
        attrs.completion_tokens
    )
    const cachedInputTokens = toSafeInt(
      attrs['gen_ai.usage.cache_read_input_tokens'] ?? attrs.cached_input_tokens ?? attrs.cache_read_tokens
    )
    const cacheWriteTokens = toSafeInt(
      attrs['gen_ai.usage.cache_creation_input_tokens'] ?? attrs.cache_write_tokens
    )
    const totalTokens = inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens
    if (totalTokens <= 0) continue

    const agent =
      (typeof attrs['gen_ai.agent.name'] === 'string' && attrs['gen_ai.agent.name']) ||
      (typeof attrs.agent === 'string' && attrs.agent) ||
      'otel'
    const model =
      (typeof attrs['gen_ai.response.model'] === 'string' && attrs['gen_ai.response.model']) ||
      (typeof attrs['gen_ai.request.model'] === 'string' && attrs['gen_ai.request.model']) ||
      (typeof attrs.model === 'string' && attrs.model) ||
      'otel-model'
    const durationMs = boundedDuration(
      typeof attrs.duration_ms === 'number'
        ? attrs.duration_ms
        : typeof obj.durationMs === 'number'
          ? obj.durationMs
          : null
    )

    out.push({
      id: `otel:${sessionHint}:${i}:${ts}`,
      agent: agent.toLowerCase(),
      agentLabel: formatAgentLabel(agent),
      source: sourceFor(environment, 'otel'),
      environment,
      sessionId:
        (typeof attrs['gen_ai.conversation.id'] === 'string' && attrs['gen_ai.conversation.id']) ||
        sessionHint,
      model,
      timestampMs: ts,
      durationMs,
      decodeDurationMs: null,
      ttftMs: null,
      inputTokens,
      cachedInputTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens: 0,
      totalTokens,
      costUsd: estimatePublicModelCostUsd(
        model,
        inputTokens,
        cachedInputTokens,
        cacheWriteTokens,
        outputTokens
      )
    })
  }
  return out
}
