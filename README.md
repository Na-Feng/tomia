<p align="center">
  <img src="./desktop/build/icon.png" alt="Tomia" width="88" />
</p>

<h1 align="center">Tomia</h1>

<p align="center">
  <strong>把多种编码智能体收拢进同一座桌面工作台</strong><br />
  统一接入 Claude Code、Codex、Antigravity、Pi 与 ACP，覆盖日常编码、多角色协作与自动化流水线。
</p>

<p align="center">
  <a href="https://github.com/Na-Feng/tomia/releases">下载桌面版</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#工作模式">工作模式</a> ·
  <a href="./CHANGELOG.md">变更日志</a> ·
  <a href="./SECURITY.md">安全策略</a>
</p>

---

> [!CAUTION]
> **AI Slop 警告**：本项目绝大部分代码由 AI 生成（AI slop），未经完整人工逐行审计与充分实机验证，可能存在隐蔽缺陷、安全隐患或破坏性变更。请**谨慎使用**，勿直接用于生产环境、重要代码库或不可恢复的数据目录；使用前请自行备份并仔细审查权限与审批策略。

## 为什么是 Tomia

不同编码 Agent 各有所长，但在多个终端、IDE 插件和配置体系之间反复切换成本很高。Tomia 提供一个本地优先的桌面端与 Web 工作台，让你在一个界面里切换引擎、组织多智能体协作、审查每一次改动并掌控权限边界：

- **多引擎统一接入**：通过官方 SDK / 协议接入 Claude Code、Codex、Antigravity（`agy`）、Pi 与标准 ACP Agent，支持原生账号与自定义 OpenAI / Anthropic 兼容供应商。
- **可控的交互体验**：实时展示思考过程、工具时间线、工作区 Diff 与行号预览，支持 Git Worktree 隔离、一键合入与跨引擎结构化交互问答。
- **自定义助手**：将任意引擎、模型与提示词沉淀为独立助手，在会话中一键唤起多个助手串行接力或只读并发，或在 Tandem 模式下交由主引擎自主委派。
- **自然语言生图与改图**：内置图片生成与编辑工具，可对接自定义多模态 / 生图端点，产出图片直接回流会话并受工作区路径边界约束。
- **确定性研发流水线**：面向复杂多步骤需求，通过 YAML 定义任务依赖（DAG），自动分配独立 Worktree、执行门禁检查并串行集成。
- **本机与远端无缝连接**：桌面客户端内置本机守护进程，并支持通过 SSH 隧道连接远端开发机或直连 HTTPS 反向代理。
- **默认本地安全优先**：默认仅监听 `127.0.0.1`、启用高熵访问令牌与审批策略规则；密钥本地加密存储、日志自动脱敏，HTML/SVG 预览默认禁用脚本。

---

## 工作模式

| 模式 | 适用场景 | 核心能力 |
| :-- | :-- | :-- |
| **编码（Code）** | 日常开发与重构 | 流式对话、工具轨迹、实时 Diff 预览、Worktree 隔离与一键合入 |
| **规划（Plan）** | 读代码与方案设计 | 只读探索代码库、交互式问答确认需求，完成后一键切换至编码执行 |
| **Tandem（Fusion）** | 复杂问题协同攻关 | Lead 主控 + Sidekick 副手双会话协同，支持跨引擎混搭与助手委派 |
| **Ensemble（Collab）** | 端到端自动交付 | `需求确认 → 执行 ↔ 审查 → 终审交付` 闭环，支持方案确认门与随时接管 |

---

## 快速开始

### 下载桌面客户端（推荐）

前往 [GitHub Releases](https://github.com/Na-Feng/tomia/releases) 下载对应平台安装包：

- **macOS**：`.dmg`（Apple Silicon `arm64` / Intel `x64`）
- **Windows**：`.exe`（NSIS，`x64`）
- **Linux**：`.AppImage` / `.deb`（`x64`）

> macOS 未公证版本首次打开如提示“无法验证开发者”，可在「系统设置 → 隐私与安全性」中选择「仍要打开」，或执行 `xattr -cr /Applications/Tomia.app`。

### 从源码运行

需要 **Node.js >= 22.13**、**Git** 及你准备使用的引擎 CLI（如 `claude`、`codex`、`agy`、`pi`）。

```bash
git clone https://github.com/Na-Feng/tomia.git
cd tomia
npm install
npm run build
```

在目标项目目录启动守护进程与 Web 工作台：

```bash
cd /path/to/your-project
node /path/to/tomia/dist/cli.js init
node /path/to/tomia/dist/cli.js daemon start
node /path/to/tomia/dist/cli.js daemon status   # 查看本地 Web 地址与访问令牌
```

启动桌面端（开发模式）：

```bash
npm --prefix desktop install
unset ELECTRON_RUN_AS_NODE
npm run desktop:start
```

---

## 支持的引擎

运行 `tomia doctor` 可检查当前机器已安装的引擎与版本。

| 引擎 | 接入协议 / SDK | 当前状态 |
| :-- | :-- | :-- |
| **Codex** | 官方 `app-server` JSON-RPC | 已实机验证基础会话、恢复、插话与中断 |
| **Antigravity (`agy`)** | 官方 `agy acp` | 已实机验证流式、工具、图片、权限、Plan 只读与恢复 |
| **Claude Code** | 官方 TypeScript Agent SDK | 已实机验证只读问答路径，完整长链路待真机回归 |
| **Pi** | 官方 TypeScript SDK（独立子进程隔离） | 已完成协议、审批护栏与单测覆盖，待真实模型端到端验证 |
| **ACP** | Agent Client Protocol SDK | 支持标准会话、权限与 Elicitation，待更多真实 Agent 验证 |

---

## 远端连接与命令行

桌面端内置**连接管理器**，除本机模式外支持两种远端接入方式：

- **SSH（推荐）**：通过本机 OpenSSH 自动建立 `127.0.0.1` 转发隧道并探测远端守护进程，无需对外暴露端口。
- **HTTPS**：直连经反向代理暴露的 Web 工作台；公网部署请配合 `TOMIA_WEB_ALLOWED_HOSTS` 与强随机 `TOMIA_WEB_TOKEN`（至少 24 位）。

<details>
<summary>查看常用 CLI 命令</summary>

```bash
tomia --version
tomia init
tomia doctor
tomia daemon start|stop|status|serve
tomia run start [--tasks dir] [--from requirement --confirm] [--watch]
tomia run list|status|watch|pause|resume|cancel|report
tomia task list|show|retry|skip
tomia worker list|spawn|send|interrupt|archive
tomia queue list|cancel|merge|move|retry|drop
tomia approvals [--approve id|--deny id] [--value JSON]
tomia artifact get <uri> [--offset N] [--limit N]
```

</details>

<details>
<summary>查看常用环境变量</summary>

| 变量 | 说明 |
| :-- | :-- |
| `TOMIA_WEB_PORT` | Web 工作台监听端口（默认随机） |
| `TOMIA_WEB_HOST` | Web 监听地址（默认 `127.0.0.1`） |
| `TOMIA_WEB_TOKEN` | 固定访问令牌（不少于 24 位可见 ASCII 字符） |
| `TOMIA_WEB_ALLOWED_HOSTS` | 反向代理允许的 Host 白名单（逗号分隔） |
| `TOMIA_WEB_ALLOW_QUERY_TOKEN` | 是否允许 URL query token 登录（远程默认拒绝，设为 `1` 开启） |
| `TOMIA_WEB_SESSION_TTL_SECONDS` | 登录 Cookie 有效期秒数（默认 `43200`，`0` 为会话级） |
| `TOMIA_MAX_WORKERS` / `TOMIA_MAX_WORKERS_PER_ENGINE` | 全局 / 单引擎并发上限（默认 `8` / `4`） |
| `TOMIA_IDLE_RELEASE_MS` | 空闲会话回收时间（默认 30 分钟） |
| `TOMIA_STALL_MS` / `TOMIA_STALL_KILL_MS` | 停滞提醒 / 终止阈值 |
| `TOMIA_WEBHOOK_URL` / `TOMIA_WEBHOOK_TOKEN` | 审批、失败与完成事件 Webhook 通知 |

</details>

---

## 开发与构建

```bash
npm run check          # 全量 TypeScript 检查与默认 correctness 测试（不含 wall-clock 性能 acceptance）
npm run test:perf      # 独立性能 acceptance（不纳入默认 CI correctness）
npm run build          # 构建后端与 Web UI（输出至 dist/）
npm run desktop:test   # 桌面端单元测试
npm run desktop:pack   # 当前平台本地试打包（输出至 desktop/release/）
```

> 推送 `v*` 标签将触发 GitHub Actions 完成 macOS / Windows / Linux 三端校验与打包发布。

---

## 当前状态与已知限制

Tomia 处于早期快速迭代阶段，以下能力已完成实现与自动化测试，但尚未完成全部实机端到端验收（完整清单见 [TASKS.md](./TASKS.md)）：

- **平台验收**：当前以 macOS Apple Silicon 实机验证为主；Windows / Linux 安装包、代码签名/公证热更新及真实远端 SSH/HTTPS 链路仍以单测与 CI 为主。
- **应用内更新**：后台静默下载、应用内引导重启、托盘/菜单联动已实现并有单测覆盖，但冷启动静默更新、托盘唤醒拉起弹窗、运行态拦截与退出安装等正式包端到端场景仍待 macOS/Windows 实机验收。
- **真机引擎覆盖**：默认测试套件使用模拟引擎以控制成本；Claude Code、Pi、ACP、自定义供应商端点、多引擎 Tandem/Ensemble/流水线、自定义助手长链路及生图工具尚待逐项真实模型实机回归。
- **规划切换回归**：Issue #1 的首次发送延迟与 Plan → Code 恢复修复仍待真实引擎及桌面 UI 验收，包含 Antigravity 广播模式 ID、Pi 外部 MCP 恢复和大仓库启动耗时。
- **运行边界**：定位为单机项目级控制面（不支持多机集群）；源码启动时运行数据落在项目 `.tomia/runtime/`，桌面端本机模式落在系统应用数据目录；L2/L3 沙盒与浏览器 DOM 级自动化回归尚未实机验收。
- **合规提示**：使用无人值守自动化前，请自行确认所用第三方编码引擎与模型服务的使用条款及计费规则。

---

## License

[MIT](./LICENSE) © 2026 Na-Feng
