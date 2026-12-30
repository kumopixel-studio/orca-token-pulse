# Token Pulse — Orca 全机 AI Agent `tok/s` 与实际 Token 遥测面板

![Token Pulse 封面](assets/cover.png)

**Token Pulse** 是一款为 [Orca](https://onorca.dev) 打造的极简全机 AI Agent 速率与 Token 统计插件。它在**不违反各软件服务条款（零外部网络请求、零凭证读取、零对话内容留存）**的前提下，只读聚合本机与 WSL 子系统中所有主流 AI Agent 的生成速率（`tok/s`）、实际消耗与缓存复用。

- **一站式极简侧栏面板**：深度贴合 Orca 浅色 / 深色原生主题变量（`--orca-*`），直接在侧栏内绘制**平滑 SVG 速率曲线**（支持鼠标悬停逐轮查看）、**按日趋势柱状图**、**Agent 占比**与**模型实测 `tok/s` 速率榜**，无需额外导出或打开外部看板文件。
- **更符合直觉的数据口径**：将**「实际消耗 Token（新增输入 + 缓存写入 + 生成输出）」**与**「上下文缓存复用（Cache Read）」**清晰分离，避免多轮工具调用中的巨量前缀缓存重读造成总数字虚高；同时剔除订阅制下无参考价值的 API 美元估价。
- **克制的原生底部状态栏**：空闲时低调展示 `92 tok/s · 9.6M`，当检测到 Agent 活跃生成时自动点亮实时速率。
- **全机多 Agent 覆盖与去重**：原生支持 **Claude Code、OpenAI Codex、Google Antigravity、Gemini CLI、OpenCode（含 TTFT 与纯流式解码速率）、Pi / Oh-My-Pi、Cline / Roo Code / Kilo Code、WSL 发行版**，并通过 Orca 官方 `agent.listSessions` 只读接口按会话 UUID 去重补充 **GitHub Copilot、Grok、Kimi、Qwen Code** 等其他 Agent。

---

## 界面预览

| 浅色 / 深色原生自适应 · 平滑速率曲线与实际消耗拆分 | 模型实测 `tok/s` 速率榜 · 按日柱状图与折叠式数据源开关 |
| --- | --- |
| ![浅色与深色主题面板预览](assets/screenshot-panel.png) | ![模型速率排行与按日趋势预览](assets/screenshot-dashboard.png) |

---

## 合规与隐私边界

1. **零外部网络请求**：不请求任何第三方未公开 Web 接口，不读取或重放任何 OAuth Token / Cookie，不做任何中间人抓包（MITM）或进程注入。
2. **硬性凭证路径隔离**：所有路径在访问前均经 `isCompliantPath` 黑名单过滤，自动跳过 `auth.json`、`.credentials*`、`*secret*`、`*cookie*`、`Local State`、`state.vscdb`、`*.enc`、`*.sealed` 等敏感文件；OpenCode SQLite 仅以 `readonly: true` 模式查询 `session_message` 表。
3. **仅提取数值元数据**：流式解析时即时丢弃所有 `prompt`、`content`、`thinking` 文本，仅统计数值计数器与毫秒级耗时。点击面板右上角滑块图标（或前往 Orca Settings）可随时按软件单独启停数据源。

---

## 安装与开发

### 从 GitHub 安装

```powershell
# 查看权限摘要并获取审批指纹
orca plugin install kumopixel-studio/orca-token-pulse

# 携带审批指纹安装
orca plugin install kumopixel-studio/orca-token-pulse --approve <fingerprint>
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
- `token-pulse.showSummary`：查看实时 `tok/s` 与今日实际消耗摘要（点击状态栏亦可触发）
- `token-pulse.resetPeak`：重置峰值 `tok/s` 记录（点击面板速率卡右上角「峰值」胶囊亦可重置）

---

## 许可证

[MIT License](LICENSE) · Copyright (c) 2026 KumoPixel Studio
