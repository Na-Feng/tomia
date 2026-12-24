import { useCallback, useEffect, useState } from "react";
import { IconDesktop, IconGlobe, IconPlug, IconRefresh, IconTerminal } from "../icons";
import { getDesktopBridge, type DesktopConnectionSummary, type DesktopLanDiscoveredHost } from "../desktop";
import { pushToast } from "../toast";
import { Dialog } from "./Overlay";
import { Field, SegmentedControl, SETTINGS_INPUT, SettingsRow, SettingsSection } from "./SettingsPrimitives";

type FormKind = "lan" | "ssh" | "https";

const STATUS_LABEL: Record<DesktopConnectionSummary["status"], string> = {
  idle: "未连接",
  connecting: "连接中…",
  connected: "已连接",
  reconnecting: "重连中…",
  error: "连接异常",
};

const FORM_TABS = [
  { id: "lan" as const, label: "局域网配对", icon: IconPlug },
  { id: "ssh" as const, label: "SSH 隧道", icon: IconTerminal },
  { id: "https" as const, label: "HTTPS 直连", icon: IconGlobe },
];

function stripIpcPrefix(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/^Error invoking remote method '[^']+': Error: /, "");
}

function statusDotClass(status: DesktopConnectionSummary["status"]): string {
  if (status === "connected") return "bg-[var(--ok)]";
  if (status === "error") return "bg-[var(--err)]";
  if (status === "connecting" || status === "reconnecting") return "bg-[var(--warn)] animate-pulse";
  return "bg-[var(--muted)]/55";
}

export function RemoteConnectionsSection() {
  const api = getDesktopBridge()?.connections;
  const [items, setItems] = useState<DesktopConnectionSummary[]>([]);
  const [discovered, setDiscovered] = useState<DesktopLanDiscoveredHost[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState<FormKind>("lan");
  const [showAddForm, setShowAddForm] = useState(false);
  const [deleting, setDeleting] = useState<DesktopConnectionSummary | null>(null);

  const [lanUri, setLanUri] = useState("");
  const [lanName, setLanName] = useState("");
  const [lanHost, setLanHost] = useState("");
  const [lanPort, setLanPort] = useState("19480");
  const [lanFp, setLanFp] = useState("");
  const [lanCode, setLanCode] = useState("");

  const [sshId, setSshId] = useState<string | undefined>();
  const [sshName, setSshName] = useState("");
  const [sshHost, setSshHost] = useState("");
  const [sshUser, setSshUser] = useState("");
  const [sshPort, setSshPort] = useState("22");
  const [sshIdentity, setSshIdentity] = useState("");
  const [sshProject, setSshProject] = useState("");
  const [sshRemotePort, setSshRemotePort] = useState("");
  const [sshToken, setSshToken] = useState("");

  const [httpsId, setHttpsId] = useState<string | undefined>();
  const [httpsName, setHttpsName] = useState("");
  const [httpsUrl, setHttpsUrl] = useState("");
  const [httpsToken, setHttpsToken] = useState("");
  const [httpsInsecure, setHttpsInsecure] = useState(false);

  const refresh = useCallback(async () => {
    if (!api) return;
    const list = await api.list();
    setItems(list);
  }, [api]);

  useEffect(() => {
    if (!api) return;
    void refresh().catch((err) => setError(stripIpcPrefix(err)));
    return api.onStatesChanged((next) => setItems(next));
  }, [api, refresh]);

  if (!api) return null;

  async function runAction(action: () => Promise<string | void>) {
    setBusy(true);
    setError(null);
    try {
      const msg = await action();
      await refresh();
      if (msg) pushToast(msg, "ok");
    } catch (err) {
      setError(stripIpcPrefix(err));
    } finally {
      setBusy(false);
    }
  }

  async function scanLan() {
    if (!api) return;
    setScanning(true);
    setError(null);
    try {
      const hosts = await api.scanLan();
      setDiscovered(hosts);
      pushToast(hosts.length > 0 ? `发现 ${hosts.length} 台局域网主机` : "未发现开启共享的主机", hosts.length > 0 ? "ok" : "info");
    } catch (err) {
      setError(stripIpcPrefix(err));
    } finally {
      setScanning(false);
    }
  }

  function buildFormPayload(): Record<string, unknown> {
    if (kind === "ssh") {
      return {
        ...(sshId ? { id: sshId } : {}),
        kind: "ssh",
        name: sshName.trim(),
        host: sshHost.trim(),
        user: sshUser.trim() || undefined,
        port: sshPort.trim() ? Number(sshPort.trim()) : undefined,
        identityFile: sshIdentity.trim() || undefined,
        remoteProjectDir: sshProject.trim() || undefined,
        remoteWebPort: sshRemotePort.trim() ? Number(sshRemotePort.trim()) : undefined,
        token: sshToken,
      };
    }
    return {
      ...(httpsId ? { id: httpsId } : {}),
      kind: "https",
      name: httpsName.trim(),
      baseUrl: httpsUrl.trim(),
      token: httpsToken,
      allowInsecureHttp: httpsInsecure,
    };
  }

  function fillEdit(item: DesktopConnectionSummary) {
    setError(null);
    setShowAddForm(true);
    if (item.kind === "lan") {
      setKind("lan");
      const detail = item.detail ?? "";
      const idx = detail.lastIndexOf(":");
      setLanUri("");
      setLanName(item.name);
      setLanHost(idx > 0 ? detail.slice(0, idx) : detail);
      setLanPort(idx > 0 ? detail.slice(idx + 1) : "19480");
      setLanFp(item.certFingerprint ?? "");
      setLanCode("");
      pushToast("如需重新配对，请填入对方屏幕上的 6 位配对码", "info");
      return;
    }
    if (item.kind === "https") {
      setKind("https");
      setHttpsId(item.id);
      setHttpsName(item.name);
      setHttpsUrl(item.detail ?? "");
      setHttpsToken("");
      setHttpsInsecure(/^http:\/\//.test(item.detail ?? ""));
      return;
    }
    if (item.kind === "ssh") {
      setKind("ssh");
      const match = (item.detail ?? "").match(/^(?:(.*)@)?([^:]+)(?::(\d+))?$/);
      setSshId(item.id);
      setSshName(item.name);
      setSshHost(match?.[2] ?? "");
      setSshUser(match?.[1] ?? "");
      setSshPort(match?.[3] ?? "22");
      setSshToken("");
    }
  }

  function resetCurrentForm() {
    if (kind === "lan") {
      setLanUri(""); setLanName(""); setLanHost(""); setLanPort("19480"); setLanFp(""); setLanCode("");
    } else if (kind === "ssh") {
      setSshId(undefined); setSshName(""); setSshHost(""); setSshUser(""); setSshPort("22"); setSshIdentity(""); setSshProject(""); setSshRemotePort(""); setSshToken("");
    } else {
      setHttpsId(undefined); setHttpsName(""); setHttpsUrl(""); setHttpsToken(""); setHttpsInsecure(false);
    }
  }

  return (
    <div className="space-y-5">
      {error && (
        <div className="rounded-xl border border-[var(--err)]/40 bg-[var(--err-soft)] px-4 py-3 text-ui text-[var(--err)]">
          {error}
        </div>
      )}

      <SettingsSection
        title={`已保存的连接（${items.length}）`}
        description="令牌由系统钥匙串加密保存。"
      >
        {items.map((item) => {
          const routeHint = item.kind === "lan" && item.routes && item.routes.length > 1 ? ` · ${item.routes.length} 条路由` : "";
          const desc = [item.detail || (item.kind === "local" ? "当前电脑内置守护进程" : item.id), `${STATUS_LABEL[item.status]}${routeHint}`, item.error].filter(Boolean).join(" · ");
          return (
            <SettingsRow
              key={item.id}
              label={item.name}
              description={desc}
            >
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                <span className="mr-1 inline-flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-2 py-0.5 font-mono text-2xs text-[var(--muted)]">
                  <span className={`h-1.5 w-1.5 rounded-full ${statusDotClass(item.status)}`} />
                  {item.kind === "local" ? "LOCAL" : item.kind.toUpperCase()}
                </span>
                <button type="button" disabled={busy} onClick={() => void runAction(() => api.open(item.id, false).then(() => undefined))} className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2.5 text-xs font-medium text-[var(--text)] hover:bg-[var(--hover)] cursor-pointer disabled:opacity-45">
                  打开
                </button>
                <button type="button" disabled={busy} onClick={() => void runAction(() => api.open(item.id, true).then(() => undefined))} className="h-8 rounded-lg border border-[var(--border)] px-2.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer disabled:opacity-45">
                  新窗口
                </button>
                {item.kind === "local" ? (
                  <button type="button" disabled={busy} onClick={() => void runAction(() => api.restartLocal().then(() => "已重启本机引擎"))} className="h-8 rounded-lg border border-[var(--border)] px-2.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer disabled:opacity-45">
                    重启引擎
                  </button>
                ) : (
                  <>
                    <button type="button" disabled={busy} onClick={() => fillEdit(item)} className="h-8 rounded-lg border border-[var(--border)] px-2.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer disabled:opacity-45">
                      编辑
                    </button>
                    {item.kind === "ssh" && (
                      <button type="button" disabled={busy} onClick={() => void runAction(() => api.disconnect(item.id).then(() => `已断开「${item.name}」`))} className="h-8 rounded-lg border border-[var(--border)] px-2.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer disabled:opacity-45">
                        断开
                      </button>
                    )}
                    <button type="button" disabled={busy} onClick={() => setDeleting(item)} className="h-8 rounded-lg border border-[var(--err)]/35 px-2.5 text-xs font-medium text-[var(--err)] hover:bg-[var(--err-soft)] cursor-pointer disabled:opacity-45">
                      删除
                    </button>
                  </>
                )}
              </div>
            </SettingsRow>
          );
        })}
      </SettingsSection>

      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={() => setShowAddForm((prev) => !prev)}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3.5 text-xs font-medium text-[var(--text)] transition-colors hover:bg-[var(--hover)] cursor-pointer"
          >
            <span>{showAddForm ? "收起添加表单" : "+ 添加远端连接"}</span>
          </button>
        </div>
        {showAddForm && (
      <SettingsSection
        title="添加远端连接"
        description="推荐局域网配对；远程开发机用 SSH 隧道。"
      >
        <div className="space-y-4 px-5 py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <SegmentedControl value={kind} options={FORM_TABS} onChange={(next) => { setKind(next); setError(null); }} />
            {(sshId || httpsId) && kind !== "lan" && (
              <button type="button" onClick={resetCurrentForm} className="text-xs text-[var(--muted)] hover:text-[var(--text)] cursor-pointer">
                取消编辑，改为新建
              </button>
            )}
          </div>

          {kind === "lan" && (
            <div className="space-y-4">
              <div className="rounded-xl border border-dashed border-[var(--border-strong)] bg-[var(--panel-alt)]/60 p-3.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-secondary)]">
                    <IconDesktop size={14} />
                    <span>自动发现同局域网主机</span>
                  </div>
                  <button
                    type="button"
                    disabled={scanning}
                    onClick={() => void scanLan()}
                    className="flex h-7 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2.5 text-xs font-medium text-[var(--text)] hover:bg-[var(--hover)] cursor-pointer disabled:opacity-50"
                  >
                    <IconRefresh size={12} className={scanning ? "animate-spin" : ""} />
                    {scanning ? "扫描中…" : "扫描局域网"}
                  </button>
                </div>
                {discovered === null ? (
                  <p className="text-xs text-[var(--muted)]">扫描同局域网主机，或直接粘贴配对串。</p>
                ) : discovered.length === 0 ? (
                  <p className="text-xs text-[var(--muted)]">未发现主机，请确认对方已开启「共享本机」。</p>
                ) : (
                  <div className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)] bg-[var(--panel)]">
                    {discovered.map((host) => (
                      <div key={host.hostId} className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
                        <div className="min-w-0">
                          <div className="text-ui font-medium text-[var(--text)]">
                            {host.displayName}
                            {host.pairingActive && <span className="ml-2 rounded bg-[var(--ok-soft)] px-1.5 py-0.5 text-2xs font-medium text-[var(--ok)]">等待配对</span>}
                          </div>
                          <div className="font-mono text-2xs text-[var(--muted)]">
                            {host.host}:{host.port} · 指纹 {host.certFingerprint.slice(0, 12)}…
                          </div>
                        </div>
                        {host.pairedConnectionId ? (
                          <button type="button" onClick={() => void runAction(() => api.open(host.pairedConnectionId!, false).then(() => undefined))} className="h-7 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] hover:opacity-90 cursor-pointer">
                            打开已配对
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setLanUri(""); setLanName(host.displayName); setLanHost(host.host); setLanPort(String(host.port)); setLanFp(host.certFingerprint);
                              pushToast("已填入主机信息，请输入对方屏幕上的 6 位配对码", "info");
                            }}
                            className="h-7 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 text-xs font-medium text-[var(--text)] hover:bg-[var(--hover)] cursor-pointer"
                          >
                            选择配对
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="配对串（可选）" className="sm:col-span-2">
                  <input value={lanUri} onChange={(e) => setLanUri(e.target.value)} className={`${SETTINGS_INPUT} font-mono text-xs`} placeholder="tomia-lan://192.168.1.50:19480?code=123456&fp=..." />
                </Field>
                <Field label="备注名称（可选）">
                  <input value={lanName} onChange={(e) => setLanName(e.target.value)} className={SETTINGS_INPUT} placeholder="例如：办公室 Mac Studio" />
                </Field>
                <Field label="6 位配对码">
                  <input value={lanCode} onChange={(e) => setLanCode(e.target.value)} inputMode="numeric" className={`${SETTINGS_INPUT} font-mono tracking-widest`} placeholder="123-456" />
                </Field>
                <Field label="主机 IP / Tailscale IP">
                  <input value={lanHost} onChange={(e) => setLanHost(e.target.value)} className={`${SETTINGS_INPUT} font-mono`} placeholder="192.168.1.50" />
                </Field>
                <Field label="端口">
                  <input value={lanPort} onChange={(e) => setLanPort(e.target.value)} inputMode="numeric" className={`${SETTINGS_INPUT} font-mono`} placeholder="19480" />
                </Field>
                <Field label="TLS 证书指纹（SHA-256）" className="sm:col-span-2">
                  <input value={lanFp} onChange={(e) => setLanFp(e.target.value)} className={`${SETTINGS_INPUT} font-mono text-xs`} placeholder="64 位十六进制指纹（使用配对串或扫描时自动填入）" />
                </Field>
              </div>
            </div>
          )}

          {kind === "ssh" && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="名称" required><input value={sshName} onChange={(e) => setSshName(e.target.value)} className={SETTINGS_INPUT} placeholder="公司服务器" /></Field>
              <Field label="主机" required><input value={sshHost} onChange={(e) => setSshHost(e.target.value)} className={`${SETTINGS_INPUT} font-mono`} placeholder="example.internal" /></Field>
              <Field label="用户（可选）"><input value={sshUser} onChange={(e) => setSshUser(e.target.value)} className={`${SETTINGS_INPUT} font-mono`} placeholder="dev" /></Field>
              <Field label="SSH 端口"><input value={sshPort} onChange={(e) => setSshPort(e.target.value)} inputMode="numeric" className={`${SETTINGS_INPUT} font-mono`} placeholder="22" /></Field>
              <Field label="私钥路径（可选）" className="sm:col-span-2"><input value={sshIdentity} onChange={(e) => setSshIdentity(e.target.value)} className={`${SETTINGS_INPUT} font-mono`} placeholder="~/.ssh/id_ed25519" /></Field>
              <Field label="远端项目目录（可选）" className="sm:col-span-2"><input value={sshProject} onChange={(e) => setSshProject(e.target.value)} className={`${SETTINGS_INPUT} font-mono`} placeholder="/home/dev/project" /></Field>
              <Field label="远端 Web 端口（可选）"><input value={sshRemotePort} onChange={(e) => setSshRemotePort(e.target.value)} inputMode="numeric" className={`${SETTINGS_INPUT} font-mono`} placeholder="留空自动探测" /></Field>
              <Field label="访问令牌（编辑留空保留）"><input type="password" value={sshToken} onChange={(e) => setSshToken(e.target.value)} className={SETTINGS_INPUT} placeholder="留空自动探测" /></Field>
            </div>
          )}

          {kind === "https" && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="名称" required><input value={httpsName} onChange={(e) => setHttpsName(e.target.value)} className={SETTINGS_INPUT} placeholder="团队网关" /></Field>
              <Field label="Base URL" required><input value={httpsUrl} onChange={(e) => setHttpsUrl(e.target.value)} className={`${SETTINGS_INPUT} font-mono`} placeholder="https://tomia.example.com" /></Field>
              <Field label="访问令牌（编辑留空保留）" className="sm:col-span-2"><input type="password" value={httpsToken} onChange={(e) => setHttpsToken(e.target.value)} className={SETTINGS_INPUT} placeholder="至少 24 位令牌" /></Field>
              <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] sm:col-span-2 cursor-pointer">
                <input type="checkbox" checked={httpsInsecure} onChange={(e) => setHttpsInsecure(e.target.checked)} className="rounded border-[var(--border-strong)]" />
                允许内网明文 HTTP（不推荐）
              </label>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 border-t border-[var(--border)] pt-3">
            {kind !== "lan" && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void runAction(async () => {
                  const res = await api.test(buildFormPayload());
                  return `连接测试成功，延迟 ${res.latencyMs}ms`;
                })}
                className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text)] hover:bg-[var(--hover)] cursor-pointer disabled:opacity-45"
              >
                测试连接
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction(async () => {
                if (kind === "lan") {
                  const saved = await api.pairLan({
                    pairUri: lanUri.trim() || undefined,
                    name: lanName.trim() || undefined,
                    host: lanHost.trim() || undefined,
                    port: lanPort.trim() ? Number(lanPort.trim()) : 19480,
                    certFingerprint: lanFp.trim() || undefined,
                    code: lanCode.trim() || undefined,
                  });
                  resetCurrentForm();
                  setShowAddForm(false);
                  return `配对成功：${saved.name}`;
                }
                await api.save(buildFormPayload());
                resetCurrentForm();
                setShowAddForm(false);
                return "已保存连接";
              })}
              className="h-8 rounded-lg bg-[var(--accent)] px-3.5 text-xs font-medium text-[var(--on-solid)] hover:opacity-90 cursor-pointer disabled:opacity-45"
            >
              {kind === "lan" ? "配对并保存" : "保存连接"}
            </button>
          </div>
        </div>
      </SettingsSection>
        )}
      </div>

      <Dialog
        open={deleting !== null}
        onClose={() => { if (!busy) setDeleting(null); }}
        label="删除连接"
        size="sm"
        className="rounded-xl border border-[var(--border-strong)] p-5 surface-popover"
      >
        <div className="space-y-4">
          <div className="text-sm font-semibold text-[var(--text)]">删除连接「{deleting?.name}」？</div>
          <p className="text-ui text-[var(--muted)]">删除后将关闭该连接对应的窗口，并清除本机保存的加密访问令牌。</p>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setDeleting(null)} className="h-8 rounded-lg border border-[var(--border)] px-3 text-xs text-[var(--text-secondary)] hover:bg-[var(--hover)] cursor-pointer">
              取消
            </button>
            <button
              type="button"
              disabled={busy || !deleting}
              onClick={() => {
                const target = deleting;
                if (!target) return;
                void runAction(async () => {
                  await api.remove(target.id);
                  setDeleting(null);
                  return `已删除「${target.name}」`;
                });
              }}
              className="h-8 rounded-lg bg-[var(--err)] px-3 text-xs font-medium text-white hover:opacity-90 cursor-pointer disabled:opacity-50"
            >
              确认删除
            </button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
