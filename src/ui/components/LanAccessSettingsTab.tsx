import { useCallback, useEffect, useState } from "react";
import { IconCopy, IconRefresh } from "../icons";
import { rpc } from "../api";
import { pushToast } from "../toast";
import { SegmentedControl, SETTINGS_INPUT, SettingsPageHeader, SettingsRow, SettingsSection, Switch } from "./SettingsPrimitives";
import { RemoteConnectionsSection } from "./RemoteConnectionsSection";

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
  const [subTab, setSubTab] = useState<"clients" | "host">("clients");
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
  const listenerDirty = Boolean(status && (nameInput.trim() !== status.display_name || portInput.trim() !== String(status.port)));
  const expiresAt = pairInfo?.expires_at ?? status?.active_pair_code?.expires_at;
  const remainingText = expiresAt ? formatRemaining(expiresAt, now) : null;

  return (
    <div>
      <SettingsPageHeader
        title="远程与连接"
        description="管理远端电脑连接与本机局域网共享。"
        action={(
          <div className="flex items-center gap-2">
            <SegmentedControl
              value={subTab}
              options={[
                { id: "clients" as const, label: "远端设备" },
                { id: "host" as const, label: running ? `共享本机 · 运行中` : "共享本机" },
              ]}
              onChange={setSubTab}
            />
            {subTab === "host" && (
              <button
                type="button"
                onClick={() => void load()}
                className="flex h-9 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
              >
                <IconRefresh size={14} />
                刷新
              </button>
            )}
          </div>
        )}
      />

      {subTab === "clients" ? (
        <RemoteConnectionsSection />
      ) : (
        <>
          {error && (
            <div className="mb-5 rounded-xl border border-[var(--err)]/40 bg-[var(--err-soft)] px-4 py-3 text-ui text-[var(--err)]">
              {error}
            </div>
          )}

          <div className="space-y-5">
        <SettingsSection title="共享状态" description="关闭后立即断开全部远端连接，不影响本机会话。">
          <SettingsRow
            label="允许局域网内其他设备控制本机"
            description={running ? `运行中 · :${status?.port} · 仅私网可连` : "未开启 · 仅本机可连"}
          >
            <Switch
              checked={Boolean(status?.enabled)}
              disabled={busy}
              label="允许局域网内其他设备控制本机"
              onChange={(checked) => void toggleEnabled(checked)}
            />
          </SettingsRow>
          <SettingsRow label="显示名称" description={!running && listenerDirty ? "开启共享时生效" : "在自动发现与连接列表中显示"}>
            <div className="flex items-center gap-2">
              <input
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                className={`${SETTINGS_INPUT} w-52`}
                placeholder="例如：办公室 Mac Studio"
              />
              {running && listenerDirty && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void saveListenerSettings()}
                  className="h-9 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] hover:opacity-90 cursor-pointer disabled:opacity-50"
                >
                  应用
                </button>
              )}
            </div>
          </SettingsRow>
          <SettingsRow label="HTTPS 监听端口" description={!running && listenerDirty ? "开启共享时生效 · 防火墙放行该 TCP 端口" : "防火墙需放行该 TCP 端口（发现端口 UDP 19481）"}>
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
                  disabled={busy || !listenerDirty}
                  onClick={() => void saveListenerSettings()}
                  className={`h-9 rounded-lg px-3 text-xs font-medium cursor-pointer disabled:opacity-45 ${listenerDirty ? "bg-[var(--accent)] text-[var(--on-solid)] hover:opacity-90" : "border border-[var(--border)] bg-[var(--panel-alt)] text-[var(--text)] hover:bg-[var(--hover)]"}`}
                >
                  应用
                </button>
              )}
            </div>
          </SettingsRow>
          {status?.addresses && status.addresses.length > 0 && (
            <SettingsRow label="本机可用私网地址" description="局域网与 Tailscale IP">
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
            <SettingsRow label="TLS 证书指纹（SHA-256）" description="首次配对时钉扎校验">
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
            description={remainingText ? `剩余 ${remainingText} · 可直接复制下方配对串` : "在另一台电脑打开「设置 → 远程与连接」配对"}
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

        <SettingsSection title={`已配对设备（${devices.length}）`} description="吊销后立即失效并断开连接。">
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
        </>
      )}
    </div>
  );
}
