// Sandboxed custom editor script for `.token-pulse.json` widescreen telemetry dashboard.
// Uses Orca's official `orca.document.session()` + `orca.plugin.request()` APIs, no external network.

(function () {
  const PALETTE = ['#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899', '#06b6d4', '#f97316']

  const state = {
    docSession: null,
    docConfig: {
      schemaVersion: 1,
      title: 'Token Pulse 全机 AI Agent 算力遥测看板',
      defaultRange: '7d',
      activeTab: 'overview',
      autoSync: true
    },
    range: '7d',
    tab: 'overview',
    snapshot: null
  }

  function fmtTok(n) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0'
    if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B'
    if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M'
    if (n >= 1e4) return (n / 1e3).toFixed(1) + 'K'
    if (n >= 1e3) return (n / 1e3).toFixed(2) + 'K'
    return String(Math.round(n))
  }

  function fmtRate(n) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0.0 tok/s'
    if (n >= 1000) return (n / 1000).toFixed(2) + 'K tok/s'
    return n.toFixed(1) + ' tok/s'
  }

  function fmtPct(r) {
    if (typeof r !== 'number' || !Number.isFinite(r) || r <= 0) return '0.0%'
    return (Math.min(1, r) * 100).toFixed(1) + '%'
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag)
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined) continue
        if (k === 'className') node.className = String(v)
        else if (k === 'textContent') node.textContent = String(v)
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

  function showBanner(text) {
    const b = document.getElementById('banner')
    if (!b) return
    b.textContent = text
    b.classList.remove('hidden')
    setTimeout(() => b.classList.add('hidden'), 3500)
  }

  function persistViewState() {
    if (
      typeof orca !== 'undefined' &&
      orca.document &&
      'setViewState' in orca.document &&
      typeof orca.document.setViewState === 'function'
    ) {
      try {
        orca.document.setViewState({
          range: state.range,
          tab: state.tab,
          scrollY: Math.round(window.scrollY || 0)
        })
      } catch {
        // ignore
      }
    }
  }

  function updateToolbarControls() {
    const titleEl = document.getElementById('doc-title')
    if (titleEl && state.docConfig.title) {
      titleEl.textContent = state.docConfig.title
    }
    const dot = document.getElementById('live-dot')
    if (dot) {
      const live = Boolean(state.snapshot && state.snapshot.throughput && state.snapshot.throughput.isLiveGenerating)
      dot.classList.toggle('live', live)
    }
    document.querySelectorAll('#range-group .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-range') === state.range)
    })
    document.querySelectorAll('#view-tabs .tab-item').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-tab') === state.tab)
    })
  }

  function buildThroughputSvg(series, avgRate, p95Rate) {
    const W = 720
    const H = 220
    const padL = 46
    const padR = 16
    const padT = 18
    const padB = 28
    const plotW = W - padL - padR
    const plotH = H - padT - padB

    if (!Array.isArray(series) || series.length === 0) {
      return el('div', {
        className: 'card-meta',
        textContent: '当前区间暂无带耗时记录的生成回合，一旦 Agent 产生对话将实时绘制 tok/s 速率曲线。'
      })
    }

    let maxY = Math.max(avgRate || 0, p95Rate || 0, 10)
    for (const p of series) {
      if (p.outputTokPerSec > maxY) maxY = p.outputTokPerSec
    }
    maxY = Math.ceil(maxY * 1.15)

    const xAt = (i) =>
      series.length === 1 ? padL + plotW / 2 : padL + (i / (series.length - 1)) * plotW
    const yAt = (v) => padT + plotH - (Math.max(0, v) / maxY) * plotH

    const pts = series.map((p, i) => `${xAt(i).toFixed(1)},${yAt(p.outputTokPerSec).toFixed(1)}`)
    const lineD = 'M ' + pts.join(' L ')
    const areaD =
      lineD +
      ` L ${xAt(series.length - 1).toFixed(1)},${(padT + plotH).toFixed(1)} L ${xAt(0).toFixed(1)},${(padT + plotH).toFixed(1)} Z`

    const gridNodes = [0, 0.5, 1].map((ratio) => {
      const val = Math.round(maxY * ratio)
      const y = yAt(val)
      return svgEl('g', {}, [
        svgEl('line', {
          x1: padL,
          y1: y,
          x2: W - padR,
          y2: y,
          stroke: 'currentColor',
          'stroke-opacity': '0.12'
        }),
        svgEl(
          'text',
          {
            x: padL - 6,
            y: y + 4,
            'text-anchor': 'end',
            fill: 'currentColor',
            'fill-opacity': '0.55',
            'font-size': '10'
          },
          [String(val)]
        )
      ])
    })

    const refNodes = []
    if (avgRate > 0) {
      const yAvg = yAt(avgRate)
      refNodes.push(
        svgEl('line', {
          x1: padL,
          y1: yAvg,
          x2: W - padR,
          y2: yAvg,
          stroke: '#10b981',
          'stroke-dasharray': '4 4',
          'stroke-width': '1.2'
        })
      )
    }

    const dots = series.map((p, i) =>
      svgEl(
        'circle',
        {
          cx: xAt(i).toFixed(1),
          cy: yAt(p.outputTokPerSec).toFixed(1),
          r: '3.2',
          fill: '#3b82f6'
        },
        [svgEl('title', {}, [`${p.agentLabel} (${p.model}): ${p.outputTokPerSec} tok/s · ${p.outputTokens} tok`])]
      )
    )

    const svg = svgEl(
      'svg',
      { viewBox: `0 0 ${W} ${H}`, width: '100%', height: '220', role: 'img' },
      [
        svgEl('defs', {}, [
          svgEl('linearGradient', { id: 'pulseGrad', x1: '0', y1: '0', x2: '0', y2: '1' }, [
            svgEl('stop', { offset: '0%', 'stop-color': '#3b82f6', 'stop-opacity': '0.36' }),
            svgEl('stop', { offset: '100%', 'stop-color': '#3b82f6', 'stop-opacity': '0.02' })
          ])
        ]),
        ...gridNodes,
        ...refNodes,
        svgEl('path', { d: areaD, fill: 'url(#pulseGrad)' }),
        svgEl('path', {
          d: lineD,
          fill: 'none',
          stroke: '#3b82f6',
          'stroke-width': '2.2',
          'stroke-linejoin': 'round'
        }),
        ...dots
      ]
    )

    return el('div', { className: 'svg-wrap' }, [svg])
  }

  function buildCompositionBars(totals) {
    const items = [
      { label: '缓存命中 (Cache Read)', val: totals.cachedInputTokens, color: '#10b981' },
      { label: '新输入 (Uncached Input)', val: totals.inputTokens, color: '#3b82f6' },
      { label: '缓存写入 (Cache Write)', val: totals.cacheWriteTokens, color: '#f59e0b' },
      {
        label: '常规输出 (Text Output)',
        val: Math.max(0, totals.outputTokens - totals.reasoningTokens),
        color: '#8b5cf6'
      },
      { label: '深度思考 (Reasoning)', val: totals.reasoningTokens, color: '#ec4899' }
    ]
    const denom = Math.max(1, totals.totalTokens)
    return el(
      'div',
      { className: 'bar-list' },
      items.map((item) => {
        const pct = Math.min(100, (item.val / denom) * 100)
        return el('div', { className: 'bar-row' }, [
          el('div', { className: 'bar-top' }, [
            el('span', { textContent: item.label }),
            el('span', { textContent: `${fmtTok(item.val)} (${pct.toFixed(1)}%)` })
          ]),
          el('div', { className: 'bar-track' }, [
            el('div', {
              className: 'bar-fill',
              style: `width:${Math.max(item.val > 0 ? 2 : 0, pct).toFixed(1)}%;background:${item.color}`
            })
          ])
        ])
      })
    )
  }

  function renderKpis(snap) {
    const tp = snap.throughput
    const tot = snap.totals
    const heroRate = tp.liveOutputTokPerSec > 0 ? tp.liveOutputTokPerSec : tp.avgOutputTokPerSec

    return el('div', { className: 'kpi-grid' }, [
      el('div', { className: 'card' }, [
        el('div', { className: 'kpi-label' }, [
          el('span', { textContent: '输出生成速率 (Output tok/s)' }),
          el('span', {
            className: tp.isLiveGenerating ? 'pill pill-green' : 'pill',
            textContent: tp.liveOutputTokPerSec > 0 ? 'LIVE' : '均值'
          })
        ]),
        el('div', { className: 'kpi-value', textContent: fmtRate(heroRate) }),
        el('div', {
          className: 'kpi-sub',
          textContent: `P50 ${fmtRate(tp.p50OutputTokPerSec)} · P95 ${fmtRate(tp.p95OutputTokPerSec)} · 峰值 ${fmtRate(tp.peakOutputTokPerSec)}`
        })
      ]),
      el('div', { className: 'card' }, [
        el('div', { className: 'kpi-label' }, [
          el('span', { textContent: '全机总消耗 (Total Tokens)' }),
          el('span', { className: 'pill pill-blue', textContent: `${tot.sessionCount} 会话` })
        ]),
        el('div', { className: 'kpi-value', textContent: fmtTok(tot.totalTokens) }),
        el('div', {
          className: 'kpi-sub',
          textContent: `今日 ${fmtTok(snap.todayTotals.totalTokens)} · 输出 ${fmtTok(tot.outputTokens)} · ${tot.turnCount} 回合`
        })
      ]),
      el('div', { className: 'card' }, [
        el('div', { className: 'kpi-label' }, [
          el('span', { textContent: 'Prompt 缓存命中率' }),
          el('span', { className: 'pill pill-green', textContent: 'KV Cache' })
        ]),
        el('div', { className: 'kpi-value', textContent: fmtPct(tot.cacheHitRate) }),
        el('div', {
          className: 'kpi-sub',
          textContent: `命中 ${fmtTok(tot.cachedInputTokens)} · 总吞吐 ${fmtRate(tp.avgTotalTokPerSec)}`
        })
      ]),
      el('div', { className: 'card' }, [
        el('div', { className: 'kpi-label' }, [
          el('span', { textContent: '覆盖 Agent 与环境' }),
          el('span', { className: 'pill', textContent: '只读合规' })
        ]),
        el('div', { className: 'kpi-value', textContent: `${snap.agents.length} Agents` }),
        el('div', {
          className: 'kpi-sub',
          textContent: `Orca 活跃 ${snap.orcaLiveAgents.working} · 拦截敏感文件 ${snap.complianceSummary.credentialFilesBlocked} 次`
        })
      ])
    ])
  }

  function renderOverview(snap) {
    const agentRows = snap.agents.map((a, idx) => {
      const color = PALETTE[idx % PALETTE.length]
      const pct = Math.min(100, a.shareRatio * 100)
      return el('div', { className: 'bar-row' }, [
        el('div', { className: 'bar-top' }, [
          el('span', { textContent: `${a.label}${a.activeInOrca > 0 ? ' ⚡' : ''}` }),
          el('span', {
            textContent: `${fmtTok(a.totals.totalTokens)} · 均值 ${fmtRate(a.avgOutputTokPerSec)}`
          })
        ]),
        el('div', { className: 'bar-track' }, [
          el('div', {
            className: 'bar-fill',
            style: `width:${Math.max(2, pct).toFixed(1)}%;background:${color}`
          })
        ])
      ])
    })

    return el('div', { style: 'display:flex;flex-direction:column;gap:14px' }, [
      renderKpis(snap),
      el('div', { className: 'two-col' }, [
        el('div', { className: 'card' }, [
          el('div', { className: 'card-header' }, [
            el('h2', { className: 'card-title', textContent: '近期生成回合 tok/s 脉搏曲线' }),
            el('span', {
              className: 'card-meta',
              textContent: `虚线 = 加权均值 ${fmtRate(snap.throughput.avgOutputTokPerSec)}`
            })
          ]),
          buildThroughputSvg(
            snap.recentSeries,
            snap.throughput.avgOutputTokPerSec,
            snap.throughput.p95OutputTokPerSec
          )
        ]),
        el('div', { className: 'card' }, [
          el('div', { className: 'card-header' }, [
            el('h2', { className: 'card-title', textContent: 'Token 结构拆解' }),
            el('span', {
              className: 'card-meta',
              textContent: `估算等价 API 成本 $${snap.totals.estimatedCostUsd.toFixed(2)}`
            })
          ]),
          buildCompositionBars(snap.totals)
        ])
      ]),
      el('div', { className: 'card' }, [
        el('div', { className: 'card-header' }, [
          el('h2', { className: 'card-title', textContent: '全机各 AI Agent 算力占比与生成速率对比' }),
          el('span', { className: 'card-meta', textContent: '包含本机及 WSL 发行版' })
        ]),
        agentRows.length > 0
          ? el('div', { className: 'bar-list' }, agentRows)
          : el('div', { className: 'card-meta', textContent: '当前区间暂无记录' })
      ])
    ])
  }

  function renderMatrix(snap) {
    const agentTable = el('table', { className: 'data-table' }, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { textContent: 'Agent' }),
          el('th', { className: 'num', textContent: '输出均值 tok/s' }),
          el('th', { className: 'num', textContent: '峰值 tok/s' }),
          el('th', { className: 'num', textContent: '输出 Tokens' }),
          el('th', { className: 'num', textContent: '缓存命中率' }),
          el('th', { className: 'num', textContent: '总 Tokens' }),
          el('th', { className: 'num', textContent: '会话 / 回合' })
        ])
      ]),
      el(
        'tbody',
        {},
        snap.agents.map((a) =>
          el('tr', {}, [
            el('td', { textContent: a.label }),
            el('td', { className: 'num', textContent: fmtRate(a.avgOutputTokPerSec) }),
            el('td', { className: 'num', textContent: fmtRate(a.peakOutputTokPerSec) }),
            el('td', { className: 'num', textContent: fmtTok(a.totals.outputTokens) }),
            el('td', { className: 'num', textContent: fmtPct(a.totals.cacheHitRate) }),
            el('td', { className: 'num', textContent: fmtTok(a.totals.totalTokens) }),
            el('td', {
              className: 'num',
              textContent: `${a.totals.sessionCount} / ${a.totals.turnCount}`
            })
          ])
        )
      )
    ])

    const modelTable = el('table', { className: 'data-table' }, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { textContent: '模型 (Model)' }),
          el('th', { textContent: '来源 Agent' }),
          el('th', { className: 'num', textContent: '均值 tok/s' }),
          el('th', { className: 'num', textContent: 'P95 tok/s' }),
          el('th', { className: 'num', textContent: '峰值 tok/s' }),
          el('th', { className: 'num', textContent: '总 Tokens' })
        ])
      ]),
      el(
        'tbody',
        {},
        snap.models.map((m) =>
          el('tr', {}, [
            el('td', { textContent: m.model }),
            el('td', { textContent: m.agents.join(', ') }),
            el('td', { className: 'num', textContent: fmtRate(m.avgOutputTokPerSec) }),
            el('td', { className: 'num', textContent: fmtRate(m.p95OutputTokPerSec) }),
            el('td', { className: 'num', textContent: fmtRate(m.peakOutputTokPerSec) }),
            el('td', { className: 'num', textContent: fmtTok(m.totals.totalTokens) })
          ])
        )
      )
    ])

    return el('div', { style: 'display:flex;flex-direction:column;gap:14px' }, [
      el('div', { className: 'card' }, [
        el('div', { className: 'card-header' }, [
          el('h2', { className: 'card-title', textContent: 'Agent 吞吐与消耗明细矩阵' })
        ]),
        agentTable
      ]),
      el('div', { className: 'card' }, [
        el('div', { className: 'card-header' }, [
          el('h2', { className: 'card-title', textContent: '模型实测 tok/s 基准榜' })
        ]),
        modelTable
      ])
    ])
  }

  function renderDaily(snap) {
    const days = snap.daily || []
    let maxDayTok = 1
    for (const d of days) {
      if (d.totalTokens > maxDayTok) maxDayTok = d.totalTokens
    }

    const bars = days.map((d) => {
      const pct = Math.min(100, (d.totalTokens / maxDayTok) * 100)
      return el('div', { className: 'bar-row' }, [
        el('div', { className: 'bar-top' }, [
          el('span', { textContent: `${d.date} (${d.turnCount} 回合)` }),
          el('span', {
            textContent: `${fmtTok(d.totalTokens)} · 输出 ${fmtTok(d.outputTokens)} · 均值 ${fmtRate(d.avgOutputTokPerSec)}`
          })
        ]),
        el('div', { className: 'bar-track' }, [
          el('div', {
            className: 'bar-fill',
            style: `width:${Math.max(2, pct).toFixed(1)}%;background:#3b82f6`
          })
        ])
      ])
    })

    return el('div', { className: 'card' }, [
      el('div', { className: 'card-header' }, [
        el('h2', { className: 'card-title', textContent: '每日 Token 消耗与平均生成速率趋势' }),
        el('span', { className: 'card-meta', textContent: `共 ${days.length} 个活跃日` })
      ]),
      bars.length > 0
        ? el('div', { className: 'bar-list' }, bars)
        : el('div', { className: 'card-meta', textContent: '当前区间暂无按日记录' })
    ])
  }

  function renderCompliance(snap) {
    const table = el('table', { className: 'data-table' }, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { textContent: '数据源' }),
          el('th', { textContent: '只读路径 (已脱敏)' }),
          el('th', { textContent: '状态' }),
          el('th', { className: 'num', textContent: '记录数' }),
          el('th', { textContent: '合规策略说明' })
        ])
      ]),
      el(
        'tbody',
        {},
        snap.sources.map((s) =>
          el('tr', {}, [
            el('td', { textContent: s.label }),
            el('td', { textContent: s.displayPath }),
            el('td', {}, [
              el('span', {
                className: s.enabled && s.detected ? 'pill pill-green' : 'pill',
                textContent: !s.enabled ? '已关闭' : s.detected ? '只读已连接' : '未探测到'
              })
            ]),
            el('td', { className: 'num', textContent: String(s.recordCount) }),
            el('td', { textContent: s.policyNote })
          ])
        )
      )
    ])

    return el('div', { style: 'display:flex;flex-direction:column;gap:14px' }, [
      el('div', { className: 'card' }, [
        el('div', { className: 'card-header' }, [
          el('h2', { className: 'card-title', textContent: '软件条款与隐私合规承诺' }),
          el('span', { className: 'pill pill-green', textContent: '0 网络请求 · 0 凭证访问 · 0 正文留存' })
        ]),
        el('p', {
          className: 'card-meta',
          textContent:
            'Token Pulse 仅以只读方式读取用户本机拥有的本地会话日志数值元数据（Token 计数器、模型标识与时间戳）以及 Orca 官方只读会话历史接口；绝不读取任何 auth.json / .credentials.json / Keychain / Cookie / state.vscdb，绝不发起任何第三方私有 API 请求或网络抓包。'
        })
      ]),
      el('div', { className: 'card' }, [
        el('div', { className: 'card-header' }, [
          el('h2', { className: 'card-title', textContent: '本机数据源只读访问审计清单' })
        ]),
        table
      ])
    ])
  }

  function render() {
    updateToolbarControls()
    const root = document.getElementById('main-content')
    if (!root) return
    root.textContent = ''

    if (!state.snapshot) {
      root.appendChild(
        el('div', { className: 'card' }, [
          el('div', { className: 'card-meta', textContent: '正在从 Token Pulse Worker 同步全机算力遥测数据...' })
        ])
      )
      return
    }

    if (state.tab === 'matrix') root.appendChild(renderMatrix(state.snapshot))
    else if (state.tab === 'daily') root.appendChild(renderDaily(state.snapshot))
    else if (state.tab === 'compliance') root.appendChild(renderCompliance(state.snapshot))
    else root.appendChild(renderOverview(state.snapshot))
  }

  async function requestLiveSnapshot(forceRescan) {
    if (typeof orca === 'undefined' || !orca.plugin) return
    try {
      const snap = await orca.plugin.request('pulse.getSnapshot', {
        range: state.range,
        forceRescan: Boolean(forceRescan)
      })
      if (snap) {
        state.snapshot = snap
        render()
        if (forceRescan) {
          showBanner(`已完成全机增量扫描（耗时 ${snap.scanDurationMs}ms）`)
        }
      }
    } catch (err) {
      showBanner('同步遥测数据失败：' + (err && err.message ? err.message : String(err)))
    }
  }

  function applyParsedDocument(parsed) {
    if (!parsed || typeof parsed !== 'object') return
    state.docConfig = {
      ...state.docConfig,
      ...parsed
    }
    if (
      parsed.defaultRange === 'today' ||
      parsed.defaultRange === '7d' ||
      parsed.defaultRange === '30d' ||
      parsed.defaultRange === 'all'
    ) {
      state.range = parsed.defaultRange
    }
    if (
      parsed.activeTab === 'overview' ||
      parsed.activeTab === 'matrix' ||
      parsed.activeTab === 'daily' ||
      parsed.activeTab === 'compliance'
    ) {
      state.tab = parsed.activeTab
    }
    if (parsed.snapshot && typeof parsed.snapshot === 'object' && !state.snapshot) {
      state.snapshot = parsed.snapshot
    }
  }

  async function boot() {
    // Wire UI buttons
    document.querySelectorAll('#range-group .seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextRange = btn.getAttribute('data-range')
        if (nextRange) {
          state.range = nextRange
          persistViewState()
          render()
          void requestLiveSnapshot(false)
        }
      })
    })

    document.querySelectorAll('#view-tabs .tab-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextTab = btn.getAttribute('data-tab')
        if (nextTab) {
          state.tab = nextTab
          persistViewState()
          render()
        }
      })
    })

    const refreshBtn = document.getElementById('refresh-btn')
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        void requestLiveSnapshot(true)
      })
    }

    const saveBtn = document.getElementById('save-snapshot-btn')
    if (saveBtn) {
      saveBtn.addEventListener('click', () => {
        if (!state.docSession || state.docSession.readOnly || !state.snapshot) return
        const nextDoc = {
          schemaVersion: 1,
          title: state.docConfig.title || 'Token Pulse 全机 AI Agent 算力遥测看板',
          defaultRange: state.range,
          activeTab: state.tab,
          autoSync: true,
          exportedAt: new Date().toISOString(),
          snapshot: state.snapshot
        }
        state.docSession.change(nextDoc)
        showBanner('已将最新全机算力快照写入当前看板文档')
      })
    }

    window.addEventListener('scroll', () => persistViewState(), { passive: true })

    if (typeof orca === 'undefined') {
      render()
      return
    }

    orca.on('theme', () => render())
    orca.plugin.on('pulse.updated', (payload) => {
      if (payload && payload.snapshot && payload.snapshot.range === state.range) {
        state.snapshot = payload.snapshot
        render()
      }
    })

    // Sync document immediately on startup as required by Orca custom editor protocol
    if (orca.document && typeof orca.document.session === 'function') {
      const session = await orca.document.session({
        decode: (content) => {
          if (content.kind !== 'text' || !content.text.trim()) return {}
          try {
            return JSON.parse(content.text)
          } catch {
            return {}
          }
        },
        encode: (val) => ({
          kind: 'text',
          text: JSON.stringify(val, null, 2) + '\n'
        }),
        merge: (_base, outside, mine) => ({ ...outside, ...mine })
      })
      state.docSession = session
      applyParsedDocument(session.value)

      if ('getViewState' in orca.document && typeof orca.document.getViewState === 'function') {
        const saved = orca.document.getViewState()
        if (saved && typeof saved === 'object') {
          if (saved.range) state.range = saved.range
          if (saved.tab) state.tab = saved.tab
        }
      }

      session.onReplace((nextVal) => {
        applyParsedDocument(nextVal)
        render()
      })
    }

    render()
    await requestLiveSnapshot(false)
  }

  void boot()
})()
