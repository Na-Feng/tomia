# Changelog

All notable changes to Tomia will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.0.16] - 2026-12-27

### Fixed
- Daemon startup no longer breaks when recovery inspects leftover engine processes (the check threw instead of returning a result), and `daemon stop` works on Windows again: engine process detection now reads command lines per platform, matches engine names as whole words, and skips archived workers.
- A thread whose engine cannot start a turn (engine not logged in, misconfigured command, RPC error or timeout) now fails right away with the error and can be retried, archived or deleted, instead of staying "running" for 30 minutes.
- ACP and Antigravity agents that never answer the handshake are abandoned after 120 seconds and their process is terminated; the generic ACP adapter now cleans up a failed handshake and retries with a fresh process.
- Turn snapshots are recorded again in projects initialized by Tomia, where `.tomia/runtime` is gitignored (`git add` exited non-zero when the pathspec excluded an ignored directory); git failures during snapshot capture are now logged.
- A permission change made while the end-of-turn snapshot is running is kept instead of being overwritten.
- Interrupting, failing or archiving a thread cancels its pending approvals instead of leaving orphan `PENDING` records; adapter `respond` is idempotent.
- The Web and RPC servers no longer hang on `close()` when they never listened; database backup pruning handles paths correctly.
- The daemon exits non-zero after an uncaught error and logs reap and warm-up failures instead of swallowing them.

### Changed
- Concurrent sends during session startup queue behind the first turn instead of starting a second one; archiving a busy thread is rejected.
- The SSRF guard also blocks IPv4-mapped, NAT64, 6to4 and Teredo forms of private addresses.

## [0.0.15] - 2026-12-25

### Added
- `/clear` slash command: clears the current context and starts a fresh conversation while keeping the workspace; the slash menu now groups built-in commands and skills with counts and auto-scrolls the active row.
- Clickable context-usage indicator in the composer to compact the current context on demand, with a spinner and disabled state while a turn is running.

### Changed
- Desktop cat pet: added drag / pet / hover sprite states, double-buffered cross-fade between frames, drag-tilt physics, and smoother cursor gaze tracking (33ms polling with movement dedupe and angular hysteresis); updated the spritesheet to 13 rows.
- Enlarged the welcome hero banner (288×180) with refreshed idle/typing art and simplified copy (“想聊什么，直接说就好”).
- Sidebar: replaced the three-dot running indicator with a spinner and removed redundant count badges on workspace and archived group headers.
- Settings: new animated Magpie icon for the “Magpie 与模型” nav entry.

### Fixed
- Slash and mention popovers now honor an explicit max height, so they no longer overflow the viewport.

## [0.0.14] - 2026-12-24

### Changed
- Refined the live execution trace (`ToolTimeline`, `LiveTurnStatus`, `TurnInsightsBar`): thinking-only phases now show “思考过程 / 思考中” instead of a misleading “已执行 0 个操作”, the expanded trace uses a compact left-border layout, and a live elapsed timer appears in the trace header; the redundant turn-status row is hidden while a running tool or live thinking is already displayed.
- Smoother streaming auto-scroll in the conversation pane, with no completion flash when a turn finishes.
- Polished conversation rendering and Mermaid preview styling (`ConversationPane`, `MarkdownView`, `MermaidBlock`, `store`, `storeEvents`, `styles`).

### Fixed
- Fixed Mermaid rendering: syntax errors now fall back to the source snippet with a concise message instead of drawing a giant error diagram (`suppressErrorRendering`), and the fullscreen preview fits to width.

## [0.0.13] - 2026-12-24

### Added
- Floating desktop cat pet (`desktop/src/pet-runtime.ts`, `pet-page.ts`, `pet-state.ts`, `pet-preload.cts`): transparent, always-on-top, non-focus-stealing mascot window powered by a dedicated v2 sprite sheet (`desktop/build/pet-spritesheet.webp` + `pet-manifest.json`, 6 animated states × 4 frames + 16-angle gaze tracking, with 6 standalone `pet-*.webp` fallbacks). Supports live semantic status bubbles, one-click jump to waiting/error/active threads, drag with screen-edge snapping & position persistence, double-click petting animation, right-click context menu, tray/window menu toggles, and Settings → Notifications controls.
- Real internal SVG sub-path hover animations across icons (`src/ui/icons.ts`, `src/ui/styles.css`) and layered hover animations on `TomiaMascot`.
- Unified **Settings → 远程与连接** page merging saved remote connections (`src/ui/components/RemoteConnectionsSection.tsx`) and host LAN sharing (`LanAccessSettingsTab.tsx`), split into `远端设备` / `共享本机` sub-tabs with a collapsible add-connection form, plus a native sidebar connection quick-switcher menu.

### Changed
- Human-readable execution trace summaries across all 5 engines (Claude Code, Codex, Antigravity, Pi, ACP): shell rows now fold into explore groups with intent labels and move raw `$ command` details into the expanded view; `LiveTurnStatus` and `ExecutionTraceBox` are simplified to avoid duplicate light beams, timers, and shimmers.
- Sidebar workspace groups now default to showing the 6 most recent threads with dynamic keep-alive for active, running, waiting, and unread threads, plus persisted `collapsedDirs`.
- Unified desktop monochrome color tokens across tray popover, fallback connection manager, title bar overlays, and `UpdateModal`.
- Settings UX & copy cleanup: converted Notifications events into a 5-row matrix table, collapsed advanced binary/ACP settings in Engines, compacted Tandem/Ensemble flow bars, moved Engines under Providers, deduplicated sidebar nav icons, fixed dirty-state indicators and approval rule delete confirmation, and trimmed redundant copy across 12 components.
- Recolored `hero-idle.webp` and `hero-typing.webp` to match the graphite charcoal + cool off-white + single muted fog-blue palette, added soft dark-mode dimming, and removed the duplicate small brand mark under the hero banner.

### Fixed
- Fixed `src/tool-meta.ts` discarding engine-provided `description`, `toolSummary`, and `title` fields for shell tools, and updated `unwrapShellCommand()` to handle POSIX (`zsh -lc`, `bash -c`, `sh -c`) and Windows (`cmd.exe /c`, `powershell -Command`) wrappers.
- Fixed `LiveTurnStatus` leaking raw shell commands instead of using `shellDisplayLabel()`.
- Fixed `normalizeEngineSettings()` silently dropping `default_image_model` when saving in the Engines settings tab.
- Fixed flaky multi-byte DER length encoding in `desktop/test/remote-connections.test.ts`.

## [0.0.12] - 2026-12-24

### Added
- LAN remote control: opt-in hot-swappable LAN HTTPS listener with pure Node ECDSA P-256 self-signed TLS certificates, SHA-256 fingerprint pinning (TOFU), private/Tailscale (`100.64.0.0/10`) IP filtering, and strict per-channel permission isolation (`source=lan` blocks `daemon.shutdown` and `lan.*` RPCs while MCP and local sockets stay loopback-only).
- One-time 6-digit pairing codes (5-minute TTL, single-use, 5-attempt lockout), compact `tomia-lan://` pairing URIs carrying optional Tailscale fallback routes, hashed per-device tokens with instant SSE disconnect on revocation, and non-sensitive UDP LAN auto-discovery (`19481`).
- Desktop Connection Manager **LAN Pairing** tab (`desktop/src/manager-page.ts`) with LAN scan, pairing URI paste, and manual pairing, plus **Settings → LAN Control** (`src/ui/components/LanAccessSettingsTab.tsx`) on the host side.
- Multi-route remote host model (`hostId` + `routes[]`) allowing automatic fallback from LAN to Tailscale and automatic route refresh on DHCP IP changes.

### Fixed
- Pre-injected `HttpOnly` session cookies into isolated remote `BrowserWindow` partitions (`desktop/src/remote-session.ts`), eliminating secondary token login prompts and URL `?token=` exposure for LAN and HTTPS direct connections.

## [0.0.11] - 2026-12-24

### Fixed
- Fixed Windows auto-update 404 by configuring a whitespace-free NSIS `artifactName` (`Tomia-Setup-${version}.exe`) so uploaded GitHub Release assets match `latest.yml` instead of being dot-renamed (`Tomia.Setup.<version>.exe`).
- Fixed release workflow to upload only `latest*.yml` manifests (excluding `builder-debug.yml`) and verify all manifest-referenced assets exist with whitespace-free filenames before publishing.
- Fixed misleading `electron-updater` 404 authentication-token boilerplate and raw HTTP header dumps in update errors, deduplicated error event/rejection reporting, and kept `updater.autoDownload = false` under controller ownership to prevent duplicate unawaited downloads.
- Fixed packaged desktop startup race by constructing `DesktopUpdateController` before opening the workspace window, pushing update state to all workspace windows, and exposing `isPackaged` synchronously via preload so packaged clients never fall back to `update.check` RPC.

## [0.0.10] - 2026-12-23

### Added
- Background silent desktop updates: the packaged client now auto-downloads new versions in the background (`autoDownload` + `autoInstallOnAppQuit` by default) and defers the restart decision to the user.
- In-app update readiness surfacing: sidebar pill, top banner, application menu and tray popover all switch to a "restart to update to vX.Y.Z" entry once the update is downloaded.
- `update-pref.json` persistence plus an "auto download in the background" toggle in update settings.
- Restart-install guard: when agents or pipeline runs are active, the update modal asks for confirmation before interrupting them.

### Changed
- All native `dialog`/`showErrorBox` update popups are removed; every update state now renders through the in-app UI only.
- Packaged desktop updates use `electron-updater` as the single source of truth; web and desktop dev keep the daemon `update.check` RPC.
- Update checks now run after a short startup delay and re-poll periodically instead of only once at launch; polls are skipped while a check or download is in flight.
- Installing an update now stops the local daemon and SSH tunnels before `quitAndInstall`, avoiding quit/install races.

### Fixed
- Fixed a startup race and the no-window / not-yet-loaded case that could cause the in-app update modal to not open.
- Fixed the update check firing before the first workspace window existed.

## [0.0.9] - 2026-12-22

### Added
- Codex shared `app-server` reuse pool (`src/adapters/codex-pool.ts`): a single long-lived `codex app-server` serves multiple sessions, with cold recovery that preserves MCP servers, idle reaping and per-session isolation.
- Pi subprocess isolation: new `PiProcessAdapter` (`src/adapters/pi-process.ts` + `pi-worker.ts`) runs the Pi SDK in a dedicated child process for crash containment, with approval gating, image capability validation and incremental `cost_usd`.
- Process supervisor persists a managed PID registry (`managed-pids.json`), reaps orphaned engine subprocesses and stale index temp files on startup, and tracks process groups spawned outside the supervisor.
- Turn inactivity watchdog (30 minute default) auto-aborts stalled turns and posts a recoverable error notice.
- SSE `live_snapshot` event replays in-flight delta, thinking and tool output after reconnect so the workbench restores live state.
- Per-session Pi agent directory scoping isolates concurrent Pi sessions sharing Magpie and custom provider configs.
- New end-to-end (`test/e2e/`) suites plus robustness and Codex/Pi hardening tests, with an `npm run test:e2e` script.

### Changed
- Pi engine now runs through the subprocess-isolated adapter.
- Resuming a turn keeps its existing live phase instead of resetting to starting.
- README engine table and TASKS notes updated for Pi subprocess isolation, the Codex pool and the turn watchdog.

### Fixed
- Orphan reaping on Windows now verifies the live process command line before terminating a registered PID, so a recycled PID pointing at a different process is left alone.

## [0.0.8] - 2026-12-18

### Changed
- Renamed the user-facing collaboration mode to Ensemble across the workbench and settings.

## [0.0.7] - 2026-12-18

### Added
- Desktop notifications, sound cues and window attention controls: configurable per-event notifications (`turn_complete`, `approval`, `question`, `error`, `pipeline`), dock bounce / taskbar flash and badge counts, platform notification settings deep links, and a dedicated Notification Settings tab.
- Landing page real workbench preview section with interactive dark/light theme toggle using real workbench screenshots.

### Changed
- Polished landing page typography, feature card framing, quickstart contrast and one-click command copy, mode card alignment, and accessibility focus indicators.

## [0.0.6] - 2026-12-18

### Added
- External MCP server reuse across engines: stdio, HTTP and SSE server configurations are discovered read-only from host Claude, Codex and Pi config files and adapted for every supported engine.
- Global skill discovery from user-level skill directories, synced into isolated engine homes so skills work across engines without touching the real user home.

### Changed
- Engine sessions inherit the host environment except Tomia control variables, replacing the previous narrow passthrough whitelist; Claude engines now load user and project setting sources.

## [0.0.5] - 2026-12-17

### Added
- Git workflow in the workbench: workspace/branch/image diff, per-file and per-hunk stage, unstage and discard, commit, rule-based commit message drafts, branch list/create/checkout/delete, fetch/pull/push, merge abort, stash list/push/apply/pop/drop, worktree listing and pruning, commit history with per-commit diff, and a workspace file tree.
- Turn-level git snapshots (`thread.turn_snapshots`, `thread.rewind_turn_changes`) that store each turn's patch as an artifact and undo/redo it with `git apply` after a conflict-safe check.
- File inspector and editor: diff viewer, text and image preview, multi-language CodeMirror editing, and atomic `workspace.write_file` with etag conflict detection surfaced over both RPC and Web HTTP.
- Thread batch operations (`thread.archive_batch`, `restore_batch`, `delete_batch`, `purge_archived`) with an archived threads section in the sidebar.
- Diagnostics pipeline: leveled structured logs with daily rotation and retention limits, `diagnostics.logs.list`, `diagnostics.log_level.set`, `diagnostics.client_error` and `diagnostics.bundle` redacted zip export; the desktop client adds a diagnostics controller, startup step timings, a desktop log file, and app menu entries to export a bundle, open the log directory and open a prefilled GitHub issue.

### Changed
- Replaced the macOS tray template icon with a redrawn monochrome cat mark matching the app icon's shape (pointed ears, round eyes), sized so edges stay crisp at both 18pt and 36pt.

## [0.0.4] - 2026-12-16

### Added
- GIF generation and editing options (`output_format`, `frame_count`, `frame_duration_ms`) across the Pi native image tool, MCP `generate_image`, and the shared image service, including correct GIF artifact extensions and direct endpoint errors instead of inappropriate chat fallbacks.
- Assistant picker search and a scalable assistant settings list with status counts, filtering, quick enable/disable, duplicate/delete actions, editor navigation, and unsaved-leave confirmation.
- Structured context handoff work ledger capturing recently edited files and shell commands, with a larger recent-conversation budget and full transcript artifacts when condensation is required.

### Changed
- Renamed the Fusion user-facing mode and settings copy to Tandem across the workbench and README.
- Refreshed mascot state illustrations as high-resolution static WebP images and removed decorative motion from live status, update, pipeline, sidebar, and shell surfaces.
- Model reconfiguration no longer blocks on closing the previous engine session; close operations are serialized in the background and subsequent session creation waits for them.
- Cross-upstream large-context switches now reset the engine session and rely on structured handoff injection rather than synchronous hot-summary generation.

### Fixed
- Prevented new engine sessions from starting before the prior close completes, kept the compacting footer visible during compaction, and cleared the compacting live phase on idle.
- Reduced stale elapsed-time display in live turn status and added busy feedback while applying model configuration changes.

## [0.0.3] - 2026-12-16

### Added
- Engine binary auto-discovery (`src/adapters/engine-binaries.ts`): searches `PATH` and common install directories (including Windows `%APPDATA%\npm`, `%USERPROFILE%\.local\bin`, `%LOCALAPPDATA%`), honors `PATHEXT` shims, and reports `resolved_path` / `min_version` / `version_compatible` / `install_hint` in discovery.
- Windows `.cmd` / `.bat` shim launching via `prepareSpawnCommand` (`src/platform.ts`), resolving known npm shims to their underlying script through Node.
- Settings → Engines: "重新探测" button, resolved binary path, outdated-version warning, and copyable install/upgrade command with docs link.
- Model selector: blocking state for missing or outdated engines with copyable install/upgrade command and discovery loading indicator.
- Question cards: approve/decline controls for zero-question approval requests (Codex MCP tool-call elicitations).
- Directory picker: recent/browse views, home-relative breadcrumbs, search filtering, direct path input, and keyboard navigation.
- Redesigned dark app icons (`desktop/build/icon.png` / `icon.ico` / `icon.icns`) with fully populated, transparent-cornered frames.

### Changed
- Codex adapter no longer fails capabilities probing when the CLI is absent, and maps `mcpServer/elicitation/request` MCP tool approvals to permission prompts.
- Desktop Windows env PATH adds `%USERPROFILE%\.local\bin` and `%APPDATA%\npm`.
- Desktop packaging uses `compression: maximum` and prunes sourcemaps, type declarations, `@types`, and platform-specific Claude SDK binaries from the staged server; `npm ci` skips optional dependencies.
- Removed the bundled `@openai/codex` dependency; Codex CLI is now discovered from the system.
- Refined `README.md` into a concise, product-focused overview.

### Fixed
- Engine probing runs `.cmd`/`.bat` shims safely with a hidden Windows window and no shell injection.
- Pending questions and approvals are now presented sequentially one at a time instead of stacking multiple interactive cards with conflicting shortcuts, and Pi's `ask_user` tool guides models to bundle multi-question prompts into one call.

## [0.0.2] - 2026-12-15

### Fixed
- Windows desktop release staging now invokes npm through `npm-cli.js` instead of spawning `npm.cmd` directly.
- Linux `.deb` desktop packaging now includes the required author/maintainer metadata.

## [0.0.1] - 2026-12-15

### Added
- Headless multi-agent orchestration daemon (`tomia`) with SQLite WAL event log, content-addressed artifacts, Git worktree isolation, quality gates, structured review routing, and serial rebase integration.
- Multi-engine adapters for Claude Code, Codex, Antigravity (`agy`), Pi (with sandboxed shell tool), and standard ACP agents, plus deterministic Fake engine for tests.
- Interactive Web Workbench (`React 19` + `Vite` + `Tailwind CSS v4`) supporting Code, Plan, Fusion (Lead + Sidekick), 4-role Serial Collaboration, Custom Assistants, and Pipeline DAG workflows.
- Custom provider/model management with `0600` secret storage, multimodal image & file attachments, natural-language image generation/editing (`list_image_models` / `generate_image`), `@file`/`@git`/`@url` context references, `/` slash commands & project skills, interactive approvals/questions, and live workspace Diff & Worktree merge.
- Electron desktop client (`desktop/`) with built-in local daemon hosting, OpenSSH tunnel remote mode, HTTPS remote mode, OS keychain token encryption, system tray popover, native notifications, and app icons (`icon.icns` / `icon.ico` / `icon.png`).
- Unified application version module (`src/version.ts`), CLI `--version` / `-v`, GitHub Releases online update check, in-app update banner/modal with download progress, and automated cross-platform CI/release workflows (`.github/workflows/ci.yml`, `.github/workflows/desktop-release.yml`).

### Changed
- Clear composer immediately on send with draft rollback on failure, non-blocking Pi turn dispatch, collapsed-by-default execution trace rows, and live beam feedback on the composer while running.
- Consolidated fragmented test files by domain and removed brittle `.tsx` source-regex assertions.
