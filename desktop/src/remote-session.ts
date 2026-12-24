import type { BrowserWindow, Session } from "electron";
import type { ConnectionStore } from "./connections.js";
import { verifyHttpsConnection } from "./https-client.js";
import { fingerprintsMatch, mergeLanRoutes, pairLanHost, parseLanPairUri, resolveBestLanRoute, sha256Hex } from "./lan-client.js";
import type { SshTunnelManager } from "./ssh-tunnel.js";
import type { ConnectionProfile, ConnectionStatus, LanConnectionProfile, LanDiscoveredHost } from "./types.js";
import { discoverLanHosts } from "./lan-discovery-client.js";

export interface PreparedWindowTarget {
  url: string;
  origin: string;
  injectToken?: string;
  secureCookie?: boolean;
  pinnedLan?: { host: string; port: number; certFingerprint: string };
}

export async function prepareRemoteTarget(
  profile: ConnectionProfile,
  store: ConnectionStore,
  sshTunnels: SshTunnelManager | undefined,
  setState: (id: string, state: ConnectionStatus, error?: string) => void,
): Promise<PreparedWindowTarget> {
  if (profile.kind === "ssh") {
    if (!sshTunnels) throw new Error("SSH tunnel manager is not initialized");
    const info = await sshTunnels.connect(profile, store.decryptToken(profile.id));
    return { url: info.url, origin: new URL(info.url).origin };
  }
  if (profile.kind === "https") {
    setState(profile.id, "connecting");
    try {
      const token = store.decryptToken(profile.id);
      if (!token) throw new Error(`HTTPS connection ${profile.id} has no access token`);
      const verified = await verifyHttpsConnection(profile.baseUrl, token, profile.allowInsecureHttp === true);
      setState(profile.id, "connected");
      const secure = new URL(verified.origin).protocol === "https:";
      return { url: `${verified.origin}/`, origin: verified.origin, injectToken: token, secureCookie: secure };
    } catch (error) {
      setState(profile.id, "error", error instanceof Error ? error.message : String(error));
      throw error;
    }
  }
  if (profile.kind === "lan") {
    setState(profile.id, "connecting");
    try {
      const token = store.decryptToken(profile.id);
      if (!token) throw new Error("局域网连接缺少设备访问令牌，请重新配对");
      const resolved = await resolveBestLanRoute(profile, token);
      store.updateLanRoutes(profile.id, resolved.updatedRoutes, resolved.route.host, resolved.route.port);
      setState(profile.id, "connected");
      return {
        url: resolved.url,
        origin: resolved.origin,
        injectToken: token,
        secureCookie: true,
        pinnedLan: { host: resolved.route.host, port: resolved.route.port, certFingerprint: profile.certFingerprint },
      };
    } catch (error) {
      setState(profile.id, "error", error instanceof Error ? error.message : String(error));
      throw error;
    }
  }
  throw new Error("Unsupported remote connection kind");
}

export function bindPinnedCertificateVerifier(
  ses: Session,
  pinned: { host: string; port: number; certFingerprint: string },
): void {
  const expectedHost = pinned.host.replace(/^\[|\]$/g, "").toLowerCase();
  ses.setCertificateVerifyProc((request, callback) => {
    const reqHost = request.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (reqHost !== expectedHost) {
      callback(-3);
      return;
    }
    const rawDer = pemToDer(request.certificate.data);
    if (!rawDer) {
      callback(-2);
      return;
    }
    callback(fingerprintsMatch(sha256Hex(rawDer), pinned.certFingerprint) ? 0 : -2);
  });
}

export async function applyPreparedTargetToWindow(window: BrowserWindow, target: PreparedWindowTarget): Promise<void> {
  const ses = window.webContents.session;
  if (target.pinnedLan) bindPinnedCertificateVerifier(ses, target.pinnedLan);
  if (target.injectToken) {
    await ses.cookies.set({
      url: target.origin,
      name: "tomia_token",
      value: target.injectToken,
      httpOnly: true,
      sameSite: "strict",
      path: "/",
      secure: target.secureCookie === true,
    });
  }
}

export async function pairAndSaveLanConnection(
  store: ConnectionStore,
  rawInput: unknown,
): Promise<LanConnectionProfile> {
  const input = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<string, unknown>;
  let host = typeof input.host === "string" ? input.host.trim() : "";
  let port = typeof input.port === "number" ? input.port : Number(input.port ?? 19480);
  let code = typeof input.code === "string" ? input.code.trim() : "";
  let certFingerprint = typeof input.certFingerprint === "string" ? input.certFingerprint.trim() : "";
  let name = typeof input.name === "string" ? input.name.trim() : "";
  let tailscaleHost: string | undefined;

  if (typeof input.pairUri === "string" && input.pairUri.trim()) {
    const parsed = parseLanPairUri(input.pairUri);
    host = parsed.host;
    port = parsed.port;
    code = parsed.code;
    certFingerprint = parsed.certFingerprint;
    name ||= parsed.name;
    tailscaleHost = parsed.tailscaleHost;
  }

  if (!host) throw new Error("请填写主机 IP 或粘贴配对串");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("端口无效");
  if (!certFingerprint) throw new Error("缺少 TLS 证书指纹，请使用完整配对串或先扫描局域网主机");

  const paired = await pairLanHost({ host, port, code, certFingerprint });
  const existing = store.findLanByHostId(paired.host_id);
  const incomingRoutes: Array<{ kind: "lan" | "tailscale"; host: string; port: number }> = [
    { kind: "lan", host, port },
    ...(tailscaleHost ? [{ kind: "tailscale" as const, host: tailscaleHost, port }] : []),
    ...(Array.isArray(paired.routes) ? paired.routes : []),
  ];
  const mergedRoutes = mergeLanRoutes(existing?.routes ?? [], incomingRoutes);
  const saved = store.upsert({
    ...(existing ? { id: existing.id } : {}),
    kind: "lan",
    name: name || paired.display_name || host,
    hostId: paired.host_id,
    host,
    port,
    deviceId: paired.device_id,
    certFingerprint: paired.cert_fingerprint,
    routes: mergedRoutes,
    token: paired.device_token,
  }) as LanConnectionProfile;
  return saved;
}

export async function scanAndRefreshLanHosts(store: ConnectionStore): Promise<Array<LanDiscoveredHost & { pairedConnectionId?: string }>> {
  const discovered = await discoverLanHosts();
  return discovered.map((host) => {
    const existing = store.findLanByHostId(host.hostId);
    if (existing && fingerprintsMatch(existing.certFingerprint, host.certFingerprint)) {
      const updatedRoutes = mergeLanRoutes(existing.routes, [{ kind: "lan", host: host.host, port: host.port }]);
      store.updateLanRoutes(existing.id, updatedRoutes, host.host, host.port);
      return { ...host, pairedConnectionId: existing.id };
    }
    return host;
  });
}

function pemToDer(pem: string): Buffer | undefined {
  const cleaned = pem.replace(/-----BEGIN CERTIFICATE-----|-----END CERTIFICATE-----|\s+/g, "");
  if (!cleaned) return undefined;
  try {
    return Buffer.from(cleaned, "base64");
  } catch {
    return undefined;
  }
}
