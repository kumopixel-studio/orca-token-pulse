// Pure, content-free metadata parsers for user-owned local AI agent logs.
// Never retains prompt text, assistant prose, tool arguments, or file contents.

import type { ExecutionEnvironment, TelemetrySourceKind, UsageTurnRecord } from '../protocol'
import { extractProjectName, formatAgentLabel } from './compliance'

const MIN_VALID_DURATION_MS = 150
const MAX_TURN_DURATION_MS = 300_000

const SLOW_BATCH_TOOLS = new Set([
  'run_command',
  'search_web',
  'invoke_subagent',
  'run_workflow',
  'schedule',
  'ask_question'
])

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
    if (val > 1e15) return Math.floor(val / 1_000_000)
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

function sourceFor(
  env: ExecutionEnvironment,
  base: 'jsonl' | 'sqlite' | 'json' | 'otel'
): TelemetrySourceKind {
  if (base === 'otel') return 'otel-jsonl'
  if (base === 'json') return 'local-json'
  if (env === 'wsl') return base === 'sqlite' ? 'wsl-sqlite' : 'wsl-jsonl'
  return base === 'sqlite' ? 'local-sqlite' : 'local-jsonl'
}

export type ParseContextHint = {
  projectHint?: string | null
  isSubagentHint?: boolean
}

/**
 * 1. Claude Code JSONL (`~/.claude/projects/**\/*.jsonl` & `~/.config/claude/projects/**\/*.jsonl`)
 */
export function parseClaudeJsonl(
  content: string,
  sessionHint: string,
  environment: ExecutionEnvironment = 'local',
  hint: ParseContextHint = {}
): UsageTurnRecord[] {
  if (!content) return []
  const lines = content.split('\n')

  type PendingClaudeTurn = {
    key: string
    sessionId: string
    project: string | null
    isSubagent: boolean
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
  }

  const turns = new Map<string, PendingClaudeTurn>()
  let lastUserOrToolMs: number | null = null
  let currentProject: string | null = extractProjectName(hint.projectHint)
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

    if (typeof obj.cwd === 'string' && obj.cwd) {
      const p = extractProjectName(obj.cwd)
      if (p) currentProject = p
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

    const isSubagent = Boolean(hint.isSubagentHint || obj.isSidechain === true)
    const inputTokens = toSafeInt(usage.input_tokens)
    const cachedInputTokens = toSafeInt(usage.cache_read_input_tokens)
    const cacheWriteTokens = toSafeInt(usage.cache_creation_input_tokens)
    const outputTokens = toSafeInt(usage.output_tokens)
    const outDetails = asObj(usage.output_tokens_details)
    const reasoningTokens = toSafeInt(outDetails?.thinking_tokens)
    const explicitDuration = boundedDuration(
      typeof obj.durationMs === 'number' ? obj.durationMs : null
    )

    const existing = turns.get(reqId)
    if (!existing) {
      turns.set(reqId, {
        key: reqId,
        sessionId,
        project: currentProject,
        isSubagent,
        model,
        startMs: lastUserOrToolMs,
        firstChunkMs: ts,
        lastChunkMs: ts,
        explicitDurationMs: explicitDuration,
        inputTokens,
        cachedInputTokens,
        cacheWriteTokens,
        outputTokens,
        reasoningTokens
      })
    } else {
      if (ts !== null) {
        if (existing.firstChunkMs === null || ts < existing.firstChunkMs) existing.firstChunkMs = ts
        if (existing.lastChunkMs === null || ts > existing.lastChunkMs) existing.lastChunkMs = ts
      }
      if (explicitDuration !== null) existing.explicitDurationMs = explicitDuration
      if (currentProject && !existing.project) existing.project = currentProject
      if (isSubagent) existing.isSubagent = true
      if (model && model !== 'claude') existing.model = model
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
    const activeTokens = t.inputTokens + t.cacheWriteTokens + t.outputTokens
    const totalTokens = activeTokens + t.cachedInputTokens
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
      project: t.project,
      isSubagent: t.isSubagent,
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
      activeTokens,
      totalTokens
    })
  }

  return out
}

/**
 * 2. OpenAI Codex JSONL (`~/.codex/sessions/**\/*.jsonl` & `archived_sessions`)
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
  let currentProject: string | null = null
  let isSubagent = false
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

    if (typeof payload?.cwd === 'string' && payload.cwd) {
      const p = extractProjectName(payload.cwd)
      if (p) currentProject = p
    }

    if (type === 'session_meta') {
      if (typeof payload?.id === 'string' && payload.id) sessionId = payload.id
      const srcObj = asObj(payload?.source)
      if (payload?.source === 'subagent' || srcObj?.subagent || payload?.parent_thread_id) {
        isSubagent = true
      }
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
      const activeTokens = uncachedInput + cacheWrite + outputTokens
      const totalTokens =
        activeTokens + cachedInput || toSafeInt(usage.total_tokens)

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
        project: currentProject,
        isSubagent,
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
        activeTokens,
        totalTokens
      })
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
      const activeTokens = uncachedInput + cacheWrite + outputTokens
      const totalTokens = activeTokens + cachedInput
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
        project: currentProject,
        isSubagent,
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
        activeTokens,
        totalTokens
      })
      inferenceStartMs = ts
    }
  }

  return primaryRecords.length > 0 ? primaryRecords : fallbackRecords
}

/**
 * 3. Antigravity Transcript JSONL (`transcript.jsonl`)
 */
export function parseAntigravityTranscriptJsonl(
  content: string,
  sessionHint: string,
  environment: ExecutionEnvironment = 'local',
  hint: ParseContextHint = {}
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
    toolCount: number
    hasSlowToolBeforeLast: boolean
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

    const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : []
    let hasSlowToolBeforeLast = false
    for (let t = 0; t < toolCalls.length - 1; t++) {
      const tc = asObj(toolCalls[t])
      const name = typeof tc?.name === 'string' ? tc.name : ''
      if (SLOW_BATCH_TOOLS.has(name)) {
        hasSlowToolBeforeLast = true
        break
      }
    }

    steps.push({
      stepIndex: typeof obj.step_index === 'number' ? obj.step_index : i,
      type: typeof obj.type === 'string' ? obj.type : '',
      createdMs: toTimestampMs(obj.created_at ?? obj.timestamp),
      completedMs: toTimestampMs(obj.completed_at ?? obj.updated_at),
      model: typeof obj.model === 'string' && obj.model ? obj.model : 'gemini',
      inputTokens: toSafeInt(obj.input_tokens),
      cachedInputTokens: toSafeInt(obj.cache_read_tokens),
      outputTokens: toSafeInt(obj.output_tokens),
      toolCount: toolCalls.length,
      hasSlowToolBeforeLast
    })
  }

  const resolvedProject = hint.projectHint ?? null
  const isSubagent = Boolean(hint.isSubagentHint)

  const out: UsageTurnRecord[] = []
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!
    if (s.type !== 'PLANNER_RESPONSE') continue
    const activeTokens = s.inputTokens + s.outputTokens
    const totalTokens = activeTokens + s.cachedInputTokens
    if (totalTokens <= 0 || s.createdMs === null) continue

    let durationMs: number | null =
      s.completedMs !== null ? boundedDuration(s.completedMs - s.createdMs) : null
    let endTimestampMs = s.completedMs ?? s.createdMs

    if (durationMs === null) {
      let targetStep: ParsedStep | null = null
      if (s.toolCount <= 1) {
        const next = steps[i + 1]
        if (next && next.type === 'GENERIC' && (s.toolCount === 1 || s.outputTokens <= 4000)) {
          targetStep = next
        }
      } else if (!s.hasSlowToolBeforeLast && i + s.toolCount < steps.length) {
        let allGeneric = true
        for (let k = 1; k <= s.toolCount; k++) {
          if (steps[i + k]?.type !== 'GENERIC') {
            allGeneric = false
            break
          }
        }
        if (allGeneric) {
          targetStep = steps[i + s.toolCount] ?? null
        }
      }

      if (targetStep && targetStep.createdMs !== null && targetStep.createdMs >= s.createdMs) {
        const delta = targetStep.createdMs - s.createdMs
        const isSecondQuantized = s.createdMs % 1000 === 0 && targetStep.createdMs % 1000 === 0
        if (!isSecondQuantized || delta >= 2000) {
          durationMs = boundedDuration(delta)
          if (durationMs !== null) {
            endTimestampMs = targetStep.createdMs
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
      project: resolvedProject,
      isSubagent,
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
      activeTokens,
      totalTokens
    })
  }
  return out
}

/**
 * 4. Gemini CLI & Qwen Code JSON (`~/.gemini/tmp/<hash>/chats/session-*.json`, `~/.qwen/tmp/...`)
 */
export function parseGeminiCliChatJson(
  content: string,
  sessionHint: string,
  environment: ExecutionEnvironment = 'local',
  agentId: 'gemini' | 'qwen-code' = 'gemini'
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
  const project =
    typeof root.cwd === 'string' ? extractProjectName(root.cwd) : null
  const messages = Array.isArray(root.messages) ? root.messages : []
  const out: UsageTurnRecord[] = []
  let prevNonModelTs: number | null = null

  for (let i = 0; i < messages.length; i++) {
    const msg = asObj(messages[i])
    if (!msg) continue
    const ts = toTimestampMs(msg.timestamp)
    const type = typeof msg.type === 'string' ? msg.type : ''
    if (type !== 'gemini' && type !== 'qwen' && type !== 'assistant' && msg.role !== 'model') {
      if (ts !== null) prevNonModelTs = ts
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
    const activeTokens = uncached + outputTokens
    const totalTokens = activeTokens + cached
    if (totalTokens <= 0) continue

    const model =
      (typeof msg.model === 'string' && msg.model) || agentId
    const durationMs =
      prevNonModelTs !== null ? boundedDuration(ts - prevNonModelTs) : null

    out.push({
      id: `${agentId}:${sessionId}:${typeof msg.id === 'string' ? msg.id : i}`,
      agent: agentId,
      agentLabel: formatAgentLabel(agentId),
      source: sourceFor(environment, 'json'),
      environment,
      sessionId,
      project,
      isSubagent: false,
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
      activeTokens,
      totalTokens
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
  directory?: string | null
  parent_id?: string | null
}

/**
 * 5. OpenCode SQLite `session_message` rows & legacy `storage/message/**\/*.json`.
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
  const outputTokens = rawOutput + reasoningTokens
  const activeTokens = inputTokens + cacheWriteTokens + outputTokens
  const totalTokens = activeTokens + cachedInputTokens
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

  const pathObj = asObj(data.path)
  const dirStr =
    row.directory ??
    (typeof pathObj?.cwd === 'string' ? pathObj.cwd : null) ??
    (typeof pathObj?.root === 'string' ? pathObj.root : null)
  const project = extractProjectName(dirStr)
  const isSubagent = Boolean(row.parent_id)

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

  return {
    id: `opencode:${row.session_id}:${row.id}`,
    agent: 'opencode',
    agentLabel: formatAgentLabel('opencode'),
    source: sourceFor(environment, fromSqlite ? 'sqlite' : 'json'),
    environment,
    sessionId: row.session_id || 'opencode-session',
    project,
    isSubagent,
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
    activeTokens,
    totalTokens
  }
}

/**
 * 6. Pi / Oh-My-Pi Agent JSONL (`~/.pi/agent/sessions/**\/*.jsonl`, `~/.omp/agent/sessions/**\/*.jsonl`)
 */
export function parsePiSessionJsonl(
  content: string,
  sessionHint: string,
  environment: ExecutionEnvironment = 'local',
  agentId: 'pi' | 'omp' = 'pi',
  folderHint?: string | null
): UsageTurnRecord[] {
  if (!content) return []
  const lines = content.split('\n')
  const out: UsageTurnRecord[] = []
  let sessionId = sessionHint
  let currentProject: string | null = extractProjectName(folderHint)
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

    if (obj.type === 'session') {
      if (typeof obj.id === 'string' && obj.id) sessionId = obj.id
      if (typeof obj.cwd === 'string' && obj.cwd) {
        const p = extractProjectName(obj.cwd)
        if (p) currentProject = p
      }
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
    const activeTokens = inputTokens + cacheWriteTokens + outputTokens
    const totalTokens =
      activeTokens + cachedInputTokens || toSafeInt(usage.totalTokens)
    if (totalTokens <= 0) continue

    const model =
      (typeof msg?.model === 'string' && msg.model) || `${agentId}-model`
    const durationMs =
      lastTurnTriggerMs !== null ? boundedDuration(ts - lastTurnTriggerMs) : null

    out.push({
      id: `${agentId}:${sessionId}:${typeof obj.id === 'string' ? obj.id : i}`,
      agent: agentId,
      agentLabel: formatAgentLabel(agentId),
      source: sourceFor(environment, 'jsonl'),
      environment,
      sessionId,
      project: currentProject,
      isSubagent: false,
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
      activeTokens,
      totalTokens
    })
  }
  return out
}

/**
 * 7. Cline / Roo Code / Kilo Code task `ui_messages.json`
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
    const activeTokens = inputTokens + cacheWriteTokens + outputTokens
    const totalTokens = activeTokens + cachedInputTokens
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

    out.push({
      id: `${agentId}:${sessionHint}:${i}:${startTs}`,
      agent: agentId,
      agentLabel: formatAgentLabel(agentId),
      source: sourceFor(environment, 'json'),
      environment,
      sessionId: sessionHint,
      project: null,
      isSubagent: false,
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
      activeTokens,
      totalTokens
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
      attrs['gen_ai.usage.cache_read_input_tokens'] ??
        attrs.cached_input_tokens ??
        attrs.cache_read_tokens
    )
    const cacheWriteTokens = toSafeInt(
      attrs['gen_ai.usage.cache_creation_input_tokens'] ?? attrs.cache_write_tokens
    )
    const activeTokens = inputTokens + cacheWriteTokens + outputTokens
    const totalTokens = activeTokens + cachedInputTokens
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
    const project =
      typeof attrs.cwd === 'string'
        ? extractProjectName(attrs.cwd)
        : typeof attrs.project === 'string'
          ? attrs.project
          : null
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
      project,
      isSubagent: false,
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
      activeTokens,
      totalTokens
    })
  }
  return out
}

/**
 * 9. DSH Agent / DeepSeek Harness (`~/.dsh/sessions/**\/session.v*.jsonl(.zstd)`)
 */
export function parseDshSessionJsonl(
  content: string,
  sessionHint: string,
  environment: ExecutionEnvironment = 'local',
  folderHint?: string | null
): UsageTurnRecord[] {
  if (!content) return []
  const lines = content.split('\n')
  const out: UsageTurnRecord[] = []

  let sessionId = sessionHint
  let currentProject: string | null = extractProjectName(folderHint)
  let isSubagent = false
  let currentModel = 'deepseek'
  let stepStartMs: number | null = null
  const seenSeqs = new Set<string>()

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]?.trim()
    if (!raw || raw[0] !== '{') continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(raw) as Record<string, unknown>
    } catch {
      continue
    }

    const type = typeof obj.type === 'string' ? obj.type : ''
    if (type === 'session') {
      if (typeof obj.id === 'string' && obj.id) sessionId = obj.id
      if (typeof obj.cwd === 'string' && obj.cwd) {
        const p = extractProjectName(obj.cwd)
        if (p) currentProject = p
      }
      if (typeof obj.delegationDepth === 'number' && obj.delegationDepth > 0) {
        isSubagent = true
      }
      continue
    }

    const data = asObj(obj.data)
    if (type === 'model/selection' && data) {
      if (typeof data.model === 'string' && data.model) {
        currentModel = data.model
      } else if (typeof data.modelId === 'string' && data.modelId) {
        currentModel = data.modelId
      }
      continue
    }

    const ts = toTimestampMs(obj.time ?? obj.timestamp ?? obj.createdAt)
    if (type === 'step/start' || type === 'turn/start') {
      if (ts !== null) stepStartMs = ts
      continue
    }

    if (type !== 'assistant/message' || ts === null) continue
    const usage = asObj(data?.usage) ?? asObj(obj.usage)
    if (!usage) continue

    const seqKey =
      obj.seq !== undefined
        ? String(obj.seq)
        : `${String(data?.turn ?? '')}:${String(data?.step ?? i)}`
    if (seenSeqs.has(seqKey)) continue
    seenSeqs.add(seqKey)

    const inputTokens = toSafeInt(usage.inputTokens ?? usage.input_tokens)
    const cachedInputTokens = toSafeInt(usage.cacheReadTokens ?? usage.cache_read_input_tokens)
    const cacheWriteTokens = toSafeInt(
      usage.cacheWriteTokens ?? usage.cache_creation_input_tokens
    )
    const outputTokens = toSafeInt(usage.outputTokens ?? usage.output_tokens)
    const reasoningTokens = toSafeInt(
      usage.reasoningTokens ?? usage.thinkingTokens ?? usage.reasoning_tokens
    )
    const activeTokens = inputTokens + cacheWriteTokens + outputTokens
    const totalTokens =
      activeTokens + cachedInputTokens || toSafeInt(usage.totalTokens ?? usage.total_tokens)
    if (totalTokens <= 0) continue

    const msgObj = asObj(data?.message)
    const model =
      (typeof msgObj?.model === 'string' && msgObj.model) ||
      (typeof data?.model === 'string' && data.model) ||
      currentModel

    const durationMs =
      stepStartMs !== null && ts >= stepStartMs ? boundedDuration(ts - stepStartMs) : null
    stepStartMs = null

    out.push({
      id: `dsh:${sessionId}:${seqKey}`,
      agent: 'dsh',
      agentLabel: formatAgentLabel('dsh'),
      source: sourceFor(environment, 'jsonl'),
      environment,
      sessionId,
      project: currentProject,
      isSubagent,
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
      activeTokens,
      totalTokens
    })
  }

  return out
}
