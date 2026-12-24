import { useCallback, useEffect, useState } from "react";
import { IconCopy, IconRefresh } from "../icons";
import { rpc } from "../api";
import { pushToast } from "../toast";
import { SETTINGS_INPUT, SettingsPageHeader, SettingsRow, SettingsSection, Switch } from "./SettingsPrimitives";

interface LanAddress {
  ip: string;
  kind: "lan" | "tailscale";
  iface: string;
}

interface LanStatus {
  host_id: string;
  enabled: boolean;
  running: boolean;
  bind_address: string;
  port: number;
  display_name: string;
  discovery_enabled: boolean;
  cert_fingerprint: string;
  addresses: LanAddress[];
  active_pair_code?: { expires_at: string; remaining_attempts: number };
  device_count: number;
  error?: string;
}

interface LanDevice {
  id: string;
  name: string;
  created_at: string;
  last_seen_at?: string;
  last_ip?: string;
  active_connections: number;
}

interface PairCodePayload {
  code: string;
  formatted_code: string;
  pair_uri: string;
  expires_at: string;
  cert_fingerprint: string;
}

function formatRemaining(expiresAt: string, now: number): string {
  const sec = Math.max(0, Math.floor((Date.parse(expiresAt) - now) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function LanAccessSettingsTab() {
  const [status, setStatus] = useState<LanStatus | null>(null);
  const [devices, setDevices] = useState<LanDevice[]>([]);
  const [pairInfo, setPairInfo] = useState<PairCodePayload | null>(null);
  const [portInput, setPortInput] = useState("19480");
  const [nameInput, setNameInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async () => {
    setError(null);
    try {
      const [nextStatus, devRes] = await Promise.all([
        rpc<LanStatus>("lan.status"),
        rpc<{ devices: LanDevice[] }>("lan.devices.list"),
      ]);
      setStatus(nextStatus);
      setDevices(devRes.devices);
      setPortInput(String(nextStatus.port));
      setNameInput(nextStatus.display_name);
      if (!nextStatus.active_pair_code) setPairInfo(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!pairInfo && !status?.active_pair_code) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [pairInfo, status?.active_pair_code]);

  async function toggleEnabled(nextEnabled: boolean) {
    setBusy(true);
    setError(null);
    try {
      if (nextEnabled) {
        const port = Number(portInput.trim());
        const res = await rpc<LanStatus>("lan.enable", {
          port: Number.isInteger(port) ? port : 19480,
          display_name: nameInput.trim() || undefined,
          discovery_enabled: true,
        });
        setStatus(res);
        pushToast("已开启局域网远程控制（HTTPS TLS）", "ok");
      } else {
        const res = await rpc<LanStatus>("lan.disable");
        setStatus(res);
        setPairInfo(null);
        pushToast("已关闭局域网远程控制", "ok");
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveListenerSettings() {
    const port = Number(portInput.trim());
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      setError("端口必须是 1024 到 65535 之间的整数");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await rpc<LanStatus>("lan.enable", {
        port,
        display_name: nameInput.trim() || undefined,
        discovery_enabled: status?.discovery_enabled ?? true,
      });
      setStatus(res);
      pushToast("已更新并重启局域网监听", "ok");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function generatePairCode() {
    setBusy(true);
    setError(null);
    try {
      const res = await rpc<PairCodePayload>("lan.pair_code.create", { ttl_seconds: 300 });
      setPairInfo(res);
      setNow(Date.now());
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function cancelPairCode() {
    setBusy(true);
    try {
      await rpc("lan.pair_code.cancel");
      setPairInfo(null);
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function revokeDevice(deviceId: string) {
    setBusy(true);
    setError(null);
    try {
      await rpc("lan.devices.revoke", { device_id: deviceId });
      pushToast("已吊销该设备并断开连接", "ok");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      pushToast(`已复制${label}`, "ok");
    } catch {
      pushToast("复制失败，请手动选中复制", "err");
    }
  }

  if (loading) {
    return <div className="text-ui text-[var(--muted)]">正在加载局域网远程控制状态...</div>;
  }

  const running = Boolean(status?.enabled && status?.running);
  const expiresAt = pairInfo?.expires_at ?? status?.active_pair_code?.expires_at;
  const remainingText = expiresAt ? formatRemaining(expiresAt, now) : null;

  return (
    <div>
      <SettingsPageHeader
        title="局域网控制"
        description="开启独立 HTTPS TLS 监听器，允许同一局域网（或 Tailscale 私网）内的另一台 Tomia 经 6 位配对码安全控制本机工作台。"
        action={(
          <button
            type="button"
            onClick={() => void load()}
            className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconRefresh size={14} />
            刷新
          </button>
        )}
      />

      {error && (
        <div className="mb-5 rounded-xl border border-[var(--err)]/40 bg-[var(--err-soft)] px-4 py-3 text-ui text-[var(--err)]">
          {error}
        </div>
      )}

      <div className="space-y-5">
        <SettingsSection title="共享状态" description="默认关闭；关闭后立即释放端口并断开全部远端连接，不影响本机正在进行的会话。">
          <SettingsRow
            label="允许局域网内其他设备控制本机"
            description={running ? `运行中 · 端口 ${status?.port} · 仅放行私网来源 IP（MCP 与本地 Socket 仍锁定本机）` : "未开启 · 仅监听 127.0.0.1 回环地址"}
          >
            <Switch
              checked={Boolean(status?.enabled)}
              disabled={busy}
              label="允许局域网内其他设备控制本机"
              onChange={(checked) => void toggleEnabled(checked)}
            />
          </SettingsRow>
          <SettingsRow label="显示名称" description="在另一台电脑的连接管理器与自动发现列表中展示的主机名">
            <input
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              className={`${SETTINGS_INPUT} w-56`}
              placeholder="例如：办公室 Mac Studio"
            />
          </SettingsRow>
          <SettingsRow label="HTTPS 监听端口" description="如被系统防火墙拦截，请在 macOS 防火墙或 Windows Defender 中放行该 TCP 端口（自动发现使用 UDP 19481）">
            <div className="flex items-center gap-2">
              <input
                value={portInput}
                onChange={(e) => setPortInput(e.target.value)}
                inputMode="numeric"
                className={`${SETTINGS_INPUT} w-28 font-mono`}
              />
              {running && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void saveListenerSettings()}
                  className="h-9 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 text-xs font-medium text-[var(--text)] hover:bg-[var(--hover)] cursor-pointer disabled:opacity-50"
                >
                  应用
                </button>
              )}
            </div>
          </SettingsRow>
          {status?.addresses && status.addresses.length > 0 && (
            <SettingsRow label="本机可用私网地址" description="同时包含局域网 IP 与检测到的 Tailscale 地址（100.64.0.0/10）">
              <div className="flex flex-wrap justify-end gap-1.5">
                {status.addresses.map((addr) => (
                  <span key={addr.ip} className="rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-2 py-1 font-mono text-xs text-[var(--text-secondary)]">
                    {addr.kind === "tailscale" ? "TS " : "LAN "}
                    {addr.ip}:{status.port}
                  </span>
                ))}
              </div>
            </SettingsRow>
          )}
          {status?.cert_fingerprint && (
            <SettingsRow label="TLS 证书指纹（SHA-256）" description="控制端首次配对时将精确钉扎此指纹，防止局域网中间人劫持">
              <button
                type="button"
                onClick={() => void copyText(status.cert_fingerprint, "证书指纹")}
                className="flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-2 py-1 font-mono text-2xs text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer"
              >
                <span>{status.cert_fingerprint.slice(0, 16)}…{status.cert_fingerprint.slice(-8)}</span>
                <IconCopy size={12} />
              </button>
            </SettingsRow>
          )}
        </SettingsSection>

        <SettingsSection title="新设备配对" description="配对码 5 分钟内单次有效，连续输错 5 次自动作废。">
          <SettingsRow
            label={pairInfo ? `配对码：${pairInfo.formatted_code}` : status?.active_pair_code ? "存在有效配对码" : "生成一次性配对码"}
            description={remainingText ? `剩余有效时间 ${remainingText} · 可直接复制下方配对串粘贴到另一台电脑` : "在另一台电脑打开「连接管理器 → 局域网配对」即可连接"}
          >
            <div className="flex items-center gap-2">
              {(pairInfo || status?.active_pair_code) && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void cancelPairCode()}
                  className="h-8 rounded-lg border border-[var(--border)] px-3 text-xs text-[var(--text-secondary)] hover:bg-[var(--hover)] cursor-pointer disabled:opacity-50"
                >
                  作废
                </button>
              )}
              <button
                type="button"
                disabled={busy || !running}
                onClick={() => void generatePairCode()}
                className="h-8 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] hover:opacity-90 cursor-pointer disabled:opacity-45"
              >
                {pairInfo || status?.active_pair_code ? "重新生成" : "生成配对码"}
              </button>
            </div>
          </SettingsRow>
          {pairInfo && (
            <div className="space-y-3 px-5 py-4">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-4 py-3">
                <div className="font-mono text-2xl font-semibold tracking-[0.2em] text-[var(--text)]">
                  {pairInfo.formatted_code}
                </div>
                <button
                  type="button"
                  onClick={() => void copyText(pairInfo.pair_uri, "配对串")}
                  className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text)] hover:bg-[var(--hover)] cursor-pointer"
                >
                  <IconCopy size={12} />
                  复制紧凑配对串
                </button>
              </div>
              <div className="break-all rounded-lg bg-[var(--panel-alt)] px-3 py-2 font-mono text-2xs text-[var(--muted)]">
                {pairInfo.pair_uri}
              </div>
            </div>
          )}
        </SettingsSection>

        <SettingsSection title={`已配对设备（${devices.length}）`} description="吊销后服务端立即失效其设备令牌并断开活跃推送连接。">
          {devices.length === 0 ? (
            <div className="px-5 py-6 text-center text-ui text-[var(--muted)]">暂无已配对的局域网设备</div>
          ) : devices.map((device) => (
            <SettingsRow
              key={device.id}
              label={`${device.name}${device.active_connections > 0 ? " · 在线" : ""}`}
              description={`最近活跃：${device.last_seen_at ? new Date(device.last_seen_at).toLocaleString() : "未知"}${device.last_ip ? ` · IP ${device.last_ip}` : ""}`}
            >
              <button
                type="button"
                disabled={busy}
                onClick={() => void revokeDevice(device.id)}
                className="h-8 rounded-lg border border-[var(--err)]/40 px-3 text-xs font-medium text-[var(--err)] hover:bg-[var(--err-soft)] cursor-pointer disabled:opacity-50"
              >
                吊销
              </button>
            </SettingsRow>
          ))}
        </SettingsSection>
      </div>
    </div>
  );
}
