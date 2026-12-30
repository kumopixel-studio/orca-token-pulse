# Token Pulse — Orca 全机 AI Agent `tok/s` 与 Token 遥测插件

![Token Pulse 封面](assets/cover.png)

**Token Pulse** 是一款专为 [Orca](https://onorca.dev) 打造的全机 AI 编程 Agent 生成速率（`tok/s`）与 Token 消耗实时遥测插件。它能够在**完全不违反各软件服务条款（ToS）与隐私政策**的前提下，只读聚合整台电脑（包含本机原生环境与 Windows WSL 子系统）中所有主流 AI Agent 的生成吞吐率、Prompt 缓存命中率与累计 Token 消耗。

- **实时 `tok/s` 算力脉搏**：精准计算实时 60s 活跃窗口输出速率（`LIVE tok/s`）、加权均值、P50 中位数、P95、最高峰值 `tok/s`、含 Prompt 预填充总吞吐（`Total tok/s`），并在数据源支持时（如 OpenCode）提取 **TTFT（首字延迟）与纯流式解码速率**。
- **全机多 Agent 自动汇聚与去重**：覆盖 **Claude Code、OpenAI Codex、Google Antigravity、Gemini CLI、OpenCode、Pi / Oh-My-Pi、Cline、Roo Code、Kilo Code、WSL 发行版**，并通过 Orca 官方 `agent.listSessions` 只读接口自动按会话 UUID 去重补充 **GitHub Copilot、Grok、Kimi、Qwen Code、Droid** 等全部 Orca 支持的 Agent。
- **底部状态栏 + 右侧栏面板 + 宽屏可视化看板**：
  - **底部状态栏**：后台持续轻量增量刷新（基于 `mtime + size` 水位缓存，热扫描 `< 5ms`），实时展示 `⚡ 96.4 tok/s · 今日 3.44M`。
  - **右侧栏面板**：无构建步骤声明式 TSX 组件面板，提供**脉搏、排行、会话、合规**四大视图及一键 CSV 报表导出。
  - **宽屏遥测看板（`.token-pulse.json`）**：在 Orca 主编辑器标签页中渲染 SVG `tok/s` 速率曲线、Token 缓存结构拆解、多 Agent 吞吐矩阵与每日趋势。

插件基于 Orca Manifest v2（`trusted-worker` + `ui: "components"` + `isolated` 自定义编辑器），要求 `engines.orca >= 1.4.300`，采用 **MIT License** 开源。

---

## 界面预览

| 右侧栏脉搏面板 · 状态栏跳动 · 合规独立开关 | 宽屏可视化遥测看板（`.token-pulse.json`） |
| --- | --- |
| ![右侧栏面板与合规审计](assets/screenshot-panel.png) | ![宽屏算力遥测看板](assets/screenshot-dashboard.png) |

---

## 合规与隐私边界说明（Policy & ToS Compliance）

各主流 AI 工具（如 Anthropic Claude Code、OpenAI Codex、Google Gemini、GitHub Copilot 等）的服务条款均严格禁止**冒用内部 OAuth 令牌请求未公开 Web 接口、自动化抓取网页后台账单接口、网络中间人抓包（MITM）或逆向注入客户端进程**。Token Pulse 从架构底层执行四重硬性合规边界：

1. **零外部网络请求（`0 Network Calls`）**：插件不向任何第三方服务器发起 HTTP / WebSocket 请求，不抓取任何未公开用量 API，不读取或重放任何 OAuth Token / Session Cookie，彻底杜绝账号风控风险。
2. **零凭证与密钥文件访问（`Hard Credential Guard`）**：所有文件系统路径在 `stat` / `open` 前均经过 `isCompliantPath` 硬性黑名单校验，强制跳过 `auth.json`、`.credentials.json`、`*secret*`、`*cookie*`、`Keychain`、`Local State`、`state.vscdb`、`*.enc`、`*.sealed` 等一切敏感文件；读取 OpenCode SQLite 时仅以只读模式（`readonly: true`）查询 `session_message` 表，绝不触碰 `account`、`credential` 或 `env_secret` 表。
3. **零修改与零进程干预（`100% Read-Only`）**：不对任何 Agent 安装包、进程、终端环境变量或网络栈做任何 Hook 或修改，仅以只读方式读取用户本机磁盘上归属用户自身的会话日志及 Orca 官方公开 Host API。
4. **零对话正文留存（`Metadata-Only`）**：解析器在流式读取时即时丢弃所有用户 `prompt`、模型回复 `content`、推理文本 `thinking` 与工具参数，内存中仅保留数值型 Token 计数器、模型名称与毫秒级耗时，且所有展示路径自动将系统用户名脱敏为 `~`。用户可在面板「合规」页签或 Orca Settings 中随时按软件单独关闭任意数据源。

---

## 支持的数据源与 `tok/s` 测速原理

| Agent / 生态 | 本地只读元数据来源 | Token 归一化口径 | `tok/s` 耗时剥离策略 |
| --- | --- | --- | --- |
| **Claude Code** | `~/.claude/projects/**/*.jsonl`、`$CLAUDE_CONFIG_DIR`（含 WSL） | `input` + `cache_read` + `cache_creation` + `output`（按 `requestId` 合并流式分片） | 从紧邻的前序 `user` / `tool_result` 时间戳至最终响应分片时间戳，剔除人类空闲等待 |
| **OpenAI Codex** | `~/.codex/sessions/**/*.jsonl`、`archived_sessions`、`$CODEX_HOME`（含 WSL） | 将包含缓存的 `input_tokens` 拆分为非缓存新输入 + `cached_input_tokens` + `output_tokens` | 优先使用工具执行前落盘的 `token_usage_record` 时间戳，精准剥离长耗时 Shell 工具运行时间 |
| **Antigravity & Gemini CLI** | `brain/**/.system_generated/logs/transcript.jsonl`、`~/.gemini/tmp/**/chats/*.json` | `input_tokens` + `cache_read_tokens` + `output_tokens`（覆盖子 Agent 轨迹） | 基于 `PLANNER_RESPONSE` 启动时间至紧邻工具步骤时间戳计算生成耗时，跳过跨轮空闲间隔 |
| **OpenCode** | `~/.local/share/opencode/opencode.db`（只读 `session_message`）及旧版 JSON 存储 | `input` + `cache.read` + `cache.write` + (`output` + `reasoning`) | 同时提取端到端耗时、**TTFT**（`firstToken - created`）及纯流式解码耗时（`completed - firstToken`） |
| **Pi / Oh-My-Pi** | `~/.pi/agent/sessions/**/*.jsonl`（含 WSL） | `input` + `cacheRead` + `cacheWrite` + `output`（含 `cost.total`） | 从前序 `user` / `toolResult` 时间戳至 `assistant` 完成时间戳 |
| **Cline / Roo Code / Kilo Code** | `globalStorage/<ext-id>/tasks/*/ui_messages.json`（严格跳过 `state.vscdb`） | `api_req_started` 中的 `tokensIn` + `cacheReads` + `cacheWrites` + `tokensOut` | 请求起始条目至下一响应条目的时间差 |
| **OpenTelemetry / 自定义 JSONL** | 用户在设置中指定的本地 JSONL 导出目录 | `gen_ai.usage.input_tokens` / `output_tokens` 及缓存字段 | `duration_ms` 或时间戳差值 |
| **Orca 官方会话历史补充** | `orca.host.call('agent.listSessions')`（`history:read`） | 补充 Copilot、Grok、Kimi、Qwen 等未被本地明细覆盖的会话总 Token，按会话 UUID 自动去重 | 对运行中（`running: true`）会话实时采样跨轮询周期 Token 增长率 |

---

## 安装与使用

### 从 GitHub 安装

```powershell
# 1. 查看插件申请的只读权限说明并获取审批指纹
orca plugin install kumopixel-studio/orca-token-pulse

# 2. 确认权限后携带指纹完成安装
orca plugin install kumopixel-studio/orca-token-pulse --approve <fingerprint>
```

### 从本地源码目录安装或开发调试

```powershell
cd C:\Users\HavocZhang\workspace\orca-token-pulse

# 离线静态校验、运行单元测试与面板/编辑器渲染检查
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json

# 开发热重载模式或本地安装
orca plugin dev load . --approve <fingerprint>
# 或直接安装到 Orca：
orca plugin install . --approve <fingerprint>
```

### 快捷键与命令面板

| 快捷键 | 命令 ID | 说明 |
| --- | --- | --- |
| `Mod+Shift+U` | `token-pulse.refresh` | 立即清空增量缓存并重新扫描全机所有 Agent 用量 |
| — | `token-pulse.showSummary` | 查看实时 `tok/s` 与今日/区间全机 Token 消耗摘要（点击状态栏亦可触发） |
| — | `token-pulse.resetPeak` | 重置最高峰值 `tok/s` 统计水位，从下一回合重新记录峰值 |

若需打开宽屏可视化遥测看板，可在右侧栏 Token Pulse 面板点击 **「保存宽屏看板 (.token-pulse.json)」**，或在工作区通过新建文件菜单选择 **「新建 Token Pulse 算力遥测看板」**。

---

## 许可证

本项目基于 [MIT License](LICENSE) 开源，Copyright (c) 2026 KumoPixel Studio。
