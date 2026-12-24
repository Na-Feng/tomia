import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import type { LanDiscoveredHost } from "./types.js";

const DEFAULT_DISCOVERY_PORT = 19481;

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

function broadcastAddresses(): string[] {
  const targets = new Set<string>(["255.255.255.255"]);
  const nets = networkInterfaces();
  for (const items of Object.values(nets)) {
    if (!items) continue;
    for (const item of items) {
      if (item.internal || item.family !== "IPv4" || !item.netmask) continue;
      const ipParts = item.address.split(".").map(Number);
      const maskParts = item.netmask.split(".").map(Number);
      if (ipParts.length !== 4 || maskParts.length !== 4) continue;
      const bcast = ipParts.map((octet, idx) => (octet | (~maskParts[idx]! & 0xff))).join(".");
      targets.add(bcast);
    }
  }
  return [...targets];
}

export async function discoverLanHosts(options: { timeoutMs?: number; discoveryPort?: number } = {}): Promise<LanDiscoveredHost[]> {
  const timeoutMs = options.timeoutMs ?? 1200;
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
    for (const target of broadcastAddresses()) {
      socket.send(probe, discoveryPort, target, () => undefined);
    }
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, timeoutMs));
  } finally {
    await new Promise<void>((resolveClose) => socket.close(() => resolveClose()));
  }

  return [...found.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
}
