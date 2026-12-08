# 架构决策记录：通用原生 Agent Harness 编排控制面（方案 A）

## 状态
已采纳（2026-12-05）

## 第一性原理与核心目标
1. **Plexus 的唯一职责**：作为统一的多模式编排控制面与外观/模型配置 UI（Dynamic Workflow DAG、Kanban Swarm、Teamwork 阶段门禁与模型路由配置）。
2. **原生级执行原则**：所有工作流节点、子代理与协同会话必须在真实 Agent Harness 内部运行（保留目标 Harness 原生的系统提示词、工具链、Skills、MCP、上下文压缩与沙箱边界），而非在 Plexus 内重新造一个套壳工具循环。
3. **跨 Harness 通用接入**：不绑死某一个特定客户端，任何支持标准协议或 MCP 接入的 Agent Harness 都可作为执行后端挂载、切换与混搭使用。

## 架构选型对比与决策

采用 **方案 A：通用 ACP 原生驱动 + 宿主原生桥（MCP Worker-Pull）+ 嵌入式本地多协议模型路由网关**：

```text
+---------------------------------------------------------------------------+
|                   Plexus (Control Plane + UI + Model Router)              |
|  [Workflow DAG]  [Kanban Swarm]  [Teamwork Gates]  [Local Model Gateway]  |
+-----------------------------+----------------------------+----------------+
                              |                            |
        +---------------------+---------------------+      | 按会话注入临时令牌与
        | 原生执行层（100% 真实 Agent Harness）      |      | /gateway/:providerId
        v                                           v      v
+-------------------------------+     +-------------------------------------+
| 1. 通用 ACP 驱动 (stdio RPC)  |     | 2. 宿主原生桥                       |
|  - Kimi Code / Hermes Agent   |     |  - Antigravity: ConversationService |
|  - Claude Code / Codex        |     |    + MCP Worker-Pull                |
|  - OpenCode / Gemini CLI 等   |     |  - 任意支持 MCP 的宿主 (Swarm/看板) |
+-------------------------------+     +-------------------------------------+
```

### 核心组件职责
1. **通用 ACP 原生驱动 (`AcpHarnessAdapter`)**：通过标准 Agent Client Protocol (JSON-RPC 2.0 over stdio) 与任何支持 ACP 的真实 Agent Harness 通信（`initialize` -> `session/new` -> `session/prompt`，处理 `session/update` 流式增量、`session/request_permission` 与工作区限域文件读写），彻底摆脱对特定客户端的私有耦合。
2. **嵌入式本地模型路由网关 (`ModelGateway`)**：挂在 `PlexusDaemon` 内部 `/gateway/:providerId/*`，按会话签发一次性本地临时令牌并注入子进程环境变量（`OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` / `GEMINI_API_BASE_URL`）。支持同协议透明转发与 OpenAI ↔ Anthropic / Responses / Gemini 协议转换，使用户在 Plexus UI 配置的所有外部模型可注入开放型真实 Harness 原生执行，且上游密钥绝不落盘到子进程环境。
3. **宿主原生桥 (`HostPullBridge` + `AntigravityHarnessAdapter`)**：
   - `HostPullBridge` 通过 MCP 工具 `plexus_session`（`list_jobs` / `claim_job` / `complete_job`）允许任意具备 MCP 能力的宿主借助自身原生 `invoke_subagent`/`swarm` 拉取并完成工作流/看板任务。
   - `AntigravityHarnessAdapter` 通过官方文档化的 Connect HTTP+JSON（`ConversationService`）与 `agy` CLI 运行 Antigravity 原生模型会话。

## 已否决方案及原因
- **方案 B（自建/内置简易 Runtime 模式卡为主或兜底路径）**：会形成两套执行语义并引入维护分叉，与「会话全走真实 Agent Harness」目标冲突，已彻底摒弃。
- **方案 C（纯 MCP 反向编排、Plexus 零拉起进程）**：无法将用户在 Plexus 配置的外部模型注入真实执行体，且 `.dwf.ts` 动态工作流无法脱离活跃对话轮次独立自动推进。

## 硬边界与通用性约束
- **仓库零硬编码与零私有路径**：默认 `harnesses.json` 为空，不在源码中写入特定厂商预设或个人本机路径；用户在「设置」中按环境自由添加/探测/设默认。
- **不改写宿主二进制或私有网络证书**：Antigravity 原生模型直接由 Antigravity 宿主运行；用户在 Plexus 配置的第三方模型通过本地模型网关自动路由到用户指定的支持外部模型的 ACP 原生 Harness 执行。
