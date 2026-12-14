# Tomia 工程约束

## 技术栈

- TypeScript、Node.js >= 22.13、SQLite WAL、YAML、JSON-RPC 2.0、Unix Socket。
- 前端工作台使用 React 19、Vite、Tailwind CSS v4，源码置于 `src/ui/`，构建产物输出至 `dist/ui/` 由 `WebConsole` 内嵌托管。
- 单目录 `src/` 与 `test/`。模块按职责拆分，单文件不超过 1000 行。
- 适配器调用官方 SDK 或官方 app-server：Claude Agent SDK、Codex app-server、Pi SDK、Agent Client Protocol SDK。
- 数据目录固定为项目内 `.tomia/runtime/`，不写用户目录；引擎与 Magpie 网关配置仅从用户目录只读探测或增量复制。
- 控制面守护进程统一落盘于项目内 `.tomia/runtime/`；Web 工作台交互会话支持按用户显式授权绑定本机合法工作目录（拦截系统与凭据敏感路径）；Web 与 MCP 只监听回环地址。

## 实现规则

- 先查代码、文档和官方协议。查不到写进 `TASKS.md` 的假设，取推荐项继续。
- 能复用当前模块。只实现需求功能，不预留扩展点。
- 单文件不超过 1000 行。无 dead code、无旧接口。
- 注释最多一行。非必要不写。
- 错误直接抛出或记录后终止。不静默吞错，不伪造成功。
- 状态机、队列、安全策略、门禁和成本路径保留结构化日志。
- 新增 RPC 须注册 Zod Schema、权限与幂等语义；状态变更与持久化事件须在事务提交后发布；外部 URL 须经 SSRF 校验与含正文的完整超时；子进程须受统一超时与输出上限约束；恢复逻辑须幂等。
- 项目外不读写。临时文件放项目内，删除后再提交。
- 禁止 subagent、并行实现、worktree 和新分支。
- 改完运行测试和 TypeScript 构建。真实引擎调用不放进默认测试。

## 验收

- 测试覆盖确定性行为、故障恢复、安全边界、RPC/Web/MCP 双通道。
- 已知未验证项登记在 `README.md` 和 `TASKS.md`，不得写成已完成。
- 保持 `TASKS.md` 精简：只更新活跃待办、已知未验证项与有效假设，不堆叠已完成的历史施工流水账。

## 运行提示

- 从 IDE/Agent 终端启动桌面客户端前先执行 `unset ELECTRON_RUN_AS_NODE`；否则 Electron 会以纯 Node.js 模式启动并报 `electron does not provide an export`。
- 构建必须用 `npm run build`（先 server 后 ui）。前端构建时会把当时的守护进程构建哈希嵌入 UI；若之后重新编译 server 而未重建 UI，前端会报“守护进程未重启”。
