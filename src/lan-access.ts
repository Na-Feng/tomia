import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { hostname, networkInterfaces } from "node:os";
import type { Database } from "./db.js";
import type { Logger } from "./log.js";
import { ensureLanTlsIdentity, type LanTlsIdentity } from "./lan-tls.js";

export const DEFAULT_LAN_PORT = 19480;
export const DEFAULT_LAN_DISCOVERY_PORT = 19481;
const DEFAULT_PAIR_TTL_SECONDS = 300;
const MAX_PAIR_ATTEMPTS = 5;

export interface LanConfigRecord {
  host_id: string;
  enabled: boolean;
  bind_address: string;
  port: number;
  display_name: string;
  discovery_enabled: boolean;
  updated_at: string;
}

export interface LanDeviceRecord {
  id: string;
  name: string;
  token_hash: string;
  created_at: string;
  last_seen_at?: string;
  last_ip?: string;
  revoked_at?: string;
}

export interface LanAddressInfo {
  ip: string;
  kind: "lan" | "tailscale";
  iface: string;
}

export interface LanRouteInfo {
  kind: "lan" | "tailscale";
  host: string;
  port: number;
}

export interface LanStatusSnapshot {
  host_id: string;
  enabled: boolean;
  running: boolean;
  bind_address: string;
  port: number;
  display_name: string;
  discovery_enabled: boolean;
  cert_fingerprint: string;
  addresses: LanAddressInfo[];
  active_pair_code?: { expires_at: string; remaining_attempts: number };
  device_count: number;
  error?: string;
}

export interface LanPairCodeResult {
  code: string;
  formatted_code: string;
  pair_uri: string;
  expires_at: string;
  cert_fingerprint: string;
  routes: LanRouteInfo[];
}

export interface LanPairSuccess {
  host_id: string;
  display_name: string;
  device_id: string;
  device_token: string;
  cert_fingerprint: string;
  routes: LanRouteInfo[];
}

interface ActivePairState {
  codeHash: string;
  expiresAt: number;
  remainingAttempts: number;
}

export function hashLanSecret(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeHexEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function normalizeLanAddress(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith("::ffff:")) return trimmed.slice("::ffff:".length);
  const zoneIdx = trimmed.indexOf("%");
  return zoneIdx >= 0 ? trimmed.slice(0, zoneIdx) : trimmed;
}

export function isTailscaleIpv4(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
}

export function isPrivateLanAddress(raw: string | undefined): boolean {
  const ip = normalizeLanAddress(raw);
  if (!ip) return false;
  if (ip === "::1" || ip === "127.0.0.1") return true;
  if (ip.includes(":")) return ip.startsWith("fe80:") || ip.startsWith("fc") || ip.startsWith("fd");
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 127 || a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

const VIRTUAL_IFACE_PATTERN = /^(docker|br-|veth|virbr|vmnet|vboxnet|lo\b|tun\d|tap\d|gif|stf|awdl|llw|anpi|bridge)/i;

export function listLocalLanAddresses(): LanAddressInfo[] {
  const nets = networkInterfaces();
  const out: LanAddressInfo[] = [];
  const seen = new Set<string>();
  for (const [iface, items] of Object.entries(nets)) {
    if (!items) continue;
    for (const item of items) {
      if (item.internal || item.family !== "IPv4") continue;
      const ip = normalizeLanAddress(item.address);
      if (!ip || seen.has(ip) || !isPrivateLanAddress(ip)) continue;
      if (isTailscaleIpv4(ip)) {
        seen.add(ip);
        out.push({ ip, kind: "tailscale", iface });
        continue;
      }
      if (ip.startsWith("169.254.") || VIRTUAL_IFACE_PATTERN.test(iface)) continue;
      seen.add(ip);
      out.push({ ip, kind: "lan", iface });
    }
  }
  out.sort((a, b) => addressRank(a) - addressRank(b));
  return out;
}

function addressRank(info: LanAddressInfo): number {
  if (info.kind === "lan") {
    if (info.ip.startsWith("192.168.")) return 0;
    if (info.ip.startsWith("10.")) return 1;
    return 2;
  }
  return 10;
}

export function buildLanAllowedHostSet(extraHosts: Iterable<string> = []): Set<string> {
  const allowed = new Set<string>(["127.0.0.1", "localhost", "::1"]);
  const localName = hostname().trim().toLowerCase();
  if (localName) {
    allowed.add(localName);
    if (!localName.endsWith(".local")) allowed.add(`${localName}.local`);
  }
  for (const item of listLocalLanAddresses()) allowed.add(item.ip);
  for (const host of extraHosts) {
    const clean = normalizeLanAddress(host);
    if (clean) allowed.add(clean);
  }
  return allowed;
}

export function buildLanPairUri(params: {
  host: string;
  port: number;
  code: string;
  fingerprint: string;
  name: string;
  tailscaleHost?: string;
}): string {
  const host = params.host.includes(":") && !params.host.startsWith("[") ? `[${params.host}]` : params.host;
  const query = new URLSearchParams({
    code: params.code,
    fp: params.fingerprint,
    name: params.name,
  });
  if (params.tailscaleHost) query.set("ts", params.tailscaleHost);
  return `tomia-lan://${host}:${params.port}?${query.toString()}`;
}

export class LanAccessManager {
  private identity?: LanTlsIdentity;
  private activePair?: ActivePairState;
  private running = false;
  private lastError?: string;
  private readonly lastSeenWriteAt = new Map<string, number>();

  constructor(
    private readonly db: Database,
    private readonly runtimeDir: string,
    private readonly log: Logger,
  ) {}

  getConfig(): LanConfigRecord {
    const existing = this.db.get<LanConfigRecord>("lan_config", "default");
    if (existing) return existing;
    const created: LanConfigRecord = {
      host_id: randomUUID(),
      enabled: false,
      bind_address: "0.0.0.0",
      port: DEFAULT_LAN_PORT,
      display_name: hostname().trim() || "Tomia Host",
      discovery_enabled: false,
      updated_at: new Date().toISOString(),
    };
    this.db.put("lan_config", "default", created);
    return created;
  }

  ensureTlsIdentity(): LanTlsIdentity {
    if (!this.identity) {
      const cfg = this.getConfig();
      this.identity = ensureLanTlsIdentity(this.runtimeDir, cfg.display_name);
    }
    return this.identity;
  }

  setRunningState(running: boolean, error?: string): void {
    this.running = running;
    this.lastError = error;
  }

  isRunning(): boolean {
    return this.running;
  }

  isPairingActive(): boolean {
    return Boolean(this.getActivePair());
  }

  updateConfig(patch: { enabled?: boolean; port?: number; bind_address?: string; display_name?: string; discovery_enabled?: boolean }): LanConfigRecord {
    const current = this.getConfig();
    if (patch.port !== undefined && (!Number.isInteger(patch.port) || patch.port < 1024 || patch.port > 65535)) {
      throw new Error("LAN 端口必须是 1024 到 65535 之间的整数");
    }
    if (patch.bind_address !== undefined) {
      const addr = patch.bind_address.trim();
      if (addr !== "0.0.0.0" && addr !== "::" && !isPrivateLanAddress(addr)) {
        throw new Error("仅允许绑定 0.0.0.0 或本机局域网/Tailscale 私网地址");
      }
    }
    const next: LanConfigRecord = {
      ...current,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.port !== undefined ? { port: patch.port } : {}),
      ...(patch.bind_address !== undefined ? { bind_address: patch.bind_address.trim() || "0.0.0.0" } : {}),
      ...(patch.display_name !== undefined ? { display_name: patch.display_name.trim().slice(0, 64) || current.display_name } : {}),
      ...(patch.discovery_enabled !== undefined ? { discovery_enabled: patch.discovery_enabled } : {}),
      updated_at: new Date().toISOString(),
    };
    this.db.put("lan_config", "default", next);
    return next;
  }

  routes(port = this.getConfig().port): LanRouteInfo[] {
    return listLocalLanAddresses().map((addr) => ({ kind: addr.kind, host: addr.ip, port }));
  }

  status(): LanStatusSnapshot {
    const cfg = this.getConfig();
    const addresses = listLocalLanAddresses();
    const pair = this.getActivePair();
    const certFingerprint = this.identity?.fingerprint ?? "";
    const activeDevices = this.listActiveDevices();
    return {
      host_id: cfg.host_id,
      enabled: cfg.enabled,
      running: this.running,
      bind_address: cfg.bind_address,
      port: cfg.port,
      display_name: cfg.display_name,
      discovery_enabled: cfg.discovery_enabled,
      cert_fingerprint: certFingerprint,
      addresses,
      ...(pair ? { active_pair_code: { expires_at: new Date(pair.expiresAt).toISOString(), remaining_attempts: pair.remainingAttempts } } : {}),
      device_count: activeDevices.length,
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  createPairCode(ttlSeconds = DEFAULT_PAIR_TTL_SECONDS): LanPairCodeResult {
    const cfg = this.getConfig();
    if (!cfg.enabled || !this.running) throw new Error("请先开启局域网远程控制");
    const identity = this.ensureTlsIdentity();
    const clampedTtl = Math.max(60, Math.min(600, Math.trunc(ttlSeconds)));
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const formattedCode = `${code.slice(0, 3)}-${code.slice(3)}`;
    const expiresAt = Date.now() + clampedTtl * 1000;
    this.activePair = {
      codeHash: hashLanSecret(code),
      expiresAt,
      remainingAttempts: MAX_PAIR_ATTEMPTS,
    };
    const allRoutes = this.routes(cfg.port);
    const primaryHost = allRoutes.find((r) => r.kind === "lan")?.host ?? allRoutes[0]?.host ?? "127.0.0.1";
    const tailscaleHost = allRoutes.find((r) => r.kind === "tailscale")?.host;
    this.log.info("lan.pair_code.created", { expires_at: new Date(expiresAt).toISOString(), ttl_seconds: clampedTtl });
    return {
      code,
      formatted_code: formattedCode,
      pair_uri: buildLanPairUri({
        host: primaryHost,
        port: cfg.port,
        code,
        fingerprint: identity.fingerprint,
        name: cfg.display_name,
        ...(tailscaleHost ? { tailscaleHost } : {}),
      }),
      expires_at: new Date(expiresAt).toISOString(),
      cert_fingerprint: identity.fingerprint,
      routes: allRoutes,
    };
  }

  cancelPairCode(): void {
    if (this.activePair) {
      this.activePair = undefined;
      this.log.info("lan.pair_code.cancelled");
    }
  }

  pairWithCode(rawCode: string, rawDeviceName: string, remoteIp?: string): LanPairSuccess {
    const cfg = this.getConfig();
    if (!cfg.enabled || !this.running) throw new Error("局域网远程控制未开启");
    const pair = this.getActivePair();
    if (!pair) {
      this.log.info("lan.pair.rejected", { reason: "no_active_code", ip: normalizeLanAddress(remoteIp) });
      throw new Error("配对码无效或已过期，请在被控端重新生成");
    }
    const normalizedCode = rawCode.replace(/[\s-]/g, "");
    if (!/^\d{6}$/.test(normalizedCode) || !safeHexEqual(hashLanSecret(normalizedCode), pair.codeHash)) {
      pair.remainingAttempts -= 1;
      if (pair.remainingAttempts <= 0) {
        this.activePair = undefined;
        this.log.info("lan.pair.locked", { ip: normalizeLanAddress(remoteIp) });
        throw new Error("配对码错误次数过多已作废，请在被控端重新生成");
      }
      this.log.info("lan.pair.rejected", { reason: "wrong_code", remaining_attempts: pair.remainingAttempts, ip: normalizeLanAddress(remoteIp) });
      throw new Error(`配对码不正确（剩余 ${pair.remainingAttempts} 次尝试）`);
    }
    this.activePair = undefined;
    const identity = this.ensureTlsIdentity();
    const deviceName = rawDeviceName.trim().slice(0, 64) || "远端 Tomia 设备";
    const deviceToken = randomBytes(32).toString("hex");
    const now = new Date().toISOString();
    const device: LanDeviceRecord = {
      id: `dev-${randomUUID()}`,
      name: deviceName,
      token_hash: hashLanSecret(deviceToken),
      created_at: now,
      last_seen_at: now,
      ...(remoteIp ? { last_ip: normalizeLanAddress(remoteIp) } : {}),
    };
    this.db.put("lan_device", device.id, device);
    this.log.info("lan.pair.succeeded", { device_id: device.id, device_name: device.name, ip: device.last_ip });
    return {
      host_id: cfg.host_id,
      display_name: cfg.display_name,
      device_id: device.id,
      device_token: deviceToken,
      cert_fingerprint: identity.fingerprint,
      routes: this.routes(cfg.port),
    };
  }

  authenticateDeviceToken(rawToken: string, remoteIp?: string): LanDeviceRecord | undefined {
    if (!rawToken || rawToken.length < 24) return undefined;
    const tokenHash = hashLanSecret(rawToken);
    for (const device of this.db.list<LanDeviceRecord>("lan_device")) {
      if (device.revoked_at) continue;
      if (safeHexEqual(device.token_hash, tokenHash)) {
        const now = Date.now();
        const prev = this.lastSeenWriteAt.get(device.id) ?? 0;
        const ip = normalizeLanAddress(remoteIp);
        if (now - prev >= 30_000 || (ip && ip !== device.last_ip)) {
          this.lastSeenWriteAt.set(device.id, now);
          const updated: LanDeviceRecord = {
            ...device,
            last_seen_at: new Date(now).toISOString(),
            ...(ip ? { last_ip: ip } : {}),
          };
          this.db.put("lan_device", device.id, updated);
          return updated;
        }
        return device;
      }
    }
    return undefined;
  }

  listActiveDevices(): LanDeviceRecord[] {
    return this.db.list<LanDeviceRecord>("lan_device").filter((item) => !item.revoked_at);
  }

  listSafeDevices(activeCounts?: Map<string, number>): Array<{ id: string; name: string; created_at: string; last_seen_at?: string; last_ip?: string; active_connections: number }> {
    return this.listActiveDevices().map((d) => ({
      id: d.id,
      name: d.name,
      created_at: d.created_at,
      ...(d.last_seen_at ? { last_seen_at: d.last_seen_at } : {}),
      ...(d.last_ip ? { last_ip: d.last_ip } : {}),
      active_connections: activeCounts?.get(d.id) ?? 0,
    }));
  }

  revokeDevice(deviceId: string): boolean {
    const existing = this.db.get<LanDeviceRecord>("lan_device", deviceId);
    if (!existing || existing.revoked_at) return false;
    const updated: LanDeviceRecord = { ...existing, revoked_at: new Date().toISOString() };
    this.db.put("lan_device", deviceId, updated);
    this.lastSeenWriteAt.delete(deviceId);
    this.log.info("lan.device.revoked", { device_id: deviceId, device_name: existing.name });
    return true;
  }

  private getActivePair(): ActivePairState | undefined {
    if (!this.activePair) return undefined;
    if (Date.now() >= this.activePair.expiresAt) {
      this.activePair = undefined;
      return undefined;
    }
    return this.activePair;
  }
}
