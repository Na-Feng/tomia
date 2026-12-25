# Tomia 待办、未验证项与有效假设

状态标记：`[ ]` 待办 / `[~]` 已实现但未实机验证或存在边界。已完成的历史迭代记录见 `CHANGELOG.md`，本文件只维护活跃项，不堆叠历史施工流水账。

## 1. 待办与已知遗留

### 架构整改残余
- [ ] 补齐其余只读/低风险 RPC 方法与 MCP 工具参数的 Zod Schema 校验；收口 Web / Unix Socket / MCP 三通道权限一致性。
- [ ] 按需继续拆分接近 1000 行的核心文件（`src/types.ts`、`src/threads.ts`、`src/ui/store.ts`）。
- [ ] 按需将剩余多写组合（`db.put + db.append` 与 3 处 `db.commit` 耦合点）收敛为显式原子命令；按需将 `idempotency_key` 扩展至 MCP 与内部命令。
- [ ] 补齐数据库 `schema_meta` 后续版本的增量迁移脚本清单与 legacy `.bak-*` 备份保留/清理策略。
- [ ] 建立脱敏的真实引擎协议回放 fixture（`test/fixtures/engines/`，不调用真实模型）。
- [ ] 如需支持 Web Token 轮换与显式登出，同步更新桌面端连接存储与 `daemon status` 展示。

### 自定义助手未做项
- [ ] `AS-18` 对话大纲 dispatch 锚点与 `ComposerStatus`/`TurnInsightsBar` 按助手用量合并 Tooltip。
- [ ] `AS-11` 超长增量对话背景落盘工件并附 `artifact_get` 指引。
- [ ] 评估是否补齐正文内 `@` 内联提及助手、用户直派按助手分配子任务、异步并发委派与独立 Worktree 隔离。

## 2. 已知未验证项（与 README 同步）

### 平台、桌面端与发布
- [~] Windows（Named Pipe、NSIS 安装包首启 daemon、`icon.ico`、代码签名与 SmartScreen）与 Linux（AppImage / deb、权限与信号）实机全链路验收。
- [~] 推送 `v*` 标签触发 GitHub Actions 三端打包、GitHub Releases 线上热更新（`electron-updater`）与 Apple 公证签名安装链路。
- [~] 应用内后台静默更新（默认后台下载 + 就绪后应用内引导重启 + 托盘/菜单联动）仅在源码与单测层验证，冷启动静默下载、托盘唤醒拉起弹窗、运行态拦截、重启安装与退出安装等打包端到端场景待 macOS/Windows 正式包实测。
- [~] 真实远端 SSH 主机隧道（含断线重连）、HTTPS 反向代理（含远程默认禁 query token 与粘贴令牌登录）及操作系统钥匙串 `safeStorage` 真机加密。
- [~] 桌面端 GUI 逐项人工验收：原生应用菜单、自定义托盘磨砂弹出面板与多屏/任务栏定位、系统通知点击回跳、单窗口连接标签（WebContentsView 切换/后台推送/权限隔离）与宠物/角标多连接聚合、打包后 Dock/任务栏/托盘图标。

### 真实引擎与模型长链路
- [~] Issue #1：首次发送延迟与 Plan → Code 恢复修复待真实引擎及桌面 UI 验收，包含 Antigravity 广播模式 ID、Pi 外部 MCP 恢复和大仓库启动耗时。
- [~] 默认自动化测试全部使用 Fake / Mock 引擎。当前仅完成 Codex 基础会话、`agy 1.5.18` 单会话全链路、Claude `plan` 模式 `AskUserQuestion`、Claude + Magpie `group/one` 最小回合、Magpie `pic/gpt-image-2.6` 生图冒烟。
- [~] Claude Code / Codex / Pi / ACP / Antigravity 长耗时工具调用、流式思考/压缩事件、跨引擎原生 `/compact` 与热交接、`updateConfig` 热更新、空闲 suspend/resume 缓存命中率收益及自定义供应商 14 厂商真实端点。
- [~] 真实 Codex `requestUserInput`、真实 `agy` `elicitation/create`、真实 Pi `ask_user` 及 >10 分钟长时审批/提问等待保活。
- [~] 真实多引擎 Fusion（含 `sidekick_run(assistant_id)` 选型质量与成本、长耗时 MCP 超时保活）、Collab 四角色协作（含 `confirm_plan`）、Pipeline 端到端与自定义助手串行/并发接力。
- [~] 真实引擎按 `RICH_MARKDOWN_OUTPUT_GUIDANCE` 稳定输出 Mermaid/KaTeX/带语言标记代码块、真实引擎经 `list_image_models`/`generate_image` 自动识别生图与改图意图，以及真实自定义供应商 `/images/generations`、`/images/edits` 与聊天多模态生图端点端到端验证。

### 工作台 UI 与浏览器交互
- [~] 真实浏览器人工视觉与交互回归：高负载长流式/长表格帧率、Markdown/Shiki/Mermaid 主题切换与全屏导出/KaTeX 滚动、Diff 语法高亮与横向滚动、HTML/SVG 预览隔离真实 XSS 载荷、设置页亮暗主题与真实数据列表、多助手并发流式与头像裁剪上传、白猫插画全页面回归及 `prefers-reduced-motion` 低帧率表现。
- [~] Git 工作流面板（暂存/取消暂存/丢弃、提交与提交历史、分支、Stash、Worktree、回合快照回退）、文件编辑与图片预览、诊断日志与诊断包导出面板的真实仓库人工验收。

### 沙盒、并发与故障恢复
- [~] L2/L3 沙盒实机验证（Pi 已支持独立子进程崩溃隔离，OS 级沙盒仍仅支持 L0/L1）。
- [~] 真实 `codex` 共享 `app-server` 复用池（含冷恢复保 MCP 与超时回收）、`PiProcessAdapter` 子进程模式（含审批、图片能力校验与增量 `cost_usd`）、回合无活动看门狗、重启孤儿清理及 SSE `live_snapshot` 断线重连端到端验收。
- [~] 守护进程在事务提交、审批、工具调用各阶段 `kill -9` 崩溃注入恢复、多客户端并发读写同一线程/流水线、SSE/RPC 断线重连压测与真实历史库 WAL 并发升级。
- [~] 各第三方编码引擎与模型服务的使用条款及计费合规（需用户在使用无人值守自动化前自行确认）。

## 3. 当前有效假设与设计边界

- **单机控制面与数据目录**：从源码启动时数据落盘于项目内 `.tomia/runtime/`，Socket/Web/MCP 按项目隔离并默认监听回环地址；桌面端本机模式使用系统 `userData/runtime`。不支持多机集群与 Node SEA 单文件。
- **自定义助手作用域**：助手配置存于守护进程数据库且不含路径；桌面端所有绑定工作区共享同一组助手，从源码按项目启动时各项目独立一套。
- **助手调度与交互取舍**：多助手默认串行、全只读并发（并发上限 3，单次最多 5 个）；直派时主引擎不参与，下一轮以防注入封装的摘要回流；Fusion 模式不直派，转为一次性委派要求由主引擎经 `sidekick_run(assistant_id)` 调遣；「继续剩余助手」只续跑 `skipped` 项，不自动重试 `error`/`interrupted` 项。
- **预算与限额策略**：助手预算按会话累计成本与项目默认预算比对（未汇总跨会话全局 spend）；模型额度耗尽时等待或暂停，不自动切换引擎或模型。
- **安全取舍**：HTML/SVG 沙盒预览固定 `script-src 'none'`，以放弃内联脚本交互换取零主站凭据暴露；桌面端依赖稳定访问令牌，暂不自动轮换。
- **默认测试边界**：默认测试不调用真实付费模型，确定性逻辑与边界由 Fake 引擎与 Mock 协议覆盖；前端单测当前仅覆盖纯函数与状态归约，尚无浏览器 DOM 组件交互测试环境。
