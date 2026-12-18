import { useEffect, useRef, useState } from "react";
import { MAX_COLLAB_ROLE_INSTRUCTIONS } from "../../types";
import type { CollabConfig, CollabRoleId, CollabRoleProfile, DiscoverySnapshot } from "../../types";
import { IconChevronDown, IconEdit, iconForBrand } from "../icons";
import { store, useWorkbench } from "../store";
import { ModelSelector, resolveModelDisplay } from "./ModelSelector";
import { effortTone } from "../effortUtils";
import { formatEffortLabel } from "./ComposerStatus";
import { Collapse, Tooltip } from "./Overlay";
import { illustration } from "../mascotAssets";
import { NumberStepper, SettingsPageHeader, SettingsSection, Switch, UnsavedChangesBar, type SettingsGuardHandle } from "./SettingsPrimitives";

const ROLES: Array<{ id: CollabRoleId; label: string; shortLabel: string; desc: string; access: string; placeholder: string }> = [
  { id: "analyst", label: "需求确认者", shortLabel: "需求确认", desc: "探索需求并产出方案、验收项与串行任务", access: "只读", placeholder: "例：拆解任务时优先复用现有模块，不引入新依赖" },
  { id: "executor", label: "执行者", shortLabel: "编码执行", desc: "在原地工作区逐项实现与修复", access: "读写", placeholder: "例：修改核心逻辑时同步补充单元测试，不改动无关代码" },
  { id: "reviewer", label: "审查者", shortLabel: "增量审查", desc: "审查每个任务的精确增量 Diff", access: "只读", placeholder: "例：重点检查安全边界、空值处理与异常处理完整性" },
  { id: "deliverer", label: "交付者", shortLabel: "终审交付", desc: "逐项核验验收清单并终审收口", access: "只读 + 验证", placeholder: "例：终审前必须执行测试与类型检查，并在证据中给出结果" },
];

type ActivePanel = { role: CollabRoleId; panel: "model" | "instructions" } | null;

function cloneConfig(config: CollabConfig): CollabConfig {
  return structuredClone(config) as CollabConfig;
}

function effortBadge(profile: CollabRoleProfile) {
  const tone = effortTone(profile.effort);
  return (
    <span
      style={{ color: tone.color, backgroundColor: tone.soft, boxShadow: `inset 0 0 0 1px ${tone.border}` }}
      className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-2xs font-mono font-medium"
    >
      <span style={{ backgroundColor: tone.accent }} className="h-1.5 w-1.5 rounded-full" />
      <span>{formatEffortLabel(profile.effort)}</span>
    </span>
  );
}

export function CollabSettingsTab({ registerGuard }: { registerGuard?: (handle: SettingsGuardHandle | null) => void }) {
  const state = useWorkbench();
  const [draft, setDraft] = useState<CollabConfig | null>(state.collabConfig ? cloneConfig(state.collabConfig) : null);
  const [activePanel, setActivePanel] = useState<ActivePanel>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const draftRef = useRef(draft);
  const configRef = useRef(state.collabConfig);
  const dirtyRef = useRef(false);
  draftRef.current = draft;
  configRef.current = state.collabConfig;

  const dirty = Boolean(draft && state.collabConfig && JSON.stringify(draft) !== JSON.stringify(state.collabConfig));
  dirtyRef.current = dirty;

  useEffect(() => {
    if (state.collabConfig && !draft) setDraft(cloneConfig(state.collabConfig));
  }, [state.collabConfig, draft]);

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
      const saved = await store.saveCollabConfig(current);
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

  if (!draft) return <div className="text-ui text-[var(--muted)]">正在加载 Ensemble 角色配置…</div>;

  function patchRole(role: CollabRoleId, profile: CollabRoleProfile) {
    setError(undefined);
    setMessage(undefined);
    setDraft((current) => current ? { ...current, roles: { ...current.roles, [role]: profile } } : current);
  }

  function patchRounds(key: "max_delivery_rounds" | "max_task_review_rounds", value: number, min: number, max: number) {
    const next = Math.max(min, Math.min(max, Number.isFinite(value) ? value : min));
    setError(undefined);
    setMessage(undefined);
    setDraft((current) => current ? { ...current, [key]: next } : current);
  }

  function togglePanel(role: CollabRoleId, panel: "model" | "instructions") {
    setActivePanel((current) => current?.role === role && current.panel === panel ? null : { role, panel });
  }

  function applyFusionPair() {
    if (!state.fusionConfig) return;
    const { lead, sidekick } = state.fusionConfig;
    setError(undefined);
    setMessage(undefined);
    setDraft((current) => {
      if (!current) return current;
      const keepInst = (role: CollabRoleId, base: CollabRoleProfile): CollabRoleProfile => ({
        ...base,
        ...(current.roles[role].instructions?.trim() ? { instructions: current.roles[role].instructions } : {}),
      });
      return {
        ...current,
        roles: {
          analyst: keepInst("analyst", lead),
          executor: keepInst("executor", sidekick),
          reviewer: keepInst("reviewer", lead),
          deliverer: keepInst("deliverer", lead),
        },
      };
    });
  }

  const configuredCount = ROLES.filter((role) => draft.roles[role.id].instructions?.trim()).length;

  return (
    <div>
      <SettingsPageHeader title="Ensemble 角色" description="配置 Ensemble 四角色编队的默认模型、附加约束与返工上限。" />
      <div className="space-y-5">
        <section className="rounded-xl border border-[var(--border)] bg-[var(--panel)] px-4 py-3 surface-card">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="text-xs font-medium text-[var(--muted)]">Ensemble 流转总览</div>
            {state.fusionConfig && (
              <button
                type="button"
                onClick={applyFusionPair}
                className="rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-2 py-1 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
              >
                从 Tandem 配对一键填充
              </button>
            )}
          </div>
          <div className="flex items-center gap-1 overflow-x-auto pb-1">
            {ROLES.map((role, index) => {
              const profile = draft.roles[role.id];
              const display = resolveModelDisplay(profile, state.discovery);
              const active = activePanel?.role === role.id;
              return (
                <div key={role.id} className="flex shrink-0 items-center gap-1">
                  {index > 0 && (
                    index === 2 ? (
                      <Tooltip content="审查打回循环">
                        <span className="mx-1 text-ui text-[var(--muted)]">⇄</span>
                      </Tooltip>
                    ) : <span className="mx-1 text-ui text-[var(--muted)]">→</span>
                  )}
                  <button
                    type="button"
                    onClick={() => togglePanel(role.id, "model")}
                    className={`flex h-9 min-w-0 items-center gap-2 rounded-full border px-3 text-left transition-colors cursor-pointer ${active ? "border-[var(--border-strong)] bg-[var(--hover)]" : "border-[var(--border)] bg-[var(--panel-alt)] hover:bg-[var(--hover)]"}`}
                  >
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: `var(--role-${role.id})` }} />
                    <span className="shrink-0 text-xs font-medium text-[var(--text)]">{role.shortLabel}</span>
                    <span className="max-w-28 truncate font-mono text-2xs text-[var(--muted)]">{display.modelLabel}</span>
                  </button>
                </div>
              );
            })}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 border-t border-[var(--border)] pt-2 text-2xs text-[var(--muted)] font-mono tabular-nums">
            <span>单任务审查打回 ≤ {draft.max_task_review_rounds} 轮</span>
            <span>终审自动返工 ≤ {draft.max_delivery_rounds} 轮</span>
            <span>已设约束 {configuredCount}/4</span>
          </div>
        </section>

        <SettingsSection title="角色配置" description="点击模型切换引擎与推理强度，按需展开附加约束指令。">
          <div className="grid grid-cols-1 divide-y divide-[var(--border)]">
            {ROLES.map((role) => (
              <RoleRow
                key={role.id}
                role={role}
                profile={draft.roles[role.id]}
                discovery={state.discovery}
                modelOpen={activePanel?.role === role.id && activePanel.panel === "model"}
                instructionsOpen={activePanel?.role === role.id && activePanel.panel === "instructions"}
                onToggleModel={() => togglePanel(role.id, "model")}
                onToggleInstructions={() => togglePanel(role.id, "instructions")}
                onCloseModel={() => setActivePanel(null)}
                onChange={(profile) => patchRole(role.id, profile)}
              />
            ))}
          </div>
        </SettingsSection>

        <SettingsSection title="返工与打回上限">
          <div className="grid grid-cols-1 divide-y divide-[var(--border)] sm:grid-cols-2 sm:divide-y-0 sm:divide-x">
            <div className="flex min-h-16 items-center justify-between gap-3 px-4 py-3">
              <div>
                <div className="text-ui font-medium text-[var(--text)]">单任务审查打回上限</div>
                <div className="mt-1 text-xs text-[var(--muted)]">达到上限后移交交付者终审</div>
              </div>
              <NumberStepper value={draft.max_task_review_rounds} min={1} max={10} unit="轮" ariaLabel="单任务审查打回上限" onChange={(value) => patchRounds("max_task_review_rounds", value, 1, 10)} />
            </div>
            <div className="flex min-h-16 items-center justify-between gap-3 px-4 py-3">
              <div>
                <div className="text-ui font-medium text-[var(--text)]">最大终审返工轮数</div>
                <div className="mt-1 text-xs text-[var(--muted)]">0 表示仅终审不自动返工</div>
              </div>
              <NumberStepper value={draft.max_delivery_rounds} min={0} max={10} unit="轮" ariaLabel="最大终审返工轮数" onChange={(value) => patchRounds("max_delivery_rounds", value, 0, 10)} />
            </div>
            <div className="flex min-h-16 items-center justify-between gap-3 px-4 py-3">
              <div>
                <div className="text-ui font-medium text-[var(--text)]">方案产出后先确认再执行</div>
                <div className="mt-1 text-xs text-[var(--muted)]">开启后 Analyst 方案需人工批准，可补充意见修订</div>
              </div>
              <Switch checked={draft.confirm_plan === true} label="方案产出后先确认再执行" onChange={(confirm_plan) => { setError(undefined); setMessage(undefined); setDraft((current) => current ? { ...current, confirm_plan } : current); }} />
            </div>
          </div>
        </SettingsSection>
      </div>
      <UnsavedChangesBar dirty={dirty} saving={saving} message={message} error={error} onDiscard={discard} onSave={save} />
    </div>
  );
}

function RoleRow({ role, profile, discovery, modelOpen, instructionsOpen, onToggleModel, onToggleInstructions, onCloseModel, onChange }: {
  role: (typeof ROLES)[number];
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
  const instructions = profile.instructions?.trim() ?? "";
  return (
    <section className="px-4 py-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <div className="relative shrink-0">
            <img src={illustration(`role-${role.id}`)} width={36} height={36} alt="" />
            <span className="absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[var(--panel)]" style={{ backgroundColor: `var(--role-${role.id})` }} />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-ui font-medium text-[var(--text)]">{role.label}</span>
              <span className="rounded-full bg-[var(--panel-alt)] px-2 py-1 text-xs text-[var(--muted)] ring-1 ring-[var(--border)]">{role.access}</span>
            </div>
            <div className="mt-1 truncate text-xs text-[var(--muted)]">{role.desc}</div>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Tooltip content={display.tooltip}>
            <button type="button" onClick={onToggleModel} className="flex h-8 min-w-0 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-left text-ui transition-colors hover:bg-[var(--hover)] cursor-pointer">
              {BrandIcon && <BrandIcon size={14} className="shrink-0 text-[var(--muted)]" />}
              <span className="max-w-36 truncate font-medium text-[var(--text)]">{display.modelLabel}</span>
              <span className="hidden max-w-28 truncate font-mono text-2xs text-[var(--muted)] md:inline">{display.sourceLabel}</span>
              {profile.effort && effortBadge(profile)}
              <IconChevronDown size={12} className={`shrink-0 text-[var(--muted)] transition-transform ${modelOpen ? "rotate-180" : ""}`} />
            </button>
          </Tooltip>
          <button type="button" onClick={onToggleInstructions} className={`flex h-8 items-center gap-2 rounded-lg border px-3 text-xs font-medium transition-colors cursor-pointer ${instructionsOpen ? "border-[var(--border-strong)] bg-[var(--hover)] text-[var(--text)]" : "border-[var(--border)] text-[var(--text-secondary)] hover:bg-[var(--hover)]"}`}>
            <IconEdit size={12} />
            <span>{instructions ? "已设约束" : "约束"}</span>
            {instructions && <span className="h-1.5 w-1.5 rounded-full bg-[var(--ok)]" />}
          </button>
        </div>
      </div>
      {!instructionsOpen && instructions && (
        <button type="button" onClick={onToggleInstructions} className="mt-2 block w-full truncate text-left text-2xs text-[var(--muted)] font-mono transition-colors hover:text-[var(--text)] cursor-pointer">
          约束：{instructions}
        </button>
      )}
      <Collapse open={modelOpen}>
        <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--panel-alt)] p-3">
          <ModelSelector
            value={profile}
            discovery={discovery}
            onChange={(next) => onChange({ ...next, ...(profile.instructions !== undefined ? { instructions: profile.instructions } : {}) })}
            onSelectComplete={onCloseModel}
          />
        </div>
      </Collapse>
      <Collapse open={instructionsOpen}>
        <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--panel-alt)] p-3">
          <div className="flex items-center justify-between gap-2">
            <label className="text-xs font-medium text-[var(--text)]">附加约束指令</label>
            <div className="flex items-center gap-2">
              {instructions && (
                <button type="button" onClick={() => {
                  const { instructions: _removed, ...rest } = profile;
                  onChange(rest);
                }} className="text-xs text-[var(--muted)] transition-colors hover:text-[var(--err)] cursor-pointer">清空</button>
              )}
              <span className="font-mono text-2xs tabular-nums text-[var(--muted)]">{(profile.instructions ?? "").length} / {MAX_COLLAB_ROLE_INSTRUCTIONS}</span>
            </div>
          </div>
          <div className="mt-1 text-xs text-[var(--muted)]">追加至系统提示词，不覆盖只读边界与输出契约</div>
          <textarea
            rows={2}
            maxLength={MAX_COLLAB_ROLE_INSTRUCTIONS}
            value={profile.instructions ?? ""}
            placeholder={role.placeholder}
            aria-label={`${role.label}附加约束指令`}
            onChange={(event) => {
              if (event.target.value === "") {
                const { instructions: _removed, ...rest } = profile;
                onChange(rest);
              } else {
                onChange({ ...profile, instructions: event.target.value });
              }
            }}
            className="mt-2 w-full resize-y rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 py-2 text-xs text-[var(--text)] placeholder:text-[var(--muted)] focus:border-[var(--border-strong)] focus:outline-none"
          />
        </div>
      </Collapse>
    </section>
  );
}
