// Token Pulse v2.2 minimalist HTML/SVG sidebar panel.
// Includes Project breakdown, Context depth (avg & peak), Thinking & Subagent share, and 24h coding rhythm.

(function () {
  const AGENT_COLORS = {
    codex: '#2563eb',
    claude: '#d97706',
    antigravity: '#7c3aed',
    gemini: '#0891b2',
    'qwen-code': '#4f46e5',
    opencode: '#059669',
    pi: '#db2777',
    omp: '#be185d',
    cline: '#4f46e5',
    'roo-code': '#0d9488',
    dsh: '#0284c7',
    copilot: '#6366f1'
  }
  const FALLBACK_COLORS = ['#2563eb', '#059669', '#7c3aed', '#d97706', '#0891b2', '#db2777', '#4f46e5']

  const RANGE_LABELS = {
    today: '今日',
    '7d': '近 7 天',
    '30d': '近 30 天',
    all: '全部'
  }

  const SOURCE_TOGGLES = [
    { key: 'enableClaudeCode', label: 'Claude Code' },
    { key: 'enableCodex', label: 'OpenAI Codex' },
    { key: 'enableGeminiAntigravity', label: 'Antigravity / Gemini / Qwen' },
    { key: 'enableOpenCode', label: 'OpenCode' },
    { key: 'enablePi', label: 'Pi / Oh-My-Pi / DSH' },
    { key: 'enableVsCodeAgents', label: 'Cline / Roo / Kilo' },
    { key: 'enableWslScan', label: 'WSL 子系统' },
    { key: 'enableOrcaHistoryFallback', label: 'Orca 会话补充' }
  ]

  const state = {
    range: '7d',
    tab: 'agents', // 'agents' | 'projects' | 'models' | 'daily' | 'sessions'
    tokenBasis: 'total', // 'total' (总吞吐含缓存) | 'active' (实际新增消耗)
    modelSort: 'tokens',
    sessionQuery: '',
    drawerOpen: false,
    loading: true,
    snapshot: null,
    cacheByRange: {},
    selectedDayIdx: -1,
    selectedHourIdx: -1,
    requestSeq: 0,
    userTouchedBeforePrefs: false
  }

  function colorForAgent(agent, idx) {
    return AGENT_COLORS[agent] || FALLBACK_COLORS[idx % FALLBACK_COLORS.length]
  }

  function fmtTok(n) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0'
    if (n >= 1e11) return (n / 1e9).toFixed(1) + 'B'
    if (n >= 1e8) return (n / 1e9).toFixed(2) + 'B'
    if (n >= 1e7) return (n / 1e6).toFixed(1) + 'M'
    if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M'
    if (n >= 1e5) return Math.round(n / 1e3) + 'K'
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K'
    return String(Math.round(n))
  }

  function fmtRateNum(n) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0'
    if (n >= 1000) return (n / 1000).toFixed(1) + 'K'
    if (n >= 100) return String(Math.round(n))
    return n.toFixed(1)
  }

  function fmtPct(r) {
    if (typeof r !== 'number' || !Number.isFinite(r) || r <= 0) return '0%'
    const pct = Math.min(1, r) * 100
    return (pct >= 10 ? Math.round(pct) : pct.toFixed(1)) + '%'
  }

  function fmtDateShort(ms) {
    if (!ms) return ''
    const d = new Date(ms)
    const mo = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    return `${mo}-${day} ${hh}:${mm}`
  }

  function fmtYmd(ms) {
    if (!ms) return ''
    const d = new Date(ms)
    const y = d.getFullYear()
    const mo = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return `${y}-${mo}-${day}`
  }

  function snapshotSignature(snap) {
    if (!snap) return ''
    return [
      snap.range,
      snap.totals.activeTokens,
      snap.totals.totalTokens,
      snap.totals.cachedInputTokens,
      snap.totals.turnCount,
      snap.throughput.avgOutputTokPerSec,
      snap.throughput.peakOutputTokPerSec,
      (snap.projects || []).length,
      (snap.sources || []).map((s) => `${s.id}:${s.enabled}:${s.recordCount}`).join(',')
    ].join('|')
  }

  function isTotalBasis() {
    return state.tokenBasis === 'total'
  }

  function pickBasisTokens(obj) {
    if (!obj) return 0
    return isTotalBasis() ? obj.totalTokens || 0 : obj.activeTokens || 0
  }

  function setTokenBasis(nextBasis) {
    if (nextBasis !== 'active' && nextBasis !== 'total') return
    if (state.tokenBasis === nextBasis) return
    state.tokenBasis = nextBasis
    saveUiPrefs()
    render()
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag)
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined) continue
        if (k === 'className') node.className = String(v)
        else if (k === 'textContent') node.textContent = String(v)
        else if (k === 'onclick' && typeof v === 'function') node.addEventListener('click', v)
        else node.setAttribute(k, String(v))
      }
    }
    if (Array.isArray(children)) {
      for (const c of children) {
        if (typeof c === 'string') node.appendChild(document.createTextNode(c))
        else if (c) node.appendChild(c)
      }
    }
    return node
  }

  function svgEl(tag, attrs, children) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v !== null && v !== undefined) node.setAttribute(k, String(v))
      }
    }
    if (Array.isArray(children)) {
      for (const c of children) {
        if (typeof c === 'string') node.appendChild(document.createTextNode(c))
        else if (c) node.appendChild(c)
      }
    }
    return node
  }

  let toastTimer = null
  function showToast(msg) {
    const t = document.getElementById('toast')
    if (!t) return
    t.textContent = msg
    t.classList.remove('hidden')
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => t.classList.add('hidden'), 2200)
  }

  function saveUiPrefs() {
    if (typeof orca !== 'undefined' && orca.storage) {
      void orca.storage
        .set('pulse.uiPrefs', {
          range: state.range,
          tab: state.tab,
          tokenBasis: state.tokenBasis,
          modelSort: state.modelSort
        })
        .catch(() => {})
    }
  }

  function syncTopBarActiveClass() {
    document.querySelectorAll('#range-bar .seg-btn').forEach((b) => {
      const isAct = b.getAttribute('data-range') === state.range
      b.classList.toggle('active', isAct)
      b.setAttribute('aria-selected', String(isAct))
    })
  }

  function buildCsvFromSnapshot(snap) {
    const esc = (v) => {
      const s = String(v)
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
    }
    const rows = [
      [
        'Category',
        'Name',
        'Agent',
        'AvgOutputTokPerSec',
        'P95OutputTokPerSec',
        'ActiveTokens',
        'OutputTokens',
        'NewInputTokens',
        'CacheReadTokens',
        'CacheHitRate',
        'AvgContextTokens',
        'MaxContextTokens',
        'Turns',
        'Sessions'
      ].join(',')
    ]
    for (const a of snap.agents || []) {
      rows.push(
        [
          'Agent',
          a.label,
          a.agent,
          a.avgOutputTokPerSec,
          a.p95OutputTokPerSec,
          a.totals.activeTokens,
          a.totals.outputTokens,
          a.totals.inputTokens,
          a.totals.cachedInputTokens,
          a.totals.cacheHitRate,
          a.totals.avgContextTokens,
          a.totals.maxContextTokens,
          a.totals.turnCount,
          a.totals.sessionCount
        ]
          .map(esc)
          .join(',')
      )
    }
    for (const p of snap.projects || []) {
      rows.push(
        [
          'Project',
          p.project,
          p.agents.join('+'),
          p.avgOutputTokPerSec,
          0,
          p.totals.activeTokens,
          p.totals.outputTokens,
          p.totals.inputTokens,
          p.totals.cachedInputTokens,
          p.totals.cacheHitRate,
          p.totals.avgContextTokens,
          p.totals.maxContextTokens,
          p.totals.turnCount,
          p.totals.sessionCount
        ]
          .map(esc)
          .join(',')
      )
    }
    for (const m of snap.models || []) {
      rows.push(
        [
          'Model',
          m.model,
          m.agents.join('+'),
          m.avgOutputTokPerSec,
          m.p95OutputTokPerSec,
          m.totals.activeTokens,
          m.totals.outputTokens,
          m.totals.inputTokens,
          m.totals.cachedInputTokens,
          m.totals.cacheHitRate,
          m.totals.avgContextTokens,
          m.totals.maxContextTokens,
          m.totals.turnCount,
          m.totals.sessionCount
        ]
          .map(esc)
          .join(',')
      )
    }
    return rows.join('\n') + '\n'
  }

  function buildSmoothPath(coords) {
    if (coords.length === 0) return ''
    if (coords.length === 1) return `M ${coords[0][0].toFixed(1)} ${coords[0][1].toFixed(1)}`
    let d = `M ${coords[0][0].toFixed(1)} ${coords[0][1].toFixed(1)}`
    for (let i = 0; i < coords.length - 1; i++) {
      const p0 = coords[i]
      const p1 = coords[i + 1]
      const midX = ((p0[0] + p1[0]) / 2).toFixed(1)
      d += ` C ${midX} ${p0[1].toFixed(1)}, ${midX} ${p1[1].toFixed(1)}, ${p1[0].toFixed(1)} ${p1[1].toFixed(1)}`
    }
    return d
  }

  function renderThroughputCard(snap) {
    const tp = snap.throughput
    const series = snap.rangeSeries || []
    const periodLabel = RANGE_LABELS[snap.range] || snap.range

    const card = el('section', { className: 'card' }, [])

    card.appendChild(
      el('div', { className: 'card-top' }, [
        el('div', { className: 'label-row' }, [
          el('span', { textContent: `输出生成速率 · ${periodLabel}` })
        ]),
        tp.peakOutputTokPerSec > 0
          ? el('button', {
              type: 'button',
              className: 'ghost-pill',
              title: '点击重置峰值记录',
              textContent: `峰值 ${fmtRateNum(tp.peakOutputTokPerSec)}`,
              onclick: () => void resetPeak()
            })
          : null
      ])
    )

    card.appendChild(
      el('div', { className: 'hero-row' }, [
        el('div', { className: 'hero-main' }, [
          el('span', { className: 'hero-num', textContent: fmtRateNum(tp.avgOutputTokPerSec) }),
          el('span', { className: 'hero-unit', textContent: 'tok/s' }),
          el('span', { className: 'tag', textContent: '加权均值' })
        ]),
        el('span', {
          className: 'meta-note mono',
          textContent: `${fmtTok(tp.timedTurnCount)} 轮测速`
        })
      ])
    )

    if (series.length >= 2) {
      const W = 340
      const H = 78
      const padX = 6
      const padTop = 10
      const padBot = 8
      const plotW = W - padX * 2
      const plotH = H - padTop - padBot

      const sortedVals = series.map((p) => p.outputTokPerSec).sort((a, b) => a - b)
      const p92 =
        sortedVals[Math.min(sortedVals.length - 1, Math.floor(sortedVals.length * 0.92))] || 10
      const absMax = sortedVals[sortedVals.length - 1] || 10
      const maxY = Math.max(10, absMax > p92 * 2.2 ? p92 * 1.35 : absMax * 1.12)

      const xAt = (i) => padX + (i / (series.length - 1)) * plotW
      const yAt = (v) => padTop + plotH - (Math.min(maxY, Math.max(0, v)) / maxY) * plotH

      const coords = series.map((p, i) => [xAt(i), yAt(p.outputTokPerSec)])
      const lineD = buildSmoothPath(coords)
      const lastPt = coords[coords.length - 1]
      const firstPt = coords[0]
      const areaD = `${lineD} L ${lastPt[0].toFixed(1)} ${(H - 2).toFixed(1)} L ${firstPt[0].toFixed(1)} ${(H - 2).toFixed(1)} Z`

      const avgY = tp.avgOutputTokPerSec > 0 ? yAt(tp.avgOutputTokPerSec) : null
      const hoverLine = svgEl('line', {
        x1: '0',
        y1: '4',
        x2: '0',
        y2: String(H - 4),
        stroke: 'var(--tp-muted-fg)',
        'stroke-width': '1',
        'stroke-dasharray': '2 2',
        opacity: '0'
      })
      const hoverDot = svgEl('circle', {
        cx: lastPt[0].toFixed(1),
        cy: lastPt[1].toFixed(1),
        r: '3',
        fill: 'var(--tp-accent-line)'
      })

      const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none' }, [
        svgEl('defs', {}, [
          svgEl('linearGradient', { id: 'tpArea', x1: '0', y1: '0', x2: '0', y2: '1' }, [
            svgEl('stop', {
              offset: '0%',
              'stop-color': 'var(--tp-accent-line)',
              'stop-opacity': '0.22'
            }),
            svgEl('stop', {
              offset: '100%',
              'stop-color': 'var(--tp-accent-line)',
              'stop-opacity': '0.01'
            })
          ])
        ]),
        avgY !== null
          ? svgEl('line', {
              x1: String(padX),
              y1: avgY.toFixed(1),
              x2: String(W - padX),
              y2: avgY.toFixed(1),
              stroke: 'var(--tp-green)',
              'stroke-width': '1',
              'stroke-dasharray': '3 3',
              'stroke-opacity': '0.55'
            })
          : null,
        svgEl('path', { d: areaD, fill: 'url(#tpArea)' }),
        svgEl('path', {
          d: lineD,
          fill: 'none',
          stroke: 'var(--tp-accent-line)',
          'stroke-width': '1.8',
          'stroke-linecap': 'round'
        }),
        hoverLine,
        hoverDot
      ])

      const defaultScrubLeft = `${periodLabel}速率走势`
      const defaultScrubRight =
        tp.avgDecodeTokPerSec !== null ? `流式解码 ${fmtRateNum(tp.avgDecodeTokPerSec)} tok/s` : ''
      const scrubLeftEl = el('span', { textContent: defaultScrubLeft })
      const scrubRightEl = el('span', { className: 'mono', textContent: defaultScrubRight })
      const scrubBar = el('div', { className: 'scrub-bar' }, [scrubLeftEl, scrubRightEl])

      const chartBox = el('div', { className: 'chart-box' }, [svg])
      chartBox.addEventListener('mousemove', (ev) => {
        const rect = chartBox.getBoundingClientRect()
        if (rect.width <= 0) return
        const ratio = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width))
        const idx = Math.min(series.length - 1, Math.max(0, Math.round(ratio * (series.length - 1))))
        const pt = coords[idx]
        const item = series[idx]
        hoverLine.setAttribute('x1', pt[0].toFixed(1))
        hoverLine.setAttribute('x2', pt[0].toFixed(1))
        hoverLine.setAttribute('opacity', '0.65')
        hoverDot.setAttribute('cx', pt[0].toFixed(1))
        hoverDot.setAttribute('cy', pt[1].toFixed(1))
        scrubLeftEl.textContent = item.label
        scrubRightEl.textContent = `${item.outputTokPerSec.toFixed(1)} tok/s · ${fmtTok(item.outputTokens)}`
      })
      chartBox.addEventListener('mouseleave', () => {
        hoverLine.setAttribute('opacity', '0')
        hoverDot.setAttribute('cx', lastPt[0].toFixed(1))
        hoverDot.setAttribute('cy', lastPt[1].toFixed(1))
        scrubLeftEl.textContent = defaultScrubLeft
        scrubRightEl.textContent = defaultScrubRight
      })

      card.appendChild(chartBox)
      card.appendChild(scrubBar)
    }

    const fourthLabel = tp.medianTtftMs !== null ? '首字 TTFT' : '总吞吐'
    const fourthVal =
      tp.medianTtftMs !== null
        ? tp.medianTtftMs >= 1000
          ? (tp.medianTtftMs / 1000).toFixed(1) + 's'
          : tp.medianTtftMs + 'ms'
        : fmtRateNum(tp.avgTotalTokPerSec) + '/s'

    card.appendChild(
      el('div', { className: 'stat-strip' }, [
        el('div', { className: 'stat-cell' }, [
          el('span', { className: 'stat-k', textContent: '中位 P50' }),
          el('span', { className: 'stat-v', textContent: fmtRateNum(tp.p50OutputTokPerSec) })
        ]),
        el('div', { className: 'stat-cell' }, [
          el('span', { className: 'stat-k', textContent: 'P95' }),
          el('span', { className: 'stat-v', textContent: fmtRateNum(tp.p95OutputTokPerSec) })
        ]),
        el('div', { className: 'stat-cell' }, [
          el('span', { className: 'stat-k', textContent: '总吞吐' }),
          el('span', { className: 'stat-v', textContent: fmtRateNum(tp.avgTotalTokPerSec) + '/s' })
        ]),
        el('div', { className: 'stat-cell' }, [
          el('span', { className: 'stat-k', textContent: fourthLabel }),
          el('span', { className: 'stat-v', textContent: fourthVal })
        ])
      ])
    )

    return card
  }

  function renderConsumptionCard(snap) {
    const tot = snap.totals
    const periodLabel = RANGE_LABELS[snap.range] || snap.range
    const todayAct = snap.todayTotals.activeTokens
    const todayGross = snap.todayTotals.totalTokens
    const showGross = isTotalBasis()

    const denom = Math.max(1, showGross ? tot.totalTokens : tot.activeTokens)
    const outPct = Math.max(tot.outputTokens > 0 ? 3.5 : 0, (tot.outputTokens / denom) * 100)
    const writePct = Math.max(
      tot.cacheWriteTokens > 0 ? 2.5 : 0,
      (tot.cacheWriteTokens / denom) * 100
    )
    const cachePct = showGross
      ? Math.max(tot.cachedInputTokens > 0 ? 4 : 0, (tot.cachedInputTokens / denom) * 100)
      : 0
    const inPct = Math.max(
      tot.inputTokens > 0 ? 2.5 : 0,
      Math.max(0, 100 - outPct - writePct - cachePct)
    )

    const thinkingText =
      tot.reasoningTokens > 0 && tot.reasoningShare > 0
        ? `${fmtTok(tot.reasoningTokens)} (${fmtPct(tot.reasoningShare)})`
        : fmtTok(tot.reasoningTokens)

    const contextText =
      tot.maxContextTokens > 0
        ? `${fmtTok(tot.avgContextTokens)} / ${fmtTok(tot.maxContextTokens)}`
        : '—'

    const subTokens = showGross
      ? tot.subagentTotalTokens || tot.subagentActiveTokens || 0
      : tot.subagentActiveTokens || 0
    const subDenom = showGross ? tot.totalTokens : tot.activeTokens
    const hasSubagent = subTokens > 0 && subDenom > 0
    const sixthKey = hasSubagent ? '子 Agent' : '单轮均输出'
    const sixthVal = hasSubagent
      ? `${fmtTok(subTokens)} (${fmtPct(subTokens / subDenom)})`
      : tot.turnCount > 0
        ? fmtTok(Math.round(tot.outputTokens / tot.turnCount))
        : '0'

    const consumptionHeading =
      snap.range === 'all' && snap.earliestTimestampMs
        ? `Token 用量 · 全部 (${fmtYmd(snap.earliestTimestampMs)} 起)`
        : `Token 用量 · ${periodLabel}`

    const basisToggle = el('div', { className: 'seg', role: 'tablist', 'aria-label': '统计口径' }, [
      el('button', {
        type: 'button',
        className: 'seg-btn' + (showGross ? ' active' : ''),
        title: '按含缓存复用的总吞吐 Token 排序展示',
        textContent: '含缓存',
        onclick: () => setTokenBasis('total')
      }),
      el('button', {
        type: 'button',
        className: 'seg-btn' + (!showGross ? ' active' : ''),
        title: '按去重后的实际新增消耗（新输入+缓存写入+输出）排序展示',
        textContent: '实际',
        onclick: () => setTokenBasis('active')
      })
    ])

    const grossBox = el(
      'button',
      {
        type: 'button',
        className: 'dual-box' + (showGross ? ' active' : ''),
        title: '总吞吐 = 实际新增消耗 + 上下文缓存复用（多轮命中缓存按 API 约 1~2 折计费）',
        onclick: () => setTokenBasis('total')
      },
      [
        el('div', { className: 'dual-box-top' }, [
          el('span', { textContent: '总吞吐(含缓存)' }),
          tot.cacheHitRate > 0
            ? el('span', {
                className: 'tag tag-green',
                textContent: `命中 ${fmtPct(tot.cacheHitRate)}`
              })
            : null
        ]),
        el('div', { className: 'dual-num', textContent: fmtTok(tot.totalTokens) }),
        el('div', {
          className: 'dual-sub',
          style: 'color:var(--tp-green)',
          textContent:
            snap.range !== 'today' && todayGross > 0
              ? `缓存 ${fmtTok(tot.cachedInputTokens)} · 今 ${fmtTok(todayGross)}`
              : `缓存复用 ${fmtTok(tot.cachedInputTokens)}`
        })
      ]
    )

    const activeBox = el(
      'button',
      {
        type: 'button',
        className: 'dual-box' + (!showGross ? ' active' : ''),
        title: '实际新增消耗 = 新增输入 + 缓存写入 + 生成输出（不含重复命中的历史上下文缓存）',
        onclick: () => setTokenBasis('active')
      },
      [
        el('div', { className: 'dual-box-top' }, [
          el('span', { textContent: '实际新增消耗' }),
          snap.range !== 'today'
            ? el('span', { className: 'mono', textContent: `今 ${fmtTok(todayAct)}` })
            : null
        ]),
        el('div', { className: 'dual-num', textContent: fmtTok(tot.activeTokens) }),
        el('div', {
          className: 'dual-sub',
          textContent: `${tot.sessionCount} 会话 · ${fmtTok(tot.turnCount)} 轮`
        })
      ]
    )

    return el('section', { className: 'card' }, [
      el('div', { className: 'card-top' }, [
        el('div', { className: 'label-row' }, [el('span', { textContent: consumptionHeading })]),
        basisToggle
      ]),
      el('div', { className: 'dual-hero' }, [grossBox, activeBox]),
      tot.totalTokens > 0
        ? el('div', { className: 'comp-track' }, [
            outPct > 0
              ? el('div', {
                  className: 'comp-seg',
                  title: `生成输出 ${fmtTok(tot.outputTokens)}`,
                  style: `width:${outPct.toFixed(1)}%;background:var(--tp-accent-line)`
                })
              : null,
            inPct > 0
              ? el('div', {
                  className: 'comp-seg',
                  title: `新增输入 ${fmtTok(tot.inputTokens)}`,
                  style: `width:${inPct.toFixed(1)}%;background:color-mix(in srgb, var(--tp-accent-line) 42%, var(--tp-muted-fg))`
                })
              : null,
            writePct > 0
              ? el('div', {
                  className: 'comp-seg',
                  title: `缓存写入 ${fmtTok(tot.cacheWriteTokens)}`,
                  style: `width:${writePct.toFixed(1)}%;background:#f59e0b`
                })
              : null,
            cachePct > 0
              ? el('div', {
                  className: 'comp-seg',
                  title: `缓存复用 ${fmtTok(tot.cachedInputTokens)}`,
                  style: `width:${cachePct.toFixed(1)}%;background:var(--tp-green)`
                })
              : null
          ])
        : null,
      el('div', { className: 'kv-grid' }, [
        el('div', { className: 'kv-item' }, [
          el('span', { className: 'kv-k', textContent: '生成输出' }),
          el('span', {
            className: 'kv-v',
            style: 'color:var(--tp-accent-line)',
            textContent: fmtTok(tot.outputTokens)
          })
        ]),
        el('div', { className: 'kv-item' }, [
          el('span', { className: 'kv-k', textContent: '新增输入' }),
          el('span', {
            className: 'kv-v',
            textContent: fmtTok(tot.inputTokens + tot.cacheWriteTokens)
          })
        ]),
        el('div', { className: 'kv-item' }, [
          el('span', { className: 'kv-k', textContent: '缓存复用' }),
          el('span', {
            className: 'kv-v',
            style: 'color:var(--tp-green)',
            textContent: fmtTok(tot.cachedInputTokens)
          })
        ]),
        el('div', { className: 'kv-item', title: '内部思考/推理 Token 占总输出比例' }, [
          el('span', { className: 'kv-k', textContent: '思考推理' }),
          el('span', { className: 'kv-v', textContent: thinkingText })
        ]),
        el('div', { className: 'kv-item', title: '单轮平均上下文体积 / 单轮最大上下文峰值' }, [
          el('span', { className: 'kv-k', textContent: '上下文均/峰' }),
          el('span', { className: 'kv-v', textContent: contextText })
        ]),
        el('div', { className: 'kv-item' }, [
          el('span', { className: 'kv-k', textContent: sixthKey }),
          el('span', { className: 'kv-v', textContent: sixthVal })
        ])
      ])
    ])
  }

  function renderAgentsList(snap) {
    if (!snap.agents || snap.agents.length === 0) {
      return el('div', { className: 'empty-box', textContent: '当前周期内暂无 Agent 记录' })
    }
    const showGross = isTotalBasis()
    const sorted = [...snap.agents].sort(
      (a, b) => pickBasisTokens(b.totals) - pickBasisTokens(a.totals)
    )
    const totalPool = Math.max(1, pickBasisTokens(snap.totals))

    return el(
      'div',
      { className: 'list' },
      sorted.map((a, idx) => {
        const color = colorForAgent(a.agent, idx)
        const primaryVal = pickBasisTokens(a.totals)
        const pct = Math.min(100, Math.max(2, (primaryVal / totalPool) * 100))
        const subDesc = showGross
          ? `实际 ${fmtTok(a.totals.activeTokens)} · 缓存复用 ${fmtTok(a.totals.cachedInputTokens)}`
          : `含缓存 ${fmtTok(a.totals.totalTokens)} · 输出 ${fmtTok(a.totals.outputTokens)}`

        return el('div', { className: 'item-card' }, [
          el('div', { className: 'item-head' }, [
            el('div', { className: 'item-title' }, [
              el('span', { className: 'swatch', style: `background:${color}` }),
              el('span', { className: 'item-title-text', textContent: a.label })
            ]),
            el('div', { className: 'item-nums' }, [
              a.avgOutputTokPerSec > 0
                ? el('span', {
                    className: 'item-rate',
                    textContent: `${fmtRateNum(a.avgOutputTokPerSec)} tok/s`
                  })
                : null,
              el('span', { className: 'item-primary', textContent: fmtTok(primaryVal) })
            ])
          ]),
          el('div', { className: 'slim-track' }, [
            el('div', {
              className: 'slim-fill',
              style: `width:${pct.toFixed(1)}%;background:${color}`
            })
          ]),
          el('div', { className: 'item-sub' }, [
            el('span', { textContent: subDesc }),
            el('span', { className: 'mono', textContent: `${a.totals.sessionCount} 会话` })
          ])
        ])
      })
    )
  }

  function renderProjectsList(snap) {
    const projects = snap.projects || []
    if (projects.length === 0) {
      return el('div', { className: 'empty-box', textContent: '当前周期内暂未识别到关联工作区项目' })
    }
    const showGross = isTotalBasis()
    const sorted = [...projects].sort(
      (a, b) => pickBasisTokens(b.totals) - pickBasisTokens(a.totals)
    )
    let maxVal = 1
    for (const p of sorted) {
      const v = pickBasisTokens(p.totals)
      if (v > maxVal) maxVal = v
    }

    return el(
      'div',
      { className: 'list' },
      sorted.slice(0, 30).map((p, idx) => {
        const color = FALLBACK_COLORS[idx % FALLBACK_COLORS.length]
        const primaryVal = pickBasisTokens(p.totals)
        const pct = Math.min(100, Math.max(2, (primaryVal / maxVal) * 100))
        const altNote = showGross
          ? ` · 实际 ${fmtTok(p.totals.activeTokens)}`
          : ` · 含缓存 ${fmtTok(p.totals.totalTokens)}`
        return el('div', { className: 'item-card' }, [
          el('div', { className: 'item-head' }, [
            el('div', { className: 'item-title', title: p.project }, [
              el('span', { className: 'swatch', style: `background:${color}` }),
              el('span', { className: 'item-title-text mono', textContent: p.project })
            ]),
            el('div', { className: 'item-nums' }, [
              p.avgOutputTokPerSec > 0
                ? el('span', {
                    className: 'item-rate',
                    textContent: `${fmtRateNum(p.avgOutputTokPerSec)} tok/s`
                  })
                : null,
              el('span', { className: 'item-primary', textContent: fmtTok(primaryVal) })
            ])
          ]),
          el('div', { className: 'slim-track' }, [
            el('div', {
              className: 'slim-fill',
              style: `width:${pct.toFixed(1)}%;background:${color}`
            })
          ]),
          el('div', { className: 'item-sub' }, [
            el('span', {
              style: 'overflow:hidden;text-overflow:ellipsis',
              textContent: `${p.agents.join(' · ')}${altNote}`
            }),
            el('span', { className: 'mono', textContent: `${p.totals.sessionCount} 会话` })
          ])
        ])
      })
    )
  }

  function renderModelsList(snap) {
    if (!snap.models || snap.models.length === 0) {
      return el('div', { className: 'empty-box', textContent: '当前周期内暂无模型记录' })
    }
    const showGross = isTotalBasis()
    const list = [...snap.models]
    if (state.modelSort === 'speed') {
      list.sort((a, b) => b.avgOutputTokPerSec - a.avgOutputTokPerSec)
    } else {
      list.sort((a, b) => pickBasisTokens(b.totals) - pickBasisTokens(a.totals))
    }

    let maxMetric = 1
    for (const m of list) {
      const val = state.modelSort === 'speed' ? m.avgOutputTokPerSec : pickBasisTokens(m.totals)
      if (val > maxMetric) maxMetric = val
    }

    const sortToggle = el('div', { className: 'toolbar-inline' }, [
      el('span', { className: 'meta-note', textContent: `共 ${list.length} 个模型` }),
      el('div', { className: 'seg' }, [
        el('button', {
          type: 'button',
          className: 'seg-btn' + (state.modelSort === 'tokens' ? ' active' : ''),
          textContent: showGross ? '按总吞吐' : '按实际消耗',
          onclick: () => {
            state.modelSort = 'tokens'
            saveUiPrefs()
            render()
          }
        }),
        el('button', {
          type: 'button',
          className: 'seg-btn' + (state.modelSort === 'speed' ? ' active' : ''),
          textContent: '按速率',
          onclick: () => {
            state.modelSort = 'speed'
            saveUiPrefs()
            render()
          }
        })
      ])
    ])

    const cards = list.slice(0, 25).map((m, idx) => {
      const primaryTok = pickBasisTokens(m.totals)
      const val = state.modelSort === 'speed' ? m.avgOutputTokPerSec : primaryTok
      const pct = Math.min(100, Math.max(2, (val / maxMetric) * 100))
      const barColor =
        state.modelSort === 'speed'
          ? 'var(--tp-green)'
          : FALLBACK_COLORS[idx % FALLBACK_COLORS.length]
      const altLabel = showGross
        ? `实际 ${fmtTok(m.totals.activeTokens)}`
        : `含缓存 ${fmtTok(m.totals.totalTokens)}`

      return el('div', { className: 'item-card' }, [
        el('div', { className: 'item-head' }, [
          el('div', { className: 'item-title', title: m.model }, [
            el('span', { className: 'item-title-text mono', textContent: m.model })
          ]),
          el('div', { className: 'item-nums' }, [
            m.avgOutputTokPerSec > 0
              ? el('span', {
                  className: 'item-rate',
                  textContent: `${fmtRateNum(m.avgOutputTokPerSec)} tok/s`
                })
              : null,
            el('span', { className: 'item-primary', textContent: fmtTok(primaryTok) })
          ])
        ]),
        el('div', { className: 'slim-track' }, [
          el('div', {
            className: 'slim-fill',
            style: `width:${pct.toFixed(1)}%;background:${barColor}`
          })
        ]),
        el('div', { className: 'item-sub' }, [
          el('span', { textContent: m.agents.join(' · ') }),
          el('span', {
            className: 'mono',
            textContent:
              m.p95OutputTokPerSec > 0
                ? `P95 ${fmtRateNum(m.p95OutputTokPerSec)} · ${altLabel}`
                : altLabel
          })
        ])
      ])
    })

    return el('div', { className: 'list' }, [sortToggle, ...cards])
  }

  function renderHourlyCard(snap) {
    const hourly = snap.hourly || []
    const showGross = isTotalBasis()
    const valOf = (h) =>
      showGross ? (typeof h.totalTokens === 'number' ? h.totalTokens : h.activeTokens) : h.activeTokens

    let maxHr = 0
    let peakHour = 0
    for (const h of hourly) {
      const v = valOf(h)
      if (v > maxHr) {
        maxHr = v
        peakHour = h.hour
      }
    }
    if (maxHr <= 0) return null

    const W = 340
    const H = 62
    const padX = 6
    const padY = 6
    const slotW = (W - padX * 2) / 24
    const barW = Math.max(3, slotW * 0.7)

    const defaultIdx =
      state.selectedHourIdx >= 0 && state.selectedHourIdx < 24 ? state.selectedHourIdx : peakHour
    const selH = hourly[defaultIdx] || hourly[peakHour]
    const basisWord = showGross ? '总吞吐' : '实际'

    const fmtHourSpan = (hr) =>
      `${String(hr).padStart(2, '0')}:00–${String((hr + 1) % 24).padStart(2, '0')}:00`

    const hrLeft = el('span', {
      className: 'mono',
      textContent: `${fmtHourSpan(selH.hour)} · ${basisWord} ${fmtTok(valOf(selH))}`
    })
    const hrRight = el('span', {
      className: 'mono',
      textContent: `输出 ${fmtTok(selH.outputTokens)} · ${fmtTok(selH.turnCount)} 轮`
    })

    const rects = hourly.map((b, i) => {
      const v = valOf(b)
      const h = v > 0 ? Math.max(3, (v / maxHr) * (H - padY * 2)) : 1.5
      const x = padX + i * slotW + (slotW - barW) / 2
      const y = H - padY - h
      const rect = svgEl('rect', {
        x: x.toFixed(1),
        y: y.toFixed(1),
        width: barW.toFixed(1),
        height: h.toFixed(1),
        rx: '1.5',
        fill: 'var(--tp-green)',
        'fill-opacity': i === defaultIdx ? '0.95' : v > 0 ? '0.45' : '0.12',
        style: 'cursor:pointer'
      })
      rect.addEventListener('mouseenter', () => {
        state.selectedHourIdx = i
        hrLeft.textContent = `${fmtHourSpan(b.hour)} · ${basisWord} ${fmtTok(valOf(b))}`
        hrRight.textContent = `输出 ${fmtTok(b.outputTokens)} · ${fmtTok(b.turnCount)} 轮`
        rects.forEach((r, idx) =>
          r.setAttribute(
            'fill-opacity',
            idx === i ? '0.95' : valOf(hourly[idx]) > 0 ? '0.45' : '0.12'
          )
        )
      })
      return rect
    })

    return el('div', { className: 'card' }, [
      el('div', { className: 'card-top' }, [
        el('span', { className: 'label-row', textContent: '24 小时活跃时段分布' }),
        el('span', {
          className: 'meta-note mono',
          textContent: `高峰 ${String(peakHour).padStart(2, '0')}:00`
        })
      ]),
      el('div', { className: 'chart-box', style: 'height:62px' }, [
        svgEl('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none' }, rects)
      ]),
      el('div', { className: 'scrub-bar' }, [hrLeft, hrRight])
    ])
  }

  function renderDailyView(snap) {
    const days = snap.daily || []
    if (days.length === 0) {
      return el('div', { className: 'empty-box', textContent: '当前周期内暂无趋势数据' })
    }
    const showGross = isTotalBasis()
    const valOf = (d) => (showGross ? d.totalTokens : d.activeTokens)
    const basisWord = showGross ? '总吞吐' : '实际'

    const recentDays = days.slice(-21)
    let maxVal = 1
    let sumVal = 0
    for (const d of days) {
      sumVal += valOf(d)
    }
    for (const d of recentDays) {
      if (valOf(d) > maxVal) maxVal = valOf(d)
    }
    const dailyAvg = Math.round(sumVal / days.length)

    const W = 340
    const H = 76
    const padX = 6
    const padY = 8
    const plotW = W - padX * 2
    const plotH = H - padY * 2
    const slotW = plotW / recentDays.length
    const barW = Math.max(4, Math.min(18, slotW * 0.66))

    const activeIdx =
      state.selectedDayIdx >= 0 && state.selectedDayIdx < recentDays.length
        ? state.selectedDayIdx
        : recentDays.length - 1
    const selDay = recentDays[activeIdx]

    const readoutLeft = el('span', {
      className: 'mono',
      textContent: selDay ? `${selDay.date} · ${basisWord} ${fmtTok(valOf(selDay))}` : ''
    })
    const readoutRight = el('span', {
      className: 'mono',
      textContent: selDay
        ? showGross
          ? `实际 ${fmtTok(selDay.activeTokens)} · ${fmtRateNum(selDay.avgOutputTokPerSec)} tok/s`
          : `缓存 ${fmtTok(selDay.cachedInputTokens)} · ${fmtRateNum(selDay.avgOutputTokPerSec)} tok/s`
        : ''
    })

    const rects = recentDays.map((d, i) => {
      const h = Math.max(3, (valOf(d) / maxVal) * plotH)
      const x = padX + i * slotW + (slotW - barW) / 2
      const y = padY + plotH - h
      const rect = svgEl('rect', {
        x: x.toFixed(1),
        y: y.toFixed(1),
        width: barW.toFixed(1),
        height: h.toFixed(1),
        rx: '2',
        fill: 'var(--tp-accent-line)',
        'fill-opacity': i === activeIdx ? '0.95' : '0.42',
        style: 'cursor:pointer'
      })
      rect.addEventListener('mouseenter', () => {
        state.selectedDayIdx = i
        readoutLeft.textContent = `${d.date} · ${basisWord} ${fmtTok(valOf(d))}`
        readoutRight.textContent = showGross
          ? `实际 ${fmtTok(d.activeTokens)} · ${fmtRateNum(d.avgOutputTokPerSec)} tok/s`
          : `缓存 ${fmtTok(d.cachedInputTokens)} · ${fmtRateNum(d.avgOutputTokPerSec)} tok/s`
        rects.forEach((r, idx) => r.setAttribute('fill-opacity', idx === i ? '0.95' : '0.42'))
      })
      return rect
    })

    const chartCard = el('div', { className: 'card' }, [
      el('div', { className: 'card-top' }, [
        el('span', {
          className: 'label-row',
          textContent: showGross ? '按日总吞吐趋势 (含缓存)' : '按日实际新增消耗趋势'
        }),
        el('span', { className: 'meta-note mono', textContent: `日均 ${fmtTok(dailyAvg)}` })
      ]),
      el('div', { className: 'chart-box', style: 'height:76px' }, [
        svgEl('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none' }, rects)
      ]),
      el('div', { className: 'scrub-bar' }, [readoutLeft, readoutRight])
    ])

    const hourlyCard = renderHourlyCard(snap)

    const rows = [...days]
      .reverse()
      .slice(0, 20)
      .map((d) =>
        el('div', { className: 'item-card' }, [
          el('div', { className: 'item-head' }, [
            el('span', { className: 'mono', style: 'font-weight:600', textContent: d.date }),
            el('div', { className: 'item-nums' }, [
              d.avgOutputTokPerSec > 0
                ? el('span', {
                    className: 'item-rate',
                    textContent: `${fmtRateNum(d.avgOutputTokPerSec)} tok/s`
                  })
                : null,
              el('span', { className: 'item-primary', textContent: fmtTok(valOf(d)) })
            ])
          ]),
          el('div', { className: 'item-sub' }, [
            el('span', {
              textContent: showGross
                ? `实际 ${fmtTok(d.activeTokens)} · 缓存复用 ${fmtTok(d.cachedInputTokens)}`
                : `含缓存 ${fmtTok(d.totalTokens)} · 输出 ${fmtTok(d.outputTokens)}`
            }),
            el('span', { className: 'mono', textContent: `${d.turnCount} 轮` })
          ])
        ])
      )

    return el('div', { className: 'list' }, [chartCard, hourlyCard, ...rows])
  }

  function renderSessionsView(snap) {
    const searchInput = el('input', {
      type: 'search',
      className: 'search-input',
      placeholder: '搜索 Agent、项目、模型或 WSL...',
      value: state.sessionQuery
    })
    searchInput.addEventListener('input', (e) => {
      state.sessionQuery = e.target.value || ''
      const listContainer = document.getElementById('sessions-list-body')
      if (listContainer) {
        listContainer.textContent = ''
        listContainer.appendChild(buildSessionCards(snap))
      }
    })

    const body = el('div', { id: 'sessions-list-body' }, [buildSessionCards(snap)])
    return el('div', { className: 'list' }, [searchInput, body])
  }

  function buildSessionCards(snap) {
    const q = state.sessionQuery.trim().toLowerCase()
    const list = (snap.recentSessions || []).filter((s) => {
      if (!q) return true
      return (
        s.agentLabel.toLowerCase().includes(q) ||
        (s.project && s.project.toLowerCase().includes(q)) ||
        s.model.toLowerCase().includes(q) ||
        s.environment.toLowerCase().includes(q) ||
        s.sessionId.toLowerCase().includes(q)
      )
    })

    if (list.length === 0) {
      return el('div', { className: 'empty-box', textContent: '无匹配会话记录' })
    }

    const showGross = isTotalBasis()
    return el(
      'div',
      { className: 'list' },
      list.slice(0, 40).map((s, idx) => {
        const titleParts = [s.agentLabel]
        if (s.project) titleParts.push(s.project)
        if (s.environment === 'wsl') titleParts.push('WSL')
        const ctxNote = s.maxContextTokens > 0 ? ` · ctx ${fmtTok(s.maxContextTokens)}` : ''
        const primaryVal = showGross ? s.totalTokens : s.activeTokens
        const altNote = showGross ? ` · 实 ${fmtTok(s.activeTokens)}` : s.cachedInputTokens > 0 ? ` · 缓 ${fmtTok(s.cachedInputTokens)}` : ''

        return el('div', { className: 'item-card' }, [
          el('div', { className: 'item-head' }, [
            el('div', { className: 'item-title', title: titleParts.join(' · ') }, [
              el('span', {
                className: 'swatch',
                style: `background:${colorForAgent(s.agent, idx)}`
              }),
              el('span', {
                className: 'item-title-text',
                textContent: titleParts.join(' · ')
              })
            ]),
            el('div', { className: 'item-nums' }, [
              s.avgOutputTokPerSec > 0
                ? el('span', {
                    className: 'item-rate',
                    textContent: `${fmtRateNum(s.avgOutputTokPerSec)} tok/s`
                  })
                : null,
              el('span', { className: 'item-primary', textContent: fmtTok(primaryVal) })
            ])
          ]),
          el('div', { className: 'item-sub' }, [
            el('span', {
              className: 'mono',
              style: 'overflow:hidden;text-overflow:ellipsis',
              textContent: `${s.model}${altNote}${ctxNote}`
            }),
            el('span', {
              className: 'mono',
              textContent: `${s.turnCount} 轮 · ${fmtDateShort(s.updatedAtMs)}`
            })
          ])
        ])
      })
    )
  }

  function renderSourcesDrawer() {
    const drawer = document.getElementById('sources-drawer')
    const btn = document.getElementById('btn-sources')
    if (!drawer) return
    drawer.classList.toggle('hidden', !state.drawerOpen)
    if (btn) btn.classList.toggle('active', state.drawerOpen)
    if (!state.drawerOpen) return

    drawer.textContent = ''
    drawer.appendChild(
      el('div', { className: 'drawer-head' }, [
        el('span', { textContent: '统计数据源' }),
        el('span', { textContent: '只读本地日志' })
      ])
    )

    const sources = (state.snapshot && state.snapshot.sources) || []
    for (const item of SOURCE_TOGGLES) {
      const matched = sources.filter((s) => s.settingKey === item.key)
      const enabled = matched.length > 0 ? matched[0].enabled : true
      const records = matched.reduce((acc, s) => acc + (s.recordCount || 0), 0)
      const detected = matched.some((s) => s.detected)

      const toggleBtn = el('button', {
        type: 'button',
        className: 'toggle' + (enabled ? ' on' : ''),
        'aria-pressed': String(enabled),
        onclick: () => void toggleSource(item.key, !enabled)
      })

      drawer.appendChild(
        el('div', { className: 'source-row' }, [
          el('div', { className: 'source-left' }, [
            el('span', { className: 'source-name', textContent: item.label }),
            el('span', {
              className: 'source-count',
              textContent: !enabled ? '已关' : records > 0 ? `${records}` : detected ? '0' : ''
            })
          ]),
          toggleBtn
        ])
      )
    }

    drawer.appendChild(
      el('div', { className: 'drawer-foot' }, [
        el('span', { textContent: '0 网络请求 · 自动跳过凭证密钥' }),
        state.snapshot
          ? el('span', { className: 'mono', textContent: `${state.snapshot.scanDurationMs}ms` })
          : null
      ])
    )
  }

  function render() {
    syncTopBarActiveClass()
    renderSourcesDrawer()

    const root = document.getElementById('root')
    if (!root) return

    const prevScrollY = window.scrollY
    root.textContent = ''

    if (!state.snapshot) {
      root.appendChild(
        el('div', {
          className: 'empty-box',
          textContent: state.loading ? '正在统计本机 Agent 日志...' : '暂无可用统计数据'
        })
      )
      return
    }

    const snap = state.snapshot
    root.appendChild(renderThroughputCard(snap))
    root.appendChild(renderConsumptionCard(snap))

    const tabs = [
      { id: 'agents', label: 'Agent' },
      { id: 'projects', label: '项目' },
      { id: 'models', label: '模型' },
      { id: 'daily', label: '趋势' },
      { id: 'sessions', label: '会话' }
    ]

    const nav = el(
      'nav',
      { className: 'subtabs', role: 'tablist' },
      tabs.map((t) =>
        el('button', {
          type: 'button',
          className: 'subtab' + (state.tab === t.id ? ' active' : ''),
          textContent: t.label,
          onclick: () => {
            if (state.tab !== t.id) {
              state.tab = t.id
              saveUiPrefs()
              render()
            }
          }
        })
      )
    )
    root.appendChild(nav)

    if (state.tab === 'projects') root.appendChild(renderProjectsList(snap))
    else if (state.tab === 'models') root.appendChild(renderModelsList(snap))
    else if (state.tab === 'daily') root.appendChild(renderDailyView(snap))
    else if (state.tab === 'sessions') root.appendChild(renderSessionsView(snap))
    else root.appendChild(renderAgentsList(snap))

    if (
      snap.environments &&
      snap.environments.some((e) => e.environment === 'wsl' && e.turnCount > 0)
    ) {
      const wslEnv = snap.environments.find((e) => e.environment === 'wsl')
      if (wslEnv) {
        root.appendChild(
          el('div', { className: 'footer-line' }, [
            el('span', { textContent: `含 WSL 子系统 ${wslEnv.sessionCount} 会话` }),
            el('span', { className: 'mono', textContent: fmtTok(pickBasisTokens(wslEnv)) })
          ])
        )
      }
    }

    if (prevScrollY > 0) {
      window.scrollTo(0, prevScrollY)
    }
  }

  async function requestRangeSnapshot(targetRange, forceRescan) {
    if (typeof orca === 'undefined' || !orca.plugin) return
    const seq = ++state.requestSeq
    const refreshBtn = document.getElementById('btn-refresh')
    if (forceRescan && refreshBtn) refreshBtn.classList.add('spinning')

    if (forceRescan) {
      state.cacheByRange = {}
    }

    try {
      const snap = await orca.plugin.request('pulse.getSnapshot', {
        range: targetRange,
        forceRescan: Boolean(forceRescan)
      })
      if (seq !== state.requestSeq || targetRange !== state.range) {
        return
      }
      if (snap) {
        const prevSig = snapshotSignature(state.snapshot)
        state.cacheByRange[targetRange] = snap
        state.snapshot = snap
        state.loading = false
        if (typeof orca !== 'undefined' && orca.storage) {
          void orca.storage.set('pulse.cachedUiSnap.' + targetRange, snap).catch(() => {})
        }
        if (forceRescan) {
          state.selectedDayIdx = -1
          state.selectedHourIdx = -1
          render()
          showToast(`已刷新（${snap.scanDurationMs}ms）`)
        } else if (snapshotSignature(snap) !== prevSig) {
          state.selectedDayIdx = -1
          state.selectedHourIdx = -1
          render()
        }
      }
    } catch (err) {
      if (seq === state.requestSeq) {
        state.loading = false
        render()
        showToast('加载失败：' + (err && err.message ? err.message : String(err)))
      }
    } finally {
      if (seq === state.requestSeq && refreshBtn) {
        refreshBtn.classList.remove('spinning')
      }
    }
  }

  function switchRange(nextRange) {
    if (!nextRange || nextRange === state.range) return
    state.userTouchedBeforePrefs = true
    state.range = nextRange
    state.selectedDayIdx = -1
    state.selectedHourIdx = -1
    saveUiPrefs()

    if (state.cacheByRange[nextRange]) {
      state.snapshot = state.cacheByRange[nextRange]
      render()
    } else {
      syncTopBarActiveClass()
    }
    void requestRangeSnapshot(nextRange, false)
  }

  async function toggleSource(settingKey, enabled) {
    if (typeof orca === 'undefined' || !orca.plugin) return
    const seq = ++state.requestSeq
    const targetRange = state.range
    state.cacheByRange = {}
    try {
      const snap = await orca.plugin.request('pulse.setSourceEnabled', {
        settingKey,
        enabled,
        range: targetRange
      })
      if (seq === state.requestSeq && snap && targetRange === state.range) {
        state.cacheByRange[targetRange] = snap
        state.snapshot = snap
        render()
      }
    } catch (err) {
      showToast('切换失败：' + (err && err.message ? err.message : String(err)))
    }
  }

  async function resetPeak() {
    if (typeof orca === 'undefined' || !orca.plugin) return
    const seq = ++state.requestSeq
    const targetRange = state.range
    state.cacheByRange = {}
    try {
      const snap = await orca.plugin.request('pulse.resetPeak', { range: targetRange })
      if (seq === state.requestSeq && snap && targetRange === state.range) {
        state.cacheByRange[targetRange] = snap
        state.snapshot = snap
        render()
        showToast('已重置峰值记录')
      }
    } catch {
      // ignore
    }
  }

  function exportCsvNow() {
    if (!state.snapshot) return
    const csv = buildCsvFromSnapshot(state.snapshot)
    const dateTag = new Date(state.snapshot.generatedAtMs).toISOString().slice(0, 10)
    if (typeof orca !== 'undefined' && orca.files && typeof orca.files.saveAs === 'function') {
      void orca.files
        .saveAs({
          suggestedName: `token-pulse-${state.range}-${dateTag}.csv`,
          mimeType: 'text/csv;charset=utf-8',
          data: csv
        })
        .then((res) => {
          if (res && res.status === 'saved') showToast('CSV 已导出')
        })
        .catch(() => {})
    }
  }

  async function boot() {
    const rangeBar = document.getElementById('range-bar')
    if (rangeBar) {
      rangeBar.addEventListener('click', (ev) => {
        const btn = ev.target && ev.target.closest ? ev.target.closest('.seg-btn') : null
        if (!btn) return
        const r = btn.getAttribute('data-range')
        if (r) switchRange(r)
      })
    }

    const refreshBtn = document.getElementById('btn-refresh')
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => void requestRangeSnapshot(state.range, true))
    }

    const exportBtn = document.getElementById('btn-export')
    if (exportBtn) exportBtn.addEventListener('click', () => exportCsvNow())

    const sourcesBtn = document.getElementById('btn-sources')
    if (sourcesBtn) {
      sourcesBtn.addEventListener('click', () => {
        state.drawerOpen = !state.drawerOpen
        renderSourcesDrawer()
      })
    }

    if (typeof orca === 'undefined') {
      render()
      return
    }

    if (orca.storage) {
      try {
        const prefs = await orca.storage.get('pulse.uiPrefs')
        if (prefs && typeof prefs === 'object' && !state.userTouchedBeforePrefs) {
          if (
            prefs.range === 'today' ||
            prefs.range === '7d' ||
            prefs.range === '30d' ||
            prefs.range === 'all'
          ) {
            state.range = prefs.range
          }
          if (
            prefs.tab === 'agents' ||
            prefs.tab === 'projects' ||
            prefs.tab === 'models' ||
            prefs.tab === 'daily' ||
            prefs.tab === 'sessions'
          ) {
            state.tab = prefs.tab
          }
          if (prefs.tokenBasis === 'total' || prefs.tokenBasis === 'active') {
            state.tokenBasis = prefs.tokenBasis
          }
          if (prefs.modelSort === 'tokens' || prefs.modelSort === 'speed') {
            state.modelSort = prefs.modelSort
          }
        }
        const warmSnap = await orca.storage.get('pulse.cachedUiSnap.' + state.range)
        if (warmSnap && typeof warmSnap === 'object' && warmSnap.totals && !state.snapshot) {
          state.snapshot = warmSnap
          state.cacheByRange[state.range] = warmSnap
          state.loading = false
        }
      } catch {
        // ignore
      }
    }

    orca.on('theme', () => render())
    orca.plugin.on('pulse.updated', (payload) => {
      if (!payload || !payload.snapshot) return
      const snap = payload.snapshot
      state.cacheByRange = { [snap.range]: snap }
      if (snap.range === state.range) {
        const prevSig = snapshotSignature(state.snapshot)
        state.snapshot = snap
        state.loading = false
        if (snapshotSignature(snap) !== prevSig) {
          render()
        }
      }
    })
    orca.plugin.on('pulse.command', (payload) => {
      if (payload && payload.commandId === 'token-pulse.showSummary') {
        state.tab = 'agents'
        render()
      }
    })

    render()
    await requestRangeSnapshot(state.range, false)
  }

  void boot()
})()
