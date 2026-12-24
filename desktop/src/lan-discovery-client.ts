import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { promisify } from "node:util";
import type { LanDiscoveredHost } from "./types.js";

const execFileAsync = promisify(execFile);
const DEFAULT_DISCOVERY_PORT = 19481;
const MAX_UNICAST_TARGETS = 1024;

interface AnnouncePacket {
  type?: string;
  v?: number;
  nonce?: string;
  host_id?: string;
  display_name?: string;
  port?: number;
  cert_fingerprint?: string;
  version?: string;
  pairing_active?: boolean;
}

export interface ProbeTargets {
  broadcast: string[];
  unicast: string[];
}

function ipv4ToInt(ip: string): number | undefined {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return undefined;
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

function intToIpv4(value: number): string {
  const v = value >>> 0;
  return [v >>> 24, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff].join(".");
}

function popcount(value: number): number {
  let bits = value >>> 0;
  let count = 0;
  while (bits) {
    count += bits & 1;
    bits >>>= 1;
  }
  return count;
}

export function computeProbeTargets(nets: NodeJS.Dict<NetworkInterfaceInfo[]>): ProbeTargets {
  const broadcast = new Set<string>(["255.255.255.255"]);
  const unicast = new Set<string>();
  for (const items of Object.values(nets)) {
    if (!items) continue;
    for (const item of items) {
      if (item.internal || item.family !== "IPv4" || !item.netmask) continue;
      const ip = ipv4ToInt(item.address);
      const mask = ipv4ToInt(item.netmask);
      if (ip === undefined || mask === undefined) continue;
      const network = (ip & mask) >>> 0;
      const broadcastAddress = (ip | (~mask >>> 0)) >>> 0;
      if (broadcastAddress !== ip) broadcast.add(intToIpv4(broadcastAddress));
      const hostBits = 32 - popcount(mask);
      if (hostBits <= 0) continue;
      const hostCount = 2 ** hostBits - 2;
      let start: number;
      let end: number;
      if (hostCount > 0 && hostCount <= MAX_UNICAST_TARGETS) {
        start = network + 1;
        end = broadcastAddress - 1;
      } else {
        const base = (ip & 0xffffff00) >>> 0;
        start = base + 1;
        end = base + 254;
      }
      for (let value = start; value <= end; value++) {
        const address = value >>> 0;
        if (address === ip) continue;
        unicast.add(intToIpv4(address));
      }
    }
  }
  return { broadcast: [...broadcast], unicast: [...unicast] };
}

export function isTailscaleIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
}

interface TailscaleStatusPeer {
  TailscaleIPs?: unknown;
  Online?: unknown;
}

export function parseTailscalePeerIps(raw: string): string[] {
  let data: { Peer?: unknown };
  try {
    data = JSON.parse(raw) as { Peer?: unknown };
  } catch {
    return [];
  }
  const peers = data && typeof data === "object" && data.Peer && typeof data.Peer === "object"
    ? Object.values(data.Peer as Record<string, TailscaleStatusPeer>)
    : [];
  const ips = new Set<string>();
  for (const peer of peers) {
    if (!peer || typeof peer !== "object") continue;
    if (peer.Online === false) continue;
    if (!Array.isArray(peer.TailscaleIPs)) continue;
    for (const ip of peer.TailscaleIPs) {
      if (typeof ip === "string" && isTailscaleIpv4(ip)) ips.add(ip);
    }
  }
  return [...ips];
}

function tailscaleCandidates(): string[] {
  if (process.platform === "darwin") {
    return [
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      "/opt/homebrew/bin/tailscale",
      "/usr/local/bin/tailscale",
      "tailscale",
    ];
  }
  if (process.platform === "win32") {
    const programFiles = process.env["ProgramFiles"] ?? "C:\\Program Files";
    return [`${programFiles}\\Tailscale\\tailscale.exe`, "tailscale"];
  }
  return ["tailscale", "/usr/bin/tailscale", "/usr/sbin/tailscale"];
}

async function readTailscalePeerIps(): Promise<string[]> {
  // Tailscale 未安装或未登录属于正常的可选情况，逐个候选尝试后跳过。
  for (const candidate of tailscaleCandidates()) {
    try {
      const { stdout } = await execFileAsync(candidate, ["status", "--json"], { timeout: 2500, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
      return parseTailscalePeerIps(stdout);
    } catch {
      continue;
    }
  }
  return [];
}

export async function discoverLanHosts(options: { timeoutMs?: number; discoveryPort?: number } = {}): Promise<LanDiscoveredHost[]> {
  const timeoutMs = options.timeoutMs ?? 1800;
  const discoveryPort = options.discoveryPort ?? DEFAULT_DISCOVERY_PORT;
  const nonce = randomBytes(12).toString("hex");
  const found = new Map<string, LanDiscoveredHost>();
  const socket = createSocket({ type: "udp4", reuseAddr: true });

  socket.on("message", (buffer, rinfo) => {
    let parsed: AnnouncePacket;
    try {
      parsed = JSON.parse(buffer.toString("utf8")) as AnnouncePacket;
    } catch {
      return;
    }
    if (parsed.type !== "tomia.lan.announce" || parsed.v !== 1 || parsed.nonce !== nonce) return;
    if (!parsed.host_id || !parsed.cert_fingerprint || !Number.isInteger(parsed.port)) return;
    const fp = parsed.cert_fingerprint.replace(/:/g, "").trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(fp)) return;
    if (found.has(parsed.host_id)) return;
    found.set(parsed.host_id, {
      hostId: parsed.host_id,
      displayName: (parsed.display_name || rinfo.address).slice(0, 64),
      host: rinfo.address,
      port: Number(parsed.port),
      certFingerprint: fp,
      version: String(parsed.version ?? ""),
      pairingActive: parsed.pairing_active === true,
    });
  });

  const timers: NodeJS.Timeout[] = [];
  const tailscalePeersPromise = readTailscalePeerIps();
  try {
    await new Promise<void>((resolveBind, rejectBind) => {
      socket.once("error", rejectBind);
      socket.bind(0, "0.0.0.0", () => {
        socket.removeListener("error", rejectBind);
        resolveBind();
      });
    });
    socket.setBroadcast(true);
    const probe = Buffer.from(JSON.stringify({ type: "tomia.lan.discover", v: 1, nonce }), "utf8");
    const { broadcast, unicast } = computeProbeTargets(networkInterfaces());
    const unicastTargets = new Set([...unicast, ...await tailscalePeersPromise]);
    const sendRound = () => {
      for (const target of broadcast) socket.send(probe, discoveryPort, target, () => undefined);
      for (const target of unicastTargets) socket.send(probe, discoveryPort, target, () => undefined);
    };
    sendRound();
    for (const delay of [300, 600]) timers.push(setTimeout(sendRound, delay));
    await new Promise<void>((resolveWait) => {
      timers.push(setTimeout(resolveWait, timeoutMs));
    });
  } finally {
    for (const timer of timers) clearTimeout(timer);
    await new Promise<void>((resolveClose) => socket.close(() => resolveClose()));
  }

  return [...found.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
}
