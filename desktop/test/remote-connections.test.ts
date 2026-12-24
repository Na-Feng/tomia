import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign as cryptoSign, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { resolve } from "node:path";
import { ConnectionStore, type SecretCipher } from "../src/connections.js";
import { pairLanHost, parseLanPairUri, resolveBestLanRoute } from "../src/lan-client.js";
import { renderConnectionManagerPage } from "../src/manager-page.js";
import { buildSshProbeArgs, buildSshTunnelArgs, parseRemoteDaemonStatus } from "../src/ssh-tunnel.js";
import type { LanConnectionProfile, SshConnectionProfile } from "../src/types.js";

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
  assert.equal(html.includes("id=\"tab-lan\""), true);
});

const fakeCipher: SecretCipher = {
  isAvailable: () => true,
  encrypt: (plain) => Buffer.from(`enc:${plain}`, "utf8").toString("base64"),
  decrypt: (cipher) => Buffer.from(cipher, "base64").toString("utf8").replace(/^enc:/, ""),
};

function testCertIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const spki = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const len = (n: number) => {
    if (n < 0x80) return Buffer.from([n]);
    const bytes: number[] = [];
    for (let x = n; x > 0; x >>>= 8) bytes.unshift(x & 0xff);
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  };
  const tlv = (t: number, b: Buffer) => Buffer.concat([Buffer.from([t]), len(b.length), b]);
  const seq = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
  const oid = (bytes: number[]) => tlv(0x06, Buffer.from(bytes));
  const sigAlg = seq(oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  const name = seq(tlv(0x31, seq(oid([0x55, 0x04, 0x03]), tlv(0x0c, Buffer.from("t")))));
  const validity = seq(tlv(0x17, Buffer.from("240101000000Z")), tlv(0x17, Buffer.from("350101000000Z")));
  const tbs = seq(tlv(0x02, Buffer.from([1])), sigAlg, name, validity, name, spki);
  const sig = cryptoSign("sha256", tbs, privateKey);
  const der = seq(tbs, sigAlg, tlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
  const certPem = `-----BEGIN CERTIFICATE-----\n${(der.toString("base64").match(/.{1,64}/g) ?? []).join("\n")}\n-----END CERTIFICATE-----\n`;
  const fingerprint = new X509Certificate(certPem).fingerprint256.replace(/:/g, "").toLowerCase();
  return { keyPem, certPem, fingerprint };
}

test("LAN ConnectionStore validates fingerprint, encrypts tokens, and updates routes by hostId", () => {
  const { dir, filePath } = storeFixture();
  try {
    const fp = "a".repeat(64);
    const noCipher = new ConnectionStore(filePath);
    assert.throws(() => noCipher.upsert({
      kind: "lan",
      name: "Studio",
      hostId: "host-1",
      host: "192.168.1.50",
      port: 19480,
      deviceId: "dev-1",
      certFingerprint: fp,
      routes: [{ kind: "lan", host: "192.168.1.50", port: 19480 }],
      token: "tok-secret-123",
    }), /refusing to save a plaintext token/);

    const store = new ConnectionStore(filePath, fakeCipher);
    const saved = store.upsert({
      kind: "lan",
      name: "Studio",
      hostId: "host-1",
      host: "192.168.1.50",
      port: 19480,
      deviceId: "dev-1",
      certFingerprint: fp,
      routes: [{ kind: "lan", host: "192.168.1.50", port: 19480 }],
      token: "tok-secret-123",
    }) as LanConnectionProfile;
    assert.equal(store.decryptToken(saved.id), "tok-secret-123");
    assert.equal(store.findLanByHostId("host-1")?.id, saved.id);
    const updated = store.updateLanRoutes(saved.id, [{ kind: "lan", host: "192.168.1.88", port: 19480 }], "192.168.1.88", 19480);
    assert.equal(updated?.host, "192.168.1.88");
    assert.equal(store.decryptToken(saved.id), "tok-secret-123");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseLanPairUri validates scheme, code, and SHA-256 fingerprint", () => {
  const fp = "b".repeat(64);
  const parsed = parseLanPairUri(`tomia-lan://192.168.1.50:19480?code=123-456&fp=${fp}&name=MacStudio&ts=100.64.0.12`);
  assert.deepEqual(parsed, { host: "192.168.1.50", port: 19480, code: "123456", certFingerprint: fp, name: "MacStudio", tailscaleHost: "100.64.0.12" });
  assert.throws(() => parseLanPairUri("https://192.168.1.50:19480"), /tomia-lan:\/\//);
  assert.throws(() => parseLanPairUri(`tomia-lan://192.168.1.50:19480?code=12&fp=${fp}`), /6 位配对码/);
  assert.throws(() => parseLanPairUri("tomia-lan://192.168.1.50:19480?code=123456&fp=bad"), /证书指纹/);
});

test("pairLanHost and resolveBestLanRoute pin certificate fingerprint and fall back across routes", async () => {
  const identity = testCertIdentity();
  const server = createHttpsServer({ key: identity.keyPem, cert: identity.certPem }, (req, res) => {
    req.resume();
    if (req.url === "/api/lan/pair") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        host_id: "host-x",
        display_name: "Host X",
        device_id: "dev-x",
        device_token: "device-token-abcdef1234567890",
        cert_fingerprint: identity.fingerprint,
        routes: [{ kind: "lan", host: "127.0.0.1", port: 0 }],
      }));
      return;
    }
    if (req.url === "/api/auth") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  try {
    const paired = await pairLanHost({ host: "127.0.0.1", port: addr.port, code: "123456", certFingerprint: identity.fingerprint, deviceName: "A" });
    assert.equal(paired.host_id, "host-x");

    await assert.rejects(
      pairLanHost({ host: "127.0.0.1", port: addr.port, code: "123456", certFingerprint: "f".repeat(64) }),
      /指纹不匹配/,
    );

    const resolved = await resolveBestLanRoute({
      id: "conn-1",
      kind: "lan",
      name: "Host X",
      hostId: "host-x",
      host: "127.0.0.1",
      port: 1,
      deviceId: "dev-x",
      certFingerprint: identity.fingerprint,
      routes: [
        { kind: "lan", host: "127.0.0.1", port: 1 },
        { kind: "tailscale", host: "127.0.0.1", port: addr.port },
      ],
    }, paired.device_token);
    assert.equal(resolved.route.kind, "tailscale");
    assert.equal(resolved.route.port, addr.port);
    assert.equal(resolved.origin, `https://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
