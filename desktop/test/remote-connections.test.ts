import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { ConnectionStore } from "../src/connections.js";
import { renderConnectionManagerPage } from "../src/manager-page.js";
import { buildSshProbeArgs, buildSshTunnelArgs, parseRemoteDaemonStatus } from "../src/ssh-tunnel.js";
import type { SshConnectionProfile } from "../src/types.js";

function testTempDir(name: string): string {
  return resolve(process.cwd(), "..", ".tmp", `${name}-${process.pid}-${randomUUID().slice(0, 8)}`);
}

function storeFixture(): { dir: string; filePath: string } {
  const dir = testTempDir("desktop-connections-test");
  mkdirSync(dir, { recursive: true });
  return { dir, filePath: resolve(dir, "connections.json") };
}

const sshProfile: SshConnectionProfile = {
  id: "conn-test",
  name: "test",
  kind: "ssh",
  host: "example.internal",
  user: "dev",
  port: 2222,
  identityFile: "~/.ssh/id_ed25519",
};

test("ConnectionStore keeps built-in local and rejects destructive or injected input", () => {
  const { dir, filePath } = storeFixture();
  try {
    const store = new ConnectionStore(filePath);
    assert.deepEqual(store.get("local"), { id: "local", name: "本机", kind: "local" });
    assert.throws(() => store.remove("local"), /cannot be removed/);
    assert.throws(() => store.upsert({ kind: "ssh", name: "bad", host: "-oProxyCommand=x" }), /must not start/);
    assert.throws(() => store.upsert({ kind: "ssh", name: "bad", host: "example.com evil" }), /whitespace/);
    assert.throws(() => store.upsert({ kind: "ssh", name: "bad", host: "example.com", user: "-oProxyCommand=x" }), /must not start/);
    assert.throws(() => store.upsert({ kind: "ssh", name: "bad", host: "example.com", user: "bad user" }), /whitespace/);
    assert.throws(() => store.upsert({ kind: "ssh", name: "bad", host: "example.com", port: 0 }), /between 1 and 65535/);
    assert.throws(() => store.upsert({ kind: "ssh", name: "x", host: "example.com", token: "secret-token" }), /refusing to save a plaintext token/);
    assert.equal(existsSync(filePath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("SSH argument builders are injection-safe and probe command supports project directories", () => {
  assert.deepEqual(buildSshTunnelArgs(sshProfile, 43210, 45678), [
    "-N",
    "-o", "BatchMode=yes",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-p", "2222",
    "-i", "~/.ssh/id_ed25519",
    "-L", "127.0.0.1:43210:127.0.0.1:45678",
    "dev@example.internal",
  ]);
  const probe = buildSshProbeArgs({ ...sshProfile, remoteProjectDir: "/opt/tomia it's" });
  assert.equal(probe.at(-1), "cd '/opt/tomia it'\"'\"'s' && tomia daemon status");
  assert.equal(probe.includes("-N"), false);
  assert.equal(probe.at(-2), "dev@example.internal");
});
test("parseRemoteDaemonStatus parses JSON and daemon status key-value output", () => {
  assert.deepEqual(parseRemoteDaemonStatus('{"web":"http://127.0.0.1:43210/?token=abc123"}'), { port: 43210, token: "abc123" });
  assert.deepEqual(parseRemoteDaemonStatus("running pid=12 socket=/tmp/x web=http://127.0.0.1:45678/?token=tok%20x\n"), { port: 45678, token: "tok x" });
  assert.equal(parseRemoteDaemonStatus('{"web":"http://127.0.0.1:43210/"}'), undefined);
  assert.equal(parseRemoteDaemonStatus("not json"), undefined);
});
test("connection manager page is self-contained with a strict CSP", () => {
  const html = renderConnectionManagerPage();
  assert.match(html, /default-src 'none'/);
  assert.match(html, /sha256-/);
  assert.equal(/(?:src|href)=["']https?:/.test(html), false);
  assert.equal(html.includes("window.tomiaManager"), true);
  const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
  const style = html.match(/<style>([\s\S]*)<\/style>/)?.[1];
  assert.ok(script);
  assert.ok(style);
  assert.equal(html.includes(`sha256-${createHash("sha256").update(script!, "utf8").digest("base64")}`), true);
  assert.equal(html.includes(`sha256-${createHash("sha256").update(style!, "utf8").digest("base64")}`), true);
});
