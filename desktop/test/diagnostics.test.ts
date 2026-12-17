import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import { appendDesktopLog, redactDesktopDiagnosticText, serializeDesktopLogEntry } from "../src/desktop-log.js";
import { buildDesktopFeedbackUrl, collectDesktopDiagnosticFiles, createZipArchive, RendererErrorLimiter } from "../src/diagnostics.js";

function tempDir(name: string): string {
  return resolve(process.cwd(), "..", ".tmp", `${name}-${process.pid}-${randomUUID().slice(0, 8)}`);
}

function readZipEntries(zip: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  let offset = 0;
  while (offset + 30 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
    const compSize = zip.readUInt32LE(offset + 18);
    const nameLen = zip.readUInt16LE(offset + 26);
    const extraLen = zip.readUInt16LE(offset + 28);
    const name = zip.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    const dataStart = offset + 30 + nameLen + extraLen;
    result[name] = inflateRawSync(zip.subarray(dataStart, dataStart + compSize)).toString("utf8");
    offset = dataStart + compSize;
  }
  return result;
}

test("desktop log redacts secrets and rotates by size with retention pruning", () => {
  const dir = tempDir("desktop-log-rot");
  try {
    const file = resolve(dir, "desktop.jsonl");
    const line = serializeDesktopLogEntry("desktop.test", { msg: "Authorization: Bearer my-secret-token-123456" }, new Date("2026-12-17T00:00:00.000Z"));
    assert.equal(line.includes("my-secret-token-123456"), false);
    assert.equal(line.includes("[REDACTED]"), true);

    let clock = new Date("2026-12-17T00:00:00.000Z");
    for (let i = 0; i < 10; i += 1) {
      clock = new Date(clock.getTime() + 1000);
      appendDesktopLog(file, `step.${i}`, { pad: "a".repeat(500) }, { maxBytes: 1024, maxFiles: 2, retentionDays: 7, now: clock });
    }
    const rotated = readdirSync(dir).filter((name) => /^desktop-\d{4}-\d{2}-\d{2}/.test(name));
    assert.ok(rotated.length >= 1 && rotated.length <= 2);
    assert.ok(readFileSync(file, "utf8").length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collectDesktopDiagnosticFiles merges desktop logs, fallback daemon logs, and client errors with redaction", () => {
  const root = tempDir("desktop-diag-bundle");
  const desktopLogs = resolve(root, "logs");
  const daemonData = resolve(root, "runtime");
  try {
    mkdirSync(desktopLogs, { recursive: true });
    mkdirSync(resolve(daemonData, "logs"), { recursive: true });
    writeFileSync(resolve(desktopLogs, "desktop.jsonl"), "{\"ts\":\"2026-12-17T00:00:00.000Z\",\"event\":\"desktop.startup\",\"user_data\":\"/Users/alice/AppData\"}\n");
    writeFileSync(resolve(daemonData, "logs", "tomia.jsonl"), "{\"ts\":\"2026-12-17T00:00:01.000Z\",\"level\":\"error\",\"event\":\"daemon.crash\",\"msg\":\"key=sk-1234567890abcdef1234\"}\n");
    writeFileSync(resolve(daemonData, "daemon.log"), "fatal startup stderr at /Users/alice/runtime\n");

    const collected = collectDesktopDiagnosticFiles({
      desktopLogsDir: desktopLogs,
      localDaemonDataDir: daemonData,
      appVersion: "0.0.4",
      isPackaged: true,
      connectionKind: "local",
      daemonState: "error",
      clientErrors: [{ ts: "2026-12-17T00:00:02.000Z", errorId: "ERR-AABBCCDD", source: "window_error", message: "fail at /Users/alice/ui.js" }],
      homeDir: "/Users/alice",
    });
    const zip = createZipArchive(collected.files);
    const extracted = readZipEntries(zip);
    assert.ok(extracted["desktop-meta.json"]?.includes("\"app_version\": \"0.0.4\""));
    assert.equal(extracted["desktop.jsonl"]?.includes("/Users/alice"), false);
    assert.ok(extracted["desktop.jsonl"]?.includes("~/AppData"));
    assert.equal(extracted["daemon-tomia.jsonl"]?.includes("sk-1234567890abcdef1234"), false);
    assert.ok(extracted["daemon-stdout.log"]?.includes("~/runtime"));
    assert.ok(extracted["renderer-errors.json"]?.includes("ERR-AABBCCDD"));
    assert.equal(extracted["renderer-errors.json"]?.includes("/Users/alice"), false);

    assert.equal(redactDesktopDiagnosticText("token=abcdefgh12345678 /Users/alice/x", "/Users/alice"), "token=[REDACTED] ~/x");

    const feedbackUrl = buildDesktopFeedbackUrl({
      repoUrl: "https://github.com/Na-Feng/tomia",
      appVersion: "0.0.4",
      platform: "win32",
      arch: "x64",
      errorTitle: "Tomia 启动失败",
      errorSummary: "daemon timeout token=supersecret12345",
    });
    const parsed = new URL(feedbackUrl);
    assert.equal(parsed.pathname, "/Na-Feng/tomia/issues/new");
    assert.equal(parsed.searchParams.get("body")?.includes("supersecret12345"), false);
    assert.ok(parsed.searchParams.get("body")?.includes("win32"));

    const limiter = new RendererErrorLimiter(2, 10_000, 5_000);
    assert.equal(limiter.allow("e1", 1000), true);
    assert.equal(limiter.allow("e1", 2000), false);
    assert.equal(limiter.allow("e2", 2000), true);
    assert.equal(limiter.allow("e3", 2000), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
