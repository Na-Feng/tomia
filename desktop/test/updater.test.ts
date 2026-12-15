import { test } from "node:test";
import assert from "node:assert/strict";
import { DesktopUpdateController, type DesktopUpdaterAdapter, type DesktopUpdaterDialog, type DesktopUpdaterEvent } from "../src/updater.js";
import type { DesktopUpdateState } from "../src/types.js";

function createMockUpdater() {
  const listeners = new Map<DesktopUpdaterEvent, Array<(payload?: unknown) => void>>();
  let checkCount = 0;
  let downloadCount = 0;
  let quitCount = 0;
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
    quitAndInstall() {
      quitCount += 1;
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
    counts: () => ({ checkCount, downloadCount, quitCount }),
  };
}

function createMockDialog(response = 0) {
  const messages: Array<{ title: string; message: string }> = [];
  const errors: Array<{ title: string; message: string }> = [];
  const dialog: DesktopUpdaterDialog = {
    async showMessageBox(options) {
      messages.push({ title: options.title, message: options.message });
      return { response };
    },
    showErrorBox(title, message) {
      errors.push({ title, message });
    },
  };
  return { dialog, messages, errors };
}

test("DesktopUpdateController tracks full packaged lifecycle with progress and install hook", async () => {
  const mock = createMockUpdater();
  const dlg = createMockDialog();
  const transitions: DesktopUpdateState[] = [];
  let openedUi = 0;
  let beforeInstall = 0;

  const controller = new DesktopUpdateController({
    isPackaged: true,
    currentVersion: "0.1.0",
    releasesUrl: "https://github.com/Na-Feng/tomia/releases",
    updater: mock.adapter,
    dialog: dlg.dialog,
    hasRendererUi: () => true,
    onOpenUi: () => { openedUi += 1; },
    onStateChange: (state) => transitions.push(state),
    onBeforeInstall: () => { beforeInstall += 1; },
    logError: () => undefined,
  });

  assert.equal(controller.initialize(), true);
  assert.equal(mock.adapter.autoDownload, false);
  assert.equal(controller.getState().phase, "checking");
  assert.equal(controller.installUpdate(), false);

  mock.emit("update-available", {
    version: "0.2.0",
    releaseName: "Tomia v0.2.0",
    releaseDate: "2026-12-15T00:00:00Z",
    releaseNotes: "### Highlights\n- Added update modal<br/>- Faster startup",
  });
  await Promise.resolve();
  const available = controller.getState();
  assert.equal(available.phase, "available");
  assert.equal(available.latestVersion, "0.2.0");
  assert.equal(available.releaseName, "Tomia v0.2.0");
  assert.match(available.releaseNotes ?? "", /Highlights\n- Added update modal\n- Faster startup/);
  assert.equal(dlg.messages.length, 0);

  await controller.downloadUpdate();
  assert.equal(controller.getState().phase, "downloading");
  assert.equal(mock.counts().downloadCount, 1);

  mock.emit("download-progress", { percent: 45.6, transferred: 20_000_000, total: 44_000_000, bytesPerSecond: 3_500_000 });
  const mid = controller.getState();
  assert.equal(mid.phase, "downloading");
  assert.deepEqual(mid.progress, { percent: 45.6, transferred: 20_000_000, total: 44_000_000, bytesPerSecond: 3_500_000 });

  mock.emit("update-downloaded", { version: "0.2.0" });
  await Promise.resolve();
  const ready = controller.getState();
  assert.equal(ready.phase, "downloaded");
  assert.equal(ready.progress?.percent, 100);

  await controller.checkForUpdatesInteractive();
  assert.equal(openedUi, 1);
  assert.equal(controller.getState().phase, "downloaded");

  assert.equal(controller.installUpdate(), true);
  assert.equal(beforeInstall, 1);
  assert.equal(mock.counts().quitCount, 1);
  assert.ok(transitions.some((s) => s.phase === "downloading" && s.progress?.percent === 45.6));
});

test("DesktopUpdateController handles errors and non-packaged dev mode in renderer and fallback modes", async () => {
  const mock = createMockUpdater();
  const dlg = createMockDialog(1);
  let openedUi = 0;

  const devController = new DesktopUpdateController({
    isPackaged: false,
    currentVersion: "0.1.0",
    releasesUrl: "https://github.com/Na-Feng/tomia/releases",
    updater: mock.adapter,
    dialog: dlg.dialog,
    hasRendererUi: () => true,
    onOpenUi: () => { openedUi += 1; },
  });
  assert.equal(devController.initialize(), false);
  assert.equal(devController.getState().phase, "unsupported");
  await devController.checkForUpdatesInteractive();
  assert.equal(openedUi, 1);
  assert.equal(dlg.messages.length, 0);

  const fallbackDev = new DesktopUpdateController({
    isPackaged: false,
    currentVersion: "0.1.0",
    releasesUrl: "https://github.com/Na-Feng/tomia/releases",
    updater: mock.adapter,
    dialog: dlg.dialog,
    hasRendererUi: () => false,
  });
  await fallbackDev.checkForUpdatesInteractive();
  assert.equal(dlg.messages.length, 1);
  assert.equal(dlg.messages[0]?.title, "检查更新");

  const errMock = createMockUpdater();
  errMock.setDownloadError(new Error("code signature invalid"));
  const packaged = new DesktopUpdateController({
    isPackaged: true,
    currentVersion: "0.1.0",
    updater: errMock.adapter,
    dialog: dlg.dialog,
    hasRendererUi: () => true,
    logError: () => undefined,
  });
  packaged.initialize();
  errMock.emit("update-available", { version: "0.2.0" });
  const failed = await packaged.downloadUpdate();
  assert.equal(failed.phase, "error");
  assert.equal(failed.error, "code signature invalid");
});
