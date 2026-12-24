import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TOMIA_RELEASES_URL, TOMIA_REPO, TOMIA_VERSION } from "../src/version.js";
import { compareSemver, isNewerVersion, normalizeVersion, UpdateChecker } from "../src/update-check.js";
import {
  checkForUpdates, deriveUpdateView, formatCheckedAgo, formatUpdateBytes, formatUpdateDate,
  formatUpdateSpeed, shouldShowUpdateBanner, visibleUpdateInfo,
} from "../src/ui/update.js";
import type { DesktopUpdateState, TomiaDesktopBridge } from "../src/ui/desktop.js";

test("version module matches package.json and repository metadata", () => {
  const pkg = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8")) as { version: string };
  const desktopPkg = JSON.parse(readFileSync(resolve(process.cwd(), "desktop/package.json"), "utf8")) as { version: string };
  assert.equal(TOMIA_VERSION, pkg.version);
  assert.equal(desktopPkg.version, pkg.version);
  assert.equal(TOMIA_REPO, "Na-Feng/tomia");
  assert.equal(TOMIA_RELEASES_URL, "https://github.com/Na-Feng/tomia/releases");
});

test("semver comparison handles v prefix, prerelease and invalid strings", () => {
  assert.equal(normalizeVersion("v1.2.3"), "1.2.3");
  assert.equal(compareSemver("0.2.0", "0.1.9"), 1);
  assert.equal(compareSemver("1.0.0", "1.0.0-beta.1"), 1);
  assert.equal(compareSemver("1.0.0-beta.2", "1.0.0-beta.1"), 1);
  assert.equal(isNewerVersion("0.1.0", "v0.1.1"), true);
  assert.equal(isNewerVersion("0.1.0", "v0.1.0"), false);
  assert.equal(isNewerVersion("0.2.0", "v0.1.9"), false);
  assert.equal(isNewerVersion("0.1.0", "not-a-version"), false);
});
test("visibleUpdateInfo respects dismissed version and availability flag", () => {
  const info = {
    current_version: "0.1.0",
    latest_version: "0.2.0",
    update_available: true,
    release_url: TOMIA_RELEASES_URL,
    checked_at: "2026-12-10T00:00:00Z",
  };
  assert.equal(visibleUpdateInfo({ checking: false, info, dismissedVersion: null })?.latest_version, "0.2.0");
  assert.equal(visibleUpdateInfo({ checking: false, info, dismissedVersion: "0.2.0" }), null);
  assert.equal(visibleUpdateInfo({ checking: false, info: { ...info, update_available: false }, dismissedVersion: null }), null);
});

test("CLI --version outputs unified Tomia version", () => {
  const output = execFileSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--version"], { encoding: "utf8" }).trim();
  assert.equal(output, `tomia ${TOMIA_VERSION}`);
});

test("UpdateChecker preserves rich markdown notes, caches responses and respects force refresh", async () => {
  let calls = 0;
  const longNotes = "## What's New\n" + Array.from({ length: 40 }, (_, i) => `- Feature ${i + 1}`).join("\n");
  const checker = new UpdateChecker({
    currentVersion: "0.1.0",
    ttlMs: 60_000,
    fetcher: (async () => {
      calls += 1;
      return new Response(JSON.stringify({
        tag_name: "v0.2.0",
        name: "Tomia 0.2.0",
        body: longNotes,
        html_url: "https://github.com/Na-Feng/tomia/releases/tag/v0.2.0",
        published_at: "2026-12-15T10:00:00Z",
        draft: false,
        prerelease: false,
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  });

  const first = await checker.check(false);
  assert.equal(first.update_available, true);
  assert.equal(first.latest_version, "0.2.0");
  assert.equal(first.release_notes, longNotes);
  assert.equal(calls, 1);

  const cached = await checker.check(false);
  assert.equal(cached.latest_version, "0.2.0");
  assert.equal(calls, 1);

  await checker.check(true);
  assert.equal(calls, 2);
});

test("deriveUpdateView and shouldShowUpdateBanner unify RPC and desktop updater phases", () => {
  const rpcAvailable = {
    current_version: "0.1.0",
    latest_version: "0.2.0",
    update_available: true,
    release_url: "https://github.com/Na-Feng/tomia/releases/tag/v0.2.0",
    release_name: "Tomia 0.2.0",
    release_notes: "- Better update UI",
    published_at: "2026-12-15T00:00:00Z",
    checked_at: "2026-12-15T01:00:00Z",
  };

  const webView = deriveUpdateView({ checking: false, info: rpcAvailable, desktop: null, dismissedVersion: null });
  assert.equal(webView.phase, "available");
  assert.equal(webView.canAutoUpdate, false);
  assert.equal(webView.isDesktop, false);
  assert.equal(shouldShowUpdateBanner(webView), true);

  const dismissedView = deriveUpdateView({ checking: false, info: rpcAvailable, desktop: null, dismissedVersion: "0.2.0" });
  assert.equal(dismissedView.dismissed, true);
  assert.equal(shouldShowUpdateBanner(dismissedView), false);

  const downloadingDesktop: DesktopUpdateState = {
    phase: "downloading",
    isPackaged: true,
    currentVersion: "0.1.0",
    latestVersion: "0.2.0",
    releasesUrl: TOMIA_RELEASES_URL,
    autoDownload: true,
    progress: { percent: 42, transferred: 20_000_000, total: 48_000_000, bytesPerSecond: 4_000_000 },
  };
  const dlView = deriveUpdateView({ checking: false, info: rpcAvailable, desktop: downloadingDesktop, dismissedVersion: "0.2.0" }, { hasDesktopBridge: true });
  assert.equal(dlView.phase, "downloading");
  assert.equal(dlView.canAutoUpdate, true);
  assert.equal(dlView.autoDownload, true);
  assert.equal(dlView.releaseNotes, "- Better update UI");
  assert.equal(shouldShowUpdateBanner(dlView), false, "silent auto download keeps the top banner hidden");

  const manualDlView = deriveUpdateView({
    checking: false,
    info: rpcAvailable,
    desktop: { ...downloadingDesktop, autoDownload: false },
    dismissedVersion: "0.2.0",
  }, { hasDesktopBridge: true });
  assert.equal(manualDlView.autoDownload, false);
  assert.equal(shouldShowUpdateBanner(manualDlView), true, "manual download still shows progress banner");

  const downloadedView = deriveUpdateView({
    checking: false,
    info: rpcAvailable,
    desktop: { ...downloadingDesktop, phase: "downloaded", progress: { percent: 100, transferred: 48_000_000, total: 48_000_000, bytesPerSecond: 0 } },
    dismissedVersion: "0.2.0",
  }, { hasDesktopBridge: true });
  assert.equal(downloadedView.phase, "downloaded");
  assert.equal(shouldShowUpdateBanner(downloadedView), true);

  const installingView = deriveUpdateView({
    checking: false,
    info: rpcAvailable,
    desktop: { ...downloadingDesktop, phase: "installing" },
    dismissedVersion: null,
  }, { hasDesktopBridge: true });
  assert.equal(installingView.phase, "installing");
  assert.equal(shouldShowUpdateBanner(installingView), false);

  const desktopErrorView = deriveUpdateView({
    checking: false,
    info: rpcAvailable,
    desktop: { phase: "error", isPackaged: true, currentVersion: "0.1.0", latestVersion: "0.2.0", releasesUrl: TOMIA_RELEASES_URL, autoDownload: true, error: "signature invalid" },
    dismissedVersion: null,
  }, { hasDesktopBridge: true });
  assert.equal(desktopErrorView.phase, "error");
  assert.equal(desktopErrorView.errorSource, "desktop");
  assert.equal(shouldShowUpdateBanner(desktopErrorView), true);

  const devDesktopView = deriveUpdateView({
    checking: false,
    info: rpcAvailable,
    desktop: { phase: "unsupported", isPackaged: false, currentVersion: "0.1.0", releasesUrl: TOMIA_RELEASES_URL, autoDownload: true },
    dismissedVersion: null,
  }, { hasDesktopBridge: true });
  assert.equal(devDesktopView.phase, "available");
  assert.equal(devDesktopView.isDesktopDev, true);
  assert.equal(devDesktopView.canAutoUpdate, false);

  const preHydratePackagedView = deriveUpdateView({
    checking: false,
    info: null,
    desktop: null,
    dismissedVersion: null,
  }, { hasDesktopBridge: true, isPackaged: true, fallbackVersion: "0.0.10" });
  assert.equal(preHydratePackagedView.canAutoUpdate, true);
  assert.equal(preHydratePackagedView.isDesktopDev, false);
});

test("packaged desktop checkForUpdates uses desktop bridge without hitting RPC before state hydration", async () => {
  const g = globalThis as { tomiaDesktop?: TomiaDesktopBridge; fetch: typeof fetch };
  const originalBridge = g.tomiaDesktop;
  const originalFetch = g.fetch;
  let fetchCalls = 0;
  let desktopChecks = 0;
  g.fetch = (async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
  }) as typeof fetch;
  g.tomiaDesktop = {
    platform: "win32",
    appVersion: "0.0.10",
    isPackaged: true,
    connection: { id: "local", name: "本机", kind: "local" },
    openExternal: async () => true,
    notify: async () => true,
    openConnectionManager: async () => true,
    switchConnection: async () => true,
    onFocusThread: () => () => undefined,
    onConnectionStatus: () => () => undefined,
    checkForUpdates: async () => {
      desktopChecks += 1;
      return {
        phase: "up-to-date",
        isPackaged: true,
        currentVersion: "0.0.10",
        latestVersion: "0.0.10",
        releasesUrl: TOMIA_RELEASES_URL,
        autoDownload: true,
      };
    },
  };
  try {
    await checkForUpdates(true);
    assert.equal(desktopChecks, 1);
    assert.equal(fetchCalls, 0);
  } finally {
    if (originalBridge === undefined) delete g.tomiaDesktop;
    else g.tomiaDesktop = originalBridge;
    g.fetch = originalFetch;
  }
});

test("desktop release config uses GitHub-safe Windows NSIS artifactName without spaces and verifies latest manifests", () => {
  const builderYml = readFileSync(resolve(process.cwd(), "desktop/electron-builder.yml"), "utf8");
  const nsisBlock = builderYml.split(/\r?\nnsis:\r?\n/)[1]?.split(/\r?\n[a-z]+:\r?\n/)[0] ?? "";
  const artifactMatch = /^\s+artifactName:\s*(.+)$/m.exec(nsisBlock);
  assert.ok(artifactMatch, "nsis.artifactName must be configured so Windows exe matches latest.yml on GitHub Releases");
  assert.doesNotMatch(artifactMatch[1]!.trim(), /\s/, "nsis.artifactName must not contain spaces");

  const workflow = readFileSync(resolve(process.cwd(), ".github/workflows/desktop-release.yml"), "utf8");
  assert.match(workflow, /desktop\/release\/latest\*\.yml/);
  assert.doesNotMatch(workflow, /desktop\/release\/\*\.yml/);
  assert.match(workflow, /Verify update metadata and asset filenames/);
});

test("update formatting helpers produce human-readable bytes, speeds and timestamps", () => {
  assert.equal(formatUpdateBytes(512), "512 B");
  assert.equal(formatUpdateBytes(1536), "1.5 KB");
  assert.equal(formatUpdateBytes(18.4 * 1024 * 1024), "18.4 MB");
  assert.equal(formatUpdateSpeed(0), "");
  assert.equal(formatUpdateSpeed(3.2 * 1024 * 1024), "3.2 MB/s");
  assert.equal(formatUpdateDate("2026-12-15T08:00:00Z"), "2026-12-15");
  const now = Date.parse("2026-12-15T10:00:00Z");
  assert.equal(formatCheckedAgo("2026-12-15T09:59:30Z", now), "刚刚");
  assert.equal(formatCheckedAgo("2026-12-15T09:55:00Z", now), "5 分钟前");
  assert.equal(formatCheckedAgo("2026-12-15T07:00:00Z", now), "3 小时前");
});
