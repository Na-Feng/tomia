# Changelog

All notable changes to Tomia will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Unified application version module (`src/version.ts`) and CLI `--version` / `-v` flag.
- Online update check against GitHub Releases (`Na-Feng/tomia`) with in-app update banner and Settings "版本与更新" panel.
- Desktop native application menu, improved updater feedback (including up-to-date and download progress handling), and Windows `icon.ico` packaging asset.
- GitHub Releases automated publishing in `.github/workflows/desktop-release.yml` and routine push/PR checks in `.github/workflows/ci.yml`.
- Open-source repository essentials (`LICENSE`, `CHANGELOG.md`, `SECURITY.md`, streamlined `README.md`).

## [0.1.0] - 2026-12-10

### Added
- Headless multi-agent orchestration daemon (`tomia`) with SQLite WAL event log, content-addressed artifacts, Git worktree isolation, quality gates, structured review routing, and serial rebase integration.
- Multi-engine adapters for Claude Code, Codex, Antigravity (`agy`), Pi, and standard ACP agents, plus deterministic Fake engine for tests.
- Interactive Web Workbench (`React 19` + `Vite` + `Tailwind CSS v4`) supporting Code, Plan, Fusion (Lead + Sidekick), 4-role Serial Collaboration, and Pipeline DAG workflows.
- Custom provider/model management with `0600` secret storage, multimodal image & file attachments, `@file`/`@git`/`@url` context references, `/` slash commands & project skills, interactive approvals/questions, and live workspace Diff & Worktree merge.
- Electron desktop client (`desktop/`) with built-in local daemon hosting, OpenSSH tunnel remote mode, HTTPS remote mode, OS keychain token encryption, system tray, and native notifications.
