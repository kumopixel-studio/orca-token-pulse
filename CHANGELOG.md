# Changelog

## v1.0.0 (2026-12-30)

- **全机多 Agent 实时 `tok/s` 脉搏与 Token 统计引擎**：
  - 支持精确度量实时 60s 滑动窗口 `Output tok/s`、加权均值、P50 中位数、P95、最高峰值 `tok/s`、含预填充总吞吐 `Total tok/s`，以及支持 `firstToken` 数据源（如 OpenCode）的 **TTFT（首字延迟）与纯流式解码 `tok/s`**。
  - 原生支持只读增量解析（基于 `mtimeMs + size` 水位缓存）：
    - **Claude Code**（`~/.claude/projects/**/*.jsonl`、`$CLAUDE_CONFIG_DIR`，自动合并同 `requestId` 流式块并按用户/工具回合计算推理耗时）
    - **OpenAI Codex**（`~/.codex/sessions`、`archived_sessions`、`$CODEX_HOME`，优先提取工具执行前的 `token_usage_record` 剥离 Shell 执行耗时，并自动将 `input_tokens` 拆分为非缓存新输入与缓存命中）
    - **Google Gemini CLI & Antigravity**（本地 `transcript.jsonl` 含子 Agent 步骤耗时与 `chats/session-*.json`）
    - **OpenCode**（只读模式增量查询 `opencode.db` `session_message` 表及 JSON 存储）
    - **Pi / Oh-My-Pi**（`~/.pi/agent/sessions/**/*.jsonl`）
    - **VS Code / Cursor / Windsurf 插件 Agent**（Cline、Roo Code、Kilo Code 本地 `tasks/*/ui_messages.json`）
    - **WSL 跨系统自动发现**（Windows 上自动只读扫描活跃 WSL 发行版主目录下的上述全部 Agent）
    - **Orca 官方会话历史去重补充**（通过 `agent.listSessions` 补充 Copilot、Grok、Kimi、Qwen 等其他 Agent 总 Token，并按 UUID 自动去重）
    - **OpenTelemetry / 自定义 JSONL 目录**（支持 `gen_ai.usage.*` 标准字段）
- **严格软件条款与隐私合规架构**：
  - 零外部网络请求、零私有 Web 接口抓取、零 OAuth / Cookie 令牌重放、零抓包注入。
  - 文件系统级硬拦截所有凭证与密钥文件（`auth.json`、`.credentials*`、`*secret*`、`*cookie*`、`state.vscdb`、`*.enc`、`*.sealed` 等）。
  - 即时丢弃全部对话文本与代码内容，仅聚合数值型计数器、模型名与耗时，并提供按软件独立开关与审计清单。
- **多形态 Orca 原生交互界面**：
  - 底部状态栏实时跳动指示器（`token-pulse-meter`）。
  - 右侧栏无构建步骤声明式组件面板（脉搏总览 / 多维排行 / 会话检索 / 合规审计四页签，支持一键导出 CSV）。
  - `.token-pulse.json` 宽屏 SVG 可视化遥测看板自定义编辑器与新建文件模板。
