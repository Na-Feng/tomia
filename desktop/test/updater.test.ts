import { test } from "node:test";
import assert from "node:assert/strict";
import { DesktopUpdateController, formatUpdaterError, type DesktopUpdaterAdapter, type DesktopUpdaterEvent } from "../src/updater.js";
import type { DesktopUpdateState } from "../src/types.js";

function createMockUpdater() {
  const listeners = new Map<DesktopUpdaterEvent, Array<(payload?: unknown) => void>>();
  let checkCount = 0;
  let downloadCount = 0;
  const quitCalls: Array<{ isSilent?: boolean; isForceRunAfter?: boolean }> = [];
  let checkError: Error | undefined;
  let downloadError: Error | undefined;

  const adapter: DesktopUpdaterAdapter = {
    autoDownload: true,
    async checkForUpdates() {
      checkCount += 1;
      if (checkError) throw checkError;
    },
    async downloadUpdate() {
      downloadCount += 1;
      if (downloadError) throw downloadError;
    },
    quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean) {
      quitCalls.push({ isSilent, isForceRunAfter });
    },
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return adapter;
    },
  };

  return {
    adapter,
    emit(event: DesktopUpdaterEvent, payload?: unknown) {
      for (const listener of listeners.get(event) ?? []) listener(payload);
    },
    setCheckError(error?: Error) { checkError = error; },
    setDownloadError(error?: Error) { downloadError = error; },
    counts: () => ({ checkCount, downloadCount, quitCalls }),
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function createController(
  mock: ReturnType<typeof createMockUpdater>,
  overrides: Partial<ConstructorParameters<typeof DesktopUpdateController>[0]> = {},
) {
  const transitions: DesktopUpdateState[] = [];
  const controller = new DesktopUpdateController({
    isPackaged: true,
    currentVersion: "0.1.0",
    releasesUrl: "https://github.com/Na-Feng/tomia/releases",
    updater: mock.adapter,
    onStateChange: (state) => transitions.push(state),
    logError: () => undefined,
    initialDelayMs: 60_000,
    pollIntervalMs: 60_000,
    ...overrides,
  });
  return { controller, transitions };
}

test("DesktopUpdateController defaults to background auto download and full lifecycle", async () => {
  const mock = createMockUpdater();
  let beforeInstall = 0;
  const { controller, transitions } = createController(mock, {
    onBeforeInstall: () => { beforeInstall += 1; },
  });

  assert.equal(controller.initialize(), true);
  assert.equal(mock.adapter.autoDownload, false, "controller owns autoDownload so adapter never spawns duplicate unawaited downloads");
  assert.equal(mock.adapter.autoInstallOnAppQuit, true);
  assert.equal(controller.getState().phase, "idle");
  assert.equal(controller.getState().autoDownload, true);
  assert.equal(mock.counts().checkCount, 0, "initialize must not check synchronously");

  const installingEarly = await controller.installUpdate();
  assert.equal(installingEarly, false, "install before download is rejected");

  mock.emit("update-available", {
    version: "0.2.0",
    releaseName: "Tomia v0.2.0",
    releaseDate: "2026-12-15T00:00:00Z",
    releaseNotes: "### Highlights\n- Added update modal<br/>- Faster startup",
  });
  await tick();
  const available = controller.getState();
  assert.equal(available.phase, "downloading");
  assert.equal(mock.counts().downloadCount, 1, "autoDownload downloads without user action");

  mock.emit("download-progress", { percent: 45.6, transferred: 20_000_000, total: 44_000_000, bytesPerSecond: 3_500_000 });
  const mid = controller.getState();
  assert.equal(mid.phase, "downloading");
  assert.deepEqual(mid.progress, { percent: 45.6, transferred: 20_000_000, total: 44_000_000, bytesPerSecond: 3_500_000 });

  mock.emit("update-downloaded", { version: "0.2.0", releaseNotes: "### Highlights\n- Added update modal<br/>- Faster startup" });
  await tick();
  const ready = controller.getState();
  assert.equal(ready.phase, "downloaded");
  assert.equal(ready.progress?.percent, 100);
  assert.equal(ready.latestVersion, "0.2.0");
  assert.match(ready.releaseNotes ?? "", /Highlights\n- Added update modal\n- Faster startup/);

  const installed = await controller.installUpdate();
  assert.equal(installed, true);
  assert.equal(beforeInstall, 1);
  assert.deepEqual(mock.counts().quitCalls, [{ isSilent: false, isForceRunAfter: true }]);
  assert.equal(controller.getState().phase, "installing");
  assert.ok(transitions.some((s) => s.phase === "downloading" && s.progress?.percent === 45.6));
});

test("DesktopUpdateController skips checks while busy and polls after the initial delay", async () => {
  const mock = createMockUpdater();
  const { controller } = createController(mock, { initialDelayMs: 5, pollIntervalMs: 60_000 });

  controller.initialize();
  assert.equal(mock.counts().checkCount, 0);
  await sleep(25);
  assert.ok(mock.counts().checkCount >= 1, "initial delayed check fires");

  mock.emit("update-available", { version: "0.2.0" });
  await tick();
  const downloadsBefore = mock.counts().downloadCount;
  const checksBefore = mock.counts().checkCount;
  await controller.checkForUpdates();
  assert.equal(mock.counts().checkCount, checksBefore, "no re-check while downloading");
  assert.equal(mock.counts().downloadCount, downloadsBefore);

  controller.dispose();
});

test("setAutoDownload disables background download and leaves phase at available", async () => {
  const mock = createMockUpdater();
  const { controller: ctrl } = createController(mock);
  ctrl.initialize();

  ctrl.setAutoDownload(false);
  assert.equal(mock.adapter.autoDownload, false);
  assert.equal(ctrl.getState().autoDownload, false);

  mock.emit("update-available", { version: "0.2.0" });
  await tick();
  assert.equal(ctrl.getState().phase, "available");
  assert.equal(mock.counts().downloadCount, 0, "manual mode does not auto download");

  ctrl.setAutoDownload(true);
  assert.equal(mock.adapter.autoDownload, false);
  assert.equal(ctrl.getState().autoDownload, true);
});

test("installUpdate rolls back to downloaded when onBeforeInstall fails", async () => {
  const mock = createMockUpdater();
  const { controller } = createController(mock, {
    onBeforeInstall: () => { throw new Error("stop engines failed"); },
  });
  controller.initialize();
  mock.emit("update-downloaded", { version: "0.2.0" });
  await tick();
  assert.equal(controller.getState().phase, "downloaded");

  const ok = await controller.installUpdate();
  assert.equal(ok, false);
  assert.equal(controller.getState().phase, "downloaded");
  assert.equal(mock.counts().quitCalls.length, 0);
});

test("DesktopUpdateController reports download errors and non-packaged mode", async () => {
  const mock = createMockUpdater();
  mock.setDownloadError(new Error("code signature invalid"));
  const { controller } = createController(mock);
  controller.initialize();
  mock.emit("update-available", { version: "0.2.0" });
  await tick();
  const failed = controller.getState();
  assert.equal(failed.phase, "error");
  assert.equal(failed.error, "code signature invalid");

  const devMock = createMockUpdater();
  const { controller: dev } = createController(devMock, { isPackaged: false });
  assert.equal(dev.initialize(), false);
  assert.equal(dev.getState().phase, "unsupported");
  let opened = 0;
  const { controller: devInteractive } = createController(devMock, { isPackaged: false, onOpenUi: () => { opened += 1; } });
  await devInteractive.checkForUpdatesInteractive();
  assert.equal(opened, 1);
  assert.equal(devInteractive.getState().phase, "unsupported");
});

test("dispose clears scheduled checks", async () => {
  const mock = createMockUpdater();
  const { controller } = createController(mock, { initialDelayMs: 5, pollIntervalMs: 5 });
  controller.initialize();
  controller.dispose();
  await sleep(30);
  assert.equal(mock.counts().checkCount, 0);
});

test("formatUpdaterError strips misleading auth-token 404 boilerplate and raw headers", () => {
  const github404 = new Error(
    `HttpError: 404 Not Found\n"method: GET url: https://github.com/Na-Feng/tomia/releases/download/v0.0.10/latest.yml\n\nPlease double check that your authentication token is correct. Due to security reasons, actual status maybe not reported, but 404.\n"\nHeaders: {\n  "server": "github.com"\n}`,
  );
  const formattedMeta = formatUpdaterError(github404);
  assert.match(formattedMeta, /HTTP 404/);
  assert.match(formattedMeta, /latest\.yml/);
  assert.doesNotMatch(formattedMeta, /authentication token/i);
  assert.doesNotMatch(formattedMeta, /Headers:/);

  const asset404 = new Error('Cannot download "https://github.com/Na-Feng/tomia/releases/download/v0.0.10/Tomia-Setup-0.0.10.exe", status 404: Not Found');
  const formattedAsset = formatUpdaterError(asset404);
  assert.match(formattedAsset, /HTTP 404/);
  assert.match(formattedAsset, /Tomia-Setup-0\.0\.10\.exe/);

  assert.equal(formatUpdaterError(new Error("code signature invalid")), "code signature invalid");
});

test("DesktopUpdateController deduplicates error event and rejection for the same error instance", async () => {
  const mock = createMockUpdater();
  let logged = 0;
  const err = new Error('Cannot download "https://github.com/Na-Feng/tomia/releases/download/v0.0.10/Tomia-Setup-0.0.10.exe", status 404: Not Found');
  mock.adapter.checkForUpdates = async () => {
    mock.emit("error", err);
    throw err;
  };
  const { controller, transitions } = createController(mock, { logError: () => { logged += 1; } });
  controller.initialize();
  const state = await controller.checkForUpdates();
  assert.equal(state.phase, "error");
  assert.match(state.error ?? "", /HTTP 404/);
  assert.equal(logged, 1);
  assert.equal(transitions.filter((item) => item.phase === "error").length, 1);
});
