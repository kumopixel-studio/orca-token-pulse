// Right-sidebar declarative components panel for Token Pulse.
// Zero build step, zero DOM/hooks: all UI state lives in Orca atoms and talks to src/worker.ts.

import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  files,
  Grid,
  Heading,
  IconButton,
  Input,
  KeyValue,
  on,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Skeleton,
  Stack,
  Switch,
  Tab,
  Table,
  Tabs,
  Text,
  type PanelContext,
  type TableColumn,
  type TableRow,
  type TableSort
} from 'orca'
import {
  buildAsciiSparkline,
  buildDashboardFileString,
  buildSnapshotCsvString,
  formatCompactTokens,
  formatExactInt,
  formatPercent,
  formatRangeLabel,
  formatTokPerSec,
  formatUsd
} from './format'
import type {
  BreakdownDimension,
  PulseSnapshot,
  TimeRangeKey
} from './protocol'

const activeTabAtom = atom('pulse.activeTab', 'overview', { persist: 'plugin' })
const selectedRangeAtom = atom<TimeRangeKey>('pulse.range', '7d', { persist: 'plugin' })
const breakdownDimAtom = atom<BreakdownDimension>('pulse.dimension', 'agent', { persist: 'plugin' })
const sessionFilterAtom = atom('pulse.sessionFilter', '')
const breakdownSortAtom = atom<TableSort>({ column: 'totalTokens', direction: 'desc' })
const sessionSortAtom = atom<TableSort>({ column: 'updatedAt', direction: 'desc' })

const snapshotAtom = atom<PulseSnapshot | null>(null)
const loadingAtom = atom<boolean>(true)
const errorAtom = atom<string | null>(null)
const feedbackAtom = atom<string | null>(null)

const RANGE_OPTIONS = [
  { value: 'today', label: '今日 (Today)' },
  { value: '7d', label: '近 7 天 (7D)' },
  { value: '30d', label: '近 30 天 (30D)' },
  { value: 'all', label: '全部历史 (All)' }
] as const

const DIMENSION_OPTIONS = [
  { value: 'agent', label: '按 Agent 汇总' },
  { value: 'model', label: '按模型 (Model) 汇总' },
  { value: 'daily', label: '按日期 (Daily) 趋势' },
  { value: 'environment', label: '按运行环境 (本机 / WSL)' }
] as const

async function loadSnapshot(options: { range?: TimeRangeKey; forceRescan?: boolean } = {}): Promise<void> {
  const targetRange = options.range ?? read(selectedRangeAtom)
  if (options.forceRescan || read(snapshotAtom) === null) {
    set(loadingAtom, true)
  }
  set(errorAtom, null)
  try {
    const snap = await plugin.request('pulse.getSnapshot', {
      range: targetRange,
      forceRescan: Boolean(options.forceRescan)
    })
    set(snapshotAtom, snap)
    if (options.forceRescan) {
      set(feedbackAtom, `已完成全机增量扫描（${snap.scanDurationMs}ms）`)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '加载全机 Agent 遥测失败'
    set(errorAtom, msg)
  } finally {
    set(loadingAtom, false)
  }
}

async function handleRangeChange(value: string): Promise<void> {
  if (value === 'today' || value === '7d' || value === '30d' || value === 'all') {
    set(selectedRangeAtom, value)
    await loadSnapshot({ range: value })
  }
}

async function handleResetPeak(): Promise<void> {
  set(errorAtom, null)
  try {
    const snap = await plugin.request('pulse.resetPeak', { range: read(selectedRangeAtom) })
    set(snapshotAtom, snap)
    set(feedbackAtom, '已重置峰值 tok/s 窗口')
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : '重置峰值失败')
  }
}

async function handleToggleSource(settingKey: string, enabled: boolean): Promise<void> {
  set(errorAtom, null)
  try {
    const snap = await plugin.request('pulse.setSourceEnabled', {
      settingKey,
      enabled,
      range: read(selectedRangeAtom)
    })
    set(snapshotAtom, snap)
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : '更新数据源开关失败')
  }
}

function handleSaveCsv(): void {
  const snap = read(snapshotAtom)
  if (!snap) return
  const dateTag = new Date(snap.generatedAtMs).toISOString().slice(0, 10)
  const csv = buildSnapshotCsvString(snap)
  void files
    .saveAs({
      suggestedName: `token-pulse-${snap.range}-${dateTag}.csv`,
      mimeType: 'text/csv;charset=utf-8',
      data: csv
    })
    .then((res) => {
      if (res.status === 'saved') set(feedbackAtom, 'CSV 统计报表已保存')
    })
    .catch((err) => {
      set(errorAtom, err instanceof Error ? err.message : '导出 CSV 失败')
    })
}

function handleSaveDashboardFile(): void {
  const snap = read(snapshotAtom)
  if (!snap) return
  const json = buildDashboardFileString(snap)
  void files
    .saveAs({
      suggestedName: 'telemetry.token-pulse.json',
      mimeType: 'application/json;charset=utf-8',
      data: json
    })
    .then((res) => {
      if (res.status === 'saved') {
        set(feedbackAtom, '宽屏看板文件已保存，在工作区双击即可打开可视化图表视图')
      }
    })
    .catch((err) => {
      set(errorAtom, err instanceof Error ? err.message : '保存宽屏看板文件失败')
    })
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('pulse.updated', ({ snapshot }) => {
      if (snapshot.range === read(selectedRangeAtom) || read(snapshotAtom) === null) {
        set(snapshotAtom, snapshot)
        set(loadingAtom, false)
      }
    })
  )

  ctx.subscriptions.push(
    plugin.on('pulse.command', ({ commandId }) => {
      if (commandId === 'token-pulse.showSummary') {
        set(activeTabAtom, 'overview')
      }
    })
  )

  ctx.subscriptions.push(
    on('agent.status.changed', () => {
      void loadSnapshot()
    })
  )

  void loadSnapshot()
}

function renderOverviewTab(snap: PulseSnapshot) {
  const tp = snap.throughput
  const tot = snap.totals
  const spark = buildAsciiSparkline(snap.recentSeries.map((p) => p.outputTokPerSec))
  const heroRate =
    tp.liveOutputTokPerSec > 0 ? tp.liveOutputTokPerSec : tp.avgOutputTokPerSec

  return (
    <Stack gap="md">
      <Card
        title="实时生成速率脉搏 (tok/s)"
        description={
          tp.isLiveGenerating
            ? '检测到本机 Agent 正在活跃生成响应'
            : '当前空闲 · 展示所选时间窗加权生成速率'
        }
      >
        <Stack gap="sm">
          <Row justify="between" align="center" wrap>
            <Row gap="xs" align="center">
              <Heading level={1}>{formatTokPerSec(heroRate)}</Heading>
              <Badge tone={tp.isLiveGenerating ? 'accent' : 'neutral'}>
                {tp.liveOutputTokPerSec > 0 ? 'LIVE 60s' : '加权均值'}
              </Badge>
            </Row>
            <Button
              size="xs"
              variant="ghost"
              icon="refresh"
              tooltip="重置峰值统计窗口"
              onPress={() => void handleResetPeak()}
            >
              重置峰值
            </Button>
          </Row>

          <Grid columns={2} gap="sm">
            <Box padding="sm" background="muted" radius="md">
              <Text size="xs" muted>
                均值 / 中位 P50
              </Text>
              <Text weight="semibold" size="sm">
                {formatTokPerSec(tp.avgOutputTokPerSec)} / {formatTokPerSec(tp.p50OutputTokPerSec)}
              </Text>
            </Box>
            <Box padding="sm" background="muted" radius="md">
              <Text size="xs" muted>
                P95 / 最高峰值
              </Text>
              <Text weight="semibold" size="sm" tone="accent">
                {formatTokPerSec(tp.p95OutputTokPerSec)} / {formatTokPerSec(tp.peakOutputTokPerSec)}
              </Text>
            </Box>
            <Box padding="sm" background="muted" radius="md">
              <Text size="xs" muted>
                总吞吐 (含预填充)
              </Text>
              <Text weight="semibold" size="sm">
                {formatTokPerSec(
                  tp.liveTotalTokPerSec > 0 ? tp.liveTotalTokPerSec : tp.avgTotalTokPerSec
                )}
              </Text>
            </Box>
            <Box padding="sm" background="muted" radius="md">
              <Text size="xs" muted>
                {tp.avgDecodeTokPerSec !== null ? '纯流式解码 / TTFT' : '有效测速回合'}
              </Text>
              <Text weight="semibold" size="sm">
                {tp.avgDecodeTokPerSec !== null
                  ? `${formatTokPerSec(tp.avgDecodeTokPerSec)}${tp.medianTtftMs ? ` · ${tp.medianTtftMs}ms` : ''}`
                  : `${formatExactInt(tp.timedTurnCount)} 回合`}
              </Text>
            </Box>
          </Grid>

          {snap.recentSeries.length > 0 ? (
            <Box padding="xs" border radius="sm">
              <Row justify="between" align="center">
                <Text size="xs" muted>
                  近期回合 tok/s 脉搏曲线 ({snap.recentSeries.length} 点)
                </Text>
                {tp.lastActiveAtMs !== null ? (
                  <Text size="xs" muted>
                    最近活跃 <RelativeTime at={tp.lastActiveAtMs} format="short" />
                  </Text>
                ) : null}
              </Row>
              <Text size="sm" tone="accent" truncate>
                {spark}
              </Text>
            </Box>
          ) : null}
        </Stack>
      </Card>

      <Card
        title={`全机 Token 消耗总览（${formatRangeLabel(snap.range)}）`}
        description={`今日已消耗 ${formatCompactTokens(snap.todayTotals.totalTokens)} Tokens（${snap.todayTotals.sessionCount} 个会话）`}
      >
        <Stack gap="sm">
          <Row justify="between" align="center" wrap>
            <Heading level={2}>{formatCompactTokens(tot.totalTokens)} Tokens</Heading>
            <Row gap="xs">
              <Badge tone="success">缓存命中 {formatPercent(tot.cacheHitRate)}</Badge>
              <Badge tone="neutral">估算 {formatUsd(tot.estimatedCostUsd)}</Badge>
            </Row>
          </Row>

          <KeyValue
            label="Token 组成明细"
            items={[
              { label: '新输入 (Uncached Input)', value: formatExactInt(tot.inputTokens) },
              {
                label: '缓存命中 (Cache Read)',
                value: formatExactInt(tot.cachedInputTokens),
                tone: 'success'
              },
              { label: '缓存写入 (Cache Write)', value: formatExactInt(tot.cacheWriteTokens) },
              {
                label: '生成输出 (Output 含思考)',
                value: formatExactInt(tot.outputTokens),
                tone: 'accent'
              },
              { label: '其中思考 (Reasoning)', value: formatExactInt(tot.reasoningTokens) },
              {
                label: '会话 / 请求回合数',
                value: `${formatExactInt(tot.sessionCount)} 会话 · ${formatExactInt(tot.turnCount)} 回合`
              }
            ]}
          />
        </Stack>
      </Card>

      <Card
        title={`本机 Agent 消耗与速率分布 (${snap.agents.length})`}
        description={
          snap.orcaLiveAgents.working > 0
            ? `Orca 当前工作区有 ${snap.orcaLiveAgents.working} 个 Agent 正在运行`
            : '自动汇总本机及 WSL 中所有已识别 Agent'
        }
      >
        {snap.agents.length === 0 ? (
          <EmptyState
            icon="gauge"
            title="当前时间窗暂无 Token 记录"
            description="可切换至「近 30 天」或「全部历史」查看历史 Agent 消耗。"
          />
        ) : (
          <Stack gap="sm">
            {snap.agents.map((a) => (
              <Box key={a.agent} padding="sm" border radius="md" gap="xs">
                <Row justify="between" align="center" wrap>
                  <Row gap="xs" align="center">
                    <Text weight="semibold" size="sm">
                      {a.label}
                    </Text>
                    {a.activeInOrca > 0 ? <Badge tone="accent">运行中 ×{a.activeInOrca}</Badge> : null}
                  </Row>
                  <Text weight="semibold" size="sm">
                    {formatCompactTokens(a.totals.totalTokens)} ({formatPercent(a.shareRatio)})
                  </Text>
                </Row>
                <Progress
                  label={`${a.label} 占比`}
                  labelHidden
                  value={Math.max(2, Math.round(a.shareRatio * 100))}
                />
                <Row justify="between" align="center" wrap>
                  <Text size="xs" muted>
                    输出 {formatCompactTokens(a.totals.outputTokens)} · {a.totals.sessionCount} 会话 · 缓存{' '}
                    {formatPercent(a.totals.cacheHitRate)}
                  </Text>
                  <Text size="xs" tone="accent">
                    均值 {formatTokPerSec(a.avgOutputTokPerSec)}
                    {a.peakOutputTokPerSec > 0 ? ` · 峰值 ${a.peakOutputTokPerSec.toFixed(1)}` : ''}
                  </Text>
                </Row>
              </Box>
            ))}
          </Stack>
        )}
      </Card>

      <Row gap="xs" wrap>
        <Button
          size="sm"
          variant="outline"
          icon="bar-chart-3"
          tooltip="导出 .token-pulse.json 并在工作区打开宽屏可视化图表看板"
          onPress={handleSaveDashboardFile}
        >
          保存宽屏看板 (.token-pulse.json)
        </Button>
        <Button
          size="sm"
          variant="ghost"
          icon="download"
          tooltip="导出当前统计区间 CSV 报表"
          onPress={handleSaveCsv}
        >
          导出 CSV
        </Button>
      </Row>
    </Stack>
  )
}

function renderBreakdownTab(snap: PulseSnapshot) {
  const dim = read(breakdownDimAtom)
  const sort = read(breakdownSortAtom)

  let columns: TableColumn[] = []
  let rows: TableRow[] = []

  if (dim === 'agent') {
    columns = [
      { key: 'name', label: 'Agent', minWidth: 'sm', sortable: true },
      { key: 'avgRate', label: '输出 tok/s', align: 'end', sortable: true },
      { key: 'peakRate', label: '峰值 tok/s', align: 'end', hideBelow: 'sm', sortable: true },
      { key: 'outputTokens', label: '输出 Tok', align: 'end', hideBelow: 'md', sortable: true },
      { key: 'totalTokens', label: '总 Tokens', align: 'end', sortable: true }
    ]
    const list = [...snap.agents]
    list.sort((a, b) => {
      const dir = sort.direction === 'asc' ? 1 : -1
      if (sort.column === 'name') return a.label.localeCompare(b.label) * dir
      if (sort.column === 'avgRate') return (a.avgOutputTokPerSec - b.avgOutputTokPerSec) * dir
      if (sort.column === 'peakRate') return (a.peakOutputTokPerSec - b.peakOutputTokPerSec) * dir
      if (sort.column === 'outputTokens')
        return (a.totals.outputTokens - b.totals.outputTokens) * dir
      return (a.totals.totalTokens - b.totals.totalTokens) * dir
    })
    rows = list.map((a) => ({
      key: a.agent,
      cells: {
        name: a.label,
        avgRate: a.avgOutputTokPerSec > 0 ? a.avgOutputTokPerSec.toFixed(1) : '—',
        peakRate: a.peakOutputTokPerSec > 0 ? a.peakOutputTokPerSec.toFixed(1) : '—',
        outputTokens: formatCompactTokens(a.totals.outputTokens),
        totalTokens: formatCompactTokens(a.totals.totalTokens)
      }
    }))
  } else if (dim === 'model') {
    columns = [
      { key: 'name', label: '模型 (Model)', minWidth: 'sm', sortable: true },
      { key: 'avgRate', label: '均值 tok/s', align: 'end', sortable: true },
      { key: 'p95Rate', label: 'P95 tok/s', align: 'end', hideBelow: 'sm', sortable: true },
      { key: 'totalTokens', label: '总 Tokens', align: 'end', sortable: true }
    ]
    const list = [...snap.models]
    list.sort((a, b) => {
      const dir = sort.direction === 'asc' ? 1 : -1
      if (sort.column === 'name') return a.model.localeCompare(b.model) * dir
      if (sort.column === 'avgRate') return (a.avgOutputTokPerSec - b.avgOutputTokPerSec) * dir
      if (sort.column === 'p95Rate') return (a.p95OutputTokPerSec - b.p95OutputTokPerSec) * dir
      return (a.totals.totalTokens - b.totals.totalTokens) * dir
    })
    rows = list.map((m) => ({
      key: m.model,
      cells: {
        name: m.model,
        avgRate: m.avgOutputTokPerSec > 0 ? m.avgOutputTokPerSec.toFixed(1) : '—',
        p95Rate: m.p95OutputTokPerSec > 0 ? m.p95OutputTokPerSec.toFixed(1) : '—',
        totalTokens: formatCompactTokens(m.totals.totalTokens)
      }
    }))
  } else if (dim === 'daily') {
    columns = [
      { key: 'date', label: '日期', minWidth: 'xs', sortable: true },
      { key: 'avgRate', label: '均值 tok/s', align: 'end', sortable: true },
      { key: 'turns', label: '回合', align: 'end', hideBelow: 'sm', sortable: true },
      { key: 'totalTokens', label: '总 Tokens', align: 'end', sortable: true }
    ]
    const list = [...snap.daily]
    list.sort((a, b) => {
      const dir = sort.direction === 'asc' ? 1 : -1
      if (sort.column === 'avgRate') return (a.avgOutputTokPerSec - b.avgOutputTokPerSec) * dir
      if (sort.column === 'turns') return (a.turnCount - b.turnCount) * dir
      if (sort.column === 'totalTokens') return (a.totalTokens - b.totalTokens) * dir
      return a.date.localeCompare(b.date) * dir
    })
    rows = list.map((d) => ({
      key: d.date,
      cells: {
        date: d.date,
        avgRate: d.avgOutputTokPerSec > 0 ? d.avgOutputTokPerSec.toFixed(1) : '—',
        turns: d.turnCount,
        totalTokens: formatCompactTokens(d.totalTokens)
      }
    }))
  } else {
    columns = [
      { key: 'env', label: '环境', minWidth: 'sm' },
      { key: 'avgRate', label: '均值 tok/s', align: 'end' },
      { key: 'sessions', label: '会话', align: 'end' },
      { key: 'totalTokens', label: '总 Tokens', align: 'end' }
    ]
    rows = snap.environments.map((e) => ({
      key: e.environment,
      cells: {
        env: e.label,
        avgRate: e.avgOutputTokPerSec > 0 ? e.avgOutputTokPerSec.toFixed(1) : '—',
        sessions: e.sessionCount,
        totalTokens: formatCompactTokens(e.totalTokens)
      }
    }))
  }

  return (
    <Stack gap="md">
      <Select
        label="统计分组维度"
        value={dim}
        options={DIMENSION_OPTIONS}
        onChange={(v) => {
          if (v === 'agent' || v === 'model' || v === 'daily' || v === 'environment') {
            set(breakdownDimAtom, v)
          }
        }}
      />

      <Table
        label="多维算力与 Token 排行表"
        columns={columns}
        rows={rows}
        sort={sort}
        maxHeight="lg"
        emptyText="当前时间窗暂无匹配统计项"
        onSortChange={(nextSort) => set(breakdownSortAtom, nextSort)}
      />
    </Stack>
  )
}

function renderSessionsTab(snap: PulseSnapshot) {
  const query = read(sessionFilterAtom).trim().toLowerCase()
  const sort = read(sessionSortAtom)

  const filtered = snap.recentSessions.filter((s) => {
    if (!query) return true
    return (
      s.agentLabel.toLowerCase().includes(query) ||
      s.agent.toLowerCase().includes(query) ||
      s.model.toLowerCase().includes(query) ||
      s.sessionId.toLowerCase().includes(query) ||
      s.environment.toLowerCase().includes(query)
    )
  })

  filtered.sort((a, b) => {
    const dir = sort.direction === 'asc' ? 1 : -1
    if (sort.column === 'agent') return a.agentLabel.localeCompare(b.agentLabel) * dir
    if (sort.column === 'avgRate') return (a.avgOutputTokPerSec - b.avgOutputTokPerSec) * dir
    if (sort.column === 'totalTokens') return (a.totalTokens - b.totalTokens) * dir
    return (a.updatedAtMs - b.updatedAtMs) * dir
  })

  const columns: TableColumn[] = [
    { key: 'agent', label: 'Agent / 模型', minWidth: 'sm', sortable: true },
    { key: 'avgRate', label: 'tok/s', align: 'end', sortable: true },
    { key: 'totalTokens', label: 'Tokens', align: 'end', sortable: true },
    { key: 'updatedAt', label: '活跃', align: 'end', hideBelow: 'sm', sortable: true }
  ]

  const rows: TableRow[] = filtered.map((s) => ({
    key: s.key,
    cells: {
      agent: `${s.running ? '⚡ ' : ''}${s.agentLabel}${s.environment === 'wsl' ? ' [WSL]' : ''} · ${s.model}`,
      avgRate: s.avgOutputTokPerSec > 0 ? s.avgOutputTokPerSec.toFixed(1) : '—',
      totalTokens: formatCompactTokens(s.totalTokens),
      updatedAt: { type: 'relative', at: s.updatedAtMs, format: 'short' }
    }
  }))

  return (
    <Stack gap="md">
      <Input
        label="筛选会话"
        labelHidden
        type="search"
        value={read(sessionFilterAtom)}
        placeholder="按 Agent、模型名、WSL 或 Session ID 搜索..."
        onChange={(v) => set(sessionFilterAtom, v)}
      />

      <Table
        label="近期本机 Agent 会话列表"
        columns={columns}
        rows={rows}
        sort={sort}
        maxHeight="lg"
        emptyText="未找到匹配的本地 Agent 会话"
        onSortChange={(nextSort) => set(sessionSortAtom, nextSort)}
      />

      <Text size="xs" muted>
        基于隐私合规设计，此列表仅展示数值型 Token 统计、模型名与活跃时间，绝不读取或展示任何用户 Prompt 与代码正文。
      </Text>
    </Stack>
  )
}

function renderComplianceTab(snap: PulseSnapshot) {
  const detectedCount = snap.sources.filter((s) => s.detected).length
  const toggleGroups: { key: string; title: string; enabled: boolean }[] = [
    { key: 'enableClaudeCode', title: 'Claude Code 本地日志', enabled: true },
    { key: 'enableCodex', title: 'OpenAI Codex 本地日志', enabled: true },
    { key: 'enableGeminiAntigravity', title: 'Gemini CLI & Antigravity 本地日志', enabled: true },
    { key: 'enableOpenCode', title: 'OpenCode 只读会话表 (含 TTFT)', enabled: true },
    { key: 'enablePi', title: 'Pi / Oh-My-Pi 本地日志', enabled: true },
    { key: 'enableVsCodeAgents', title: 'Cline / Roo / Kilo 本地任务计数', enabled: true },
    { key: 'enableWslScan', title: '跨系统扫描 WSL 发行版', enabled: true },
    { key: 'enableOrcaHistoryFallback', title: 'Orca 官方 Session History 去重补充', enabled: true }
  ].map((g) => {
    const matching = snap.sources.find((s) => s.settingKey === g.key)
    return {
      ...g,
      enabled: matching ? matching.enabled : true
    }
  })

  return (
    <Stack gap="md">
      <Callout tone="success" icon="check" title="严格遵循各软件条款与隐私合规边界">
        <Text size="xs">
          1. 零外部网络请求：不调用任何未公开 Web 接口，不重放 OAuth / Cookie，杜绝账号风控风险。{'\n'}
          2. 零凭证读取：路径守卫已硬拦截 {snap.complianceSummary.credentialFilesBlocked} 次敏感凭证/密钥文件扫描。{'\n'}
          3. 零对话留存：即时丢弃所有 prompt/content/thinking 文本，仅保留数值计数器与耗时。
        </Text>
      </Callout>

      <Card
        title="数据源独立授权开关"
        description="您可随时按软件单独开启或关闭本地只读统计（与 Orca Settings 实时同步）"
      >
        <Stack gap="sm">
          {toggleGroups.map((g) => (
            <Switch
              key={g.key}
              label={g.title}
              checked={g.enabled}
              onChange={(checked) => void handleToggleSource(g.key, checked)}
            />
          ))}
        </Stack>
      </Card>

      <Collapsible
        title={`本机已探测数据源审计清单 (${detectedCount}/${snap.sources.length})`}
        description="所有数据源均以只读元数据模式 (read-only-metadata) 访问"
        defaultOpen
      >
        <Stack gap="xs">
          {snap.sources.map((src) => (
            <Box key={src.id} padding="sm" border radius="sm" gap="xs">
              <Row justify="between" align="center" wrap>
                <Text weight="semibold" size="xs">
                  {src.label}
                </Text>
                <Badge tone={!src.enabled ? 'neutral' : src.detected ? 'success' : 'neutral'}>
                  {!src.enabled
                    ? '已关闭'
                    : src.detected
                      ? `${src.recordCount} 条记录`
                      : '未安装/无记录'}
                </Badge>
              </Row>
              <Text size="xs" muted truncate>
                {src.displayPath}
              </Text>
              <Text size="xs" muted>
                {src.policyNote}
              </Text>
            </Box>
          ))}
        </Stack>
      </Collapsible>
    </Stack>
  )
}

export default function TokenPulsePanel() {
  const snap = read(snapshotAtom)
  const loading = read(loadingAtom)
  const err = read(errorAtom)
  const feedback = read(feedbackAtom)
  const range = read(selectedRangeAtom)
  const tab = read(activeTabAtom)

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center">
          <Heading level={2}>Token Pulse</Heading>
          {snap ? (
            <Badge tone={snap.throughput.isLiveGenerating ? 'accent' : 'neutral'}>
              {snap.throughput.isLiveGenerating ? '脉冲活跃' : `${snap.agents.length} Agents`}
            </Badge>
          ) : null}
        </Row>
        <Row gap="xs" align="center">
          <IconButton
            icon="bar-chart-3"
            label="保存宽屏看板文件"
            tooltip="导出 .token-pulse.json 宽屏可视化看板"
            size="sm"
            variant="ghost"
            disabled={!snap}
            onPress={handleSaveDashboardFile}
          />
          <IconButton
            icon="refresh"
            label="立即重新扫描"
            tooltip="立即重新增量扫描全机 Agent 用量 (Mod+Shift+U)"
            size="sm"
            variant="ghost"
            disabled={loading}
            onPress={() => void loadSnapshot({ forceRescan: true })}
          />
        </Row>
      </Row>

      <Select
        label="统计时间窗口"
        labelHidden
        value={range}
        options={RANGE_OPTIONS}
        onChange={(v) => void handleRangeChange(v)}
      />

      {err ? (
        <Callout tone="danger" icon="error" title="遥测扫描异常">
          <Text size="xs">{err}</Text>
        </Callout>
      ) : null}

      {feedback ? (
        <Row justify="between" align="center">
          <Text size="xs" tone="accent">
            {feedback}
          </Text>
          <Button size="xs" variant="ghost" onPress={() => set(feedbackAtom, null)}>
            关闭
          </Button>
        </Row>
      ) : null}

      {loading && !snap ? (
        <Stack gap="sm">
          <Skeleton shape="block" lines={4} label="正在扫描本机 AI Agent 遥测元数据" />
          <Skeleton shape="block" lines={5} label="正在计算 tok/s 速率分布" />
        </Stack>
      ) : snap ? (
        <Tabs
          label="Token Pulse 视图切换"
          value={tab}
          onChange={(nextTab) => set(activeTabAtom, nextTab)}
        >
          <Tab value="overview" label="脉搏" icon="zap">
            {renderOverviewTab(snap)}
          </Tab>
          <Tab value="breakdown" label="排行" icon="bar-chart-3">
            {renderBreakdownTab(snap)}
          </Tab>
          <Tab value="sessions" label="会话" icon="activity">
            {renderSessionsTab(snap)}
          </Tab>
          <Tab value="compliance" label="合规" icon="check">
            {renderComplianceTab(snap)}
          </Tab>
        </Tabs>
      ) : null}

      <Separator />
      <Row justify="between" align="center">
        <Text size="xs" muted>
          只读本地元数据 · 零网络请求
        </Text>
        {snap ? (
          <Text size="xs" muted>
            扫描 {snap.scanDurationMs}ms · <RelativeTime at={snap.generatedAtMs} format="short" />
          </Text>
        ) : null}
      </Row>
    </Stack>
  )
}
