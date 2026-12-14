import { useEffect, useRef, useState } from "react";
import { MAX_COLLAB_ROLE_INSTRUCTIONS } from "../../types";
import type { CollabRoleProfile, DiscoverySnapshot, FusionConfig, FusionSidekickTier } from "../../types";
import { IconChevronDown, IconEdit, iconForBrand } from "../icons";
import { store, useWorkbench } from "../store";
import { ModelSelector, resolveModelDisplay } from "./ModelSelector";
import { effortTone } from "../effortUtils";
import { formatEffortLabel } from "./ComposerStatus";
import { Collapse } from "./Overlay";
import { NumberStepper, SegmentedControl, SettingsPageHeader, SettingsRow, SettingsSection, UnsavedChangesBar, type SettingsGuardHandle } from "./SettingsPrimitives";

type FusionSlot = "lead" | "sidekick";
type ActivePanel = { slot: FusionSlot; panel: "model" | "instructions" } | null;

const SLOTS: Array<{ id: FusionSlot; label: string; shortLabel: string; desc: string; badge: string; placeholder: string }> = [
  { id: "lead", label: "主控 Lead", shortLabel: "主控 Lead", desc: "面向用户主导会话，负责方案规划、架构判断与 Diff 审查", badge: "规划 + 审查", placeholder: "例：复杂改动先明确接口和边界再派给副手，合并所有审查意见一次性返工" },
  { id: "sidekick", label: "副手 Sidekick", shortLabel: "副手 Sidekick", desc: "保持独立持久上下文，负责代码实现、重构、摸底与测试验证", badge: "读写 + 验证", placeholder: "例：改动后自动运行相关单测和类型检查，并在回执中给出精确命令结果" },
];

function cloneConfig(config: FusionConfig): FusionConfig {
  return structuredClone(config) as FusionConfig;
}

function effortBadge(profile: CollabRoleProfile) {
  const tone = effortTone(profile.effort);
  return (
    <span
      style={{ color: tone.color, backgroundColor: tone.soft, boxShadow: `inset 0 0 0 1px ${tone.border}` }}
      className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs font-mono font-medium"
    >
      <span style={{ backgroundColor: tone.accent }} className="h-1.5 w-1.5 rounded-full" />
      <span>{formatEffortLabel(profile.effort)}</span>
    </span>
  );
}

export function FusionSettingsTab({ registerGuard }: { registerGuard?: (handle: SettingsGuardHandle | null) => void }) {
  const state = useWorkbench();
  const [draft, setDraft] = useState<FusionConfig | null>(state.fusionConfig ? cloneConfig(state.fusionConfig) : null);
  const [activePanel, setActivePanel] = useState<ActivePanel>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const draftRef = useRef(draft);
  const configRef = useRef(state.fusionConfig);
  const dirtyRef = useRef(false);
  draftRef.current = draft;
  configRef.current = state.fusionConfig;

  const dirty = Boolean(draft && state.fusionConfig && JSON.stringify(draft) !== JSON.stringify(state.fusionConfig));
  dirtyRef.current = dirty;

  useEffect(() => {
    if (state.fusionConfig && !draft) setDraft(cloneConfig(state.fusionConfig));
  }, [state.fusionConfig, draft]);

  useEffect(() => {
    store.setSettingsDirty(dirty);
  }, [dirty]);

  async function save(): Promise<boolean> {
    const current = draftRef.current;
    if (!current) return false;
    setSaving(true);
    setError(undefined);
    setMessage(undefined);
    try {
      const saved = await store.saveFusionConfig(current);
      setDraft(cloneConfig(saved));
      setMessage("已保存");
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  }

  function discard() {
    setDraft(configRef.current ? cloneConfig(configRef.current) : null);
    setError(undefined);
    setMessage(undefined);
  }

  useEffect(() => {
    if (!registerGuard) return;
    registerGuard({ isDirty: () => dirtyRef.current, save, discard });
    return () => registerGuard(null);
  }, [registerGuard]);

  if (!draft) return <div className="text-ui text-[var(--muted)]">正在加载双擎配对配置…</div>;

  function patchSlot(slot: FusionSlot, profile: CollabRoleProfile) {
    setError(undefined);
    setMessage(undefined);
    setDraft((current) => current ? { ...current, [slot]: profile } : current);
  }

  function patchTier(sidekick_tier: FusionSidekickTier) {
    setError(undefined);
    setMessage(undefined);
    setDraft((current) => current ? { ...current, sidekick_tier } : current);
  }

  function patchTimeout(value: number) {
    const next = Math.max(1, Math.min(60, Number.isFinite(value) ? value : 15));
    setError(undefined);
    setMessage(undefined);
    setDraft((current) => current ? { ...current, max_delegation_minutes: next } : current);
  }

  function togglePanel(slot: FusionSlot, panel: "model" | "instructions") {
    setActivePanel((current) => current?.slot === slot && current.panel === panel ? null : { slot, panel });
  }

  const leadDisplay = resolveModelDisplay(draft.lead, state.discovery);
  const sidekickDisplay = resolveModelDisplay(draft.sidekick, state.discovery);

  return (
    <div>
      <SettingsPageHeader title="双擎配对" description="用两个模型完成日常开发：主控 Lead 规划审查，副手 Sidekick 持久上下文执行。" />
      <div className="space-y-5">
        <section className="rounded-xl border border-[var(--border)] bg-[var(--panel)] px-4 py-3 surface-card">
          <div className="mb-2 text-xs font-medium text-[var(--muted)]">双擎协作总览</div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => togglePanel("lead", "model")}
              className={`flex h-9 items-center gap-2 rounded-full border px-3 text-left transition-colors cursor-pointer ${activePanel?.slot === "lead" ? "border-[var(--border-strong)] bg-[var(--hover)]" : "border-[var(--border)] bg-[var(--panel-alt)] hover:bg-[var(--hover)]"}`}
            >
              <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--brand)]" />
              <span className="text-xs font-medium text-[var(--text)]">主控 Lead</span>
              <span className="max-w-36 truncate font-mono text-2xs text-[var(--muted)]">{leadDisplay.modelLabel}</span>
            </button>
            <span className="text-ui text-[var(--muted)]">⇄</span>
            <button
              type="button"
              onClick={() => togglePanel("sidekick", "model")}
              className={`flex h-9 items-center gap-2 rounded-full border px-3 text-left transition-colors cursor-pointer ${activePanel?.slot === "sidekick" ? "border-[var(--border-strong)] bg-[var(--hover)]" : "border-[var(--border)] bg-[var(--panel-alt)] hover:bg-[var(--hover)]"}`}
            >
              <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--ok)]" />
              <span className="text-xs font-medium text-[var(--text)]">副手 Sidekick</span>
              <span className="max-w-36 truncate font-mono text-2xs text-[var(--muted)]">{sidekickDisplay.modelLabel}</span>
            </button>
          </div>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 border-t border-[var(--border)] pt-2 text-2xs text-[var(--muted)] font-mono tabular-nums">
            <span>委派档位：{draft.sidekick_tier === "strong" ? "强力副手" : "标准副手"}</span>
            <span>单次委派上限 {draft.max_delegation_minutes} 分钟</span>
          </div>
        </section>

        <SettingsSection title="主控与副手模型" description="点击右侧模型可跨引擎/跨供应商自由混搭，按需展开附加约束指令。">
          <div className="grid grid-cols-1 divide-y divide-[var(--border)]">
            {SLOTS.map((slot) => (
              <SlotRow
                key={slot.id}
                slot={slot}
                profile={draft[slot.id]}
                discovery={state.discovery}
                modelOpen={activePanel?.slot === slot.id && activePanel.panel === "model"}
                instructionsOpen={activePanel?.slot === slot.id && activePanel.panel === "instructions"}
                onToggleModel={() => togglePanel(slot.id, "model")}
                onToggleInstructions={() => togglePanel(slot.id, "instructions")}
                onCloseModel={() => setActivePanel(null)}
                onChange={(profile) => patchSlot(slot.id, profile)}
              />
            ))}
          </div>
        </SettingsSection>

        <SettingsSection title="委派策略与超时保护">
          <SettingsRow label="副手能力档位" description="标准副手由主控先摸底并给详尽简报；强力副手可分担探索并提出方案异议">
            <SegmentedControl
              value={draft.sidekick_tier}
              options={[{ id: "standard" as const, label: "标准副手" }, { id: "strong" as const, label: "强力副手" }]}
              onChange={patchTier}
            />
          </SettingsRow>
          <div className="flex min-h-16 items-center justify-between gap-3 px-4 py-3">
            <div>
              <div className="text-ui font-medium text-[var(--text)]">单次委派超时上限</div>
              <div className="mt-0.5 text-xs text-[var(--muted)]">避免副手执行测试或大改动时无限阻塞</div>
            </div>
            <NumberStepper value={draft.max_delegation_minutes} min={1} max={60} unit="分钟" ariaLabel="单次委派超时上限" onChange={patchTimeout} />
          </div>
        </SettingsSection>
      </div>
      <UnsavedChangesBar dirty={dirty} saving={saving} message={message} error={error} onDiscard={discard} onSave={save} />
    </div>
  );
}

function SlotRow({ slot, profile, discovery, modelOpen, instructionsOpen, onToggleModel, onToggleInstructions, onCloseModel, onChange }: {
  slot: (typeof SLOTS)[number];
  profile: CollabRoleProfile;
  discovery: DiscoverySnapshot | null;
  modelOpen: boolean;
  instructionsOpen: boolean;
  onToggleModel: () => void;
  onToggleInstructions: () => void;
  onCloseModel: () => void;
  onChange: (profile: CollabRoleProfile) => void;
}) {
  const display = resolveModelDisplay(profile, discovery);
  const BrandIcon = display.brandSlug ? iconForBrand(display.brandSlug) : undefined;
  const hasInstructions = Boolean(profile.instructions?.trim());
  return (
    <div className="px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className={`h-2 w-2 shrink-0 rounded-full ${slot.id === "lead" ? "bg-[var(--brand)]" : "bg-[var(--ok)]"}`} />
            <span className="text-ui font-medium text-[var(--text)]">{slot.label}</span>
            <span className="rounded-md bg-[var(--panel-alt)] px-1.5 py-0.5 text-xs text-[var(--muted)]">{slot.badge}</span>
          </div>
          <div className="mt-0.5 text-xs text-[var(--muted)]">{slot.desc}</div>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onToggleInstructions}
            className={`inline-flex h-8 items-center gap-1 rounded-lg border px-2 text-xs transition-colors cursor-pointer ${instructionsOpen || hasInstructions ? "border-[var(--border-strong)] bg-[var(--panel-alt)] text-[var(--text)]" : "border-[var(--border)] text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
          >
            <IconEdit size={12} />
            <span>{hasInstructions ? "已设约束" : "附加约束"}</span>
          </button>
          <button
            type="button"
            onClick={onToggleModel}
            className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors cursor-pointer ${modelOpen ? "border-[var(--border-strong)] bg-[var(--hover)] text-[var(--text)]" : "border-[var(--border)] bg-[var(--panel-alt)] text-[var(--text)] hover:bg-[var(--hover)]"}`}
          >
            {BrandIcon && <BrandIcon size={14} className="shrink-0 text-[var(--muted)]" />}
            <span className="max-w-44 truncate">{display.modelLabel}</span>
            {profile.effort && effortBadge(profile)}
            <IconChevronDown size={14} className={`shrink-0 text-[var(--muted)] transition-transform ${modelOpen ? "rotate-180" : ""}`} />
          </button>
        </div>
      </div>

      <Collapse open={modelOpen}>
        <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-3">
          <ModelSelector
            value={profile}
            discovery={discovery}
            onChange={(next) => onChange({ ...profile, ...next })}
            onSelectComplete={onCloseModel}
          />
        </div>
      </Collapse>

      <Collapse open={instructionsOpen}>
        <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--panel-alt)]/60 p-3">
          <div className="mb-1 flex items-center justify-between text-xs text-[var(--muted)]">
            <span>附加约束指令</span>
            <span className="font-mono tabular-nums">{(profile.instructions ?? "").length}/{MAX_COLLAB_ROLE_INSTRUCTIONS}</span>
          </div>
          <textarea
            rows={3}
            maxLength={MAX_COLLAB_ROLE_INSTRUCTIONS}
            value={profile.instructions ?? ""}
            placeholder={slot.placeholder}
            onChange={(e) => onChange({ ...profile, instructions: e.target.value })}
            className="w-full resize-y rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 py-2 text-xs text-[var(--text)] placeholder:text-[var(--muted)] focus:border-[var(--border-strong)] focus:outline-none"
          />
        </div>
      </Collapse>
    </div>
  );
}
