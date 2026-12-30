# Token Pulse — Orca 全机 AI Agent `tok/s` 与实际 Token 遥测面板

![Token Pulse 封面](assets/cover.png)

**Token Pulse** 是一款为 [Orca](https://onorca.dev) 打造的极简全机 AI Agent 速率与 Token 统计插件（已收录至 [Orca 官方插件目录](https://onorca.dev/plugins/kumopixel-studio.token-pulse)）。它在**不违反各软件服务条款（零外部网络请求、零凭证读取、零对话内容留存）**的前提下，只读聚合本机与 WSL 子系统中所有主流 AI Agent 的生成速率（`tok/s`）、实际消耗、项目归属与上下文深度。

- **一站式极简侧栏面板**：深度贴合 Orca 浅色 / 深色原生主题变量（`--orca-*`），直接在侧栏内绘制**平滑 SVG 速率曲线**（支持鼠标悬停逐轮查看）、**工作区项目排行**、**模型实测 `tok/s` 速率榜**、**按日趋势**与 **24 小时活跃时段柱状图**。
- **统一含缓存总消耗口径与全维度明细拆解**：
  - 主指标、底部状态栏与全榜单统一展示真实的**「总消耗 Token（新增输入 + 缓存写入 + 缓存复用 + 生成输出）」**，下方通过分色比例条与 3×2 矩阵清晰拆解**生成输出、新增输入、缓存复用、上下文均/峰深度、思考推理占比与子 Agent 消耗占比**；达 1 亿（`>= 100,000,000`）统一按 `B`（如 `0.53B`、`7.93B`）展示。
  - 深度拆解**「上下文深度（单轮均值 / 峰值）」**、**「思考推理 Token 占比」**与**「子 Agent 派生消耗占比」**，精准定位长上下文膨胀与子任务开销。
- **跨 Agent 项目 / Worktree 归属聚合**：自动把不同 Agent（包括 Orca `.t3/worktrees` 分支工作树与 `.orca/bots`）在同一代码仓库上产生的消耗归并至对应项目名下，支持按项目检索会话与导出 CSV。
- **全机多 Agent 覆盖、压缩归档解析与永久本地账本**：
  - 原生支持 **Claude Code（含 XDG 目录）、OpenAI Codex（含 `.jsonl.zst` 压缩历史归档）、Google Antigravity、Gemini CLI、Qwen Code、OpenCode（含 TTFT 与纯流式解码速率）、DSH Agent / DeepSeek Harness（含 `.jsonl.zstd` 压缩归档）、Pi / Oh-My-Pi、Cline / Roo Code / Kilo Code（VS Code / Cursor / Windsurf / VSCodium / Trae）、WSL 发行版**，并通过 Orca 官方 `agent.listSessions` 只读接口按会话 UUID 去重补充 **GitHub Copilot、Grok、Kimi** 等其他 Agent。
  - 支持流式分块解析百 MB 级超大 JSONL 会话文件，并在 `orca.storage` 内维护**零对话正文的永久历史会话数值账本**：即使 Claude Code 等客户端默认自动清理超过 30 天的原始 `.jsonl` 日志，「全部」周期依然永久保留本机历史累计消耗。

---

## 界面预览

| 浅色 / 深色自适应 · 上下文深度、子 Agent 拆分与项目归属排行 | 模型实测 `tok/s` 速率榜 · 按日消耗趋势与 24h 活跃时段分布 |
| --- | --- |
| ![浅色与深色主题面板及项目排行预览](assets/screenshot-panel.png) | ![模型速率排行与24小时时段趋势预览](assets/screenshot-dashboard.png) |

---

## 合规与隐私边界

1. **零外部网络请求**：不请求任何第三方未公开 Web 接口，不读取或重放任何 OAuth Token / Cookie，不做任何中间人抓包（MITM）或进程注入，也不探测后台进程运行状态。
2. **硬性凭证路径隔离**：所有路径在访问前均经 `isCompliantPath` 黑名单过滤，自动跳过 `auth.json`、`.credentials*`、`*secret*`、`*cookie*`、`Local State`、`state.vscdb`、`*.enc`、`*.sealed` 等敏感文件；SQLite 数据库（OpenCode `opencode.db` 与 Antigravity `conversation_summaries.db`）均以只读模式仅查询非敏感元数据列。
3. **仅提取数值与工作区目录名**：流式解析时即时丢弃所有 `prompt`、`content`、`thinking`、会话标题与摘要正文，且自动脱敏系统用户名路径。点击面板右上角滑块图标（或前往 Orca Settings）可随时按软件单独启停数据源。

---

## 安装与开发

### 从 Orca 官方插件目录安装

在 Orca 的 **Settings → Plugins → Browse** 中搜索 **`Token Pulse`**（插件目录页：[onorca.dev/plugins/kumopixel-studio.token-pulse](https://onorca.dev/plugins/kumopixel-studio.token-pulse)），或通过命令行直接安装：

```powershell
# 查看权限摘要并获取审批指纹
orca plugin install kumopixel-studio.token-pulse

# 携带审批指纹安装
orca plugin install kumopixel-studio.token-pulse --approve <fingerprint>
```

### 本地源码安装 / 热更新

```powershell
cd C:\Users\HavocZhang\workspace\orca-token-pulse

orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json

# 本地安装或更新已安装版本
orca plugin install . --approve <fingerprint>
orca plugin update local.token-pulse
```

### 快捷键与命令

- `Mod+Shift+U`（`token-pulse.refresh`）：立即重新扫描全机 Agent 日志
- `token-pulse.showSummary`：查看当前周期 `tok/s` 与今日实际消耗摘要（点击底部状态栏亦可触发）
- `token-pulse.resetPeak`：重置峰值 `tok/s` 记录（点击面板速率卡右上角「峰值」胶囊亦可重置）

---

## 许可证

[MIT License](LICENSE) · Copyright (c) 2026 KumoPixel Studio
