import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import {
  buildDaemonDiagnosticFiles, ClientErrorRateLimiter, createZipArchive,
  readRecentLogEntries, readRedactedFileTail, resolveLogFilePath,
} from "../src/diagnostics.js";
import { TomiaDaemon } from "../src/daemon-runtime.js";
import { Logger } from "../src/log.js";
import { redactDiagnosticText } from "../src/policy.js";
import { parseRoute, serializeRoute } from "../src/ui/router.js";
import { buildFeedbackIssueUrl } from "../src/ui/diagnostics.js";

function tempDir(name: string): string {
  return resolve(process.cwd(), ".tmp", `${name}-${process.pid}-${randomUUID().slice(0, 8)}`);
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
    const raw = inflateRawSync(zip.subarray(dataStart, dataStart + compSize));
    result[name] = raw.toString("utf8");
    offset = dataStart + compSize;
  }
  return result;
}

test("Logger enforces log levels, rotates by size/day, and prunes old archives", () => {
  const dir = tempDir("logger-rotate");
  try {
    let clock = new Date("2026-12-10T10:00:00.000Z");
    const log = new Logger(dir, { level: "info", maxBytes: 1024, maxFiles: 2, retentionDays: 7, now: () => clock });
    log.debug("debug.hidden", { detail: 1 });
    log.info("info.visible", { secret: "sk-1234567890abcdef1234" });
    const initial = readFileSync(log.filePath(), "utf8");
    assert.equal(initial.includes("debug.hidden"), false);
    assert.equal(initial.includes("info.visible"), true);
    assert.equal(initial.includes("sk-1234567890abcdef1234"), false);
    assert.equal(initial.includes("[REDACTED]"), true);

    log.setLevel("debug");
    log.debug("debug.now_visible", { ok: true });
    assert.equal(readFileSync(log.filePath(), "utf8").includes("debug.now_visible"), true);

    // Trigger multiple size rotations
    for (let i = 0; i < 12; i += 1) {
      clock = new Date(clock.getTime() + 1000);
      log.info(`bulk.${i}`, { pad: "x".repeat(400) });
    }
    const rotated = readdirSync(dir).filter((name) => /^tomia-\d{4}-\d{2}-\d{2}/.test(name));
    assert.ok(rotated.length >= 1 && rotated.length <= 2, `expected <= 2 rotated files, got ${rotated.length}`);

    // Old archive older than retentionDays is pruned on next rotation
    const stale = resolve(dir, "tomia-2026-11-01-000000.jsonl");
    writeFileSync(stale, "{\"ts\":\"2026-11-01T00:00:00.000Z\",\"level\":\"info\",\"event\":\"old\"}\n");
    const staleDate = new Date("2026-11-01T00:00:00.000Z");
    utimesSync(stale, staleDate, staleDate);
    clock = new Date("2026-12-12T00:00:01.000Z");
    log.info("day.rollover", { pad: "y".repeat(600) });
    log.info("day.rollover2", { pad: "z".repeat(600) });
    assert.equal(readdirSync(dir).includes("tomia-2026-11-01-000000.jsonl"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redactDiagnosticText scrubs secrets, query tokens, and home directory paths", () => {
  const input = "url=http://127.0.0.1:9999/?token=abcdef1234567890&x=1 x-tomia-token: secret999 path=/Users/alice/dev/app win=C:\\Users\\alice\\work";
  const posixOut = redactDiagnosticText(input, "/Users/alice");
  assert.equal(posixOut.includes("abcdef1234567890"), false);
  assert.equal(posixOut.includes("secret999"), false);
  assert.equal(posixOut.includes("/Users/alice"), false);
  assert.equal(posixOut.includes("~/dev/app"), true);
  assert.equal(posixOut.includes("&x=1"), true);

  const winOut = redactDiagnosticText("file=C:\\Users\\bob\\proj and C:\\\\Users\\\\bob\\\\proj", "C:\\Users\\bob");
  assert.equal(winOut.includes("bob"), false);
  assert.equal(winOut.includes("~\\proj"), true);
});

test("readRecentLogEntries, readRedactedFileTail, createZipArchive, and ClientErrorRateLimiter work deterministically", () => {
  const root = tempDir("diag-utils");
  const logsDir = resolve(root, "logs");
  try {
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(resolve(logsDir, "tomia.jsonl"), [
      JSON.stringify({ ts: "2026-12-17T01:00:00.000Z", level: "info", event: "daemon.started", path: "/Users/testuser/repo" }),
      JSON.stringify({ ts: "2026-12-17T01:00:01.000Z", level: "warn", event: "worker.stalled", worker_id: "w1" }),
      JSON.stringify({ ts: "2026-12-17T01:00:02.000Z", level: "error", event: "task.failed", error: "boom sk-abcdefghijklmnopqrst" }),
    ].join("\n") + "\n");
    writeFileSync(resolve(root, "daemon.log"), "line1\nline2\nline3\n");

    const all = readRecentLogEntries(logsDir, { runtimeDir: root, homeDir: "/Users/testuser" });
    assert.equal(all.entries.length, 3);
    assert.equal(all.entries[0]!.event, "task.failed");
    assert.equal(JSON.stringify(all.entries[0]!.fields).includes("sk-abcdefghijklmnopqrst"), false);
    assert.equal(JSON.stringify(all.entries[2]!.fields).includes("/Users/testuser"), false);
    assert.equal(all.files.some((f) => f.name === "daemon.log"), true);

    const warnPlus = readRecentLogEntries(logsDir, { level: "warn", homeDir: "/Users/testuser" });
    assert.equal(warnPlus.entries.length, 2);

    const searched = readRecentLogEntries(logsDir, { query: "stalled", homeDir: "/Users/testuser" });
    assert.equal(searched.entries.length, 1);
    assert.equal(searched.entries[0]!.event, "worker.stalled");

    assert.throws(() => resolveLogFilePath(logsDir, "../secret.txt", root), /Invalid log file name/);
    const tail = readRedactedFileTail(resolveLogFilePath(logsDir, "daemon.log", root), 8);
    assert.equal(tail.truncated, true);
    assert.equal(tail.content, "line3\n");

    const bundle = buildDaemonDiagnosticFiles({
      logsDir,
      runtimeDir: root,
      version: "0.0.4",
      buildId: "abc123",
      logLevel: "info",
      doctor: { daemon: "ok", project: "/Users/testuser/repo" },
      homeDir: "/Users/testuser",
    });
    const zip = createZipArchive(bundle.files.map((f) => ({ name: f.name, content: f.content })));
    const extracted = readZipEntries(zip);
    assert.ok(extracted["daemon-meta.json"]?.includes("abc123"));
    assert.ok(extracted["doctor.json"]?.includes("~/repo"));
    assert.equal(extracted["daemon-tomia.jsonl"]?.includes("sk-abcdefghijklmnopqrst"), false);
    assert.ok(extracted["daemon-stdout.log"]?.includes("line3"));

    const limiter = new ClientErrorRateLimiter(2, 10_000, 5_000);
    assert.equal(limiter.allow("a", 1000), true);
    assert.equal(limiter.allow("a", 2000), false);
    assert.equal(limiter.allow("b", 2000), true);
    assert.equal(limiter.allow("c", 2000), false);
    assert.equal(limiter.allow("c", 12_000), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("diagnostics RPC and authenticated Web HTTP endpoints enforce auth and serve valid ZIP bundles", async () => {
  const root = tempDir("diag-daemon");
  mkdirSync(root, { recursive: true });
  const daemon = new TomiaDaemon(root, { dataDir: resolve(root, "runtime"), desktopMode: true });
  await daemon.start();
  try {
    const info = daemon.readyInfo();
    const rpcCall = async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      const res = await fetch(`http://127.0.0.1:${info.port}/api/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-tomia-token": info.token },
        body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params }),
      });
      assert.equal(res.status, 200);
      const body = await res.json() as { result?: T; error?: { message: string } };
      if (body.error) throw new Error(body.error.message);
      return body.result as T;
    };

    const setRes = await rpcCall<{ level: string }>("diagnostics.log_level.set", { level: "debug" });
    assert.equal(setRes.level, "debug");

    const errRes = await rpcCall<{ ok: boolean; recorded: boolean; error_id: string }>("diagnostics.client_error", {
      source: "error_boundary",
      message: "render crash with sk-1234567890abcdef1234",
      label: "对话区",
      route: "/threads/th-1",
    });
    assert.equal(errRes.ok, true);
    assert.equal(errRes.recorded, true);
    assert.match(errRes.error_id, /^ERR-/);

    const listed = await rpcCall<{ current_level: string; entries: Array<{ event: string; fields: Record<string, unknown> }> }>("diagnostics.logs.list", {
      level: "error",
      query: errRes.error_id,
    });
    assert.equal(listed.current_level, "debug");
    assert.equal(listed.entries.length, 1);
    assert.equal(listed.entries[0]!.event, "ui.client_error");
    assert.equal(JSON.stringify(listed.entries[0]!.fields).includes("sk-1234567890abcdef1234"), false);

    // Unauthenticated HTTP download must be rejected
    const unauth = await fetch(`http://127.0.0.1:${info.port}/api/diagnostics/bundle`);
    assert.equal(unauth.status, 401);

    // Authenticated ZIP bundle download
    const bundleRes = await fetch(`http://127.0.0.1:${info.port}/api/diagnostics/bundle`, {
      headers: { "x-tomia-token": info.token },
    });
    assert.equal(bundleRes.status, 200);
    assert.equal(bundleRes.headers.get("content-type"), "application/zip");
    const zipBytes = Buffer.from(await bundleRes.arrayBuffer());
    const extracted = readZipEntries(zipBytes);
    assert.ok(extracted["daemon-meta.json"]);
    assert.ok(extracted["doctor.json"]);
    assert.ok(extracted["daemon-tomia.jsonl"]?.includes(errRes.error_id));

    // Authenticated single log download + traversal rejection
    const logRes = await fetch(`http://127.0.0.1:${info.port}/api/diagnostics/log?file=tomia.jsonl`, {
      headers: { "x-tomia-token": info.token },
    });
    assert.equal(logRes.status, 200);
    assert.ok((await logRes.text()).includes(errRes.error_id));

    const badRes = await fetch(`http://127.0.0.1:${info.port}/api/diagnostics/log?file=../state.db`, {
      headers: { "x-tomia-token": info.token },
    });
    assert.equal(badRes.status, 400);
  } finally {
    await daemon.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("diagnostics route and GitHub feedback URL builder work cleanly", () => {
  assert.deepEqual(parseRoute("/settings/diagnostics"), { view: "settings", tab: "diagnostics" });
  assert.equal(serializeRoute({ view: "settings", tab: "diagnostics" }), "/settings/diagnostics");

  const url = buildFeedbackIssueUrl({ version: "0.0.4", daemonBuildId: "deadbeef", errorId: "ERR-12345678", errorSummary: "Crash in diff view" });
  const parsed = new URL(url);
  assert.equal(parsed.origin, "https://github.com");
  assert.equal(parsed.pathname, "/Na-Feng/tomia/issues/new");
  assert.ok(parsed.searchParams.get("title")?.includes("Crash in diff view"));
  assert.ok(parsed.searchParams.get("body")?.includes("v0.0.4"));
  assert.ok(parsed.searchParams.get("body")?.includes("ERR-12345678"));
});
