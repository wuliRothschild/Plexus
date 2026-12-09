<div align="center">

<img src="docs/assets/plexus-logo.svg" width="80" height="80" alt="Plexus Logo" />

# Plexus

原生 Agent Harness 编排控制面与桌面工作台

[English](README.md) | [简体中文](README.zh-CN.md)

[![版本](https://img.shields.io/badge/version-v0.1.2-E8913A?style=flat-square)](https://github.com/wuliRothschild/Plexus/releases/tag/v0.1.2)
[![许可证](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](LICENSE)
[![技术栈](https://img.shields.io/badge/Node%2024%20%2B%20React%2019-Tauri%202-5BC67A?style=flat-square)](https://tauri.app)

</div>

<p align="center">
  <img src="docs/assets/plexus-preview.png" alt="Plexus 桌面工作台界面预览" width="100%" />
</p>

## 简介

Plexus 用于在本地统一调度多个原生 Agent Harness，协同完成复杂编程与多步工程任务。工作流节点、看板工作代理与团队角色都直接在目标 Harness 原生环境里运行，保留各自原生的系统提示词和工具链，原有的 Skills、MCP 配置、上下文压缩与沙箱边界也照常生效。

本地守护进程（`PlexusDaemon`）负责调度执行，通过内置多协议模型网关向子进程注入外部模型，用 WAL 模式 SQLite 持久化全部事件与会话记录。对外提供 Tauri 2 桌面工作台和 Web 控制台，同时暴露轻量 stdio MCP 服务器与 SEP-1865 交互式卡片。

## 编排模式

### 动态工作流（`.dwf.ts`）

动态工作流使用带类型检查的 TypeScript 脚本编写，由编译器转为因果有向无环图（DAG）。脚本里用 `phase()` 划分阶段，用 `agent()` 创建子代理并做并行扇出，共享并发上限由 `within()` 约束。结构化输出交给 `ask<T>()` 校验并在格式不符时自动修复；阶段进度通过 `report()` 流式记录，版本化产物由 `artifact.*` 发布（支持 `metrics`、`board`、`table`、`chart`、`markdown` 和 `file`），需要人工或主代理介入时可插入 `hole<T>()` 留白，确认后再原地续跑。

所有执行事件写入 SQLite，支持确定性重放与原地 `resume` 或 `amend`。上游遇到内容拦截（`content_blocked`）或额度耗尽（`usage_limit`），以及瞬时网络错误和纯文本配额提示时，异常只隔离在出错的单个子代理，同阶段其余健康代理继续推进。无响应轮次重试会原地重发，不会重复堆叠提示词；并发上限与子代理默认模型也能在运行过程中随时调整。

### 看板集群（Kanban Swarm）

看板模式面向多代理并行分工，支持原子级 Worker 租约与验收条件清单，提供三种 Git worktree 隔离模式（`inherit`、`share` 与 `branch`），并结合 `@mention` 代理间消息和基于 Pointer Events 的卡片跨列拖拽排序。

### 团队协作流水线（Teamwork）

团队模式支持自定义 N 阶段交付流程（`StageSpec[]`）和自定义领域角色名单，配合显式验证闸口审批（`request_gate_approval`）与 `loop_back` 回退流转，并可按需接入 OpenSpec、Markdown 文档或直接无规范模式。

## 运行时与界面设计

### 原生 Harness 驱动与本地模型网关

Plexus 提供三条运行时接入路径：通用 ACP（Agent Client Protocol）stdio 驱动（`AcpHarnessAdapter`）可对接 Kimi Code、Hermes Agent 与 Claude Code，也兼容 Codex、OpenCode 和 Gemini CLI；原生适配器内置了 ZCode（`app-server` stdio）和 Antigravity（L1 Connect 驱动与 L2 Sidecar 插件）；通用 MCP Worker-Pull 桥（`plexus_session`）则允许任意 MCP 宿主用自身子代理认领并交付任务。

用户配置的外部模型提供方经由 `PlexusDaemon` 内部 `/gateway/:providerId/*` 路由。子进程只拿到按会话签发的一次性本地临时令牌，真实上游 API Key 不会写入子进程环境。网关支持同协议透传，也能在 OpenAI、OpenAI Responses、Anthropic 和 Gemini 协议之间做转换。

### 跨运行时切模

级联选择器（`GET /api/models/catalog`）直接从本机 CLI 与配置文件动态扫描运行时、可用模型和推理强度，代码库里没有任何硬编码配置。运行中切换模型或运行时，系统先中断当前轮次并清理关联的待确认提示，再用隐藏 Git 检查点或独立文件备份回滚未提交改动，删除 Plexus 自建的临时原生会话文件后，直接在目标运行时上续跑该步骤。

### 统一工作台与桌面壳

全部七个视图（工作流、待我处理、看板、团队、会话、模型与运行时、设置）共用一套界面组件，包含磨砂顶栏与可折叠面板，并统一接入带右上角条纹三角拖拽角标的展示视口和靠近浮现的覆盖式滚动条。三栏布局支持 20% 到 80% 手动拖拽调宽，工作流卡片支持右键菜单与原地重命名，提供石板钛灰、深邃曜石与明净浅色三套主题和三档动效（`full`、`subtle`、`reduced`），同时支持通过系统协议直达原生客户端会话窗口。

Tauri 2 桌面端通过 `tauri-plugin-single-instance` 保证单实例运行，重复点击快捷方式只会唤起并聚焦已有窗口，不会出现多窗口或多个托盘图标。从托盘菜单点击退出时，窗口与托盘图标立即隐藏移除，守护进程清理在后台线程幂等执行，避免界面卡顿。

## 架构概览

```text
+-------------------------------------------------------------------------+
|               Tauri 2 桌面端  /  Web 控制台  /  SEP-1865 卡片             |
+------------------------------------+------------------------------------+
                                     | HTTP + SSE + WS (127.0.0.1)
                                     v
+-------------------------------------------------------------------------+
|                       PlexusDaemon (@plexus/core)                       |
|  - 动态工作流引擎（.dwf.ts 编译器、隔离沙箱、SQLite 事件日志）             |
|  - 看板集群（原子租约、Git worktree）与团队协作（N 阶段流水线）            |
|  - EventBus、待我处理收件箱（InteractionStore）、会话转录存储              |
|  - 内嵌多协议模型网关（/gateway/:providerId/*，会话级临时令牌）            |
+---------------------+-----------------------------------+---------------+
                      |                                   |
                      v                                   v
+-------------------------------+     +-----------------------------------+
|     通用 ACP / App-Server     |     |             宿主原生桥              |
|  - Kimi Code / Hermes Agent   |     |  - Antigravity 适配器与 Sidecar    |
|  - ZCode / Claude Code        |     |  - MCP Worker-Pull（任意 MCP 宿主） |
|  - Codex / OpenCode 等        |     |                                   |
+-------------------------------+     +-----------------------------------+
```

## 仓库目录

| 路径 | 包 / 应用 | 说明 |
| --- | --- | --- |
| `packages/protocol` | `@plexus/protocol` | 浏览器安全的 Zod 契约、模型标识解析与运行时错误分类器 |
| `packages/workflow-engine` | `@plexus/workflow-engine` | `.dwf.ts` 编译器、因果图构建器、确定性 DAG 引擎与 UI 纯投影 |
| `packages/workflow-sandbox` | `@plexus/workflow-sandbox` | 编译后工作流脚本的隔离执行运行时 |
| `packages/core` | `@plexus/core` | `PlexusDaemon`、SQLite 存储、EventBus、`ModelGateway`、ACP/ZCode 驱动与编排服务 |
| `packages/mcp` | `@plexus/mcp` | 轻量 stdio MCP 服务器（300 行以内，7 个工具，SEP-1865 UI 资源） |
| `packages/cli` | `@plexus/cli` | 命令行入口（`daemon`、`workflow`、`kanban`、`team`、`message`、`plugin install`） |
| `packages/ui` | `@plexus/ui` | 共享 React 19 组件库（工作流画布、会话检视器、看板、团队、待我处理、设置） |
| `packages/skills` | `@plexus/skills` | 内置编排技能（`plexus-dynamic-workflow`、`plexus-kanban-swarm`、`plexus-teamwork`） |
| `adapters/antigravity` | `@plexus/adapter-antigravity` | Antigravity L1 运行时驱动与 L2 插件 / Sidecar 桥 |
| `apps/web` | `@plexus/web` | Vite + React 19 独立 Web 控制台与单文件 SEP-1865 卡片 |
| `apps/desktop` | `plexus-desktop` | Tauri 2 原生桌面壳（`src-tauri`） |
| `docs/` | 文档与素材 | 架构决策记录（`docs/decisions-harness-architecture.md`）、图标与界面预览图 |

## 快速开始

### 下载预编译程序（Windows x64）

1. 前往 [v0.1.2 Release](https://github.com/wuliRothschild/Plexus/releases/tag/v0.1.2) 下载 `Plexus-v0.1.2-windows-x64.exe`。
2. 搭配本地守护进程运行需要本机装有 Node.js 24 或更高版本（如需完整 CLI、MCP 和插件安装，建议按下方步骤从源码构建）。
3. 打开软件后在「模型与运行时」页面添加自己的模型提供方与 Agent Harness，默认配置为空，不含任何预置密钥或本机路径。

### 从源码构建

环境要求为 Node.js `>= 24` 与 `pnpm`（`12.x`），构建桌面端还需 Rust stable 工具链和 [Tauri 2 系统依赖](https://v2.tauri.app/start/prerequisites/)。

```bash
git clone https://github.com/wuliRothschild/Plexus.git
cd Plexus
pnpm install

# 全工作区构建与类型检查
pnpm build
pnpm typecheck

# 运行单元测试、端到端测试与桌面端测试
pnpm test
pnpm test:e2e
pnpm test:desktop

# 开发模式启动守护进程与 Web 控制台
pnpm dev:daemon
pnpm dev:web

# 安装 Antigravity 插件
node packages/cli/dist/index.js plugin install antigravity

# 构建 Tauri 桌面端 Release 程序
pnpm build:desktop
```

## 安全与隐私

默认的 `harnesses.json` 和 `providers.json` 为空。模型 API Key 保存在用户本机配置或环境变量中，经过 `ModelGateway` 路由时会换发会话级临时令牌，不会把真实密钥暴露给子进程。

守护进程 HTTP、SSE 与 WebSocket 接口仅绑定本机回环地址（`127.0.0.1`），并使用 `PLEXUS_HOME` 目录下的独立 Bearer Token 鉴权。上游运行时的权限边界与数据流说明见 [NOTICE.md](NOTICE.md)。

## 致谢

Plexus 的核心实现与交互思路参考了三个上游项目。

- [ZCode](https://github.com/zai-org/ZCode)（Apache-2.0，`v4.0.0`）：Dynamic Workflow 编译器、确定性重放引擎与隔离沙箱运行时来自上游 ZCode，地铁图时间线投影也源自该项目，分别集成在 `packages/workflow-engine`、`packages/workflow-sandbox` 和 `packages/ui` 中（完整声明见 [NOTICE.md](NOTICE.md)）。
- [Hermes Agent](https://github.com/NousResearch/hermes-agent)（MIT）：代理式 Harness 协作范式与多代理分工体验的参考来源。
- Antigravity（`agy`）：看板（Kanban）、集群（Swarm）与团队协作（Teamwork）多代理编排模式以及多栏工作台交互的灵感来源。

## 许可证

本项目采用 Apache License 2.0 开源，完整条款与第三方声明见 [LICENSE](LICENSE) 和 [NOTICE.md](NOTICE.md)。
