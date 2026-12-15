# Tomia

**无头多智能体研发编排引擎与桌面/Web 交互工作台。**

Tomia 将本地或远端的多种编码智能体（Claude Code、Codex、Antigravity、Pi、ACP）统一到一个确定性控制面中：日常可用桌面端/Web 工作台交互编码、双擎协作（Lead + Sidekick）或四角色自动交付；复杂研发任务可交由确定性事件日志、质量门禁与 Git Worktree 串行集成的流水线推进。

- 仓库地址：[https://github.com/Na-Feng/tomia](https://github.com/Na-Feng/tomia)
- 下载安装包：[GitHub Releases](https://github.com/Na-Feng/tomia/releases)
- 变更日志：[CHANGELOG.md](./CHANGELOG.md) · 安全策略：[SECURITY.md](./SECURITY.md) · 许可证：[MIT](./LICENSE)

---

## 核心特性

- **多引擎统一接入**：通过官方 SDK / 协议接入 Claude Code、Codex、Antigravity（`agy`）、Pi 与通用 ACP Agent，支持本机原生账号与自定义供应商（Anthropic / OpenAI 兼容端点）隔离路由。
- **四种日常与自动化工作模式**：
  - **编码（Code）**：流式对话、思考过程与实时工具时间线、工作区 Diff 与行号预览、Worktree 隔离与一键合入。
  - **规划（Plan）**：只读探索架构与方案，支持跨引擎结构化交互问答与一键切回编码执行。
  - **双擎（Fusion）**：Lead 主控 + Sidekick 副手双持久会话，跨引擎混搭与增量 Diff 裁剪。
  - **多角色协作（Collab）**：`需求确认 → 执行 ↔ 审查 → 终审交付` 严格串行闭环，支持方案确认门、断点恢复与随时原地接管。
- **自定义助手**：把任意引擎、模型与提示词保存成带名字/头像的助手；在编码或规划会话里一键唤起一个或多个，串行时后者可见前者结论，全只读时并发执行，结果回流到同一对话，右侧面板集中展示每个助手的工作状态与工具过程。Fusion 模式下主引擎可按助手名录自主委派，用户选中的助手作为委派要求交给主引擎。
- **自然语言生图 / 改图**：内置图片生成与编辑工具（MCP `list_image_models` / `generate_image` 与 Pi 原生工具），支持对接 Magpie 与自定义 OpenAI / 多模态生图端点，具备 SSRF 校验、路径边界与只读模式保护。
- **确定性流水线编排**：YAML 定义任务图（DAG）、范围互斥调度、独立 Git Worktree、不可变检查点门禁、结构化审查路由、收敛熔断与串行变基集成；状态变迁先写 SQLite WAL 事件日志。
- **桌面端与多端连接**：Electron 桌面客户端支持内置本机守护进程、OpenSSH 隧道连接远端服务器与 HTTPS 反向代理直连；远程凭据通过系统钥匙串加密保存。
- **内置在线升级**：支持自动/手动检测 GitHub Releases 新版本；桌面端内置更新横幅、发布说明弹窗、下载进度展示与一键重启安装（未签名/开发态可直达发布页）。
- **默认本地安全优先**：Web 工作台与 MCP 网关默认只绑定 `127.0.0.1` 并启用高熵访问令牌；所有运行数据收敛在 `.tomia/runtime/`；支持命令白/黑名单与策略中心审批规则。

---

## 快速开始

### 方式一：下载桌面客户端（推荐）

前往 [GitHub Releases](https://github.com/Na-Feng/tomia/releases) 下载对应平台安装包：

- **macOS**：`.dmg`（Apple Silicon `arm64` / Intel `x64`）
- **Windows**：`.exe`（NSIS 安装程序，`x64`）
- **Linux**：`.AppImage` / `.deb`（`x64`）

> **macOS 首次打开提示**：若当前版本尚未经过 Apple 公证，macOS 可能提示“无法验证开发者”。可在「系统设置 → 隐私与安全性」中点击「仍要打开」，或在终端执行 `xattr -cr /Applications/Tomia.app` 后启动。

### 方式二：从源码运行（CLI / Web 工作台 / 桌面开发）

环境要求：**Node.js >= 22.13**、**Git**，以及按需安装的引擎 CLI（`claude`、`codex`、`agy`、`pi` 等）。

```bash
git clone https://github.com/Na-Feng/tomia.git
cd tomia
npm install
npm run build
```

**在目标项目中启动守护进程与 Web 工作台：**

```bash
cd /path/to/your-project
node /path/to/tomia/dist/cli.js init
node /path/to/tomia/dist/cli.js daemon start
node /path/to/tomia/dist/cli.js daemon status   # 查看本机回环 Web 地址与访问令牌
```

**从源码启动桌面客户端：**

```bash
npm --prefix desktop install
npm run build
unset ELECTRON_RUN_AS_NODE   # 若在 IDE / Agent 终端中启动，先清除该变量
npm run desktop:start
```

---

## 引擎支持矩阵

| 引擎 | 接入方式 | 当前验证状态 |
| :-- | :-- | :-- |
| **Codex** | 官方 `app-server` JSON-RPC | 已实测首轮、恢复、steer、interrupt |
| **Antigravity (`agy`)** | 官方 `agy acp`（`@agentclientprotocol/sdk`） | 基于本机 `agy 1.5.18` 已实测探测、流式/工具/用量、图片、权限、plan 只读、取消、resume |
| **Claude Code** | 官方 TypeScript Agent SDK | 已实测只读 `AskUserQuestion` 冒烟；其余长链路以契约与模拟测试验证 |
| **Pi** | 官方 TypeScript SDK | 默认由契约与模拟测试验证，未做真实模型 API 冒烟 |
| **ACP** | 官方 Agent Client Protocol SDK | 支持标准会话、提示、权限与 Elicitation；默认由 Mock ACP 测试验证 |
| **Fake** | 内置确定性假引擎 | 自动化测试默认引擎 |

可运行 `tomia doctor` 查看当前环境已探测到的引擎版本与能力。

---

## CLI 常用命令

```bash
tomia --version
tomia init
tomia daemon start|stop|status|serve
tomia run start [--tasks dir] [--from requirement --confirm] [--watch]
tomia run list|status|watch|pause|resume|cancel|report
tomia task list|show|retry|skip
tomia worker list|spawn|send|interrupt|archive
tomia queue list|cancel|merge|move|retry|drop
tomia approvals [--approve id|--deny id] [--value JSON]
tomia artifact get <uri> [--offset N] [--limit N]
tomia doctor
```

---

## 桌面连接与远端部署

桌面端「连接管理器」支持三种连接方式：

1. **本机**：桌面进程自动托管内置守护进程，通过独立 Session Partition 打开本地工作台。
2. **SSH（推荐远端方式）**：使用本机 OpenSSH `BatchMode` 建立 `127.0.0.1` 本地转发隧道并自动探测远端 `tomia daemon status`；远端守护进程无需暴露公网端口。
3. **HTTPS**：直连经反向代理暴露的 Web 工作台。生产/公网部署必须使用 HTTPS，并配置 `TOMIA_WEB_ALLOWED_HOSTS` 与强随机 `TOMIA_WEB_TOKEN`（至少 24 位非空白可见字符）。

### 常用环境变量

| 变量 | 说明 |
| :-- | :-- |
| `TOMIA_WEB_PORT` | Web 工作台监听端口（默认随机） |
| `TOMIA_WEB_HOST` | Web 监听地址（默认 `127.0.0.1`） |
| `TOMIA_WEB_TOKEN` | 固定访问令牌（不少于 24 位可见 ASCII 字符） |
| `TOMIA_WEB_ALLOWED_HOSTS` | 反向代理场景允许的 Host 白名单（逗号分隔） |
| `TOMIA_WEB_ALLOW_QUERY_TOKEN` | 是否允许用 URL query token 建立会话（默认仅回环地址一次性登录；远程/HTTPS 默认拒绝，设为 `1` 显式开启） |
| `TOMIA_WEB_SESSION_TTL_SECONDS` | 登录 Cookie 有效期（秒，默认 `43200`；设为 `0` 使用会话级 Cookie） |
| `TOMIA_MAX_WORKERS` / `TOMIA_MAX_WORKERS_PER_ENGINE` | 全局 / 单引擎并发上限（默认 `8` / `4`） |
| `TOMIA_IDLE_RELEASE_MS` | 空闲会话回收时间（默认 30 分钟） |
| `TOMIA_STALL_MS` / `TOMIA_STALL_KILL_MS` | 停滞提醒 / 终止阈值 |
| `TOMIA_WEBHOOK_URL` / `TOMIA_WEBHOOK_TOKEN` | 审批、失败、完成事件 Webhook 通知 |

---

## 开发、测试与发版

```bash
npm run check                  # server / ui / test 类型检查 + 全量单元与集成测试
npm run build                  # 构建后端与 Web UI（输出至 dist/）
npm run desktop:test           # 桌面端单元测试
npm run desktop:pack           # 当前平台未签名试打包（输出 desktop/release/）
```

推送 `v*` 标签（如 `git tag v0.0.1 && git push origin v0.0.1`）会自动触发 `.github/workflows/desktop-release.yml`，完成三端校验、打包并发布至 GitHub Releases（同时生成 `SHA256SUMS.txt` 与更新清单）。配置 Apple 公证与 Windows 签名密钥（`CSC_LINK`、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`、`WIN_CSC_LINK`、`WIN_CSC_KEY_PASSWORD`）后可产出签名安装包并启用原生应用内热更新。

---

## 数据与安全

- 所有运行数据默认落盘于启动目录 `.tomia/runtime/`（`state.db`、`artifacts/`、`worktrees/`、`logs/`、`tomiad.sock`、`reports/`），桌面端本机模式默认使用系统应用数据目录。
- Worker MCP 令牌按会话动态签发且不落盘，Lead 与 Worker 工具面物理分离；自定义供应商密钥以 `0600` 权限单独存放并在日志中自动脱敏。
- Web 会话 token 仅用于一次性页面登录并被前端从地址栏清理，之后通过 HttpOnly + SameSite=Strict Cookie 认证；API 不再接受 URL query token。
- HTML/SVG 沙盒预览默认禁用脚本（CSP `script-src 'none'`），无法访问主站 API 或读取 Cookie。
- 工作台品牌图标由 `@lobehub/icons-static-svg` 构建为本地 SVG sprite，不运行时请求外部 CDN；界面仅使用图标标识对应引擎、供应商或模型，图标库 MIT 许可不等同于第三方商标授权。

---

## 已知边界与未实机验证项

- **平台实机验证**：当前主要在 macOS arm64 完成开发与试打包验证；Windows（Named Pipe / NSIS 安装包）与 Linux（AppImage / deb）以跨平台单测与 CI 验证为主，尚未完成三端实机全链路验收。
- **桌面端打包与热更新**：自动更新与在线升级提示已通过单测验证；真实 GitHub Releases 线上热更新、Apple 公证 / Windows 签名安装、真实远端 SSH 主机与 HTTPS 反向代理端到端验收尚未执行。
- **真实模型引擎覆盖**：自动化测试默认使用 Fake / Mock 引擎避免产生费用；Claude Code（非 `plan` 问答路径）、Pi、ACP、自定义供应商预设端点、跨引擎原生 `/compact`、热更新（`updateConfig`）与真实多引擎长耗时双擎/协作/流水线冒烟尚未逐项真机执行。
- **沙盒与调度边界**：L2/L3 沙盒已接线但未在 CI 实机验证（Pi 进程内运行仅支持 L0/L1）；控制面为单机项目级调度器，不支持多机集群；额度耗尽时等待或暂停，不自动切换模型/引擎。
- **富 Markdown 渲染与前端测试边界**：Shiki 双主题高亮、Mermaid 主题重渲染/全屏缩放导出、KaTeX 块容器与工作区文件预览已通过纯逻辑单元测试与构建验证；当前仓库尚未引入浏览器 DOM 级 React 组件交互测试环境（jsdom / Playwright），真实浏览器逐项视觉/交互验收及真实引擎按提示稳定输出 Mermaid/KaTeX/语言标记代码块的冒烟未执行。
- **图标与吉祥物**：工具图标和小尺寸状态标记保留 SVG，欢迎页、助手预设头像和场景插画使用 30 张本地透明 WebP。已用模拟数据在离屏 Electron 中检查宽屏浅色和窄屏深色欢迎图切换及助手预设选择；未在真实会话中逐页回归，也未在打包后的桌面端实机核对 Dock/任务栏/托盘/安装包图标。
- **自定义助手**：后端（配置存储、串行/全只读并发调度、上下文回流、审批透传、中断/继续/重启恢复）已通过 Fake 引擎确定性测试与 RPC/Web 双通道验证；真实引擎作为助手的长链路运行、真实浏览器界面（多助手并发流式、助手胶囊输入、头像上传与右侧面板）尚未逐项人工验收。助手为全局概念：桌面端所有绑定工作区共享同一组助手，从源码在项目目录直接启动时各项目独立一套。单助手停止、助手运行期间消息排队续跑、「继续剩余助手」原任务续跑、只读违规审计已由脚本化引擎测试覆盖，未在真实引擎上实机验证。Fusion 模式下主引擎可经 `sidekick_run(assistant_id)` 委派助手（脚本化引擎已覆盖），真实引擎下的选型质量与成本未验证。
- **自然语言生图 / 改图**：`ImageToolService`、MCP（`list_image_models`/`generate_image`）、Pi 原生工具、Claude/只读权限放行、旁路图片落盘交付、安全边界（SSRF / 路径越界 / 只读禁落盘 / 并发去重）与设置页配置已通过 Mock HTTP 与确定性单测；真实编码引擎自动调用生图工具以及真实 Magpie / 第三方生图供应商端点尚未逐项实机验证。
- **合规提醒**：各第三方编码引擎与模型服务的使用条款及计费规则需在使用无人值守自动化前自行确认。

---

## License

[MIT](./LICENSE) © 2026 Na-Feng
