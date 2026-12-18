import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseReadyLine, resolveReadyTimeoutMs, resolveServerEntry, LocalDaemonHost } from "../src/daemon-host.js";
import { appendDesktopLog, serializeDesktopLogEntry } from "../src/desktop-log.js";
import { mergeUniquePath, parseNullSeparatedEnv, resolveDesktopEnv } from "../src/env-path.js";
import { defaultWindowSize, intersectsWorkArea, parseWindowState, readWindowStateFile, resolveWindowState, writeWindowStateFile } from "../src/window-state.js";
import { createWindowAttention, notificationSettingsUrl } from "../src/window-attention.js";

function testTempDir(name: string): string {
  return resolve(process.cwd(), "..", ".tmp", `${name}-${process.pid}-${randomUUID().slice(0, 8)}`);
}

function processExists(pid: number): boolean {
  if (process.platform === "win32") {
    const result = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true });
    return result.stdout.includes(`","${pid}",`);
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    return true;
  }
}

test("parseNullSeparatedEnv parses equals and newlines in values", () => {
  const parsed = parseNullSeparatedEnv(`A=1\0B=x=y\nnext\0EMPTY=\0NO_VALUE\0=bad\0`);
  assert.equal(parsed.A, "1");
  assert.equal(parsed.B, "x=y\nnext");
  assert.equal(parsed.EMPTY, "");
  assert.equal(parsed.NO_VALUE, undefined);
});

test("mergeUniquePath preserves order and removes duplicates", () => {
  assert.equal(mergeUniquePath("/a:/b:/a", ["/c", "/b", "/d"], ":"), "/a:/b:/c:/d");
  assert.equal(mergeUniquePath(undefined, ["/x", "/x"], ":"), "/x");
  assert.equal(mergeUniquePath("C:\\a;C:\\b", ["C:\\c", "C:\\a"], ";"), "C:\\a;C:\\b;C:\\c");
});

test("resolveDesktopEnv passes win32 through and merges login shell or fallback paths", () => {
  const win32 = resolveDesktopEnv({ PATH: "C:\\windows", HOME: "C:\\Users\\me", EXTRA: "x" }, "win32");
  assert.deepEqual(win32, { PATH: "C:\\windows", HOME: "C:\\Users\\me", EXTRA: "x" });

  const win32WithCliDirs = resolveDesktopEnv({ Path: "C:\\windows", USERPROFILE: "C:\\Users\\me", APPDATA: "C:\\Users\\me\\AppData\\Roaming" }, "win32");
  assert.equal(win32WithCliDirs.Path, "C:\\windows;C:\\Users\\me\\.local\\bin;C:\\Users\\me\\AppData\\Roaming\\npm");

  const seen: Array<{ shell: string; args: string[]; timeout: number }> = [];
  const merged = resolveDesktopEnv({ PATH: "/base", HOME: "/home/base", SHELL: "/bin/zsh" }, "darwin", (shell, args, timeoutMs) => {
    seen.push({ shell, args, timeout: timeoutMs });
    return `PATH=/shell-path\0HOME=/home/shell\0HTTPS_PROXY=http://proxy.example:8080\0LANG=en_US.UTF-8\0`;
  });
  assert.deepEqual(seen, [{ shell: "/bin/zsh", args: ["-ilc", "env -0"], timeout: 3000 }]);
  assert.equal(merged.HOME, "/home/shell");
  assert.equal(merged.HTTPS_PROXY, "http://proxy.example:8080");
  assert.equal(merged.LANG, "en_US.UTF-8");
  assert.equal(merged.PATH, "/shell-path:/opt/homebrew/bin:/usr/local/bin:/home/shell/.local/bin");

  const fallback = resolveDesktopEnv({ PATH: "/base", HOME: "/home/base" }, "linux", () => { throw new Error("shell unavailable"); });
  assert.equal(fallback.PATH, "/base:/opt/homebrew/bin:/usr/local/bin:/home/base/.local/bin");
});

test("parseReadyLine validates ready output", () => {
  const ready = { url: "http://127.0.0.1:3456/?token=t", port: 3456, host: "127.0.0.1", token: "t", socket: "/tmp/t.sock", pid: 123, data_dir: "/tmp/data" };
  assert.deepEqual(parseReadyLine(`TOMIA_READY ${JSON.stringify(ready)}`), ready);
  assert.equal(parseReadyLine("noise"), undefined);
  assert.equal(parseReadyLine("TOMIA_READY not-json"), undefined);
  assert.equal(parseReadyLine(`TOMIA_READY ${JSON.stringify({ ...ready, token: "" })}`), undefined);
  assert.equal(parseReadyLine(`TOMIA_READY ${JSON.stringify({ ...ready, port: 0 })}`), undefined);
});

test("resolveServerEntry finds packaged and development daemon entries", () => {
  const root = testTempDir("desktop-entry");
  try {
    const packaged = resolve(root, "resources", "server", "dist", "daemon.js");
    mkdirSync(resolve(packaged, ".."), { recursive: true });
    writeFileSync(packaged, "// daemon\n");
    assert.equal(resolveServerEntry({ isPackaged: true, resourcesPath: resolve(root, "resources"), appPath: resolve(root, "desktop") }), packaged);

    const development = resolve(root, "dist", "daemon.js");
    mkdirSync(resolve(development, ".."), { recursive: true });
    writeFileSync(development, "// daemon\n");
    assert.equal(resolveServerEntry({ isPackaged: false, resourcesPath: resolve(root, "resources"), appPath: resolve(root, "desktop") }), development);
    assert.throws(() => resolveServerEntry({ isPackaged: true, resourcesPath: resolve(root, "missing"), appPath: resolve(root, "desktop") }), /not found/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveReadyTimeoutMs uses a longer first-launch budget on Windows", () => {
  assert.equal(resolveReadyTimeoutMs(undefined, "win32"), 60_000);
  assert.equal(resolveReadyTimeoutMs(undefined, "darwin"), 15_000);
  assert.equal(resolveReadyTimeoutMs(123, "win32"), 123);
});

test("desktop diagnostic log writes structured JSONL", () => {
  const root = testTempDir("desktop-log");
  try {
    const file = resolve(root, "nested", "desktop.jsonl");
    const serialized = serializeDesktopLogEntry("desktop.test", { alpha: 1 }, new Date("2026-01-02T03:04:05.000Z"));
    assert.deepEqual(JSON.parse(serialized), { ts: "2026-01-02T03:04:05.000Z", event: "desktop.test", alpha: 1 });
    appendDesktopLog(file, "daemon.state", { state: "error", error: "failed" });
    const rows = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.event, "daemon.state");
    assert.equal(rows[0]!.error, "failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("LocalDaemonHost terminates the timed-out daemon process tree", { timeout: 10_000 }, async () => {
  const dataDir = testTempDir("desktop-host-cleanup");
  mkdirSync(dataDir, { recursive: true });
  const serverEntry = resolve(dataDir, "hang.js");
  writeFileSync(serverEntry, "setInterval(() => {}, 1000);\n");
  const host = new LocalDaemonHost({ serverEntry, dataDir, execPath: process.execPath, readyTimeoutMs: 100 });
  try {
    const error = await host.start().catch((err: unknown) => err) as Error;
    const pid = Number(/pid=(\d+)/.exec(error.message)?.[1]);
    assert.ok(pid > 0);
    let exited = false;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (!processExists(pid)) {
        exited = true;
        break;
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    assert.equal(exited, true, `daemon process ${pid} survived startup failure cleanup`);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("LocalDaemonHost starts root daemon, checks authenticated status and stops gracefully", { timeout: 30_000 }, async () => {
  const dataDir = testTempDir("desktop-host-test");
  const serverEntry = resolve(process.cwd(), "..", "dist", "daemon.js");
  assert.equal(existsSync(serverEntry), true, "run npm run build:server before desktop tests");
  const states: string[] = [];
  const host = new LocalDaemonHost({
    serverEntry,
    dataDir,
    execPath: process.execPath,
    readyTimeoutMs: 15_000,
    onStateChange: (state) => states.push(state),
  });
  try {
    const info = await host.start();
    assert.equal(info.data_dir, dataDir);
    assert.equal(info.pid > 0, true);
    assert.equal(host.state(), "connected");
    assert.deepEqual(host.info(), info);

    const unauthorized = await fetch(`http://127.0.0.1:${info.port}/api/status`);
    assert.equal(unauthorized.status, 401);
    const authorized = await fetch(`http://127.0.0.1:${info.port}/api/status`, { headers: { "x-tomia-token": info.token } });
    assert.equal(authorized.status, 200);
    await authorized.arrayBuffer();

    const bootstrapRes = await fetch(`http://127.0.0.1:${info.port}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tomia-token": info.token },
      body: JSON.stringify({ jsonrpc: "2.0", id: "boot", method: "bootstrap", params: {} }),
    });
    assert.equal(bootstrapRes.status, 200);
    const bootstrapPayload = await bootstrapRes.json() as { result?: { project?: string; recent_workspaces?: unknown[] } };
    assert.equal(bootstrapPayload.result?.project, "");
    assert.deepEqual(bootstrapPayload.result?.recent_workspaces, []);

    await host.stop();
    assert.equal(host.state(), "idle");
    assert.equal(host.info(), undefined);
    assert.ok(states.includes("connecting"));
    assert.ok(states.includes("connected"));
  } finally {
    if (host.state() !== "idle") await host.stop().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("defaultWindowSize adapts to work area with floors and caps", () => {
  assert.deepEqual(defaultWindowSize({ width: 2560, height: 1440 }), { width: 1920, height: 1238 });
  assert.equal(defaultWindowSize({ width: 1512, height: 982 }).width, 1240);
  assert.equal(defaultWindowSize({ width: 1512, height: 982 }).height, 845);
  const tiny = defaultWindowSize({ width: 1000, height: 700 });
  assert.ok(tiny.width >= 960);
  assert.ok(tiny.height >= 640);
  const large = defaultWindowSize({ width: 3440, height: 1440 });
  assert.ok(large.width <= 3440 - 64);
  assert.ok(large.height <= 1440 - 64);
  assert.equal(defaultWindowSize({ width: 3000, height: 2000 }).height, 1280);
});

test("parseWindowState validates shape and bounds", () => {
  assert.deepEqual(parseWindowState({ width: 1440, height: 900, x: 10, y: 20, maximized: true }), { width: 1440, height: 900, x: 10, y: 20, maximized: true });
  assert.deepEqual(parseWindowState({ width: 1440, height: 900 }), { width: 1440, height: 900 });
  assert.equal(parseWindowState(undefined), undefined);
  assert.equal(parseWindowState(null), undefined);
  assert.equal(parseWindowState("x"), undefined);
  assert.equal(parseWindowState([1440, 900]), undefined);
  assert.equal(parseWindowState({ width: "1440", height: 900 }), undefined);
  assert.equal(parseWindowState({ width: 399, height: 900 }), undefined);
  assert.equal(parseWindowState({ width: 1440, height: 5000 }), undefined);
  assert.equal(parseWindowState({ width: -100, height: 900 }), undefined);
  assert.equal(parseWindowState({ width: 1440.5, height: 900 }), undefined);
  assert.equal(parseWindowState({ width: 1440, height: 900, x: Number.NaN }), undefined);
  assert.equal(parseWindowState({ width: 1440, height: 900, maximized: "yes" }), undefined);
});

test("intersectsWorkArea requires meaningful overlap", () => {
  const areas = [{ x: 0, y: 0, width: 2560, height: 1440 }];
  assert.equal(intersectsWorkArea({ x: 100, y: 100, width: 1440, height: 900 }, areas), true);
  assert.equal(intersectsWorkArea({ x: 5000, y: 5000, width: 1440, height: 900 }, areas), false);
  assert.equal(intersectsWorkArea({ x: 2470, y: 0, width: 1440, height: 900 }, areas), false);
  assert.equal(intersectsWorkArea({ x: 2460, y: 0, width: 1440, height: 900 }, areas), true);
  assert.equal(intersectsWorkArea({ x: 0, y: 1365, width: 1440, height: 900 }, areas), false);
  const multi = [areas[0], { x: 2560, y: 0, width: 1920, height: 1080 }];
  assert.equal(intersectsWorkArea({ x: 2600, y: 100, width: 1000, height: 800 }, multi), true);
});

test("resolveWindowState keeps on-screen saved state and falls back otherwise", () => {
  const areas = [{ x: 0, y: 0, width: 2560, height: 1440 }];
  const primary = { width: 2560, height: 1440 };
  const saved = { width: 1440, height: 900, x: 100, y: 100, maximized: true };
  assert.deepEqual(resolveWindowState(saved, areas, primary), saved);
  const unpositioned = { width: 1440, height: 900 };
  assert.deepEqual(resolveWindowState(unpositioned, areas, primary), unpositioned);
  const offscreen = resolveWindowState({ width: 1440, height: 900, x: 9000, y: 9000 }, areas, primary);
  assert.deepEqual(offscreen, { width: 1920, height: 1238 });
  assert.equal(offscreen.x, undefined);
  assert.deepEqual(resolveWindowState(undefined, areas, primary), { width: 1920, height: 1238 });
});

test("readWindowStateFile and writeWindowStateFile round-trip in temp dir", () => {
  const root = testTempDir("window-state");
  try {
    const file = resolve(root, "nested", "state.json");
    assert.equal(readWindowStateFile(file), undefined);
    const state = { width: 1440, height: 900, x: 5, y: 6, maximized: false };
    writeWindowStateFile(file, state);
    assert.deepEqual(readWindowStateFile(file), state);
    writeFileSync(file, "not json{");
    assert.equal(readWindowStateFile(file), undefined);
    writeFileSync(file, JSON.stringify({ width: 1, height: 1 }));
    assert.equal(readWindowStateFile(file), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("createWindowAttention handles macOS dock bounce and cancellation", () => {
  const bounces: string[] = [];
  const cancelled: number[] = [];
  let focused = false;
  let nextId = 10;
  const win = { isDestroyed: () => false, isFocused: () => focused, flashFrame() {} };
  const setAttention = createWindowAttention({
    platform: "darwin",
    dock: {
      bounce(type = "informational") { bounces.push(type); return ++nextId; },
      cancelBounce(id) { cancelled.push(id); },
    },
  });

  assert.equal(setAttention(win, "informational"), true);
  assert.deepEqual(bounces, ["informational"]);
  assert.equal(setAttention(win, "critical"), true);
  assert.deepEqual(bounces, ["informational", "critical"]);

  // Clearing cancels all tracked bounces
  assert.equal(setAttention(win, null), true);
  assert.deepEqual(cancelled, [11, 12]);

  // Focused window skips bounce
  focused = true;
  assert.equal(setAttention(win, "critical"), false);
  assert.deepEqual(bounces, ["informational", "critical"]);
});

test("createWindowAttention flashes taskbar on Windows with auto-clear and critical priority", () => {
  const flashes: boolean[] = [];
  let pendingTimer: (() => void) | undefined;
  const win = { isDestroyed: () => false, isFocused: () => false, flashFrame(flag: boolean) { flashes.push(flag); } };
  const setAttention = createWindowAttention({
    platform: "win32",
    setTimer(fn) { pendingTimer = fn; return 1 as unknown as ReturnType<typeof setTimeout>; },
    clearTimer() { pendingTimer = undefined; },
  });

  assert.equal(setAttention(win, "informational"), true);
  assert.deepEqual(flashes, [true]);
  pendingTimer?.();
  assert.deepEqual(flashes, [true, false]);

  assert.equal(setAttention(win, "critical"), true);
  assert.deepEqual(flashes, [true, false, true]);
  // Informational does not downgrade an active critical flash
  assert.equal(setAttention(win, "informational"), false);
  assert.equal(setAttention(win, null), true);
  assert.deepEqual(flashes, [true, false, true, false]);
});

test("notificationSettingsUrl resolves platform deep links", () => {
  assert.equal(notificationSettingsUrl("darwin", "ai.tomia.desktop"), "x-apple.systempreferences:com.apple.preference.notifications?id=ai.tomia.desktop");
  assert.equal(notificationSettingsUrl("darwin"), "x-apple.systempreferences:com.apple.preference.notifications");
  assert.equal(notificationSettingsUrl("win32"), "ms-settings:notifications");
  assert.equal(notificationSettingsUrl("linux"), undefined);
});
