import { useEffect, useMemo, useState } from "react";
import { IconImage, IconPlug, IconRefresh, IconSearch, IconTools, IconTrash, IconWarning, IconWorkflow, iconForBrand } from "../icons";
import { modelBrandSlug, providerBrandSlug } from "../../brands";
import type { DefaultImageModelConfig, DiscoveredSkillOrigin, ExternalMcpOrigin } from "../../types";
import { store, useWorkbench } from "../store";
import { pushToast } from "../toast";
import { contextWindowTooltip, formatContextWindow } from "./ComposerStatus";
import { Tooltip } from "./Overlay";
import { SETTINGS_INPUT, SettingsPageHeader, SettingsRow, SettingsSection } from "./SettingsPrimitives";

const ORIGIN_LABEL: Record<ExternalMcpOrigin | DiscoveredSkillOrigin, string> = {
  magpie: "Magpie",
  claude: "Claude",
  codex: "Codex",
  pi: "Pi",
  agents: "全局",
  project: "项目",
};

export function ProvidersSettingsTab() {
  const state = useWorkbench();
  const magpie = state.discovery?.magpie;
  const mcpServers = state.discovery?.mcp_servers ?? [];
  const discoveredSkills = state.discovery?.skills ?? [];
  const legacyProviders = state.discovery?.custom_providers ?? [];
  const [magpieUrl, setMagpieUrl] = useState(() => state.discovery?.engine_settings?.magpie_url_override ?? "");
  const [savingUrl, setSavingUrl] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [modelFilter, setModelFilter] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setMagpieUrl(state.discovery?.engine_settings?.magpie_url_override ?? "");
  }, [state.discovery?.engine_settings?.magpie_url_override]);

  const savedUrl = state.discovery?.engine_settings?.magpie_url_override ?? "";
  const urlDirty = magpieUrl.trim() !== savedUrl;

  async function saveMagpieUrl() {
    const trimmed = magpieUrl.trim();
    if (trimmed === savedUrl || savingUrl) return;
    setSavingUrl(true);
    setError(null);
    try {
      await store.saveEngineSettings({ ...(state.discovery?.engine_settings ?? {}), magpie_url_override: trimmed });
      pushToast(trimmed ? "已更新 Magpie 网关地址" : "已恢复自动探测 Magpie 地址", "ok");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      pushToast(msg, "err");
    } finally {
      setSavingUrl(false);
    }
  }

  const imageModelOptions = useMemo(() => {
    const list: Array<{ key: string; label: string; config: DefaultImageModelConfig }> = [];
    if (magpie?.status === "online") {
      for (const m of magpie.models) {
        if (!m.outputs_image) continue;
        list.push({
          key: `magpie::magpie::${m.id}`,
          label: `Magpie · ${m.label || m.id}`,
          config: { source: "magpie", provider_id: "magpie", model: m.id },
        });
      }
    }
    for (const provider of legacyProviders) {
      if (!provider.enabled || provider.protocol === "anthropic-messages") continue;
      for (const m of provider.models) {
        if (!m.enabled || !m.outputs_image) continue;
        list.push({
          key: `custom::${provider.id}::${m.id}`,
          label: `${provider.name} · ${m.label ?? m.id}`,
          config: { source: "custom", provider_id: provider.id, model: m.id },
        });
      }
    }
    return list;
  }, [magpie, legacyProviders]);

  const activeDefaultImage = state.discovery?.engine_settings?.default_image_model;
  const activeDefaultImageKey = activeDefaultImage
    ? `${activeDefaultImage.source}::${activeDefaultImage.provider_id ?? (activeDefaultImage.source === "magpie" ? "magpie" : "")}::${activeDefaultImage.model}`
    : "";

  async function saveDefaultImageModel(key: string) {
    const picked = imageModelOptions.find((item) => item.key === key)?.config;
    const next = { ...(state.discovery?.engine_settings ?? {}) };
    if (picked) next.default_image_model = picked;
    else delete next.default_image_model;
    setError(null);
    try {
      await store.saveEngineSettings(next);
      pushToast(picked ? "已更新默认生图模型" : "已切换为自动选择生图模型", "ok");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      pushToast(msg, "err");
    }
  }

  async function removeLegacyProvider(id: string, name: string) {
    setRemovingId(id);
    setError(null);
    try {
      await store.deleteProvider(id);
      pushToast(`已移除历史配置「${name}」`, "ok");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      pushToast(msg, "err");
    } finally {
      setRemovingId(null);
    }
  }

  const magpieModels = magpie?.status === "online" ? magpie.models : [];
  const filteredModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    if (!q) return magpieModels;
    return magpieModels.filter((m) => `${m.id} ${m.label} ${m.provider_label ?? ""} ${m.provider_id ?? ""}`.toLowerCase().includes(q));
  }, [magpieModels, modelFilter]);

  const groupedModels = useMemo(() => {
    const map = new Map<string, { label: string; isGroup: boolean; providerId: string; models: typeof filteredModels }>();
    for (const m of filteredModels) {
      const isGroup = Boolean(m.is_routing_group || m.id.startsWith("group/"));
      const key = isGroup ? "__group__" : (m.provider_id || m.provider_label || "magpie");
      const entry = map.get(key) ?? {
        label: isGroup ? "智能路由分组" : (m.provider_label || m.provider_id || "Magpie"),
        isGroup,
        providerId: m.provider_id || "magpie",
        models: [],
      };
      entry.models.push(m);
      map.set(key, entry);
    }
    return [...map.entries()].sort((a, b) => (a[1].isGroup === b[1].isGroup ? a[1].label.localeCompare(b[1].label) : a[1].isGroup ? -1 : 1));
  }, [filteredModels]);

  const nativeCount = (state.discovery?.engines ?? []).filter((item) => item.native_authenticated).length;
  const statusTone = magpie?.status === "online" ? "bg-[var(--ok)]" : magpie?.status === "offline_configured" ? "bg-[var(--warn)]" : "bg-[var(--border-strong)]";
  const statusLabel = magpie?.status === "online"
    ? `在线 · ${magpie.models.length} 个模型`
    : magpie?.status === "offline_configured"
      ? `已配置但离线（${magpie.configured_providers.length} 个渠道）`
      : "未发现本机网关";

  return (
    <div className="space-y-6">
      <SettingsPageHeader
        title="Magpie 与模型"
        description="接入本地 Magpie 统一管理模型、MCP 服务与技能，各引擎本机原生账号照常可用。"
        action={(
          <button
            type="button"
            disabled={state.discoveryLoading}
            onClick={() => void store.loadDiscovery(true)}
            className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-45 cursor-pointer"
          >
            <IconRefresh size={14} className={state.discoveryLoading ? "animate-spin" : undefined} />
            <span>刷新</span>
          </button>
        )}
      />

      {error && (
        <div className="rounded-xl border border-[var(--err)]/30 bg-[var(--err-soft)] px-4 py-3 text-xs text-[var(--err)]">
          {error}
        </div>
      )}

      <SettingsSection title="Magpie 网关">
        <SettingsRow
          label="连接状态"
          description={magpie?.base_url
            ? `当前网关：${magpie.base_url} · 本机原生已登录 ${nativeCount} 个引擎`
            : `启动本地 Magpie 后自动发现全部模型 · 本机原生已登录 ${nativeCount} 个引擎`}
        >
          <span className="inline-flex items-center gap-2 rounded-full bg-[var(--panel-alt)] px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)]">
            <span className={`h-1.5 w-1.5 rounded-full ${statusTone}`} />
            <span>{statusLabel}</span>
          </span>
        </SettingsRow>
        <SettingsRow
          label="网关地址覆盖"
          description="留空自动读取本机 Magpie 配置，非默认端口时可手动指定"
        >
          <div className="flex w-72 max-w-full items-center gap-2">
            <input
              value={magpieUrl}
              aria-label="Magpie 地址覆盖"
              placeholder={magpie?.base_url || "http://127.0.0.1:3425"}
              onChange={(event) => setMagpieUrl(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter") void saveMagpieUrl(); }}
              className={`${SETTINGS_INPUT} h-8 font-mono text-xs`}
            />
            {urlDirty && (
              <button
                type="button"
                disabled={savingUrl}
                onClick={() => void saveMagpieUrl()}
                className="h-8 shrink-0 rounded-lg bg-[var(--brand)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 disabled:opacity-45 cursor-pointer"
              >
                保存
              </button>
            )}
          </div>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title="默认生图模型">
        <SettingsRow
          label="生图与修图模型"
          description={imageModelOptions.length > 0 ? "对话调用生图工具时默认使用该模型" : "未检测到支持出图的模型，请在 Magpie 中启用生图模型后刷新"}
        >
          <select
            aria-label="默认生图模型"
            value={activeDefaultImageKey}
            onChange={(event) => void saveDefaultImageModel(event.target.value)}
            className="h-8 w-56 max-w-full rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2.5 text-xs text-[var(--text)] focus:border-[var(--border-strong)] focus:outline-none"
          >
            <option value="">自动选择</option>
            {imageModelOptions.map((item) => (
              <option key={item.key} value={item.key}>{item.label}</option>
            ))}
          </select>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection
        title={`MCP 服务 (${mcpServers.length})`}
        description="自动读取 Magpie 资源库与本机 MCP 配置并透传至各引擎，无需在 Magpie 中手动勾选同步。"
      >
        {mcpServers.length === 0 ? (
          <div className="px-5 py-4 text-xs text-[var(--muted)]">
            未发现外部 MCP 服务；在 Magpie 中添加后点击右上角刷新即可生效。
          </div>
        ) : (
          <div className="divide-y divide-[var(--border)]/60">
            {mcpServers.map((server) => {
              const isMagpie = server.origin === "magpie";
              const skippedText = server.skipped_engines?.map((item) => item.reason).join("；");
              return (
                <div key={server.name} className="flex items-start justify-between gap-3 px-5 py-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <IconPlug size={14} className="shrink-0 text-[var(--muted)]" />
                      <span className="font-medium text-[var(--text)]">{server.title || server.name}</span>
                      {server.title && server.title !== server.name && (
                        <span className="font-mono text-2xs text-[var(--muted)]">{server.name}</span>
                      )}
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-2xs font-medium ${isMagpie ? "bg-[var(--brand-soft)] text-[var(--brand)]" : "bg-[var(--panel-alt)] text-[var(--muted)]"}`}
                      >
                        {ORIGIN_LABEL[server.origin]}
                      </span>
                      <span className="rounded bg-[var(--panel-alt)] px-1.5 py-0.5 font-mono text-2xs uppercase text-[var(--muted)]">
                        {server.transport}
                      </span>
                      {server.tool_count !== undefined && (
                        <span className="font-mono text-2xs text-[var(--muted)]">{server.tool_count} 工具</span>
                      )}
                    </div>
                    {(server.description || server.target) && (
                      <div className="truncate text-xs text-[var(--muted)]" title={server.description || server.target}>
                        {server.description || server.target}
                      </div>
                    )}
                  </div>
                  {skippedText && (
                    <Tooltip content={skippedText}>
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--warn-soft)] px-2 py-0.5 text-2xs font-medium text-[var(--warn)]">
                        <IconWarning size={12} />
                        <span>部分跳过</span>
                      </span>
                    </Tooltip>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </SettingsSection>

      <SettingsSection
        title={`技能 Skills (${discoveredSkills.length})`}
        description="自动同步 Magpie 资源库与本机全局技能；在对话输入框输入 / 可主动调用。"
      >
        {discoveredSkills.length === 0 ? (
          <div className="px-5 py-4 text-xs text-[var(--muted)]">
            未发现全局或 Magpie 技能。
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2 px-5 py-4 sm:grid-cols-2">
            {discoveredSkills.map((skill) => {
              const isMagpie = skill.origin === "magpie";
              return (
                <div
                  key={skill.name}
                  title={skill.description ? `${skill.name} — ${skill.description}\n${skill.path}` : `${skill.name}\n${skill.path}`}
                  className="space-y-1 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)]/55 px-3 py-2 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5 font-medium text-[var(--text)]">
                      <IconTools size={12} className="shrink-0 text-[var(--muted)]" />
                      <span className="truncate font-mono">/{skill.name}</span>
                    </span>
                    {skill.origin && (
                      <span
                        className={`shrink-0 rounded-full px-1.5 py-0.5 text-2xs font-medium ${isMagpie ? "bg-[var(--brand-soft)] text-[var(--brand)]" : "bg-[var(--panel)] text-[var(--muted)]"}`}
                      >
                        {ORIGIN_LABEL[skill.origin]}
                      </span>
                    )}
                  </div>
                  {skill.description && (
                    <div className="truncate text-2xs text-[var(--muted)]">{skill.description}</div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </SettingsSection>

      {magpieModels.length > 0 && (
        <SettingsSection title={`已发现模型 (${magpieModels.length})`}>
          <div className="space-y-3 px-5 py-4">
            {magpieModels.length > 8 && (
              <label className="flex h-8 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 text-[var(--muted)] focus-within:border-[var(--border-strong)]">
                <IconSearch size={14} />
                <input
                  value={modelFilter}
                  onChange={(event) => setModelFilter(event.target.value)}
                  placeholder="过滤已发现的 Magpie 模型…"
                  className="min-w-0 flex-1 bg-transparent text-xs text-[var(--text)] placeholder:text-[var(--muted)] focus:outline-none"
                />
              </label>
            )}
            <div className="max-h-96 space-y-4 overflow-y-auto pr-1">
              {groupedModels.map(([key, group]) => {
                const slug = group.isGroup ? undefined : providerBrandSlug(group.providerId, group.label);
                const GroupIcon = slug ? iconForBrand(slug) : undefined;
                return (
                  <div key={key} className="space-y-1.5">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--muted)]">
                      {group.isGroup ? <IconWorkflow size={12} /> : GroupIcon ? <GroupIcon size={12} /> : <IconPlug size={12} />}
                      <span>{group.label}</span>
                      <span className="font-mono text-2xs opacity-70">{group.models.length}</span>
                    </div>
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      {group.models.map((model) => {
                        const mSlug = modelBrandSlug(model.id, model.provider_id, model.provider_label, model.label);
                        const MIcon = mSlug ? iconForBrand(mSlug) : undefined;
                        const ctx = formatContextWindow(model.context_window);
                        return (
                          <div
                            key={`${model.provider_id ?? "m"}:${model.id}`}
                            title={model.id}
                            className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)]/55 px-3 py-2 text-xs"
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              {MIcon ? <MIcon size={14} className="shrink-0 text-[var(--muted)]" /> : <IconPlug size={14} className="shrink-0 text-[var(--muted)]" />}
                              <span className="min-w-0 truncate text-[var(--text)]">{model.label || model.id}</span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1.5 text-2xs text-[var(--muted)]">
                              {model.outputs_image && <Tooltip content="支持图像生成"><span className="flex"><IconImage size={12} /></span></Tooltip>}
                              {ctx && model.context_window && (
                                <Tooltip content={contextWindowTooltip(model.context_window)}>
                                  <span className="font-mono tabular-nums">{ctx}</span>
                                </Tooltip>
                              )}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
              {filteredModels.length === 0 && (
                <div className="py-4 text-center text-xs text-[var(--muted)]">没有匹配的模型</div>
              )}
            </div>
          </div>
        </SettingsSection>
      )}

      {legacyProviders.length > 0 && (
        <SettingsSection
          title="历史自定义供应商（只读兼容）"
          description="已保留运行期兼容，新渠道建议统一在 Magpie 中配置。"
        >
          {legacyProviders.map((provider) => (
            <SettingsRow
              key={provider.id}
              label={provider.name}
              description={`${provider.models.filter((m) => m.enabled).length} 个已启用模型 · ${provider.base_url}`}
            >
              <button
                type="button"
                disabled={removingId === provider.id}
                onClick={() => void removeLegacyProvider(provider.id, provider.name)}
                className="flex h-7 items-center gap-1 rounded-md px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--err-soft)] hover:text-[var(--err)] disabled:opacity-45 cursor-pointer"
              >
                <IconTrash size={12} />
                <span>移除</span>
              </button>
            </SettingsRow>
          ))}
        </SettingsSection>
      )}
    </div>
  );
}
