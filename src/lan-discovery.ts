import { createSocket, type Socket } from "node:dgram";
import { DEFAULT_LAN_DISCOVERY_PORT, type LanAccessManager } from "./lan-access.js";
import type { Logger } from "./log.js";
import { TOMIA_VERSION } from "./version.js";

export interface LanDiscoveryMessage {
  type: "tomia.lan.discover";
  v: 1;
  nonce?: string;
}

export interface LanAnnounceMessage {
  type: "tomia.lan.announce";
  v: 1;
  nonce?: string;
  host_id: string;
  display_name: string;
  port: number;
  cert_fingerprint: string;
  version: string;
  pairing_active: boolean;
}

export class LanDiscoveryResponder {
  private socket?: Socket;
  private readonly port: number;

  constructor(
    private readonly lanAccess: LanAccessManager,
    private readonly log: Logger,
    port = DEFAULT_LAN_DISCOVERY_PORT,
  ) {
    this.port = port;
  }

  async start(): Promise<void> {
    if (this.socket) return;
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    socket.on("message", (buffer, rinfo) => {
      if (!this.lanAccess.isRunning()) return;
      const cfg = this.lanAccess.getConfig();
      if (!cfg.enabled || !cfg.discovery_enabled) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.toString("utf8"));
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object") return;
      const msg = parsed as Partial<LanDiscoveryMessage>;
      if (msg.type !== "tomia.lan.discover" || msg.v !== 1) return;
      const identity = this.lanAccess.ensureTlsIdentity();
      const response: LanAnnounceMessage = {
        type: "tomia.lan.announce",
        v: 1,
        ...(typeof msg.nonce === "string" && msg.nonce.length <= 64 ? { nonce: msg.nonce } : {}),
        host_id: cfg.host_id,
        display_name: cfg.display_name,
        port: cfg.port,
        cert_fingerprint: identity.fingerprint,
        version: TOMIA_VERSION,
        pairing_active: this.lanAccess.isPairingActive(),
      };
      const payload = Buffer.from(JSON.stringify(response), "utf8");
      socket.send(payload, rinfo.port, rinfo.address, (error) => {
        if (error) this.log.info("lan.discovery.reply_failed", { error: error.message, target: rinfo.address });
      });
    });
    socket.on("error", (error) => {
      this.log.info("lan.discovery.error", { error: error.message });
    });
    await new Promise<void>((resolveBind, rejectBind) => {
      socket.once("error", rejectBind);
      socket.bind(this.port, "0.0.0.0", () => {
        socket.removeListener("error", rejectBind);
        resolveBind();
      });
    });
    this.socket = socket;
    this.log.info("lan.discovery.started", { port: this.port });
  }

  async stop(): Promise<void> {
    const socket = this.socket;
    this.socket = undefined;
    if (!socket) return;
    await new Promise<void>((resolveClose) => {
      socket.close(() => resolveClose());
    });
    this.log.info("lan.discovery.stopped");
  }
}
