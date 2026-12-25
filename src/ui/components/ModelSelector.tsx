import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { IconCheck, IconClose, IconCopy, IconImageOff, IconDesktop, IconPlug, IconRefresh, IconSettings, IconWarning, IconWorkflow, IconSearch, IconStar, iconForBrand } from "../icons";
import { engineBrandSlug, modelBrandSlug, providerBrandSlug, type BrandSlug } from "../../brands";
import { Tooltip } from "./Overlay";
import { contextWindowTooltip, formatContextWindow } from "./ComposerStatus";
import { DEFAULT_ENGINE_EFFORT_LEVELS } from "../effortUtils";
import { EffortSlider } from "./EffortSlider";
import type { DiscoverySnapshot, EngineName, ProviderSource } from "../../types";
import { store, useWorkbenchSelector } from "../store";

export interface ModelSelection {
  engine: EngineName;
  provider_source: ProviderSource;
  provider_id?: string;
  magpie_base_url?: string;
  model?: string;
  effort?: string;
}

const ENGINE_ITEMS: Array<{ id: EngineName; label: string }> = [
  { id: "codex", label: "Codex" },
  { id: "claude-code", label: "Claude" },
  { id: "antigravity", label: "Antigravity" },
  { id: "pi", label: "Pi" },
  { id: "acp", label: "ACP" },
];

const ENGINE_LABELS: Record<EngineName, string> = {
  codex: "Codex",
  "claude-code": "Claude Code",
  antigravity: "Google Antigravity",
  pi: "Pi",
  acp: "ACP 自定义协议",
};

const ENGINE_SHORT_LABELS: Record<EngineName, string> = {
  codex: "Codex",
  "claude-code": "Claude",
  antigravity: "Antigravity",
  pi: "Pi",
  acp: "ACP",
};

export interface ModelDisplayInfo {
  brandSlug?: BrandSlug;
  modelLabel: string;
  engineLabel: string;
  providerLabel: string;
  sourceLabel: string;
  tooltip: string;
}

export function resolveModelDisplay(selection: ModelSelection, discovery: DiscoverySnapshot | null): ModelDisplayInfo {
  const engineInfo = discovery?.engines.find((e) => e.engine === selection.engine);
  const magpieMeta = selection.provider_source === "magpie" && selection.model
    ? discovery?.magpie?.models.find((m) => m.id === selection.model && (!selection.provider_id || m.provider_id === selection.provider_id))
    : undefined;
  const customProvider = selection.provider_source === "custom" && selection.provider_id
    ? discovery?.custom_providers?.find((p) => p.id === selection.provider_id)
    : undefined;
  const customMeta = selection.provider_source === "custom" && selection.model
    ? customProvider?.models.find((m) => m.id === selection.model)
    : undefined;
  const nativeMeta = selection.provider_source === "native" && selection.model
    ? engineInfo?.native_models?.find((m) => m.id === selection.model)
    : undefined;

  const brandSlug = selection.provider_source === "magpie"
    ? (modelBrandSlug(selection.model, selection.provider_id, magpieMeta?.provider_label, magpieMeta?.label) ?? "magpie")
    : selection.provider_source === "custom"
      ? (modelBrandSlug(selection.model, customProvider?.preset ?? customProvider?.id, customProvider?.name, customMeta?.label) ?? engineBrandSlug(selection.engine))
      : engineBrandSlug(selection.engine);

  const modelLabel = selection.provider_source === "magpie"
    ? (magpieMeta?.label ?? selection.model ?? "Magpie 路由")
    : selection.provider_source === "custom"
      ? (customMeta?.label ?? selection.model ?? customProvider?.name ?? "自定义模型")
      : (nativeMeta?.label ?? selection.model ?? engineInfo?.native_default_model ?? "原生默认");

  const providerLabel = selection.provider_source === "magpie"
    ? (magpieMeta?.provider_label ?? selection.provider_id ?? "Magpie")
    : selection.provider_source === "custom"
      ? (customProvider?.name ?? selection.provider_id ?? "自定义供应商")
      : "原生";

  const engineLabel = ENGINE_SHORT_LABELS[selection.engine] ?? selection.engine;
  const sourceLabel = selection.provider_source === "native" ? engineLabel : `${engineLabel} · ${providerLabel}`;
  const tooltip = `引擎 ${selection.engine} · 供应商 ${providerLabel} · 模型 ${modelLabel}`;
  return { ...(brandSlug ? { brandSlug } : {}), modelLabel, engineLabel, providerLabel, sourceLabel, tooltip };
}

const ROUTABLE_ENGINES = new Set<EngineName>(["codex", "claude-code", "pi"]);
const NATIVE_MODEL_ENGINES = new Set<EngineName>(["codex", "claude-code", "pi"]);
const DEFAULT_EFFORT_LEVELS = DEFAULT_ENGINE_EFFORT_LEVELS;

interface RowModel {
  key: string;
  source: ProviderSource;
  providerId: string;
  providerLabel: string;
  model: string;
  label: string;
  reasoning: boolean;
  reasoningLevels: string[];
  supportsImage: boolean;
  outputsImage?: boolean;
  contextWindow?: number;
  magpieBaseUrl?: string;
  isGroup?: boolean;
  isDefault?: boolean;
}

function sameSelection(a: ModelSelection, b: ModelSelection): boolean {
  return a.engine === b.engine
    && a.provider_source === b.provider_source
    && a.provider_id === b.provider_id
    && a.magpie_base_url === b.magpie_base_url
    && a.model === b.model
    && a.effort === b.effort;
}

export function ModelSelector({
  value,
  discovery,
  onChange,
  onSelectComplete,
}: {
  value: ModelSelection;
  discovery: DiscoverySnapshot | null;
  onChange: (next: ModelSelection) => void;
  onSelectComplete?: (next: ModelSelection) => void;
}) {
  const pinnedModels = useWorkbenchSelector((s) => s.prefs.pinnedModels);
  const [filter, setFilter] = useState("");
  const discoveryLoading = useWorkbenchSelector((s) => s.discoveryLoading);
  const [browseEngine, setBrowseEngine] = useState(value.engine);
  const [customModel, setCustomModel] = useState(() => value.provider_source === "native" ? (value.model ?? "") : "");
  const [customOpen, setCustomOpen] = useState(false);
  const [highlight, setHighlight] = useState(-1);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const customInputRef = useRef<HTMLInputElement>(null);
  const didInitialScroll = useRef(false);
  const effortRef = useRef(value.effort);

  useEffect(() => {
    setBrowseEngine(value.engine);
    setCustomModel(value.provider_source === "native" ? (value.model ?? "") : "");
    setCustomOpen(false);
    setHighlight(-1);
  }, [value.engine, value.provider_source, value.model]);

  useEffect(() => {
    setCustomOpen(false);
    setHighlight(-1);
  }, [browseEngine]);

  useEffect(() => {
    effortRef.current = value.effort;
  }, [value.effort]);

  useEffect(() => {
    if (customOpen) customInputRef.current?.focus();
  }, [customOpen]);

  const query = filter.trim().toLowerCase();
  const engineInfo = discovery?.engines.find((e) => e.engine === browseEngine);
  const magpie = discovery?.magpie;
  const customProviders = discovery?.custom_providers ?? [];
  const canRouteProviders = ROUTABLE_ENGINES.has(browseEngine);
  const engineItems = ENGINE_ITEMS;

  const rows = useMemo(() => {
    const out: RowModel[] = [];
    if (browseEngine === "antigravity") {
      for (const m of engineInfo?.native_models ?? []) {
        out.push({
          key: `native:antigravity:${m.id}`,
          source: "native", providerId: "antigravity",
          providerLabel: engineInfo?.subscription_tier ? `本机原生 · ${engineInfo.subscription_tier}` : "本机原生（Antigravity）",
          model: m.id, label: m.label, reasoning: m.reasoning, reasoningLevels: m.reasoning_levels,
          supportsImage: m.supports_image, ...(m.context_window ? { contextWindow: m.context_window } : {}),
          ...(engineInfo?.native_default_model === m.id ? { isDefault: true } : {}),
        });
      }
      return out;
    }
    if (!canRouteProviders) return out;
    if (magpie?.status === "online") {
      for (const m of magpie.models) {
        out.push({
          key: `magpie:${m.provider_id}:${m.id}`,
          source: "magpie", providerId: m.provider_id, providerLabel: m.is_routing_group ? "智能路由（Magpie）" : (m.provider_label ?? m.provider_id),
          model: m.id, label: m.label, reasoning: m.reasoning, reasoningLevels: m.reasoning_levels,
          supportsImage: m.supports_image, ...(m.outputs_image ? { outputsImage: true } : {}), ...(m.context_window ? { contextWindow: m.context_window } : {}),
          ...(magpie.base_url ? { magpieBaseUrl: magpie.base_url } : {}), ...(m.is_routing_group ? { isGroup: true } : {}),
        });
      }
    }
    for (const provider of customProviders) {
      if (!provider.enabled || !provider.compatible_engines.includes(browseEngine)) continue;
      for (const model of provider.models) {
        if (!model.enabled) continue;
        out.push({
          key: `custom:${provider.id}:${model.id}`,
          source: "custom", providerId: provider.id, providerLabel: provider.name,
          model: model.id, label: model.label ?? model.id,
          reasoning: Boolean(model.reasoning), reasoningLevels: model.reasoning_levels ?? [],
          supportsImage: model.supports_image !== false, ...(model.outputs_image ? { outputsImage: true } : {}), ...(model.context_window ? { contextWindow: model.context_window } : {}),
        });
      }
    }
    return out;
  }, [magpie, customProviders, browseEngine, engineInfo, canRouteProviders]);

  const grouped = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const matches = (row: RowModel) => !q || row.model.toLowerCase().includes(q) || row.label.toLowerCase().includes(q) || row.providerLabel.toLowerCase().includes(q);
    const visible = rows.filter(matches);
    const pinOrder = new Map(pinnedModels.map((id, index) => [id, index]));
    const pinned = visible.filter((row) => pinOrder.has(row.key)).sort((a, b) => (pinOrder.get(a.key) ?? 0) - (pinOrder.get(b.key) ?? 0));
    const rest = visible.filter((row) => !pinOrder.has(row.key));
    const map = new Map<string, { label: string; isGroup: boolean; providerId: string; items: RowModel[] }>();
    for (const row of rest) {
      const key = `${row.source}:${row.providerId}`;
      const entry = map.get(key) ?? { label: row.providerLabel, isGroup: Boolean(row.isGroup), providerId: row.providerId, items: [] };
      entry.items.push(row);
      map.set(key, entry);
    }
    const groups = [...map.entries()].sort((a, b) => {
      if (a[1].isGroup !== b[1].isGroup) return a[1].isGroup ? -1 : 1;
      return a[1].label.localeCompare(b[1].label);
    });
    return { pinned, groups };
  }, [rows, filter, pinnedModels]);

  const nativeDefaultLabel = browseEngine === "antigravity"
    ? "自动选择（由引擎决定）"
    : browseEngine === "acp"
      ? "默认（由引擎选择）"
      : engineInfo?.native_default_model ? "跟随本机默认" : "跟随 CLI 默认配置";
  const nativeDefaultHaystack = [nativeDefaultLabel, engineInfo?.native_default_model ?? "", "本机原生", "默认", "自动选择"].join(" ").toLowerCase();
  const showNativeDefault = (!query || nativeDefaultHaystack.includes(query) || Boolean(engineInfo?.native_default_model?.toLowerCase().includes(query)));
  const canSpecifyNative = NATIVE_MODEL_ENGINES.has(browseEngine);
  const nativeDefaultActive = value.engine === browseEngine && value.provider_source === "native" && !value.model;
  const customNativeActive = value.engine === browseEngine && value.provider_source === "native" && Boolean(value.model) && customModel.trim() === value.model;
  const customNativeHaystack = ["指定其他原生模型", "自定义原生模型", "本机原生", customModel.trim()].join(" ").toLowerCase();
  const showCustomNative = canSpecifyNative && (!query || customNativeHaystack.includes(query) || customModel.trim().toLowerCase().includes(query));
  const antigravityLocked = browseEngine === "antigravity" && Boolean(engineInfo?.installed) && !engineInfo?.native_authenticated;
  const engineMissing = Boolean(engineInfo && !engineInfo.installed);
  const engineOutdated = Boolean(engineInfo?.installed && engineInfo.version_compatible === false);
  const engineBlocked = engineMissing || engineOutdated;
  const compatibleCustomCount = rows.filter((row) => row.source === "custom").length;
  const noUsableEngine = !engineBlocked && canRouteProviders && !engineInfo?.native_authenticated && compatibleCustomCount === 0 && magpie?.status !== "online";
  const browseDiffers = browseEngine !== value.engine;
  const browseLabel = ENGINE_LABELS[browseEngine] ?? browseEngine;
  const installCommand = engineOutdated
    ? (engineInfo?.install_hint?.upgrade_command ?? engineInfo?.install_hint?.command)
    : engineInfo?.install_hint?.command;

  const selectedRow = value.engine === browseEngine ? rows.find((row) => row.source === "native" ? value.provider_source === "native" && value.model === row.model : row.source === value.provider_source && value.provider_id === row.providerId && row.model === value.model) : undefined;
  const defaultNativeRow = rows.find((row) => row.isDefault);
  const selectedNativeDefaultRow = value.engine === browseEngine && value.provider_source === "native" && !value.model ? defaultNativeRow : undefined;
  const levelsForRow = (row: RowModel): string[] => {
    if (row.reasoningLevels.length) return row.reasoningLevels;
    if (!row.reasoning) return [];
    return DEFAULT_EFFORT_LEVELS[browseEngine] ?? [];
  };
  const nativeDefaultLevels = defaultNativeRow ? levelsForRow(defaultNativeRow) : (DEFAULT_EFFORT_LEVELS[browseEngine] ?? []);
  const effortRow = selectedRow ?? selectedNativeDefaultRow;
  let effortOptions: string[] = [];
  if (value.engine === browseEngine) {
    if (effortRow) effortOptions = effortRow.reasoning ? levelsForRow(effortRow) : [];
    else if (value.provider_source === "native") effortOptions = nativeDefaultLevels;
  } else {
    effortOptions = browseEngine === "antigravity"
      ? (defaultNativeRow ? (defaultNativeRow.reasoning ? levelsForRow(defaultNativeRow) : []) : (DEFAULT_EFFORT_LEVELS.antigravity ?? []))
      : (DEFAULT_EFFORT_LEVELS[browseEngine] ?? []);
  }
  const displayedEffort = browseEngine === value.engine ? value.effort : undefined;

  const keyboardItems = useMemo(() => {
    const items: Array<{ key: string; kind: "native" | "row"; row?: RowModel }> = [];
    if (showNativeDefault) items.push({ key: "native-default", kind: "native" });
    for (const row of grouped.pinned) items.push({ key: row.key, kind: "row", row });
    for (const [, group] of grouped.groups) for (const row of group.items) items.push({ key: row.key, kind: "row", row });
    return items;
  }, [showNativeDefault, grouped]);
  const activeIndex = highlight < 0 ? -1 : Math.min(highlight, keyboardItems.length - 1);
  const activeKey = keyboardItems[activeIndex]?.key;
  const initialScrollKey = selectedRow?.key ?? (customNativeActive ? "native-custom" : nativeDefaultActive ? "native-default" : undefined);

  function scrollToKey(key: string) {
    const el = Array.from(listRef.current?.querySelectorAll<HTMLElement>("[data-key]") ?? []).find((node) => node.dataset.key === key);
    el?.scrollIntoView({ block: "nearest" });
  }

  useLayoutEffect(() => {
    if (didInitialScroll.current || !initialScrollKey) return;
    didInitialScroll.current = true;
    scrollToKey(initialScrollKey);
  }, [initialScrollKey]);

  useEffect(() => {
    if (activeKey) scrollToKey(activeKey);
  }, [activeKey]);

  function moveHighlight(delta: number) {
    if (keyboardItems.length === 0) return;
    setHighlight((prev) => {
      if (prev < 0) return delta > 0 ? 0 : keyboardItems.length - 1;
      const next = prev + delta;
      if (next < 0) return keyboardItems.length - 1;
      if (next >= keyboardItems.length) return 0;
      return next;
    });
  }

  function activateKeyboardItem() {
    if (engineBlocked) return;
    const item = keyboardItems[activeIndex >= 0 ? activeIndex : 0];
    if (!item) return;
    if (item.kind === "native") {
      if (antigravityLocked) return;
      pickModel(nativeSelection(undefined), true);
      return;
    }
    if (item.row) pickModel(selectionFor(item.row), true);
  }

  function copyInstallCommand(text: string) {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1500);
    }).catch(() => undefined);
  }

  function pickModel(next: ModelSelection, complete = false) {
    if (!sameSelection(next, value)) onChange(next);
    if (complete) onSelectComplete?.(next);
  }

  function nativeSelection(model?: string): ModelSelection {
    const keepEffort = browseEngine === value.engine && nativeDefaultLevels.includes(effortRef.current ?? "") ? effortRef.current : undefined;
    return {
      ...value,
      engine: browseEngine,
      provider_source: "native",
      provider_id: undefined,
      magpie_base_url: undefined,
      model,
      effort: keepEffort,
    };
  }

  function selectionFor(row: RowModel): ModelSelection {
    const currentEffort = effortRef.current;
    const levels = row.reasoning ? levelsForRow(row) : [];
    return {
      ...value,
      engine: browseEngine,
      provider_source: row.source,
      provider_id: row.source === "native" ? undefined : row.providerId,
      magpie_base_url: row.magpieBaseUrl,
      model: row.model,
      effort: row.reasoning ? (levels.length ? (levels.includes(currentEffort ?? "") ? currentEffort : undefined) : currentEffort) : undefined,
    };
  }

  function pickEffort(effort?: string) {
    effortRef.current = effort;
    const next = browseEngine === value.engine
      ? { ...value, engine: browseEngine, effort }
      : { ...nativeSelection(undefined), effort };
    pickModel(next);
  }

  function commitCustomModel(complete = false) {
    pickModel(nativeSelection(customModel.trim() || undefined), complete);
  }

  function engineTooltip(item: { id: EngineName; label: string }, info: DiscoverySnapshot["engines"][number] | undefined, missing: boolean, outdated: boolean, ready: boolean): string {
    const name = ENGINE_LABELS[item.id] ?? item.label;
    if (missing) return `${name} 未安装 · 点击查看安装指引`;
    if (outdated) return `${name} 版本过旧（需 >= ${info?.min_version}）· 点击查看升级指引`;
    if (item.id === "acp") {
      if (info?.installed && info.native_authenticated) return "ACP 自定义协议引擎 · 已就绪";
      if (info?.installed) return "ACP 自定义协议引擎 · 未配置启动命令";
    }
    if (item.id === "antigravity") return `Google Antigravity 引擎（仅官方原生通道）· ${info?.native_authenticated ? "已就绪" : "未登录"}`;
    if (ready) return `${name} 引擎 · 已就绪`;
    if (info?.installed) return `${name} 引擎 · 未登录或未配置供应商`;
    return `${name} 引擎 · 未探测`;
  }

  function renderRow(row: RowModel) {
    const active = rowMatches(row);
    const highlighted = activeKey === row.key;
    const itemSlug = modelBrandSlug(row.model, row.providerId, row.providerLabel, row.label);
    const ModelIcon = itemSlug ? iconForBrand(itemSlug) : undefined;
    const pinned = pinnedModels.includes(row.key);
    const context = formatContextWindow(row.contextWindow);
    return (
      <div key={row.key} data-key={row.key} className={`flex h-8 w-full items-center rounded-md px-2 transition-colors [content-visibility:auto] [contain-intrinsic-size:auto_32px] ${active ? "surface-selected" : highlighted ? "bg-[var(--hover)] text-[var(--text)]" : "hover:bg-[var(--hover)]"}`}>
        <button
          type="button"
          onClick={() => pickModel(selectionFor(row), true)}
          className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left cursor-pointer"
        >
          <span className="flex min-w-0 items-center gap-2">
            {row.isGroup ? <IconWorkflow size={14} className="shrink-0 text-[var(--muted)]" /> : ModelIcon ? <ModelIcon size={14} className="shrink-0 text-[var(--muted)]" /> : row.source === "custom" ? <IconPlug size={14} className="shrink-0 text-[var(--muted)]" /> : null}
            <span className={`truncate ${active ? "font-medium" : ""}`}>{row.label}</span>
            {row.label !== row.model && <span className="truncate font-mono text-2xs font-normal text-[var(--muted)]">{row.model}</span>}
            {pinned && <span className="truncate text-xs text-[var(--muted)]">· {row.providerLabel}</span>}
            {row.isDefault && <span className="shrink-0 text-xs text-[var(--muted)]">默认推荐</span>}
          </span>
          <span className="flex shrink-0 items-center gap-2 text-[var(--muted)]">
            {context && row.contextWindow !== undefined && <Tooltip content={contextWindowTooltip(row.contextWindow)}><span className="rounded-full border border-[var(--border)] px-2 py-1 text-2xs tabular-nums">{context}</span></Tooltip>}
            {row.outputsImage && <Tooltip content="支持图像生成与编辑"><span className="rounded-full border border-[var(--border)] px-2 py-1 text-xs">生图</span></Tooltip>}
            {row.reasoning && <Tooltip content="支持深度思考与分步推理"><span className="rounded-full border border-[var(--border)] px-2 py-1 text-xs">推理</span></Tooltip>}
            {!row.supportsImage && <Tooltip content="仅文本，不支持图片"><span className="flex"><IconImageOff size={12} /></span></Tooltip>}
            {active && <IconCheck size={14} className="text-[var(--brand)]" />}
          </span>
        </button>
        <Tooltip content={pinned ? "取消收藏" : "收藏为常用"}>
          <button
            type="button"
            aria-label={pinned ? `取消收藏 ${row.label}` : `收藏 ${row.label}`}
            onClick={() => store.togglePinModel(row.key)}
            className={`ml-1 rounded-md p-1 transition-colors cursor-pointer ${pinned ? "text-[var(--brand)]" : "text-[var(--muted)] hover:bg-[var(--panel-alt)] hover:text-[var(--text)]"}`}
          >
            <IconStar size={14} weight={pinned ? "fill" : "regular"} />
          </button>
        </Tooltip>
      </div>
    );
  }

  function rowMatches(row: RowModel) {
    return row.source === "native"
      ? value.engine === browseEngine && value.provider_source === "native" && value.model === row.model
      : value.engine === browseEngine && value.provider_source === row.source && value.provider_id === row.providerId && value.model === row.model;
  }

  const nativeSlug = engineBrandSlug(browseEngine);
  const NativeEngineIcon = nativeSlug ? iconForBrand(nativeSlug) : undefined;

  return (
    <div className="flex min-h-0 flex-col gap-3 text-ui select-none">
      <div className="flex shrink-0 rounded-lg bg-[var(--panel-alt)] p-1 border border-[var(--border)]">
        {engineItems.map((item) => {
          const info = discovery?.engines.find((e) => e.engine === item.id);
          const missing = Boolean(info && !info.installed);
          const outdated = Boolean(info?.installed && info.version_compatible === false);
          const customReady = customProviders.some((provider) => provider.enabled && provider.compatible_engines.includes(item.id) && provider.models.some((m) => m.enabled));
          const magpieReady = magpie?.status === "online" && ROUTABLE_ENGINES.has(item.id);
          const ready = Boolean(info?.installed && !outdated && (info.native_authenticated || (item.id !== "antigravity" && item.id !== "acp" && (customReady || magpieReady))));
          const active = browseEngine === item.id;
          const slug = engineBrandSlug(item.id);
          const EngineIcon = slug ? iconForBrand(slug) : undefined;
          return (
            <Tooltip key={item.id} content={engineTooltip(item, info, missing, outdated, ready)}>
              <button
                type="button"
                onClick={() => {
                  setCopiedCmd(false);
                  setBrowseEngine(item.id);
                }}
                className={`flex h-7 min-w-0 flex-auto items-center justify-center gap-2 rounded-md px-2 text-xs font-medium transition-colors cursor-pointer ${active ? "bg-[var(--panel)] text-[var(--text)] surface-card" : missing || outdated ? "text-[var(--muted)]/70 hover:text-[var(--text)]" : "text-[var(--muted)] hover:text-[var(--text)]"}`}
              >
                {EngineIcon && <EngineIcon size={12} className={`shrink-0 ${ready ? "text-[var(--text-secondary)]" : "text-[var(--muted)]"}`} />}
                <span className={`h-1.5 w-1.5 rounded-full ${ready ? "bg-[var(--ok)]" : missing || outdated ? "bg-[var(--warn)]" : "bg-[var(--muted)]/40"}`} />
                <span className="truncate">{item.label}</span>
              </button>
            </Tooltip>
          );
        })}
      </div>

      {engineBlocked ? (
        <div className="space-y-3 rounded-lg border border-[var(--warn)]/35 bg-[var(--panel-alt)] p-4 text-xs">
          <div className="flex items-start gap-2.5">
            <IconWarning size={16} className="mt-0.5 shrink-0 text-[var(--warn)]" />
            <div className="min-w-0 space-y-1">
              <div className="text-ui font-medium text-[var(--text)]">
                {engineOutdated ? `${browseLabel} 版本过旧` : `未检测到本机 ${browseLabel} CLI`}
              </div>
              <p className="leading-relaxed text-[var(--muted)]">
                {engineOutdated
                  ? `当前检测到 ${engineInfo?.version ?? "未知版本"}，Tomia 需要 ${engineInfo?.min_version} 及以上版本以保证协议兼容。`
                  : `Tomia 复用你电脑上安装的 ${browseLabel} CLI，无需内置臃肿安装包。请先在终端安装，完成后点击「重新检测」。`}
              </p>
            </div>
          </div>

          {installCommand && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--code-bg)] px-3 py-2">
              <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-[var(--text)] select-text">{installCommand}</code>
              <button
                type="button"
                onClick={() => copyInstallCommand(installCommand)}
                className="flex h-6 shrink-0 items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--panel)] px-2 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
              >
                {copiedCmd ? <IconCheck size={12} className="text-[var(--ok)]" /> : <IconCopy size={12} />}
                <span>{copiedCmd ? "已复制" : "复制"}</span>
              </button>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={discoveryLoading}
              onClick={() => void store.loadDiscovery(true)}
              className="flex h-7 items-center gap-1.5 rounded-md bg-[var(--accent)] px-2.5 font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              <IconRefresh size={12} className={discoveryLoading ? "animate-spin" : ""} />
              <span>{discoveryLoading ? "检测中…" : "重新检测"}</span>
            </button>
            <button
              type="button"
              onClick={() => { onSelectComplete?.(value); store.openSettings("engines"); }}
              className="flex h-7 items-center gap-1.5 rounded-md bg-[var(--panel)] px-2.5 font-medium text-[var(--text-secondary)] ring-1 ring-[var(--border-strong)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              <IconSettings size={12} />
              <span>手动指定路径</span>
            </button>
            {engineInfo?.install_hint?.docs_url && (
              <a
                href={engineInfo.install_hint.docs_url}
                target="_blank"
                rel="noreferrer"
                className="ml-auto text-xs text-[var(--muted)] underline underline-offset-2 transition-colors hover:text-[var(--text)]"
              >
                官方安装文档
              </a>
            )}
          </div>

          {browseEngine !== "pi" && (
            <div className="border-t border-[var(--border)] pt-2.5 text-xs text-[var(--muted)]">
              暂不安装？可先切换到内置的
              <button type="button" onClick={() => setBrowseEngine("pi")} className="mx-1 font-medium text-[var(--text)] underline underline-offset-2 hover:text-[var(--accent)] cursor-pointer">
                Pi
              </button>
              引擎直接对话。
            </div>
          )}
        </div>
      ) : (
      <>
      <div className="relative shrink-0">
        <IconSearch size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--muted)]" />
        <input
          data-autofocus
          value={filter}
          onChange={(e) => { setFilter(e.target.value); setHighlight(-1); }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); moveHighlight(1); }
            else if (e.key === "ArrowUp") { e.preventDefault(); moveHighlight(-1); }
            else if (e.key === "Enter") { e.preventDefault(); activateKeyboardItem(); }
          }}
          placeholder="搜索模型名称或供应商…"
          className={`h-8 w-full rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] pl-8 text-ui placeholder:text-[var(--muted)] focus:border-[var(--border-strong)] focus:outline-none ${filter ? "pr-8" : "pr-3"}`}
        />
        {filter && (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => { setFilter(""); setHighlight(-1); }}
            className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconClose size={12} />
          </button>
        )}
      </div>

      {browseDiffers && <div className="shrink-0 px-1 text-xs text-[var(--muted)]">点选下方模型以切换至 {browseLabel}</div>}

      {canRouteProviders && magpie?.status === "offline_configured" && (
        <div className="shrink-0 rounded-lg border border-[var(--warn)]/30 bg-[var(--warn-soft)] px-3 py-2 text-xs text-[var(--warn)]">
          检测到 Magpie 配置（{magpie.configured_providers.length} 个供应商），启动 magpie 后自动解锁全部模型。
        </div>
      )}
      {noUsableEngine && (
        <div className="flex shrink-0 items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 py-2 text-xs text-[var(--muted)]">
          <span>当前引擎未检测到原生登录或 Magpie 网关</span>
          <button type="button" onClick={() => { onSelectComplete?.(value); store.openSettings("providers"); }} className="flex h-7 items-center gap-1 rounded-md bg-[var(--accent)] px-2 font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer">
            <IconPlug size={12} />
            配置 Magpie
          </button>
        </div>
      )}

      {browseEngine === "acp" && engineInfo?.installed && !engineInfo.native_authenticated && (
        <div className="flex shrink-0 items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 py-2 text-xs text-[var(--muted)]">
          <span>未配置 ACP 启动命令</span>
          <button type="button" onClick={() => { onSelectComplete?.(value); store.openSettings("engines"); }} className="flex h-7 items-center gap-1 rounded-md bg-[var(--accent)] px-2 font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer">
            <IconPlug size={12} />
            去设置配置引擎
          </button>
        </div>
      )}

      {browseEngine === "antigravity" && engineInfo?.installed && !engineInfo.native_authenticated && (
        <div className="flex shrink-0 items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 py-2 text-xs text-[var(--muted)]">
          <span>{engineInfo.auth_hint ?? "未检测到 Antigravity 登录态，请在终端执行 agy 完成 Google 登录"}</span>
          <button type="button" onClick={() => void store.loadDiscovery(true)} className="flex h-7 items-center gap-1 rounded-md bg-[var(--panel)] px-2 font-medium ring-1 ring-[var(--border-strong)] transition-colors hover:bg-[var(--hover)] cursor-pointer">
            <IconRefresh size={12} />
            重新检测
          </button>
        </div>
      )}

      <div ref={listRef} className="min-h-0 max-h-72 overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--bg)] p-1 space-y-2">
        {(showNativeDefault || showCustomNative) && (
          <div>
            <div className="px-2 py-1 text-xs font-medium text-[var(--muted)]">本机原生</div>
            {showNativeDefault && (
              <button
                type="button"
                data-key="native-default"
                disabled={antigravityLocked}
                onClick={() => pickModel(nativeSelection(undefined), true)}
                className={`flex h-8 w-full items-center justify-between gap-2 rounded-md px-3 text-left transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 ${nativeDefaultActive && !antigravityLocked ? "surface-selected font-medium" : activeKey === "native-default" ? "bg-[var(--hover)] text-[var(--text)]" : "hover:bg-[var(--hover)]"}`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  {NativeEngineIcon ? <NativeEngineIcon size={14} className="shrink-0 text-[var(--muted)]" /> : <IconDesktop size={14} className="shrink-0 text-[var(--muted)]" />}
                  {browseEngine !== "antigravity" && browseEngine !== "acp" && !engineInfo?.native_default_model ? (
                    <Tooltip content="读取自本机配置中的默认模型"><span className="truncate">跟随 CLI 默认配置</span></Tooltip>
                  ) : (
                    <span className="truncate">{nativeDefaultLabel}</span>
                  )}
                  {browseEngine !== "antigravity" && engineInfo?.native_default_model && <span className="truncate font-mono text-2xs text-[var(--muted)]">{engineInfo.native_default_model}</span>}
                </span>
                {nativeDefaultActive && !antigravityLocked && <IconCheck size={14} className="shrink-0 text-[var(--brand)]" />}
              </button>
            )}
            {showCustomNative && (customOpen ? (
              <div data-key="native-custom" className="flex items-center gap-2 rounded-md px-2 py-1">
                <input
                  ref={customInputRef}
                  value={customModel}
                  onChange={(e) => setCustomModel(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commitCustomModel(true); } }}
                  placeholder="模型 ID，留空跟随本机默认"
                  className="h-7 min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-2 font-mono text-xs placeholder:text-[var(--muted)] focus:border-[var(--border-strong)] focus:outline-none"
                />
                <button type="button" onClick={() => commitCustomModel(true)} className="h-7 shrink-0 rounded-md bg-[var(--accent)] px-2 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer">确定</button>
              </div>
            ) : (
              <button
                type="button"
                data-key="native-custom"
                onClick={() => setCustomOpen(true)}
                className={`flex h-8 w-full items-center justify-between gap-2 rounded-md px-3 text-left transition-colors cursor-pointer ${customNativeActive ? "surface-selected font-medium" : activeKey === "native-custom" ? "bg-[var(--hover)] text-[var(--text)]" : "hover:bg-[var(--hover)]"}`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-[var(--muted)]">＋</span>
                  <span className={`truncate ${customNativeActive ? "font-mono text-xs" : ""}`}>{customNativeActive ? customModel.trim() : "指定其他原生模型 ID…"}</span>
                  {customNativeActive && <span className="shrink-0 text-xs text-[var(--muted)]">自定义</span>}
                </span>
                {customNativeActive && <IconCheck size={14} className="shrink-0 text-[var(--brand)]" />}
              </button>
            ))}
          </div>
        )}

        {grouped.pinned.length > 0 && (
          <div>
            <div className="px-2 py-1 text-xs font-medium text-[var(--muted)]">常用收藏</div>
            <div className="space-y-1">{grouped.pinned.map(renderRow)}</div>
          </div>
        )}

        {grouped.groups.map(([key, group]) => (
          <div key={key}>
            <div className="flex items-center gap-1 px-2 py-1 text-xs font-medium text-[var(--muted)]">
              {group.isGroup ? <IconWorkflow size={12} /> : (() => {
                const slug = providerBrandSlug(group.providerId, group.label);
                const BrandIcon = slug ? iconForBrand(slug) : undefined;
                return BrandIcon ? <BrandIcon size={12} /> : null;
              })()}
              {group.isGroup ? <Tooltip content="由本地网关按策略自动分发请求"><span>智能路由（Magpie）</span></Tooltip> : <span>{group.label}</span>}
            </div>
            <div className="space-y-1">{group.items.map(renderRow)}</div>
          </div>
        ))}

        {grouped.groups.length === 0 && grouped.pinned.length === 0 && !showNativeDefault && !showCustomNative && filter.trim() && <div className="py-4 text-center text-xs text-[var(--muted)]">无匹配模型</div>}
      </div>

      {effortOptions.length > 0 && (
        <div className="shrink-0 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 py-2">
          <EffortSlider value={displayedEffort} options={effortOptions} onChange={pickEffort} />
        </div>
      )}
      </>
      )}
    </div>
  );
}
