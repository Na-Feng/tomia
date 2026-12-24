import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { mkdirSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer as createNetServer } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { resolve } from "node:path";
import { X509Certificate } from "node:crypto";
import { Database } from "../src/db.js";
import { CommittedEventBus } from "../src/event-bus.js";
import { Logger } from "../src/log.js";
import { ensureLanTlsIdentity, fingerprintFromCertDer, normalizeCertFingerprint } from "../src/lan-tls.js";
import { isPrivateLanAddress, isTailscaleIpv4, LanAccessManager, type LanDeviceRecord } from "../src/lan-access.js";
import { LanDiscoveryResponder, type LanAnnounceMessage } from "../src/lan-discovery.js";
import { WebConsole } from "../src/web.js";
import { cleanup, testRoot } from "./helpers.js";
import type { Orchestrator } from "../src/orchestrator.js";

after(cleanup);

function makeFixture(name: string) {
  const dir = resolve(testRoot, name);
  const logs = resolve(dir, "logs");
  mkdirSync(logs, { recursive: true });
  const db = new Database(resolve(dir, "state.db"));
  const log = new Logger(logs);
  const lan = new LanAccessManager(db, dir, log);
  return { dir, db, log, lan };
}

function pinnedHttpsRequest(
  port: number,
  path: string,
  expectedFp: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const socket = tlsConnect({ host: "127.0.0.1", port, rejectUnauthorized: false });
    socket.once("error", rejectReq);
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate(false);
      const fp = cert.fingerprint256 ? normalizeCertFingerprint(cert.fingerprint256) : fingerprintFromCertDer(cert.raw);
      if (fp !== expectedFp) {
        socket.destroy();
        rejectReq(new Error("Fingerprint mismatch"));
        return;
      }
      const chunks: Buffer[] = [];
      socket.on("data", (chunk: Buffer) => chunks.push(chunk));
      socket.once("end", () => {
        const raw = Buffer.concat(chunks);
        const sep = raw.indexOf("\r\n\r\n");
        const headLines = raw.subarray(0, sep).toString("latin1").split("\r\n");
        const status = Number((headLines[0] ?? "").match(/^HTTP\/\d\.\d\s+(\d{3})/)?.[1] ?? 0);
        const headers: Record<string, string | string[] | undefined> = {};
        for (const line of headLines.slice(1)) {
          const idx = line.indexOf(":");
          if (idx <= 0) continue;
          const k = line.slice(0, idx).trim().toLowerCase();
          const v = line.slice(idx + 1).trim();
          headers[k] = headers[k] ? [...(Array.isArray(headers[k]) ? headers[k] : [headers[k]!]), v] : v;
        }
        let bodyBuf = raw.subarray(sep + 4);
        if (String(headers["transfer-encoding"] ?? "").toLowerCase().includes("chunked")) {
          const parts: Buffer[] = [];
          let pos = 0;
          while (pos < bodyBuf.length) {
            const end = bodyBuf.indexOf("\r\n", pos);
            if (end < 0) break;
            const size = parseInt(bodyBuf.subarray(pos, end).toString("ascii").split(";")[0]!.trim(), 16);
            if (!size) break;
            pos = end + 2;
            parts.push(bodyBuf.subarray(pos, pos + size));
            pos += size + 2;
          }
          bodyBuf = Buffer.concat(parts);
        }
        resolveReq({ status, headers, body: bodyBuf.toString("utf8") });
      });
      const payload = options.body !== undefined ? Buffer.from(options.body, "utf8") : undefined;
      const lines = [
        `${options.method ?? "GET"} ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Connection: close",
      ];
      if (payload) lines.push(`Content-Length: ${payload.length}`);
      for (const [k, v] of Object.entries(options.headers ?? {})) lines.push(`${k}: ${v}`);
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (payload) socket.write(payload);
    });
  });
}

function loopbackGet(port: number, path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, headers }, (res) => {
      res.resume();
      res.on("end", () => resolveReq(res.statusCode ?? 0));
    });
    req.on("error", rejectReq);
    req.end();
  });
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createNetServer();
    srv.once("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") { srv.close(); rejectPort(new Error("no addr")); return; }
      srv.close((err) => err ? rejectPort(err) : resolvePort(addr.port));
    });
  });
}

test("ensureLanTlsIdentity generates valid ECDSA X.509 v3 cert and reloads stably", () => {
  const { dir, db } = makeFixture("lan-tls-identity");
  try {
    const first = ensureLanTlsIdentity(dir, "Test Mac");
    const parsed = new X509Certificate(first.certPem);
    assert.equal(normalizeCertFingerprint(parsed.fingerprint256), first.fingerprint);
    assert.match(first.fingerprint, /^[a-f0-9]{64}$/);
    const second = ensureLanTlsIdentity(dir, "Ignored Name");
    assert.equal(second.fingerprint, first.fingerprint);
    assert.equal(second.certPem, first.certPem);
  } finally {
    db.close();
  }
});

test("private LAN and Tailscale IP classification blocks public addresses", () => {
  assert.equal(isPrivateLanAddress("127.0.0.1"), true);
  assert.equal(isPrivateLanAddress("::1"), true);
  assert.equal(isPrivateLanAddress("192.168.1.50"), true);
  assert.equal(isPrivateLanAddress("::ffff:10.0.0.8"), true);
  assert.equal(isPrivateLanAddress("172.16.0.1"), true);
  assert.equal(isPrivateLanAddress("100.64.0.12"), true);
  assert.equal(isTailscaleIpv4("100.100.100.100"), true);
  assert.equal(isTailscaleIpv4("192.168.1.1"), false);
  assert.equal(isPrivateLanAddress("8.8.8.8"), false);
  assert.equal(isPrivateLanAddress("1.1.1.1"), false);
  assert.equal(isPrivateLanAddress("172.32.0.1"), false);
});

test("pairing code enforces single-use, lockout after 5 wrong attempts, and hashed device tokens", () => {
  const { db, lan } = makeFixture("lan-pair-policy");
  try {
    lan.updateConfig({ enabled: true, port: 19480, bind_address: "127.0.0.1" });
    lan.setRunningState(true);

    const firstCode = lan.createPairCode(300);
    assert.match(firstCode.code, /^\d{6}$/);
    for (let i = 0; i < 4; i++) {
      assert.throws(() => lan.pairWithCode("000000", "Bad", "192.168.1.9"), /不正确/);
    }
    assert.throws(() => lan.pairWithCode("000000", "Bad", "192.168.1.9"), /错误次数过多已作废/);
    assert.throws(() => lan.pairWithCode(firstCode.code, "Late", "192.168.1.9"), /无效或已过期/);

    const secondCode = lan.createPairCode(300);
    const paired = lan.pairWithCode(secondCode.formatted_code, "My Laptop", "192.168.1.20");
    assert.ok(paired.device_token.length >= 48);
    assert.throws(() => lan.pairWithCode(secondCode.code, "Replay", "192.168.1.21"), /无效或已过期/);

    const stored = db.get<LanDeviceRecord>("lan_device", paired.device_id);
    assert.ok(stored);
    assert.notEqual(stored!.token_hash, paired.device_token);
    assert.ok(lan.authenticateDeviceToken(paired.device_token, "192.168.1.20"));
    assert.equal(lan.revokeDevice(paired.device_id), true);
    assert.equal(lan.authenticateDeviceToken(paired.device_token, "192.168.1.20"), undefined);
  } finally {
    db.close();
  }
});

test("dual listener serves LAN HTTPS independently, isolates permissions, and disconnects revoked SSE", async () => {
  const { db, log, lan } = makeFixture("lan-dual-listener");
  const seenSources: Array<{ method: string; source: string; deviceId?: string }> = [];
  const web = new WebConsole({
    orchestrator: {} as Orchestrator,
    db,
    events: new CommittedEventBus(db),
    log,
    lanAccess: lan,
    handleRpc: async (method, _params, context) => {
      seenSources.push({ method, source: context?.source ?? "local", deviceId: context?.deviceId });
      if (context?.source === "lan" && (method === "daemon.shutdown" || method.startsWith("lan."))) {
        const err = new Error(`Method ${method} is forbidden from remote LAN connections`) as Error & { code: number };
        err.code = -32003;
        throw err;
      }
      return { ok: true, method };
    },
  });
  try {
    await web.start();
    const localInfo = web.connectionInfo();
    const listenPort = await freePort();
    lan.updateConfig({ enabled: true, port: listenPort, bind_address: "127.0.0.1", display_name: "Host B" });
    const lanInfo = await web.startLan();
    assert.ok(lanInfo.port > 0);
    assert.notEqual(lanInfo.port, localInfo.port);

    assert.equal(await loopbackGet(localInfo.port, "/"), 200);

    const infoRes = await pinnedHttpsRequest(lanInfo.port, "/api/lan/info", lanInfo.fingerprint);
    assert.equal(infoRes.status, 200);
    const infoJson = JSON.parse(infoRes.body) as { display_name: string; pairing_active: boolean };
    assert.equal(infoJson.display_name, "Host B");
    assert.equal(infoJson.pairing_active, false);

    await assert.rejects(
      pinnedHttpsRequest(lanInfo.port, "/api/lan/info", "0".repeat(64)),
      /Fingerprint mismatch/,
    );

    const pairCode = lan.createPairCode(300);
    const pairRes = await pinnedHttpsRequest(lanInfo.port, "/api/lan/pair", lanInfo.fingerprint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: pairCode.code, device_name: "Controller A" }),
    });
    assert.equal(pairRes.status, 200);
    const paired = JSON.parse(pairRes.body) as { device_id: string; device_token: string };

    // Loopback token must NOT authenticate on LAN listener
    const badAuth = await pinnedHttpsRequest(lanInfo.port, "/api/auth", lanInfo.fingerprint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: localInfo.token }),
    });
    assert.equal(badAuth.status, 401);

    const authRes = await pinnedHttpsRequest(lanInfo.port, "/api/auth", lanInfo.fingerprint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: paired.device_token }),
    });
    assert.equal(authRes.status, 200);
    const cookie = Array.isArray(authRes.headers["set-cookie"]) ? authRes.headers["set-cookie"][0] : authRes.headers["set-cookie"];
    assert.match(cookie ?? "", /; Secure/);
    assert.match(cookie ?? "", /HttpOnly/);

    const pingRpc = await pinnedHttpsRequest(lanInfo.port, "/api/rpc", lanInfo.fingerprint, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tomia-token": paired.device_token },
      body: JSON.stringify({ jsonrpc: "2.0", id: "1", method: "ping", params: {} }),
    });
    assert.equal(JSON.parse(pingRpc.body).result.ok, true);

    const forbiddenRpc = await pinnedHttpsRequest(lanInfo.port, "/api/rpc", lanInfo.fingerprint, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tomia-token": paired.device_token },
      body: JSON.stringify({ jsonrpc: "2.0", id: "2", method: "daemon.shutdown", params: {} }),
    });
    assert.equal(JSON.parse(forbiddenRpc.body).error.code, -32003);

    const sseClosed = new Promise<void>((resolveClosed) => {
      const req = httpsRequest({
        host: "127.0.0.1",
        port: lanInfo.port,
        path: "/api/events",
        headers: { "x-tomia-token": paired.device_token },
        rejectUnauthorized: false,
      }, (res) => {
        res.once("data", () => {
          assert.equal(lan.revokeDevice(paired.device_id), true);
          assert.equal(web.disconnectLanDevice(paired.device_id), 1);
        });
        res.once("end", () => resolveClosed());
        res.resume();
      });
      req.end();
    });
    await sseClosed;

    await web.stopLan();
    assert.equal(await loopbackGet(localInfo.port, "/"), 200);
    assert.ok(seenSources.some((item) => item.method === "ping" && item.source === "lan" && item.deviceId === paired.device_id));
  } finally {
    await web.close();
    db.close();
  }
});

test("LAN discovery responder replies with non-sensitive host metadata only", async () => {
  const { db, log, lan } = makeFixture("lan-discovery");
  lan.updateConfig({ enabled: true, port: 19480, display_name: "Studio", discovery_enabled: true });
  lan.setRunningState(true);
  const responderPort = 29481;
  const responder = new LanDiscoveryResponder(lan, log, responderPort);
  const client = createSocket({ type: "udp4" });
  try {
    await responder.start();
    const reply = await new Promise<LanAnnounceMessage>((resolveReply, rejectReply) => {
      const timer = setTimeout(() => rejectReply(new Error("Discovery reply timeout")), 3000);
      client.once("message", (buf) => {
        clearTimeout(timer);
        resolveReply(JSON.parse(buf.toString("utf8")) as LanAnnounceMessage);
      });
      const probe = Buffer.from(JSON.stringify({ type: "tomia.lan.discover", v: 1, nonce: "abc123" }), "utf8");
      client.send(probe, responderPort, "127.0.0.1");
    });
    assert.equal(reply.type, "tomia.lan.announce");
    assert.equal(reply.nonce, "abc123");
    assert.equal(reply.display_name, "Studio");
    assert.equal(reply.port, 19480);
    assert.match(reply.cert_fingerprint, /^[a-f0-9]{64}$/);
    const rawKeys = Object.keys(reply);
    assert.equal(rawKeys.includes("token"), false);
    assert.equal(rawKeys.includes("code"), false);
  } finally {
    await new Promise<void>((r) => client.close(() => r()));
    await responder.stop();
    db.close();
  }
});
