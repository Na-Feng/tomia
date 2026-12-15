import { useEffect, useMemo, useRef, useState } from "react";
import {
  IconAdd, IconClose, IconHide, IconPlug, IconRefresh, IconSearch, IconShow, IconSpinner, IconTrash, iconForBrand,
} from "../icons";
import { modelBrandSlug, providerBrandSlug } from "../../brands";
import type { CustomModelConfig, DefaultImageModelConfig, ProviderPreset, ProviderProtocol, SafeCustomProvider } from "../../types";
import { store, useWorkbench } from "../store";
import { Collapse, CollapseCaret, Popover, Tooltip } from "./Overlay";
import {
  Field, LeaveConfirmDialog, SETTINGS_INPUT, SegmentedControl, Switch, UnsavedChangesBar, type SettingsGuardHandle,
} from "./SettingsPrimitives";
import { MascotEmpty } from "./TomiaMascot";
import { pushToast } from "../toast";
import { contextWindowTooltip, formatContextWindow } from "./ComposerStatus";

interface ProviderForm {
  id?: string;
  name: string;
  preset?: string;
  enabled: boolean;
  protocol: ProviderProtocol;
  base_url: string;
  anthropic_base_url: string;
  api_key: string;
  headers?: Record<string, string>;
  clear_key?: boolean;
  has_key?: boolean;
  key_mask?: string;
  models: CustomModelConfig[];
}

interface Snapshot {
  form: ProviderForm;
  headersText: string;
}

type PendingSwitch =
  | { kind: "existing"; provider: SafeCustomProvider }
  | { kind: "new"; preset?: ProviderPreset };

const PROTOCOLS: Array<{ id: ProviderProtocol; label: string; hint: string }> = [
  { id: "anthropic-messages", label: "Anthropic", hint: "Anthropic Messages 接口，适配 Claude Code 与 Pi。" },
  { id: "openai-responses", label: "Responses", hint: "OpenAI Responses 接口，适配 Codex 与 Pi。" },
  { id: "openai-chat", label: "OpenAI Chat", hint: "OpenAI Chat Completions 兼容接口，适配 Codex 与 Pi，兼容面最广。" },
];

function protocolLabel(protocol: ProviderProtocol): string {
  return PROTOCOLS.find((item) => item.id === protocol)?.label ?? protocol;
}

function blankForm(preset?: ProviderPreset): ProviderForm {
  return {
    name: preset?.name ?? "自定义供应商",
    ...(preset ? { preset: preset.id } : {}),
    enabled: true,
    protocol: preset?.protocol ?? "openai-chat",
    base_url: preset?.base_url ?? "",
    anthropic_base_url: preset?.anthropic_base_url ?? "",
    api_key: "",
    headers: {},
    models: (preset?.models ?? []).map((item) => ({ ...item, enabled: true })),
  };
}

function formFromProvider(provider: SafeCustomProvider): ProviderForm {
  return {
    id: provider.id,
    name: provider.name,
    ...(provider.preset ? { preset: provider.preset } : {}),
    enabled: provider.enabled,
    protocol: provider.protocol,
    base_url: provider.base_url,
    anthropic_base_url: provider.anthropic_base_url ?? "",
    api_key: "",
    ...(provider.headers ? { headers: provider.headers } : {}),
    has_key: provider.has_key,
    ...(provider.key_mask ? { key_mask: provider.key_mask } : {}),
    models: provider.models.map((item) => ({ ...item })),
  };
}

function cloneForm(form: ProviderForm): ProviderForm {
  return { ...form, headers: { ...(form.headers ?? {}) }, models: form.models.map((item) => ({ ...item })) };
}

function headersToText(headers?: Record<string, string>): string {
  return Object.entries(headers ?? {}).map(([key, value]) => `${key}: ${value}`).join("\n");
}

function parseHeaders(text: string): Record<string, string> {
  return Object.fromEntries(text.split("\n").map((line) => {
    const index = line.indexOf(":");
    return index > 0 ? [line.slice(0, index).trim(), line.slice(index + 1).trim()] : [];
  }).filter((parts) => parts.length === 2 && parts[0]));
}

function canonicalModel(model: CustomModelConfig) {
  return {
    id: model.id,
    label: model.label ?? "",
    enabled: model.enabled,
    reasoning: Boolean(model.reasoning),
    reasoning_levels: [...(model.reasoning_levels ?? [])],
    supports_image: model.supports_image !== false,
    outputs_image: Boolean(model.outputs_image),
    context_window: model.context_window ?? 0,
  };
}

function serializeSnapshot(form: ProviderForm, headersText: string): string {
  return JSON.stringify({
    id: form.id ?? "",
    name: form.name,
    preset: form.preset ?? "",
    enabled: form.enabled,
    protocol: form.protocol,
    base_url: form.base_url,
    anthropic_base_url: form.anthropic_base_url,
    api_key: form.api_key,
    clear_key: Boolean(form.clear_key),
    headersText,
    models: form.models.map(canonicalModel),
  });
}

function payloadFrom(form: ProviderForm, headersText: string): Record<string, unknown> {
  return {
    ...(form.id ? { id: form.id } : {}),
    name: form.name,
    ...(form.preset ? { preset: form.preset } : {}),
    enabled: form.enabled,
    protocol: form.protocol,
    base_url: form.base_url,
    ...(form.anthropic_base_url.trim() ? { anthropic_base_url: form.anthropic_base_url.trim() } : {}),
    models: form.models,
    headers: parseHeaders(headersText),
    ...(form.api_key ? { api_key: form.api_key } : {}),
    ...(form.clear_key ? { clear_key: true } : {}),
  };
}

export function ProvidersSettingsTab({ registerGuard, initialProviderId }: {
  registerGuard?: (handle: SettingsGuardHandle | null) => void;
  initialProviderId?: string;
} = {}) {
  const state = useWorkbench();
  const providers = state.discovery?.custom_providers ?? [];
  const [selectedId, setSelectedId] = useState<string | undefined>(initialProviderId);
  const [explicitNew, setExplicitNew] = useState(false);
  const [form, setForm] = useState<ProviderForm>(() => blankForm());
  const [headersText, setHeadersText] = useState("");
  const [baseline, setBaseline] = useState<Snapshot>(() => ({ form: blankForm(), headersText: "" }));
  const [providerFilter, setProviderFilter] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [presetMenu, setPresetMenu] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const [modelFilter, setModelFilter] = useState("");
  const [newModel, setNewModel] = useState("");
  const [expandedModelId, setExpandedModelId] = useState<string>();
  const [testing, setTesting] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [switchSaving, setSwitchSaving] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitch | null>(null);
  const [notice, setNotice] = useState<string>();
  const [magpieUrl, setMagpieUrl] = useState("");
  const [error, setError] = useState<string>();

  const dirty = serializeSnapshot(form, headersText) !== serializeSnapshot(baseline.form, baseline.headersText);
  const formRef = useRef(form);
  const headersRef = useRef(headersText);
  const baselineRef = useRef(baseline);
  const dirtyRef = useRef(dirty);
  formRef.current = form;
  headersRef.current = headersText;
  baselineRef.current = baseline;
  dirtyRef.current = dirty;

  function snapshotFor(nextForm: ProviderForm, nextHeaders: string): Snapshot {
    return { form: cloneForm(nextForm), headersText: nextHeaders };
  }

  function applyExisting(provider: SafeCustomProvider) {
    const next = formFromProvider(provider);
    const nextHeaders = headersToText(next.headers);
    setSelectedId(provider.id);
    setExplicitNew(false);
    setForm(next);
    setHeadersText(nextHeaders);
    setBaseline(snapshotFor(next, nextHeaders));
    setDeleteConfirm(false);
    setExpandedModelId(undefined);
    setError(undefined);
    setNotice(undefined);
    store.setSettingsProvider(provider.id);
  }

  function applyNew(preset?: ProviderPreset) {
    const next = blankForm(preset);
    const blankBaseline = blankForm();
    setSelectedId(undefined);
    setExplicitNew(true);
    setForm(next);
    setHeadersText("");
    setBaseline(snapshotFor(blankBaseline, ""));
    setDeleteConfirm(false);
    setExpandedModelId(undefined);
    setError(undefined);
    setNotice(undefined);
    setPresetMenu(false);
    store.setSettingsProvider(undefined);
  }

  useEffect(() => {
    if (dirty || explicitNew) return;
    const routed = initialProviderId ? providers.find((item) => item.id === initialProviderId) : undefined;
    const fallback = !form.id && providers.length > 0 ? providers[0] : undefined;
    const target = routed ?? fallback;
    if (target && form.id !== target.id) applyExisting(target);
  }, [initialProviderId, providers, explicitNew, dirty, form.id]);

  useEffect(() => {
    setMagpieUrl(state.discovery?.engine_settings?.magpie_url_override ?? "");
  }, [state.discovery?.engine_settings?.magpie_url_override]);

  useEffect(() => {
    store.setSettingsDirty(dirty);
  }, [dirty]);

  useEffect(() => () => store.setSettingsDirty(false), []);

  async function save(): Promise<boolean> {
    setSaving(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const saved = await store.saveProvider(payloadFrom(formRef.current, headersRef.current));
      const next = formFromProvider(saved);
      const nextHeaders = headersToText(next.headers);
      setSelectedId(saved.id);
      setExplicitNew(false);
      setForm(next);
      setHeadersText(nextHeaders);
      setBaseline(snapshotFor(next, nextHeaders));
      store.setSettingsProvider(saved.id);
      setNotice("已保存供应商配置");
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  }

  function discard() {
    const current = baselineRef.current;
    setForm(cloneForm(current.form));
    setHeadersText(current.headersText);
    setError(undefined);
    setNotice(undefined);
  }

  function discardNew() {
    discard();
    setExplicitNew(false);
  }

  useEffect(() => {
    if (!registerGuard) return;
    registerGuard({ isDirty: () => dirtyRef.current, save, discard });
    return () => registerGuard(null);
  }, [registerGuard]);

  const selected = providers.find((item) => item.id === selectedId);
  const filteredProviders = useMemo(() => {
    const query = providerFilter.trim().toLowerCase();
    if (!query) return providers;
    return providers.filter((provider) => [provider.name, provider.id, provider.preset ?? "", provider.protocol].some((value) => value.toLowerCase().includes(query)));
  }, [providers, providerFilter]);

  const filteredModels = useMemo(() => {
    const query = modelFilter.trim().toLowerCase();
    if (!query) return form.models;
    return form.models.filter((item) => item.id.toLowerCase().includes(query) || (item.label ?? "").toLowerCase().includes(query));
  }, [form.models, modelFilter]);

  function patch(patchValue: Partial<ProviderForm>) {
    setError(undefined);
    setNotice(undefined);
    setForm((current) => ({ ...current, ...patchValue }));
  }

  function requestExisting(provider: SafeCustomProvider) {
    if (provider.id === form.id) return;
    if (dirty) setPendingSwitch({ kind: "existing", provider });
    else applyExisting(provider);
  }

  function requestNew(preset?: ProviderPreset) {
    setPresetMenu(false);
    if (dirty) setPendingSwitch({ kind: "new", ...(preset ? { preset } : {}) });
    else applyNew(preset);
  }

  function executePendingSwitch(target: PendingSwitch) {
    if (target.kind === "existing") applyExisting(target.provider);
    else applyNew(target.preset);
  }

  function discardAndSwitch() {
    if (!pendingSwitch) return;
    discard();
    executePendingSwitch(pendingSwitch);
    setPendingSwitch(null);
  }

  async function saveAndSwitch() {
    if (!pendingSwitch) return;
    setSwitchSaving(true);
    const ok = await save();
    setSwitchSaving(false);
    if (ok) executePendingSwitch(pendingSwitch);
    setPendingSwitch(null);
  }

  async function testConnection() {
    setTesting(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const result = await store.testProvider(payloadFrom(form, headersText));
      if (result.ok) setNotice(`连接成功 · HTTP ${result.status ?? 200} · ${result.latency_ms}ms${result.model_count !== undefined ? ` · ${result.model_count} 个模型` : ""}`);
      else setError(result.error ?? `连接失败 · HTTP ${result.status ?? "—"} · ${result.latency_ms}ms`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  }

  async function fetchModels() {
    setFetching(true);
    setError(undefined);
    try {
      const models = await store.fetchProviderModels(payloadFrom(form, headersText));
      patch({ models });
      setNotice(`已拉取 ${models.length} 个模型`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setFetching(false);
    }
  }

  async function remove() {
    if (!form.id) return;
    if (!deleteConfirm) {
      setDeleteConfirm(true);
      return;
    }
    try {
      await store.deleteProvider(form.id);
      applyNew();
      setExplicitNew(false);
      pushToast("已删除供应商", "ok");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function updateModel(id: string, patchValue: Partial<CustomModelConfig>) {
    patch({ models: form.models.map((item) => item.id === id ? { ...item, ...patchValue } : item) });
  }

  function removeModel(id: string) {
    if (expandedModelId === id) setExpandedModelId(undefined);
    patch({ models: form.models.filter((item) => item.id !== id) });
  }

  function addModel() {
    const id = newModel.trim();
    if (!id || form.models.some((item) => item.id === id)) return;
    patch({ models: [{ id, enabled: true, reasoning: false, supports_image: true, context_window: 200000 }, ...form.models] });
    setNewModel("");
    setExpandedModelId(id);
  }

  function saveMagpieUrl() {
    const current = state.discovery?.engine_settings?.magpie_url_override ?? "";
    if (magpieUrl.trim() === current) return;
    void store.saveEngineSettings({ ...(state.discovery?.engine_settings ?? {}), magpie_url_override: magpieUrl.trim() })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }

  const imageModelOptions = useMemo(() => {
    const list: Array<{ key: string; label: string; config: DefaultImageModelConfig }> = [];
    for (const provider of providers) {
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
    if (state.discovery?.magpie?.status === "online") {
      for (const m of state.discovery.magpie.models) {
        if (!m.outputs_image) continue;
        list.push({
          key: `magpie::magpie::${m.id}`,
          label: `Magpie · ${m.label || m.id}`,
          config: { source: "magpie", provider_id: "magpie", model: m.id },
        });
      }
    }
    return list;
  }, [providers, state.discovery?.magpie]);

  const activeDefaultImage = state.discovery?.engine_settings?.default_image_model;
  const activeDefaultImageKey = activeDefaultImage
    ? `${activeDefaultImage.source}::${activeDefaultImage.provider_id ?? (activeDefaultImage.source === "magpie" ? "magpie" : "")}::${activeDefaultImage.model}`
    : "";

  function saveDefaultImageModel(key: string) {
    const picked = imageModelOptions.find((item) => item.key === key)?.config;
    const next = { ...(state.discovery?.engine_settings ?? {}) };
    if (picked) next.default_image_model = picked;
    else delete next.default_image_model;
    void store.saveEngineSettings(next).catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }

  const magpie = state.discovery?.magpie;
  const enabledCount = form.models.filter((item) => item.enabled).length;
  const allEnabled = form.models.length > 0 && enabledCount === form.models.length;
  const duplicateModel = form.models.some((item) => item.id === newModel.trim());
  const nativeCount = (state.discovery?.engines ?? []).filter((item) => item.native_authenticated).length;
  const advancedCount = (form.anthropic_base_url.trim() ? 1 : 0) + Object.keys(parseHeaders(headersText)).length + (form.clear_key ? 1 : 0);
  const showEmpty = providers.length === 0 && !explicitNew && !form.id;
  const headerSlug = providerBrandSlug(form.preset ?? form.id, form.name);
  const HeaderIcon = headerSlug ? iconForBrand(headerSlug) : undefined;

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden px-4 md:px-6">
      <div className="mx-auto flex h-full min-h-0 w-full max-w-5xl flex-col gap-6 py-6 md:flex-row">
        <aside className="flex w-full shrink-0 flex-col gap-3 md:h-full md:min-h-0 md:w-64">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h1 className="text-base font-semibold text-[var(--text)]">供应商</h1>
              <p className="mt-1 text-xs text-[var(--muted)]">{providers.length ? `共 ${providers.length} 个，已启用 ${providers.filter((item) => item.enabled).length} 个` : "接入自有 API Key 的模型服务"}</p>
            </div>
            <button
              ref={addButtonRef}
              type="button"
              aria-haspopup="menu"
              aria-expanded={presetMenu}
              onClick={() => setPresetMenu((value) => !value)}
              className="flex h-8 shrink-0 items-center gap-1 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer"
            >
              <IconAdd size={14} />
              添加
            </button>
            <Popover open={presetMenu} onClose={() => setPresetMenu(false)} anchorRef={addButtonRef} className="max-h-80 w-60 overflow-y-auto p-1">
              <button type="button" onClick={() => requestNew()} className="flex w-full items-center gap-3 rounded-md px-2 py-2 text-left transition-colors hover:bg-[var(--hover)] cursor-pointer">
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-dashed border-[var(--border-strong)] text-[var(--muted)]"><IconAdd size={14} /></span>
                <span className="min-w-0">
                  <span className="block text-xs font-medium text-[var(--text)]">空白自定义</span>
                  <span className="block text-2xs text-[var(--muted)]">任意 OpenAI / Anthropic 兼容接口</span>
                </span>
              </button>
              {state.presets.length > 0 && <div className="px-2 pb-1 pt-2 text-2xs font-medium text-[var(--muted)]">预设模板</div>}
              {state.presets.map((preset) => {
                const slug = providerBrandSlug(preset.id, preset.name);
                const BrandIcon = slug ? iconForBrand(slug) : undefined;
                return (
                  <button key={preset.id} type="button" onClick={() => requestNew(preset)} className="flex h-8 w-full items-center gap-3 rounded-md px-2 text-left text-xs transition-colors hover:bg-[var(--hover)] cursor-pointer">
                    <span className="flex w-7 shrink-0 justify-center">{BrandIcon ? <BrandIcon size={14} /> : <IconPlug size={14} className="text-[var(--muted)]" />}</span>
                    <span className="min-w-0 flex-1 truncate">{preset.name}</span>
                    <span className="shrink-0 text-2xs text-[var(--muted)]">{protocolLabel(preset.protocol)}</span>
                  </button>
                );
              })}
            </Popover>
          </div>

          {providers.length > 0 && (
            <label className="flex h-8 shrink-0 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 text-[var(--muted)] focus-within:border-[var(--border-strong)]">
              <IconSearch size={14} />
              <input value={providerFilter} onChange={(event) => setProviderFilter(event.target.value)} placeholder="过滤供应商..." className="min-w-0 flex-1 bg-transparent text-ui text-[var(--text)] placeholder:text-[var(--muted)] focus:outline-none" />
            </label>
          )}

          <div className="min-h-24 flex-1 space-y-1 overflow-y-auto">
            {explicitNew && !form.id && (
              <div className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 surface-selected">
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-dashed border-[var(--border-strong)] text-[var(--muted)]">{HeaderIcon ? <HeaderIcon size={14} /> : <IconPlug size={14} />}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium text-[var(--text)]">{form.name.trim() || "新供应商"}</span>
                  <span className="block truncate text-2xs text-[var(--warn)]">未保存</span>
                </span>
              </div>
            )}
            {filteredProviders.map((provider) => {
              const active = form.id === provider.id;
              const slug = providerBrandSlug(provider.preset ?? provider.id, provider.name);
              const BrandIcon = slug ? iconForBrand(slug) : undefined;
              const enabledModels = provider.models.filter((item) => item.enabled).length;
              return (
                <button key={provider.id} type="button" aria-current={active} onClick={() => requestExisting(provider)} className={`flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors cursor-pointer ${active ? "surface-selected" : "hover:bg-[var(--hover)]"}`}>
                  <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--panel-alt)] ${provider.enabled ? "" : "opacity-50"}`}>
                    {BrandIcon ? <BrandIcon size={14} /> : <IconPlug size={14} className="text-[var(--muted)]" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={`block truncate text-xs font-medium ${provider.enabled ? "text-[var(--text)]" : "text-[var(--muted)]"}`}>{provider.name}</span>
                    <span className="block truncate text-2xs text-[var(--muted)]">
                      {provider.enabled ? `${protocolLabel(provider.protocol)} · ${enabledModels}/${provider.models.length} 模型` : "已停用"}
                    </span>
                  </span>
                  {active && dirty ? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warn)]" /> : !provider.has_key && <Tooltip content="尚未配置 API Key"><span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--border-strong)]" /></Tooltip>}
                </button>
              );
            })}
            {providers.length === 0 && !explicitNew && (
              <div className="hidden rounded-lg border border-dashed border-[var(--border)] px-3 py-4 text-center text-xs text-[var(--muted)] md:block">还没有自定义供应商</div>
            )}
            {providers.length > 0 && filteredProviders.length === 0 && <div className="px-2 py-6 text-center text-xs text-[var(--muted)]">没有匹配「{providerFilter.trim()}」的供应商</div>}
          </div>

          <section className="shrink-0 space-y-3 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--text)]">自动发现源</span>
              <Tooltip content="重新探测">
                <button type="button" aria-label="重新探测" disabled={state.discoveryLoading} onClick={() => void store.loadDiscovery(true)} className="rounded-md p-1 text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:cursor-default cursor-pointer">
                  <IconRefresh size={14} className={state.discoveryLoading ? "animate-spin" : ""} />
                </button>
              </Tooltip>
            </div>
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-[var(--muted)]"><span className={`h-1.5 w-1.5 rounded-full ${nativeCount > 0 ? "bg-[var(--ok)]" : "bg-[var(--border-strong)]"}`} />本机原生</span>
                <span className="text-[var(--text-secondary)]">{nativeCount} 个引擎已登录</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="flex shrink-0 items-center gap-2 text-[var(--muted)]"><span className={`h-1.5 w-1.5 rounded-full ${magpie?.status === "online" ? "bg-[var(--ok)]" : magpie?.status === "offline_configured" ? "bg-[var(--warn)]" : "bg-[var(--border-strong)]"}`} />Magpie</span>
                <Tooltip content={magpie?.base_url ?? "未发现本机 Magpie 网关"}>
                  <span className="truncate text-[var(--text-secondary)]">{magpie?.status === "online" ? "在线" : magpie?.status === "offline_configured" ? "已配置但离线" : "未发现"}</span>
                </Tooltip>
              </div>
            </div>
            <input
              value={magpieUrl}
              aria-label="Magpie 地址覆盖"
              placeholder={magpie?.base_url ? `覆盖地址（当前 ${magpie.base_url}）` : "Magpie 地址覆盖，如 http://127.0.0.1:3425"}
              onChange={(event) => setMagpieUrl(event.target.value)}
              onBlur={saveMagpieUrl}
              onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
              className="h-8 w-full rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-2 font-mono text-2xs text-[var(--text)] placeholder:font-sans placeholder:text-[var(--muted)] focus:border-[var(--border-strong)] focus:outline-none"
            />
            <div className="space-y-1 border-t border-[var(--border)] pt-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-[var(--text)]">默认生图模型</span>
                <span className="text-2xs text-[var(--muted)]">对话中自动调用</span>
              </div>
              <select
                aria-label="默认生图模型"
                value={imageModelOptions.some((item) => item.key === activeDefaultImageKey) ? activeDefaultImageKey : ""}
                onChange={(event) => saveDefaultImageModel(event.target.value)}
                className="h-8 w-full rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-2xs text-[var(--text)] focus:border-[var(--border-strong)] focus:outline-none"
              >
                <option value="">{imageModelOptions.length ? "自动选择第一个可用生图模型" : "暂无生图模型（请勾选模型「支持生图」）"}</option>
                {imageModelOptions.map((item) => (
                  <option key={item.key} value={item.key}>{item.label}</option>
                ))}
              </select>
            </div>
          </section>
        </aside>

        <section className="min-w-0 flex-1 overflow-y-auto pr-1">
          {!showEmpty && <div className="sticky top-0 z-10 bg-[var(--bg)] pb-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[var(--border)] bg-[var(--panel)] text-[var(--muted)]">
                  {HeaderIcon ? <HeaderIcon size={20} /> : <IconPlug size={20} />}
                </span>
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <h2 className="truncate text-lg font-semibold text-[var(--text)]">{form.name.trim() || (selected ? "编辑供应商" : "新增供应商")}</h2>
                    {!form.id && <span className="shrink-0 rounded-full bg-[var(--warn-soft)] px-2 py-1 text-2xs font-medium text-[var(--warn)]">未保存</span>}
                    {form.id && !form.enabled && <span className="shrink-0 rounded-full bg-[var(--panel-alt)] px-2 py-1 text-2xs text-[var(--muted)]">已停用</span>}
                  </div>
                  <p className="mt-1 truncate text-xs text-[var(--muted)]">{protocolLabel(form.protocol)} · {enabledCount} 个模型已启用</p>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <label className="flex h-8 items-center gap-2 rounded-lg px-2 text-xs text-[var(--text-secondary)]">
                  启用
                  <Switch checked={form.enabled} label="启用供应商" onChange={(enabled) => patch({ enabled })} />
                </label>
                <Tooltip content={form.base_url.trim() ? "使用当前表单配置（含未保存修改）发起探测" : "请先填写 Base URL"}>
                  <button type="button" disabled={testing || !form.base_url.trim()} onClick={() => void testConnection()} className="flex h-8 items-center gap-2 rounded-lg border border-[var(--border-strong)] bg-[var(--panel)] px-3 text-xs font-medium transition-colors hover:bg-[var(--hover)] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer">
                    {testing ? <IconSpinner size={14} className="animate-spin" /> : <IconPlug size={14} />}
                    {testing ? "测试中…" : "测试连接"}
                  </button>
                </Tooltip>
                {form.id && (
                  <Tooltip content={deleteConfirm ? "再次点击确认删除" : "删除供应商"}>
                    <button type="button" aria-label="删除供应商" onClick={() => void remove()} onBlur={() => setDeleteConfirm(false)} className={`flex h-8 items-center gap-2 rounded-lg border px-3 text-xs font-medium transition-colors cursor-pointer ${deleteConfirm ? "border-[var(--err)] bg-[var(--err-soft)] text-[var(--err)]" : "border-[var(--border)] text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--err)]"}`}>
                      <IconTrash size={14} />
                      {deleteConfirm && "确认删除"}
                    </button>
                  </Tooltip>
                )}
              </div>
            </div>
          </div>}

          {(notice || error) && (
            <div role={error ? "alert" : "status"} className={`mb-4 flex items-start justify-between gap-3 rounded-xl border px-3 py-2 text-xs ${error ? "border-[var(--err)] bg-[var(--err-soft)] text-[var(--err)]" : "border-[var(--border)] bg-[var(--ok-soft)] text-[var(--ok)]"}`}>
              <span className="min-w-0 break-words">{error ?? notice}</span>
              <button type="button" aria-label="关闭提示" onClick={() => { setError(undefined); setNotice(undefined); }} className="shrink-0 opacity-70 transition-opacity hover:opacity-100 cursor-pointer"><IconClose size={12} /></button>
            </div>
          )}

          {showEmpty ? (
            <div className="flex flex-col items-center rounded-xl border border-dashed border-[var(--border)] px-6 py-12">
              <MascotEmpty name="scene-empty-box" size={88} title="接入你的第一个模型供应商" description="填写 Base URL 与 API Key，即可在各引擎中使用自有模型。" />
              <div className="mt-5 flex max-w-md flex-wrap justify-center gap-2">
                {state.presets.slice(0, 6).map((preset) => {
                  const slug = providerBrandSlug(preset.id, preset.name);
                  const BrandIcon = slug ? iconForBrand(slug) : undefined;
                  return (
                    <button key={preset.id} type="button" onClick={() => requestNew(preset)} className="flex h-8 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--hover)] cursor-pointer">
                      {BrandIcon ? <BrandIcon size={14} /> : <IconPlug size={14} className="text-[var(--muted)]" />}
                      {preset.name}
                    </button>
                  );
                })}
                <button type="button" onClick={() => requestNew()} className="flex h-8 items-center gap-2 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer">
                  <IconAdd size={14} />
                  空白自定义
                </button>
              </div>
            </div>
          ) : (<>
          <section className="space-y-4 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4 surface-card">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-ui font-medium text-[var(--text)]">连接配置</h3>
              <span className="text-2xs text-[var(--muted)]">密钥以 0600 权限隔离存储于本机 .tomia/runtime/</span>
            </div>
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_auto]">
              <Field label="名称" required>
                <input value={form.name} onChange={(event) => patch({ name: event.target.value })} placeholder="例如：团队 OpenAI 网关" className={SETTINGS_INPUT} />
              </Field>
              <div className="space-y-2">
                <span className="block text-xs font-medium text-[var(--text-secondary)]">接口协议</span>
                <SegmentedControl value={form.protocol} options={PROTOCOLS} onChange={(protocol) => patch({ protocol })} />
              </div>
            </div>
            <p className="-mt-2 text-2xs text-[var(--muted)]">{PROTOCOLS.find((item) => item.id === form.protocol)?.hint}</p>

            <Field label="Base URL" required>
              <input value={form.base_url} onChange={(event) => patch({ base_url: event.target.value })} placeholder="https://api.example.com/v1" spellCheck={false} className={`${SETTINGS_INPUT} font-mono text-xs`} />
            </Field>

            <Field label="API Key" hint={form.has_key && form.key_mask ? (form.clear_key ? "保存后将清除已存密钥" : `已保存 ${form.key_mask}`) : undefined}>
              <span className="relative block">
                <input
                  type={showKey ? "text" : "password"}
                  value={form.api_key}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => patch({ api_key: event.target.value, clear_key: false })}
                  placeholder={form.has_key ? "留空则保留现有密钥" : "sk-..."}
                  className={`${SETTINGS_INPUT} pr-10 font-mono text-xs`}
                />
                <button type="button" aria-label={showKey ? "隐藏密钥" : "显示密钥"} onClick={() => setShowKey((value) => !value)} className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">
                  {showKey ? <IconHide size={14} /> : <IconShow size={14} />}
                </button>
              </span>
            </Field>

            <div className="border-t border-[var(--border)] pt-3">
              <button type="button" aria-expanded={advancedOpen} onClick={() => setAdvancedOpen((value) => !value)} className="-mx-1 flex h-7 items-center gap-2 rounded-md px-1 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text)] cursor-pointer">
                <CollapseCaret open={advancedOpen} size={12} />
                高级选项
                <span className="font-normal text-[var(--muted)]">双协议地址、自定义请求头{form.has_key ? "、清除密钥" : ""}</span>
                {advancedCount > 0 && !advancedOpen && <span className="rounded-full bg-[var(--panel-alt)] px-2 text-2xs tabular-nums text-[var(--muted)]">{advancedCount}</span>}
              </button>
              <Collapse open={advancedOpen}>
                <div className="space-y-4 pt-3">
                  <Field label="Anthropic Base URL" hint="可选，同时提供 Messages 协议时填写">
                    <input value={form.anthropic_base_url} onChange={(event) => patch({ anthropic_base_url: event.target.value })} placeholder="https://api.example.com/anthropic" spellCheck={false} className={`${SETTINGS_INPUT} font-mono text-xs`} />
                  </Field>
                  <Field label="自定义请求头" hint="每行 Key: Value，不要填写凭据">
                    <textarea value={headersText} onChange={(event) => { setError(undefined); setNotice(undefined); setHeadersText(event.target.value); }} rows={3} placeholder="X-Team: research" spellCheck={false} className={`${SETTINGS_INPUT} h-auto py-2 font-mono text-xs leading-5`} />
                  </Field>
                  {form.has_key && (
                    <div className="flex items-center justify-between gap-3 rounded-lg bg-[var(--panel-alt)] px-3 py-2">
                      <div>
                        <div className="text-xs font-medium text-[var(--text)]">保存时清除已存密钥</div>
                        <div className="mt-1 text-2xs text-[var(--muted)]">适用于改为无鉴权的本地服务</div>
                      </div>
                      <Switch checked={Boolean(form.clear_key)} label="保存时清除已存密钥" onChange={(clear_key) => patch({ clear_key, ...(clear_key ? { api_key: "" } : {}) })} />
                    </div>
                  )}
                </div>
              </Collapse>
            </div>
          </section>

          <section className="mt-4 space-y-3 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4 surface-card">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-ui font-medium text-[var(--text)]">模型目录</h3>
                <span className="rounded-full bg-[var(--panel-alt)] px-2 py-1 text-2xs tabular-nums text-[var(--muted)]">已启用 {enabledCount} / {form.models.length}</span>
              </div>
              <div className="flex items-center gap-2">
                {form.models.length > 0 && (
                  <>
                    <button type="button" onClick={() => patch({ models: form.models.map((item) => ({ ...item, enabled: !allEnabled })) })} className="h-7 rounded-md px-2 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">{allEnabled ? "全不选" : "全选"}</button>
                    {form.models.length > 10 && <button type="button" onClick={() => patch({ models: form.models.map((item, index) => ({ ...item, enabled: index < 10 })) })} className="h-7 rounded-md px-2 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">仅前 10 个</button>}
                  </>
                )}
                <Tooltip content={form.base_url.trim() ? "从供应商 /models 接口拉取并替换当前列表" : "请先填写 Base URL"}>
                  <button type="button" disabled={fetching || !form.base_url.trim()} onClick={() => void fetchModels()} className="flex h-7 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--panel)] px-2 text-xs font-medium transition-colors hover:bg-[var(--hover)] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer">
                    <IconRefresh size={12} className={fetching ? "animate-spin" : ""} />
                    {fetching ? "拉取中…" : "拉取模型"}
                  </button>
                </Tooltip>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              <label className={`flex h-8 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 text-[var(--muted)] focus-within:border-[var(--border-strong)] ${form.models.length === 0 ? "opacity-50" : ""}`}>
                <IconSearch size={14} />
                <input value={modelFilter} disabled={form.models.length === 0} onChange={(event) => setModelFilter(event.target.value)} placeholder="搜索已添加的模型..." className="min-w-0 flex-1 bg-transparent text-xs text-[var(--text)] placeholder:text-[var(--muted)] focus:outline-none disabled:cursor-not-allowed" />
              </label>
              <div className="flex gap-2">
                <input
                  value={newModel}
                  onChange={(event) => setNewModel(event.target.value)}
                  onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addModel(); } }}
                  placeholder="手动添加模型 ID，回车确认"
                  spellCheck={false}
                  aria-invalid={duplicateModel}
                  className={`h-8 min-w-0 flex-1 rounded-lg border bg-[var(--panel-alt)] px-3 font-mono text-xs text-[var(--text)] placeholder:font-sans placeholder:text-[var(--muted)] focus:outline-none ${duplicateModel ? "border-[var(--err)]" : "border-[var(--border)] focus:border-[var(--border-strong)]"}`}
                />
                <Tooltip content={duplicateModel ? "该模型已存在" : "添加模型"}>
                  <button type="button" aria-label="添加模型" disabled={!newModel.trim() || duplicateModel} onClick={addModel} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border)] transition-colors hover:bg-[var(--hover)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer">
                    <IconAdd size={14} />
                  </button>
                </Tooltip>
              </div>
            </div>

            <div className="space-y-2">
              {filteredModels.map((model) => (
                <ModelRow
                  key={model.id}
                  model={model}
                  providerKey={form.preset ?? form.id}
                  providerName={form.name}
                  expanded={expandedModelId === model.id}
                  onToggle={() => setExpandedModelId((current) => current === model.id ? undefined : model.id)}
                  onChange={(patchValue) => updateModel(model.id, patchValue)}
                  onRemove={() => removeModel(model.id)}
                />
              ))}
              {form.models.length === 0 && (
                <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-[var(--border)] px-4 py-8 text-center">
                  <div className="text-xs font-medium text-[var(--text-secondary)]">暂无模型</div>
                  <div className="max-w-sm text-2xs leading-4 text-[var(--muted)]">填写 Base URL 与 API Key 后点击「拉取模型」自动获取，或在上方手动添加模型 ID。</div>
                </div>
              )}
              {form.models.length > 0 && filteredModels.length === 0 && <div className="py-4 text-center text-xs text-[var(--muted)]">没有匹配「{modelFilter.trim()}」的模型</div>}
            </div>
          </section>
          </>)}

          <UnsavedChangesBar dirty={dirty || (explicitNew && !form.id)} saving={saving} label={form.id ? "当前供应商有未保存修改" : "新供应商尚未保存"} error={dirty ? error : undefined} saveDisabled={!form.name.trim() || !form.base_url.trim()} onDiscard={form.id ? discard : discardNew} onSave={save} />
        </section>
      </div>

      <LeaveConfirmDialog
        open={pendingSwitch !== null}
        saving={switchSaving}
        onCancel={() => setPendingSwitch(null)}
        onDiscard={discardAndSwitch}
        onSaveAndLeave={saveAndSwitch}
      />
    </div>
  );
}

function ModelRow({ model, providerKey, providerName, expanded, onToggle, onChange, onRemove }: {
  model: CustomModelConfig;
  providerKey?: string;
  providerName: string;
  expanded: boolean;
  onToggle: () => void;
  onChange: (patch: Partial<CustomModelConfig>) => void;
  onRemove: () => void;
}) {
  const slug = modelBrandSlug(model.id, providerKey, providerName, model.label);
  const BrandIcon = slug ? iconForBrand(slug) : undefined;
  const aliased = Boolean(model.label && model.label !== model.id);
  const context = formatContextWindow(model.context_window);
  const tag = "rounded-full bg-[var(--panel)] px-2 py-1 text-2xs tabular-nums text-[var(--muted)] ring-1 ring-[var(--border)]";
  return (
    <div className={`group rounded-lg border transition-colors ${expanded ? "border-[var(--border-strong)] bg-[var(--panel)]" : "border-[var(--border)] bg-[var(--panel-alt)]"}`}>
      <div className="flex min-h-10 items-center gap-3 px-3">
        <input type="checkbox" checked={model.enabled} onChange={(event) => onChange({ enabled: event.target.checked })} aria-label={`启用 ${model.id}`} className="cursor-pointer" />
        <button type="button" aria-expanded={expanded} onClick={onToggle} className={`flex min-w-0 flex-1 items-center gap-2 self-stretch text-left cursor-pointer ${model.enabled ? "" : "opacity-55"}`}>
          {BrandIcon ? <BrandIcon size={14} className="shrink-0 text-[var(--muted)]" /> : <IconPlug size={14} className="shrink-0 text-[var(--muted)]" />}
          <span className="flex min-w-0 flex-1 items-baseline gap-2">
            <span className={`truncate text-xs text-[var(--text)] ${aliased ? "" : "font-mono"}`}>{model.label ?? model.id}</span>
            {aliased && <span className="truncate font-mono text-2xs text-[var(--muted)]">{model.id}</span>}
          </span>
          <span className="flex shrink-0 items-center gap-1">
            {context && model.context_window !== undefined && <Tooltip content={contextWindowTooltip(model.context_window)}><span className={tag}>{context}</span></Tooltip>}
            {model.outputs_image && <Tooltip content="支持图像生成与编辑，对话中可由 Agent 自动调用"><span className={tag}>生图</span></Tooltip>}
            {model.reasoning && <Tooltip content="支持深度思考与分步推理"><span className={tag}>推理</span></Tooltip>}
            {model.supports_image !== false && <Tooltip content="支持图片输入"><span className={tag}>视觉</span></Tooltip>}
          </span>
          <span className="text-[var(--muted)]"><CollapseCaret open={expanded} size={12} /></span>
        </button>
        <Tooltip content="移除模型">
          <button type="button" aria-label={`移除 ${model.id}`} onClick={onRemove} className="rounded-md p-1 text-[var(--muted)] opacity-0 transition hover:bg-[var(--hover)] hover:text-[var(--err)] focus-visible:opacity-100 group-hover:opacity-100 cursor-pointer">
            <IconTrash size={12} />
          </button>
        </Tooltip>
      </div>
      <Collapse open={expanded}>
        <div className="grid grid-cols-1 gap-3 border-t border-[var(--border)] px-3 py-3 md:grid-cols-2">
          <Field label="显示别名">
            <input value={model.label ?? ""} onChange={(event) => onChange({ label: event.target.value.trim() || undefined })} placeholder={model.id} className={`${SETTINGS_INPUT} h-8 text-xs`} />
          </Field>
          <Field label="上下文窗口" hint="tokens">
            <input inputMode="numeric" value={model.context_window ?? ""} onChange={(event) => onChange({ context_window: Number(event.target.value.replace(/\D/g, "")) || undefined })} placeholder="200000" className={`${SETTINGS_INPUT} h-8 font-mono text-xs tabular-nums`} />
          </Field>
          <Field label="推理档位" hint="逗号分隔" className="md:col-span-2">
            <input value={(model.reasoning_levels ?? []).join(",")} onChange={(event) => onChange({ reasoning_levels: event.target.value.split(",").map((item) => item.trim()).filter(Boolean) })} placeholder="low,medium,high" spellCheck={false} className={`${SETTINGS_INPUT} h-8 font-mono text-xs`} />
          </Field>
          <div className="flex items-center justify-between gap-3 rounded-lg bg-[var(--panel-alt)] px-3 py-2 text-xs text-[var(--text-secondary)]">
            支持推理
            <Switch checked={Boolean(model.reasoning)} label="支持推理" onChange={(reasoning) => onChange({ reasoning })} />
          </div>
          <div className="flex items-center justify-between gap-3 rounded-lg bg-[var(--panel-alt)] px-3 py-2 text-xs text-[var(--text-secondary)]">
            支持图片输入
            <Switch checked={model.supports_image !== false} label="支持图片输入" onChange={(supports_image) => onChange({ supports_image })} />
          </div>
          <div className="flex items-center justify-between gap-3 rounded-lg bg-[var(--panel-alt)] px-3 py-2 text-xs text-[var(--text-secondary)] md:col-span-2">
            <div>
              <div>支持图像生成</div>
              <div className="mt-0.5 text-2xs text-[var(--muted)]">开启后，对话中输入生图/改图提示词时可自动路由到此模型</div>
            </div>
            <Switch checked={Boolean(model.outputs_image)} label="支持图像生成" onChange={(outputs_image) => onChange({ outputs_image })} />
          </div>
        </div>
      </Collapse>
    </div>
  );
}
