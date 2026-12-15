# Changelog

All notable changes to Tomia will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
