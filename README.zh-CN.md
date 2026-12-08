<div align="center">

# Plexus

**通用原生 Agent Harness 多模式编排控制面**

[English](README.md) | [简体中文](README.zh-CN.md)

[![版本](https://img.shields.io/badge/version-v0.1.1-E8913A?style=flat-square)](https://github.com/wuliRothschild/Plexus/releases/tag/v0.1.1)
[![许可证](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](LICENSE)
[![技术栈](https://img.shields.io/badge/Node%2024%20%2B%20React%2019-Tauri%202-5BC67A?style=flat-square)](https://tauri.app)

</div>

---

## 简介

**Plexus** 是一个面向多智能体协作的统一编排控制面与桌面工作台，支持在**真实原生 Agent Harness** 中调度和混搭异构 AI 编程代理——绝不另起炉灶重造套壳工具循环。

每一个工作流节点、看板工作代理与团队角色都运行在目标 Harness 原生环境内（完整保留其系统提示词、工具链、Skills、MCP、上下文压缩与沙箱边界）。Plexus 负责任务编排、通过内嵌本地多协议网关安全注入外部模型、基于 WAL SQLite 持久化事件与会话转录，并提供统一的桌面端 / Web 控制台、薄封装 MCP 服务器以及 SEP-1865 交互式卡片。

## 三大编排模式

- **动态工作流（Dynamic Workflows, `.dwf.ts`）**
  - 使用带类型约束的 TypeScript 编写工作流 DAG，支持 `agent()`、`phase()`、并行扇出、`within()` 并发/资源池、`ask<T>()` 结构化 Schema 校验与自动修复/追问、`report()` 阶段汇报、版本化 `artifact.*` 产物发布（`metrics` / `board` / `table` / `chart` / `markdown` / `file`），以及运行中可由人工或主代理动态补全的 `hole<T>()` 留白节点。
  - 基于 SQLite 持久化日志实现确定性重放、原地 `resume` / `amend`、单代理级提供方异常隔离（`content_blocked` / `usage_limit` / `transient` 及零工具配额横幅检测，不影响同组健康并发代理）、无响应轮次幂等重试，以及运行中实时调节并发度与模型策略。
- **看板集群（Kanban Swarm）**
  - 共享任务看板，支持原子级 Worker 租约、验收标准、Git worktree 隔离模式（`inherit` / `share` / `branch`）、`@mention` 响应式消息路由，以及基于 Pointer Events 的跨列/同列顺滑拖拽排序。
- **团队协作流水线（Teamwork）**
  - 开放式 N 阶段多角色工程交付流水线（`StageSpec[]`）、显式门禁审批（`request_gate_approval`）、`loop_back` 回退流转与可选规范体系集成。

## 核心能力

- **严格的模型—运行时主权与通用接入**
  - 通用 **ACP（Agent Client Protocol）** stdio 驱动（`AcpHarnessAdapter`），可对接任意支持 ACP 的原生 Agent Harness（如 Kimi Code、Hermes Agent、Claude Code、Codex、OpenCode、Gemini CLI 等）。
  - 内置 **ZCode** `app-server` 原生驱动（`ZCodeAppServerHarnessAdapter`）与 **Antigravity** 适配器 / Sidecar 插件（`adapters/antigravity`）。
  - 通用 **MCP Worker-Pull** 桥（`HostPullBridge` / `plexus_session`），支持任意 MCP 宿主使用自身原生子代理认领并交付任务。
- **内嵌本地多协议模型路由网关**
  - 挂载于 `PlexusDaemon` 内部 `/gateway/:providerId/*`。
  - 按会话签发一次性本地临时令牌注入子进程环境变量，**上游真实 API Key 绝不暴露给子进程**。
  - 支持同协议透明转发与跨协议转换（`OpenAI` ↔ `Anthropic` / `Responses` / `Gemini`）。
- **四层零残留跨运行时切模**
  - 级联 **目标运行时 → 可用模型 → 推理强度** 选择器（`GET /api/models/catalog`），动态发现 CLI/配置中的可用模型，仓库零硬编码。
  - 运行中切模自动中断当前轮次、清除待确认升级横幅、回滚未提交文件改动（隐藏 Git 检查点或非 Git 独占文件备份）、仅清理 Plexus 自有临时原生会话文件，并即刻在新模型/运行时上无缝重跑。
- **一体化桌面工作台、Web UI 与薄 MCP 服务**
  - 浮动三栏布局支持 `20%–80%` 手动拖拽调宽、SVG 水平地铁图运行画布、实时会话转录检视器（Markdown、代码 diff、思考过程、工具调用、`/skill` 指令、图片/文件附件）、统一「待我处理」收件箱（支持回复与忽略升级）、明暗主题及三档动效（`full` / `subtle` / `reduced`）。
  - 支持基于系统注册 URI 协议的原生客户端会话一键直达。
  - 薄封装 stdio MCP 服务器（`packages/mcp`，≤ 300 行，7 个工具 + SEP-1865 单文件 HTML 卡片）。

## 架构概览

```text
+---------------------------------------------------------------------------+
|               Plexus 控制面 (Daemon + Web/Tauri + MCP)                    |
|  [Workflow DAG]  [Kanban Swarm]  [Teamwork 门禁]  [本地多协议模型网关]     |
|   WAL SQLite 日志 · EventBus (SSE/WS) · InteractionStore · TurnRollback   |
+-----------------------------+----------------------------+----------------+
                              |                            | 按会话临时令牌
          100% 真实原生 Agent Harness 执行层                | /gateway/:id/*
        +---------------------+---------------------+      v
        v                                           v
+-------------------------------+     +-------------------------------------+
|     通用 ACP / App-Server     |     |             宿主原生桥              |
|  - Kimi Code / Hermes Agent   |     |  - Antigravity 适配器与 Sidecar     |
|  - ZCode / Claude Code        |     |  - MCP Worker-Pull（任意 MCP 宿主） |
|  - Codex / OpenCode 等        |     |                                     |
+-------------------------------+     +-------------------------------------+
```

## 仓库结构

| 路径 | 包 / 应用 | 说明 |
| --- | --- | --- |
| `packages/protocol` | `@plexus/protocol` | 浏览器安全的 Zod 协议契约、模型标识解析、运行时错误与横幅分类器 |
| `packages/workflow-engine` | `@plexus/workflow-engine` | `.dwf.ts` 编译器、因果图分析器、确定性 DAG 引擎与 UI 纯投影 |
| `packages/workflow-sandbox` | `@plexus/workflow-sandbox` | 编译后工作流脚本的隔离执行运行时 |
| `packages/core` | `@plexus/core` | `PlexusDaemon`、SQLite 存储、EventBus、`ModelGateway`、ACP/ZCode 驱动与三种编排模式 |
| `packages/mcp` | `@plexus/mcp` | 薄封装 stdio MCP 服务器（≤ 300 行，7 工具，SEP-1865 UI 资源） |
| `packages/cli` | `@plexus/cli` | CLI 入口（`daemon`、`workflow`、`kanban`、`team`、`message`、`plugin install`） |
| `packages/ui` | `@plexus/ui` | 共享 React 19 UI 组件库（地铁图时间线、会话检视器、看板、收件箱、设置） |
| `packages/skills` | `@plexus/skills` | 内置编排技能（`plexus-dynamic-workflow`、`plexus-kanban-swarm`、`plexus-teamwork`） |
| `adapters/antigravity` | `@plexus/adapter-antigravity` | Antigravity L1 运行时驱动与 L2 插件 / Sidecar 桥接 |
| `apps/web` | `@plexus/web` | Vite + React 19 独立 Web 控制台与单文件 SEP-1865 卡片 |
| `apps/desktop` | `plexus-desktop` | Tauri 2 原生桌面壳（`src-tauri`） |
| `docs/` | 架构文档 | 架构决策记录（`docs/decisions-harness-architecture.md`） |

## 快速开始

### 方式一：直接下载预编译程序（Windows x64）

1. 前往 [Releases](https://github.com/wuliRothschild/Plexus/releases/tag/v0.1.1) 页面下载 `Plexus-v0.1.1-windows-x64.exe`。
2. 搭配本地守护进程运行时需具备 **Node.js `>= 24`**（如需完整 CLI / MCP / 插件安装体验，建议使用下方源码构建方式）。
3. 启动后在「模型与运行时」页面按需添加本地模型提供方与 Agent Harness（默认配置完全为空，无任何硬编码密钥或私有路径）。

### 方式二：从源码构建

**环境要求**：Node.js `>= 24`、`pnpm`（`12.x`）；构建桌面端另需 Rust stable 工具链与 [Tauri 2 系统依赖](https://v2.tauri.app/start/prerequisites/)。

```bash
git clone https://github.com/wuliRothschild/Plexus.git
cd Plexus
pnpm install

# 全工作区构建与类型检查
pnpm build
pnpm typecheck

# 运行全量测试
pnpm test
pnpm test:e2e
pnpm test:desktop

# 开发模式启动守护进程与 Web 控制台
pnpm dev:daemon
pnpm dev:web

# 安装 Antigravity 插件
node packages/cli/dist/index.js plugin install antigravity

# 构建 Tauri 桌面端 Release 可执行文件
pnpm build:desktop
```

## 安全与隐私说明

- 默认 `harnesses.json` 与 `providers.json` 均为空；提供方配置与 API 密钥仅保存在用户本机配置或环境变量中，经由 `ModelGateway` 路由时不会将上游密钥写入子进程环境。
- 本地守护进程仅监听回环地址（`127.0.0.1`），并使用存储于 `PLEXUS_HOME` 数据目录下的独立 Bearer Token 鉴权。
- 上游运行时权限边界与风险声明详见 [NOTICE.md](NOTICE.md)。

## 致谢

Plexus 的构建与设计得益于以下优秀项目的代码与理念启发：

- **[ZCode](https://github.com/zai-org/ZCode)**（Apache-2.0，`v4.0.0`）— 提供了集成于 `packages/workflow-engine`、`packages/workflow-sandbox` 与 `packages/ui` 的 Dynamic Workflow 编译器、确定性重放引擎、隔离沙箱运行时与地铁图时间线投影（完整归属与声明见 [NOTICE.md](NOTICE.md)）。
- **[Hermes Agent](https://github.com/NousResearch/hermes-agent)**（MIT）— 为代理式 Harness 协作范式、跨运行时编排体验与自主子代理协同提供了重要启发。
- **Antigravity（`agy`）** — 为 **看板（Kanban）**、**集群（Swarm）** 与 **团队协作（Teamwork）** 多代理编排模式以及浮动多栏工作台交互体验提供了重要灵感。

## 许可证

本项目基于 **Apache License 2.0** 开源，完整条款与第三方归属声明详见 [LICENSE](LICENSE) 与 [NOTICE.md](NOTICE.md)。
