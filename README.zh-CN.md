<div align="center">

<img src="docs/assets/plexus-logo.svg" width="80" height="80" alt="Plexus Logo" />

# Plexus

原生 Agent Harness 编排控制面与桌面工作台

[English](README.md) | [简体中文](README.zh-CN.md)

[![版本](https://img.shields.io/badge/version-v0.1.6-E8913A?style=flat-square)](https://github.com/wuliRothschild/Plexus/releases/tag/v0.1.6)
[![许可证](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](LICENSE)
[![技术栈](https://img.shields.io/badge/Node%2024%20%2B%20React%2019-Tauri%202-5BC67A?style=flat-square)](https://tauri.app)

</div>

<p align="center">
  <img src="docs/assets/plexus-demo.gif" alt="Plexus v0.1.6 全流程编排演示" width="100%" />
</p>

## 简介

Plexus 用于在本地统一调度多个原生 Agent Harness，协同完成复杂编程与多步工程任务。工作流节点、看板工作代理、群聊原生成员、团队角色与桥接子代理都直接在目标 Harness 原生环境里运行，保留各自原生的系统提示词和工具链，原有的 Skills、MCP 配置、上下文压缩与沙箱边界也照常生效。

本地守护进程（`PlexusDaemon`）负责调度执行，通过内置多协议模型网关向子进程注入外部模型，将 Plexus 拉起的子代理会话存储与原生客户端界面完全隔离，用 WAL 模式 SQLite 持久化全部事件与会话记录，对外提供 Tauri 2 桌面工作台、Web 控制台、轻量 stdio MCP 服务器与 SEP-1865 交互式卡片。

## 编排模式

### 多运行时群聊（`plexus-group`）

群组模式将已有的原生 Agent Harness 会话（覆盖 Codex、DeepSeek Harness、Antigravity、ZCode、Kimi Code、Claude Code、Hermes Agent 和 OpenCode）拉入同一协作群聊，支持 `@成员`、`@前缀`、`@全体` / `@all` 与 `@#频道` 实时唤醒，提供成员原地重命名与移出、滑动窗口防循环护栏（`BotLoopGuard`）以及 1:1 绑定的共享看板。删除群组时会同步级联清理其专属看板与群组镜像会话，同时保证底层原生客户端会话本体不受影响。

所有群成员严格限定为原生会话，Plexus 不对其施加任何权限或能力限制（`nativeUnrestricted: true`）。Codex 成员在每轮回复结束后立即释放空闲 `app-server` 句柄，避免并发唤醒争抢线程写锁。群组与独立会话完全共用同一套多模态输入器与消息原语：支持 `/skill` 补全与目录选择、`Ctrl+V` 贴图、图片与文本/二进制文件上传（托管暂存于 `<PLEXUS_HOME>/group-attachments/`，随群删除自动级联清理）、点击大图灯箱预览，以及流式折叠思考过程与工具调用卡片。

### 通用子代理桥（`plexus-bridge`）

`BridgeService` 允许任意宿主代理或终端用户无需编写工作流脚本，直接跨已配置 Harness 执行单次 `run`，并对子代理进行派生、引导、原生分支（`fork`）、主动唤醒（`wake`）、续跑、查看、通讯、结构化多题答复、审批、合并和取消。任务支持独立 Git worktree 隔离（`worktree` / `share`）与原子补丁合并（`merge` 支持 `dryRun`、`apply` 与 `discard`）、批量 `wait`（`waitAll` 与 `includeResults`）、同运行时原生无损分支（Codex `thread/fork`、ACP/ZCode `session/fork`、Claude `--fork-session`）与跨运行时 `ContextHandoff` 兜底、跨驱动阻塞式与非阻塞式结构化提问双端原子结算（覆盖 Codex `item/tool/requestUserInput` 与 `agentMessage.questions`、Claude `AskUserQuestion`、ACP `elicitation/create`、ZCode `interaction/requestUserInput`，父代理与「待我处理」均可作答）、层级任务树、单调递减权限分级（`read` < `work` < `full`）、不消耗游标的 `wait` 与精确一次 `inbox` 投递、同级 `tell` 通信、断线或残缺输出自动续跑，以及主代理工作区 `cwd` 自动对齐。

默认子代理路由（`native`、`plexus_default`、`plexus_only`）完全通过宿主原生生命周期 Hooks（`SessionStart`、`PreToolUse` 与 DSH Cordis 中间件）实现，内置 `PLEXUS_BRIDGE_TASK_ID` 防递归保护，绝不修改用户任何 `AGENTS.md` 或 `CLAUDE.md`。

### 动态工作流（`.dwf.ts`）

动态工作流使用带类型检查的 TypeScript 脚本编写，由编译器转为因果有向无环图（DAG）。脚本里用 `phase()` 划分阶段，用 `agent()` 创建子代理并做并行扇出，共享并发上限由 `within()` 资源池约束。结构化输出交给 `ask<T>()` 校验并在格式不符时自动修复；阶段进度通过 `report()` 流式记录，版本化产物由 `artifact.*` 发布（支持 `metrics`、`board`、`table`、`chart`、`markdown` 和 `file`），需要人工或主代理介入时可插入 `hole<T>()` 留白，确认后再原地续跑。

所有执行事件写入 SQLite，支持零探针原地 `resume` 或 `amend`（不探测无关离线运行时）。上游遇到内容拦截（`content_blocked`）、额度耗尽（`usage_limit`）、瞬时网络或 CLI 启动鉴权失败以及纯文本配额提示时，异常只隔离在出错的单个子代理，同阶段其余健康代理继续推进。每条工作流与待审批草稿均通过 `HostBridgeRegistry` 与事务性 Outbox 绑定到唯一权威主会话（`OwnerTarget`，严格禁止跨宿主回退），支持运行中/暂停态热切换主会话（`PATCH /api/workflows/:runId/owner`、MCP `set_owner`、CLI `workflow set-owner` 与界面「切换主会话」弹窗），并支持高达 512 步、256 条车道与 128 个阶段投影及运行时兜底合成。

### 看板集群（Kanban Swarm）

看板模式面向多代理并行分工，支持原子级 Worker 租约与验收条件清单，提供三种 Git worktree 隔离模式（`inherit`、`share` 与 `branch`），支持看板重命名与删除，并结合 `@mention` 代理间消息和基于 Pointer Events 的卡片跨列拖拽排序。

### 团队协作流水线（Teamwork）

团队模式支持自定义 N 阶段交付流程（`StageSpec[]`）和自定义领域角色名单，配合显式验证闸口审批（`request_gate_approval`）、`loop_back` 回退流转与流水线重命名/删除，并可按需接入 OpenSpec、Markdown 文档或直接无规范模式。

## 运行时与界面设计

### 原生 Harness 驱动、会话隔离与本地模型网关

Plexus 内置多类原生驱动：通用 ACP stdio 驱动（`AcpHarnessAdapter`，覆盖 DeepSeek Harness、Kimi Code、Hermes Agent、OpenCode、Gemini CLI）、`codex-app-server`（`CodexAppServerHarnessAdapter`）、`claude-stream-json`（`ClaudeStreamJsonHarnessAdapter`）、`zcode-app-server`、Antigravity（官方 `agy acp` L1 原地续跑驱动与 L2 Sidecar 插件），以及通用 MCP Worker-Pull 桥（`plexus_session`）。

所有由 Plexus 派生托管的子代理会话均通过各 Harness 官方隔离接口（`--patch`、`ZCODE_SESSION_DB_PATH`、`--gemini-dir` + `--app-data-dir antigravity-plexus`、`CODEX_HOME`、`KIMI_CODE_HOME`、`CLAUDE_CONFIG_DIR`、`HERMES_HOME`、`XDG_DATA_HOME`）独立存放于 `<PLEXUS_HOME>/harness-state/<harnessId>/`，不会污染原生客户端会话列表，同时可在 Plexus 内完整查看与续跑。

用户配置的外部模型提供方经由 `PlexusDaemon` 内部 `/gateway/:providerId/*` 路由，底层使用无 300 秒隐式超时上限的 HTTP/HTTPS 传输层，支持首字前瞬时断线自动重试与滑动窗口健康遥测。子进程只拿到按会话签发的一次性本地临时令牌，真实上游 API Key 不会写入子进程环境。每个模型条目支持单独配置上下文窗口、最大输出 Token、输入模态（`text`、`image`、`video`、`pdf`）、协议能力开关、有序自定义推理等级以及声明式 JSON 推理参数映射，覆盖 OpenAI、OpenAI Responses、Anthropic 与 Gemini 协议。

### 跨运行时切模

级联选择器（`GET /api/models/catalog`）直接从本机 CLI 与配置文件动态扫描运行时、可用模型和推理强度，代码库里没有任何硬编码配置。运行中切换模型或运行时，系统先中断当前轮次并清理关联的待确认提示，再用隐藏 Git 检查点或独立文件备份回滚未提交改动，删除 Plexus 自建的临时原生会话文件后，直接在目标运行时上续跑该步骤。

### 统一工作台与桌面壳

全部八个视图（工作流、待我处理、看板、群组、团队、会话、模型与运行时、设置）共用一套界面组件与多模态对话原语。界面包含磨砂顶栏、统一的一级导航计数、右上角内凹翡翠绿连接状态灯与单一运行中会话计数，以及统一的 `+ 新建` 菜单（支持工作流、会话、群组、看板与团队）。全部实体一致支持新建、重命名、删除与拖拽排序；会话里每一条用户消息、思考过程、模型回复与工具调用旁均可一键触发行内二次确认分支会话；视口配备可折叠面板、右上角条纹三角拖拽角标与靠近浮现的覆盖式滚动条。前端启动采用快照优先并从实时事件流尾部接入，结合已删除实体墓碑集避免重启重放历史事件。

三栏布局支持 20% 到 80% 手动拖拽调宽，卡片支持右键菜单与原地重命名，提供石板钛灰、深邃曜石与明净浅色三套主题和三档动效（`full`、`subtle`、`reduced`），同时支持通过系统协议直达原生客户端会话窗口。Tauri 2 桌面端通过 `tauri-plugin-single-instance` 保证单实例运行，在 Windows 无边框最大化时自动将窗口与 WebView 边界对齐显示器工作区；守护进程端口变更或重启时自动探测重连并保持界面状态不丢失；从托盘菜单退出时立即隐藏窗口与托盘图标，并在后台线程幂等清理守护进程，避免界面卡顿。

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
|  - 多运行时群聊（原生无限制成员、防循环护栏、统一多模态附件管线）          |
|  - 通用子代理桥（层级任务树、wait/inbox 游标、单调权限控制）               |
|  - 看板集群（原子租约、Git worktree）与团队协作（N 阶段流水线）            |
|  - EventBus、待我处理收件箱（InteractionStore）、会话转录存储              |
|  - 内嵌多协议模型网关（/gateway/:providerId/*，会话级临时令牌）            |
+---------------------+-----------------------------------+---------------+
                      |                                   |
                      v                                   v
+-------------------------------+     +-----------------------------------+
|      原生驱动与状态隔离        |     |             宿主原生桥              |
|  - Codex / Claude / ZCode     |     |  - Antigravity 适配器与 Sidecar    |
|  - DSH / Kimi Code / Hermes   |     |  - 原生 Hooks 与 Cordis 路由       |
|  - OpenCode / 通用 ACP        |     |  - MCP Worker-Pull（任意 MCP 宿主） |
+-------------------------------+     +-----------------------------------+
```

## 仓库目录

| 路径 | 包 / 应用 | 说明 |
| --- | --- | --- |
| `packages/protocol` | `@plexus/protocol` | 浏览器安全的 Zod 契约、模型标识解析、群组/桥接契约与错误分类器 |
| `packages/workflow-engine` | `@plexus/workflow-engine` | `.dwf.ts` 编译器、因果图构建器、确定性 DAG 引擎与 UI 纯投影 |
| `packages/workflow-sandbox` | `@plexus/workflow-sandbox` | 编译后工作流脚本的隔离执行运行时 |
| `packages/core` | `@plexus/core` | `PlexusDaemon`、SQLite 存储、EventBus、`ModelGateway`、原生驱动、会话隔离与编排服务 |
| `packages/mcp` | `@plexus/mcp` | 轻量 stdio MCP 服务器（300 行以内，9 个工具，SEP-1865 UI 资源） |
| `packages/cli` | `@plexus/cli` | 命令行入口（`daemon`、`spawn`/`wait`/`inbox`、`group`、`workflow`、`kanban`、`team`、`routing`、`plugin`） |
| `packages/ui` | `@plexus/ui` | 共享 React 19 组件库（工作流画布、群组、统一多模态会话输入器与消息原语、看板、团队、待我处理、设置） |
| `packages/skills` | `@plexus/skills` | 内置编排技能（`plexus-bridge`、`plexus-group`、`plexus-dynamic-workflow`、`plexus-kanban-swarm`、`plexus-teamwork`） |
| `adapters/antigravity` | `@plexus/adapter-antigravity` | Antigravity L1 运行时驱动与 L2 轻量回调 Sidecar 桥 |
| `adapters/kettu-plugin` | `plexus-kettu-bridge` | 官方 Kettu 桌面插件（`@kettuai/plugin-api`），提供回环唤醒回调、活跃会话同步与 Kettu MCP 接入 |
| `adapters/hosts` | 原生宿主插件 | 面向 Codex、ZCode、Kimi Code 与 DeepSeek Harness 的原生插件与路由接入清单 |
| `apps/web` | `@plexus/web` | Vite + React 19 独立 Web 控制台与单文件 SEP-1865 卡片 |
| `apps/desktop` | `plexus-desktop` | Tauri 2 原生桌面壳（`src-tauri`） |
| `docs/` | 文档与素材 | 架构决策记录（`docs/decisions-harness-architecture.md`）、图标与界面预览图 |

## 快速开始

### 下载预编译桌面端（Windows x64）

`Plexus-v0.1.6-windows-x64.exe` 为预编译的 Tauri 2 桌面客户端壳层（无需本机安装 Rust 工具链）。启动后会自动附着到已在运行的本地 `PlexusDaemon`，或通过 Node.js `>= 24` 拉起已构建的 Plexus CLI（`packages/cli/dist/index.js`）。

1. 安装 **Node.js 24+**，并准备好本地 CLI / 守护进程（连接已有 `PlexusDaemon`，或按下方步骤克隆仓库执行一次 `pnpm install && pnpm build` 生成 `packages/cli/dist/index.js`）。
2. 前往 [v0.1.6 Release](https://github.com/wuliRothschild/Plexus/releases/tag/v0.1.6) 下载 `Plexus-v0.1.6-windows-x64.exe`。
3. 按以下任一方式启动桌面端：
   - 先行启动本地守护进程（`node packages/cli/dist/index.js daemon start`）；
   - 在已构建的仓库目录内运行（自动发现 `packages/cli/dist/index.js`）；
   - 设置环境变量 `PLEXUS_DAEMON_SCRIPT` 指向已构建的 `packages/cli/dist/index.js`（或将构建好的 CLI 放置于可执行文件同级的 `cli/dist/index.js` / `resources/cli/index.js`）。
4. 验证连接状态：窗口顶栏连接指示灯变为已连接（绿色状态点），且 `node packages/cli/dist/index.js daemon status` 返回健康状态。
5. 打开「模型与运行时」页面添加自己的模型提供方与 Agent Harness，默认配置为空，不含任何预置密钥或本机路径。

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

# 构建去路径痕迹的 Tauri 桌面端 Release 程序并执行发布隐私审计
pnpm build:desktop
pnpm audit:release
```

### 接入本机宿主

完成构建后，在仓库根目录运行以下命令。安装器会解析本机 Node 和服务入口的绝对路径，使用期间请保留构建目录。

```sh
node packages/cli/dist/index.js plugin status
node packages/cli/dist/index.js plugin install all
node packages/cli/dist/index.js plugin status
```

`all` 处理已有用户目录的 Codex、ZCode、Kimi Code、DeepSeek Harness 和 Hermes Agent。单独安装时，将 `all` 换成 `codex`、`zcode`、`kimi-code`、`dsh` 或 `hermes`。Antigravity 与 Kettu 使用对应独立安装器（`plugin install antigravity` / `plugin install kettu`）。所有宿主共用同一份 MCP 服务端（注入 `PLEXUS_HOST` 与 `NODE_USE_ENV_PROXY=0`）、同一套 CLI 以及源自 `packages/skills/skills/` 的 5 个标准编排技能（`~/.agents/skills` 与各插件镜像严格一致）。安装器会保留已有服务参数；遇到同名冲突或已停用的服务时，先在宿主中核对设置。

| 宿主 | 接入位置 | 安装后检查 |
| --- | --- | --- |
| Codex | 本地市场插件、用户级 MCP 和 Hooks | 运行 `codex mcp get plexus`，在 `/hooks` 或设置中的 Hooks 页面审核 SessionStart 和 PreToolUse。 |
| ZCode | 本地市场插件与 `~/.zcode/cli/config.json` | 运行 `zcode plugins list`、`zcode skills list` 并检查 MCP 设置。安装器也支持从已配置的 ZCode 运行时读取 CLI 入口。 |
| Kimi Code | 通过本机回环服务安装插件，使用 `mcp.json` 和 `config.toml` | 运行 `kimi doctor config`，在会话中检查 `/plugins` 和 `/mcp`。 |
| DeepSeek Harness | 用户级 Cordis 补丁中的路由插件和 MCP 客户端（跨平台自动发现 DSH 桌面端 CLI） | 在本机检查 `dsh --profile acp --dump-config`，确认 `plexus-routing` 和 `plexus-mcp` 各出现一次。请勿公开完整配置。 |
| Hermes Agent | `config.yaml`（`mcp_servers.plexus`、`hooks.pre_llm_call` / `pre_tool_call`、`skills.external_dirs`） | 运行 `hermes mcp list` 与 `hermes hooks list`，确认统一 Plexus MCP 服务与运行时 Hooks 已就绪。 |
| Kettu | 官方 Kettu 插件包（`adapters/kettu-plugin`）与回环 `HostBridgeRegistry` 桥 | 运行 `node packages/cli/dist/index.js plugin install kettu` 并在 Kettu 中加载该插件，通过 `plugin status kettu` 验证在线状态。 |

如客户端缓存了工具列表，请重启客户端。全部插件均镜像同一份 `packages/skills/skills/` 五大标准技能。路由完全通过运行时 Hooks 生效，在任何宿主中均不创建或修改 `AGENTS.md` / `CLAUDE.md`；安装保留原有路由模式和宿主权限。`plugin status` 检查本地文件，实际连通性可通过调用 `plexus_providers` 的 `{"action":"harnesses"}` 验证。

运行 `node packages/cli/dist/index.js routing disable <宿主>` 可停用路由，用 `routing sync <宿主>` 恢复。完全移除时，在宿主插件管理器中卸载插件，并单独移除 Plexus MCP 服务。dsh 可从 `cordis.patch.yml` 移除 `plexus-mcp` 插入项。其他宿主仍在使用时请保留共享技能。

## 安全与隐私

默认的 `harnesses.json` 和 `providers.json` 为空。模型 API Key 保存在用户本机配置或环境变量中，经过 `ModelGateway` 路由时会换发会话级临时令牌，不会把真实密钥暴露给子进程。

守护进程 HTTP、SSE 与 WebSocket 接口仅绑定本机回环地址（`127.0.0.1`），并使用 `PLEXUS_HOME` 目录下的独立 Bearer Token 鉴权。多模态上传附件仅暂存于 `PLEXUS_HOME` 托管目录内（绝不写入用户项目仓库），删除群组时同步清理。上游运行时的权限边界与数据流说明见 [NOTICE.md](NOTICE.md)。

## 致谢

Plexus 的核心实现与交互思路参考了四个上游项目。

- [ZCode](https://github.com/zai-org/ZCode)（Apache-2.0，`v4.0.0`）：Dynamic Workflow 编译器、确定性重放引擎与隔离沙箱运行时来自上游 ZCode，地铁图时间线投影也源自该项目，分别集成在 `packages/workflow-engine`、`packages/workflow-sandbox` 和 `packages/ui` 中（完整声明见 [NOTICE.md](NOTICE.md)）。
- [Axiopera](https://github.com/Victor-Quqi/Axiopera)：轻量跨代理桥接范式、解耦式 `wait`/`inbox` 游标投递与单调权限控制思路的参考来源。
- [Hermes Agent](https://github.com/NousResearch/hermes-agent)（MIT）：代理式 Harness 协作范式与多代理分工体验的参考来源。
- Antigravity（`agy`）：看板（Kanban）、集群（Swarm）与团队协作（Teamwork）多代理编排模式以及多栏工作台交互的灵感来源。

## 许可证

本项目采用 Apache License 2.0 开源，完整条款与第三方声明见 [LICENSE](LICENSE) 和 [NOTICE.md](NOTICE.md)。
