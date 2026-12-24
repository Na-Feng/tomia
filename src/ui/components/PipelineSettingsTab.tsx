import { useCallback, useRef, useState } from "react";
import type { CheckSpec, DiscoverySnapshot, PipelineSpec, RoleSpec, StageSpec } from "../../types";
import { IconAdd, IconChevronDown, IconCheck, IconShieldCheck, IconSettings, IconSpinner, IconTrash, iconForBrand } from "../icons";
import { shallowEqual, store, useWorkbenchSelector } from "../store";
import { effortTone } from "../effortUtils";
import { formatEffortLabel } from "./ComposerStatus";
import { ModelSelector, resolveModelDisplay } from "./ModelSelector";
import { Collapse, Tooltip } from "./Overlay";
import { NumberStepper, SegmentedControl, SettingsPageHeader, SettingsRow, SettingsSection, UnsavedChangesBar, type SettingsGuardHandle } from "./SettingsPrimitives";

const ROLE_META: Record<string, { label: string; desc: string }> = {
  coder: { label: "实现者", desc: "按任务书在隔离 Worktree 中编码实现" },
  reviewer: { label: "审查者", desc: "审查增量改动并输出裁决" },
  planner: { label: "规划者", desc: "只读扫描仓库并拆解任务依赖图" },
};

const STAGE_LABELS: Record<string, string> = {
  implement: "实现",
  gate: "门禁",
  review: "审查",
  integrate: "集成",
};

const STAGE_TYPE_LABELS: Record<StageSpec["type"], string> = {
  agent: "智能体",
  gate: "门禁检查",
  integrate: "代码集成",
};

const SANDBOX_META: Record<RoleSpec["sandbox"], string> = {
  L0: "无隔离（直接运行）",
  L1: "工作区隔离（默认，按任务独立 Worktree）",
  L2: "系统沙箱（sandbox-exec / bwrap 断网限权）",
  L3: "Docker 容器隔离（无网络容器运行）",
};

const BUILTIN_CHECK_META: Record<NonNullable<CheckSpec["builtin"]>, { label: string; desc: string }> = {
  diff_scope: { label: "变更范围", desc: "校验改动文件位于任务书允许范围" },
  protected_paths: { label: "受保护路径", desc: "拦截修改受保护配置/路径" },
  test_count_regression: { label: "测试数量防回归", desc: "防止测试数量较基线减少" },
};

const TRANSITION_LABELS: Record<string, string> = {
  done: "完成",
  pass: "通过",
  fail: "失败",
  approve: "通过",
  request_changes: "打回",
  merged: "合并",
  conflict: "冲突",
  gate_fail: "门禁失败",
  blocked: "阻塞",
  needs_input: "待输入",
  escalate: "升级",
};

function clonePipeline(pipeline: PipelineSpec): PipelineSpec {
  return structuredClone(pipeline) as PipelineSpec;
}

function numberOrUndefined(value: string): number | undefined {
  if (!value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function setOptionalNumber<T extends object, K extends keyof T>(target: T, key: K, value: number | undefined): T {
  const next = { ...target };
  if (value === undefined) delete next[key];
  else next[key] = value as T[K];
  return next;
}

function fieldInputClass(width = "w-full"): string {
  return `${width} h-8 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-ui text-[var(--text)] focus:border-[var(--border-strong)] focus:outline-none`;
}

function defaultPlannerSpec(existing?: RoleSpec): RoleSpec {
  return {
    engine: existing?.engine ?? "claude-code",
    provider_source: existing?.provider_source ?? "native",
    ...(existing?.provider_id ? { provider_id: existing.provider_id } : {}),
    ...(existing?.magpie_base_url ? { magpie_base_url: existing.magpie_base_url } : {}),
    ...(existing?.model ? { model: existing.model } : {}),
    ...(existing?.effort ? { effort: existing.effort } : {}),
    session: "per_task",
    access: "read_only",
    sandbox: "L1",
  };
}

function roleName(id: string): string {
  return ROLE_META[id]?.label ?? id;
}

function stageName(id: string): string {
  return STAGE_LABELS[id] ?? id;
}

function roleModelValue(role: RoleSpec) {
  return {
    engine: role.engine,
    provider_source: role.provider_source ?? "native" as const,
    ...(role.provider_id ? { provider_id: role.provider_id } : {}),
    ...(role.magpie_base_url ? { magpie_base_url: role.magpie_base_url } : {}),
    ...(role.model ? { model: role.model } : {}),
    ...(role.effort ? { effort: role.effort } : {}),
  };
}

function effortBadge(effort: string) {
  const tone = effortTone(effort);
  return (
    <span
      style={{ color: tone.color, backgroundColor: tone.soft, boxShadow: `inset 0 0 0 1px ${tone.border}` }}
      className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-2xs font-mono font-medium"
    >
      <span style={{ backgroundColor: tone.accent }} className="h-1.5 w-1.5 rounded-full" />
      <span>{formatEffortLabel(effort)}</span>
    </span>
  );
}

export function PipelineSettingsTab({ registerGuard }: { registerGuard?: (handle: SettingsGuardHandle | null) => void }) {
  const state = useWorkbenchSelector((s) => ({ pipelineConfig: s.pipelineConfig, discovery: s.discovery, project: s.project }), shallowEqual);
  const configPipeline = state.pipelineConfig?.pipeline ?? null;
  const baseSnapshot = useRef<PipelineSpec | null>(configPipeline ? clonePipeline(configPipeline) : null);
  const [draft, setDraft] = useState<PipelineSpec | null>(baseSnapshot.current ? clonePipeline(baseSnapshot.current) : null);
  const [activeRolePanel, setActiveRolePanel] = useState<{ id: string; panel: "model" | "advanced" } | null>(null);
  const [focusedStageId, setFocusedStageId] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const [initializing, setInitializing] = useState(false);
  const dirtyRef = useRef(false);
  const saveRef = useRef<() => Promise<boolean>>(async () => false);
  const discardRef = useRef<() => void>(() => undefined);
  const loadOnceRef = useRef(false);

  if (!baseSnapshot.current && configPipeline) {
    baseSnapshot.current = clonePipeline(configPipeline);
    if (!draft) setDraft(clonePipeline(configPipeline));
  }

  const dirty = Boolean(draft && baseSnapshot.current && JSON.stringify(draft) !== JSON.stringify(baseSnapshot.current));
  dirtyRef.current = dirty;

  function dirtyFor(next: PipelineSpec | null): boolean {
    return Boolean(next && baseSnapshot.current && JSON.stringify(next) !== JSON.stringify(baseSnapshot.current));
  }

  function updateDraft(next: PipelineSpec) {
    setDraft(next);
    setMessage(undefined);
    setError(undefined);
    store.setSettingsDirty(dirtyFor(next));
  }

  async function save(): Promise<boolean> {
    const current = draft;
    if (!current) return false;
    setSaving(true);
    setError(undefined);
    setMessage(undefined);
    try {
      const saved = await store.savePipelineConfig(clonePipeline(current));
      baseSnapshot.current = clonePipeline(saved);
      setDraft(clonePipeline(saved));
      store.setSettingsDirty(false);
      setMessage("已保存流水线配置");
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  }

  function discard() {
    const base = baseSnapshot.current;
    const next = base ? clonePipeline(base) : null;
    setDraft(next);
    setError(undefined);
    setMessage(undefined);
    store.setSettingsDirty(false);
  }

  saveRef.current = save;
  discardRef.current = discard;

  const rootRef = useCallback((node: HTMLDivElement | null) => {
    if (node) {
      if (!loadOnceRef.current) {
        loadOnceRef.current = true;
        if (store.getSnapshot().pipelineConfig === null) void store.loadPipelineConfig();
      }
      registerGuard?.({
        isDirty: () => dirtyRef.current,
        save: () => saveRef.current(),
        discard: () => discardRef.current(),
      });
    } else {
      registerGuard?.(null);
      store.setSettingsDirty(false);
    }
  }, [registerGuard]);

  if (!draft) {
    return <div ref={rootRef} className="text-ui text-[var(--muted)]">正在加载流水线配置…</div>;
  }

  function patchDefaults(patch: Partial<PipelineSpec["defaults"]>) {
    if (!draft) return;
    updateDraft({ ...draft, defaults: { ...draft.defaults, ...patch } });
  }

  function patchBudget(key: "max_usd" | "max_turns" | "max_wall_minutes", value: string) {
    if (!draft) return;
    const budget = setOptionalNumber(draft.defaults.budget, key, numberOrUndefined(value));
    patchDefaults({ budget });
  }

  function patchRole(id: string, role: RoleSpec) {
    if (!draft) return;
    updateDraft({ ...draft, roles: { ...draft.roles, [id]: role } });
  }

  function patchStage(index: number, patch: Partial<StageSpec>) {
    if (!draft) return;
    updateDraft({ ...draft, stages: draft.stages.map((stage, stageIndex) => stageIndex === index ? { ...stage, ...patch } : stage) });
  }

  function patchCheck(stageIndex: number, checkIndex: number, patch: Partial<CheckSpec>) {
    const stage = draft?.stages[stageIndex];
    if (!draft || !stage) return;
    const checks = (stage.checks ?? []).map((check, index) => index === checkIndex ? { ...check, ...patch } : check);
    patchStage(stageIndex, { checks });
  }

  function removeCheck(stageIndex: number, checkIndex: number) {
    const stage = draft?.stages[stageIndex];
    if (!draft || !stage) return;
    patchStage(stageIndex, { checks: (stage.checks ?? []).filter((_, index) => index !== checkIndex) });
  }

  function addCheck(stageIndex: number) {
    const stage = draft?.stages[stageIndex];
    if (!draft || !stage) return;
    const count = (stage.checks ?? []).length + 1;
    patchStage(stageIndex, { checks: [...(stage.checks ?? []), { id: `check_${count}`, run: "", timeout: "10m", flaky_retries: 0 }] });
  }

  async function initialize() {
    setInitializing(true);
    setError(undefined);
    try {
      await store.initPipeline();
      await store.loadPipelineConfig();
      const pipeline = store.getSnapshot().pipelineConfig?.pipeline;
      if (pipeline) {
        baseSnapshot.current = clonePipeline(pipeline);
        setDraft(clonePipeline(pipeline));
        store.setSettingsDirty(false);
      }
      setMessage("已初始化默认配置");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInitializing(false);
    }
  }

  function toggleRolePanel(id: string, panel: "model" | "advanced") {
    setActiveRolePanel((current) => current?.id === id && current.panel === panel ? null : { id, panel });
  }

  function focusStage(id: string, index: number) {
    setFocusedStageId(id);
    document.getElementById(`pipeline-stage-${index}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  const roleEntries = Object.entries(draft.roles);
  const stageIndexById = new Map(draft.stages.map((stage, index) => [stage.id, index]));
  const initialized = state.pipelineConfig?.initialized;

  return (
    <div ref={rootRef}>
      <SettingsPageHeader
        title="流水线"
        description="配置流水线角色模型、阶段门禁流转与运行预算。"
        action={(
          <div className="flex h-8 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs surface-card">
            {state.project && (
              <span title={state.project} className="max-w-36 truncate font-mono text-[var(--muted)]">
                {state.project.split(/[\\/]/).filter(Boolean).at(-1) ?? state.project}
              </span>
            )}
            <span className="max-w-36 truncate font-medium text-[var(--text)]">{draft.name}</span>
            <span className={`rounded-full px-2 py-1 text-xs ${initialized ? "bg-[var(--ok-soft)] text-[var(--ok)]" : "bg-[var(--warn-soft)] text-[var(--warn)]"}`}>{initialized ? "已初始化" : "未初始化"}</span>
          </div>
        )}
      />
      <div className="space-y-5">
        {state.pipelineConfig && !state.pipelineConfig.initialized && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--warn)]/35 bg-[var(--warn-soft)] px-3 py-3">
            <div className="min-w-0">
              <div className="text-ui font-medium text-[var(--warn)]">项目尚未初始化流水线配置</div>
              <div className="mt-1 text-xs text-[var(--warn)]">初始化后将写入默认 pipeline、policy 与环境文件</div>
            </div>
            <button type="button" disabled={initializing} onClick={() => void initialize()} className="flex h-8 items-center gap-2 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 active:scale-[0.97] cursor-pointer disabled:opacity-45">
              {initializing ? <IconSpinner size={14} className="animate-spin" /> : <IconCheck size={14} />}
              <span>一键初始化默认配置</span>
            </button>
          </div>
        )}

        <section className="rounded-xl border border-[var(--border)] bg-[var(--panel)] px-4 py-3 surface-card">
          <div className="mb-2 text-xs font-medium text-[var(--muted)]">流水线拓扑总览</div>
          <div className="flex items-center gap-1 overflow-x-auto pb-1">
            {draft.stages.map((stage, index) => {
              const backTarget = Object.values(stage.on).find((target) => (stageIndexById.get(target) ?? Infinity) < index);
              const subInfo = stage.type === "agent"
                ? roleName(stage.role ?? "未绑定")
                : stage.type === "gate"
                  ? `${(stage.checks ?? []).length} 项检查`
                  : "变基合并";
              return (
                <div key={stage.id} className="flex shrink-0 items-center gap-1">
                  {index > 0 && <span className="mx-1 text-ui text-[var(--muted)]">→</span>}
                  <button
                    type="button"
                    onClick={() => focusStage(stage.id, index)}
                    className={`min-w-24 rounded-xl border px-3 py-2 text-left transition-colors cursor-pointer ${focusedStageId === stage.id ? "border-[var(--border-strong)] bg-[var(--hover)]" : "border-[var(--border)] bg-[var(--panel-alt)] hover:bg-[var(--hover)]"}`}
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-medium text-[var(--text)]">{stageName(stage.id)}</span>
                      {stage.max_bounces > 0 && <span className="font-mono text-2xs tabular-nums text-[var(--muted)]">≤{stage.max_bounces}次</span>}
                    </div>
                    <div className="mt-1 flex items-center gap-1 text-xs text-[var(--muted)]">
                      <span className="truncate">{subInfo}</span>
                      {backTarget && <span className="rounded-md bg-[var(--warn-soft)] px-1 font-mono text-[var(--warn)]">↺ {stageName(backTarget)}</span>}
                    </div>
                  </button>
                </div>
              );
            })}
            <span className="mx-1 shrink-0 text-ui text-[var(--muted)]">→</span>
            <div className="flex h-10 shrink-0 items-center rounded-full border border-[var(--ok)]/30 bg-[var(--ok-soft)] px-3 text-xs font-medium text-[var(--ok)]">完成</div>
          </div>
        </section>

        <SettingsSection title="流水线角色">
          <div className="grid grid-cols-1 divide-y divide-[var(--border)]">
            {roleEntries.map(([id, role]) => (
              <PipelineRoleRow
                key={id}
                id={id}
                role={role}
                discovery={state.discovery}
                modelOpen={activeRolePanel?.id === id && activeRolePanel.panel === "model"}
                advancedOpen={activeRolePanel?.id === id && activeRolePanel.panel === "advanced"}
                onToggleModel={() => toggleRolePanel(id, "model")}
                onToggleAdvanced={() => toggleRolePanel(id, "advanced")}
                onCloseModel={() => setActiveRolePanel(null)}
                onChange={(next) => patchRole(id, next)}
              />
            ))}
          </div>
          {!draft.roles.planner && (
            <div className="px-4 py-3">
              <button type="button" onClick={() => patchRole("planner", defaultPlannerSpec(draft.roles.coder ?? Object.values(draft.roles)[0]))} className="flex h-8 items-center gap-2 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer">
                <IconAdd size={14} /><span>添加规划角色 (planner)</span>
              </button>
            </div>
          )}
        </SettingsSection>

        <SettingsSection title="阶段与门禁">
          <div className="divide-y divide-[var(--border)]">
            {draft.stages.map((stage, stageIndex) => {
              const focused = focusedStageId === stage.id;
              return (
                <section key={stage.id} id={`pipeline-stage-${stageIndex}`} className={`px-4 py-3 transition-colors ${focused ? "bg-[var(--hover)]/45" : ""}`}>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className={`flex h-5 w-5 items-center justify-center rounded-full font-mono text-2xs tabular-nums ${focused ? "bg-[var(--accent)] text-[var(--on-solid)]" : "bg-[var(--panel-alt)] text-[var(--muted)] ring-1 ring-[var(--border)]"}`}>{stageIndex + 1}</span>
                      <span className="text-ui font-medium text-[var(--text)]">{stageName(stage.id)}</span>
                      <span className="font-mono text-xs text-[var(--muted)]">{stage.id}</span>
                      <span className="rounded-full bg-[var(--panel-alt)] px-2 py-1 text-xs text-[var(--muted)] ring-1 ring-[var(--border)]">{STAGE_TYPE_LABELS[stage.type]}</span>
                      {stage.role && <span className="rounded-full bg-[var(--panel-alt)] px-2 py-1 text-xs text-[var(--muted)] ring-1 ring-[var(--border)]">{roleName(stage.role)}</span>}
                    </div>
                    <label className="flex items-center gap-2 text-xs text-[var(--muted)]">
                      <span>最大回环</span>
                      <NumberStepper value={stage.max_bounces} min={0} max={20} unit="次" ariaLabel={`${stageName(stage.id)}最大回环`} onChange={(value) => patchStage(stageIndex, { max_bounces: value })} />
                    </label>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    {Object.entries(stage.on).map(([event, target]) => {
                      const targetIndex = stageIndexById.get(target);
                      const backward = targetIndex !== undefined && targetIndex < stageIndex;
                      const targetLabel = targetIndex !== undefined ? stageName(target) : TRANSITION_LABELS[target] ?? target;
                      return (
                        <span key={event} className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs ring-1 ${backward ? "bg-[var(--warn-soft)] text-[var(--warn)] ring-[var(--warn)]/25" : "bg-[var(--panel-alt)] text-[var(--muted)] ring-[var(--border)]"}`}>
                          <span>{TRANSITION_LABELS[event] ?? event}</span>
                          <span>{backward ? "↺" : "→"}</span>
                          <span>{targetLabel}</span>
                        </span>
                      );
                    })}
                  </div>
                  {stage.type === "gate" && (
                    <GateChecks stage={stage} stageIndex={stageIndex} onPatchCheck={patchCheck} onRemoveCheck={removeCheck} onAddCheck={addCheck} />
                  )}
                </section>
              );
            })}
          </div>
        </SettingsSection>

        <SettingsSection title="预算与升级策略">
          <SettingsRow label="默认升级目标">
            <SegmentedControl
              value={draft.defaults.escalate_to}
              options={[{ id: "human" as const, label: "人工处理" }, { id: "lead" as const, label: "Lead" }, { id: "skip" as const, label: "跳过" }]}
              onChange={(escalate_to) => patchDefaults({ escalate_to })}
            />
          </SettingsRow>
          <div className="grid grid-cols-1 divide-y divide-[var(--border)] sm:grid-cols-3 sm:divide-y-0 sm:divide-x">
            <BudgetInput label="最大花费" prefix="$" unit="USD" value={draft.defaults.budget.max_usd} onChange={(value) => patchBudget("max_usd", value)} step="0.01" />
            <BudgetInput label="最大轮数" unit="轮" value={draft.defaults.budget.max_turns} onChange={(value) => patchBudget("max_turns", value)} />
            <BudgetInput label="最长时长" unit="分钟" value={draft.defaults.budget.max_wall_minutes} onChange={(value) => patchBudget("max_wall_minutes", value)} />
          </div>
        </SettingsSection>
      </div>
      <UnsavedChangesBar dirty={dirty} saving={saving} message={message} error={error} onDiscard={discard} onSave={save} />
    </div>
  );
}

function PipelineRoleRow({ id, role, discovery, modelOpen, advancedOpen, onToggleModel, onToggleAdvanced, onCloseModel, onChange }: {
  id: string;
  role: RoleSpec;
  discovery: DiscoverySnapshot | null;
  modelOpen: boolean;
  advancedOpen: boolean;
  onToggleModel: () => void;
  onToggleAdvanced: () => void;
  onCloseModel: () => void;
  onChange: (role: RoleSpec) => void;
}) {
  const modelValue = roleModelValue(role);
  const display = resolveModelDisplay(modelValue, discovery);
  const BrandIcon = display.brandSlug ? iconForBrand(display.brandSlug) : undefined;
  const meta = ROLE_META[id];

  function patchRole(patch: Partial<RoleSpec>) {
    onChange({ ...role, ...patch });
  }

  return (
    <section className="px-4 py-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-ui font-medium text-[var(--text)]">{roleName(id)}</span>
            {roleName(id) !== id && <span className="font-mono text-2xs text-[var(--muted)]">{id}</span>}
            <span className="rounded-full bg-[var(--panel-alt)] px-2 py-1 text-xs text-[var(--muted)] ring-1 ring-[var(--border)]">{role.access === "write" ? "读写" : "只读"}</span>
            <span className="rounded-full bg-[var(--panel-alt)] px-2 py-1 text-xs text-[var(--muted)] ring-1 ring-[var(--border)]">{role.session === "persistent" ? "持久" : "按任务"}</span>
            <Tooltip content={SANDBOX_META[role.sandbox]}>
              <span className="rounded-full bg-[var(--panel-alt)] px-2 py-1 font-mono text-2xs text-[var(--muted)] ring-1 ring-[var(--border)]">{role.sandbox}</span>
            </Tooltip>
            {role.system_prompt?.trim() && <span className="rounded-full bg-[var(--panel-alt)] px-2 py-1 text-xs text-[var(--accent)] ring-1 ring-[var(--accent)]/20">提示词</span>}
          </div>
          <div className="mt-1 truncate text-xs text-[var(--muted)]">{meta?.desc ?? "自定义流水线角色"}</div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Tooltip content={display.tooltip}>
            <button type="button" onClick={onToggleModel} className="flex h-8 min-w-0 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-left text-ui transition-colors hover:bg-[var(--hover)] cursor-pointer">
              {BrandIcon && <BrandIcon size={14} className="shrink-0 text-[var(--muted)]" />}
              <span className="max-w-36 truncate font-medium text-[var(--text)]">{display.modelLabel}</span>
              <span className="hidden max-w-28 truncate font-mono text-2xs text-[var(--muted)] md:inline">{display.sourceLabel}</span>
              {role.effort && effortBadge(role.effort)}
              <IconChevronDown size={12} className={`shrink-0 text-[var(--muted)] transition-transform ${modelOpen ? "rotate-180" : ""}`} />
            </button>
          </Tooltip>
          <button type="button" onClick={onToggleAdvanced} className={`flex h-8 items-center gap-2 rounded-lg border px-3 text-xs font-medium transition-colors cursor-pointer ${advancedOpen ? "border-[var(--border-strong)] bg-[var(--hover)] text-[var(--text)]" : "border-[var(--border)] text-[var(--text-secondary)] hover:bg-[var(--hover)]"}`}>
            <IconSettings size={12} />
            <span>高级</span>
          </button>
        </div>
      </div>
      <Collapse open={modelOpen}>
        <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--panel-alt)] p-3">
          <ModelSelector value={modelValue} discovery={discovery} onChange={(next) => patchRole(next)} onSelectComplete={onCloseModel} />
        </div>
      </Collapse>
      <Collapse open={advancedOpen}>
        <div className="mt-3 space-y-3 rounded-xl border border-[var(--border)] bg-[var(--panel-alt)] p-3">
          <div className="grid gap-3 lg:grid-cols-2">
            <div>
              <div className="mb-1 text-xs font-medium text-[var(--muted)]">访问权限</div>
              <SegmentedControl
                value={role.access}
                options={[{ id: "write" as const, label: "读写" }, { id: "read_only" as const, label: "只读" }]}
                onChange={(access) => patchRole({ access })}
              />
            </div>
            <div>
              <div className="mb-1 text-xs font-medium text-[var(--muted)]">会话策略</div>
              <SegmentedControl
                value={role.session}
                options={[{ id: "per_task" as const, label: "按任务" }, { id: "persistent" as const, label: "持久会话" }]}
                onChange={(session) => patchRole({ session })}
              />
            </div>
          </div>
          <div>
            <div className="mb-1 text-xs font-medium text-[var(--muted)]">沙箱级别</div>
            <SegmentedControl
              value={role.sandbox}
              options={[{ id: "L0" as const, label: "L0" }, { id: "L1" as const, label: "L1" }, { id: "L2" as const, label: "L2" }, { id: "L3" as const, label: "L3" }]}
              onChange={(sandbox) => patchRole({ sandbox })}
            />
            <div className="mt-1 text-xs text-[var(--muted)]">{SANDBOX_META[role.sandbox]}</div>
          </div>
          <div>
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-medium text-[var(--muted)]">系统提示词补充</label>
              {role.system_prompt && (
                <button type="button" onClick={() => {
                  const { system_prompt: _removed, ...rest } = role;
                  onChange(rest);
                }} className="text-xs text-[var(--muted)] transition-colors hover:text-[var(--err)] cursor-pointer">清空</button>
              )}
            </div>
            <textarea rows={2} value={role.system_prompt ?? ""} placeholder="为该流水线角色追加约束，不覆盖系统安全边界" onChange={(event) => {
              const value = event.target.value;
              if (!value) {
                const { system_prompt: _removed, ...rest } = role;
                onChange(rest);
              } else {
                patchRole({ system_prompt: value });
              }
            }} className="mt-1 w-full resize-y rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 py-2 text-xs text-[var(--text)] placeholder:text-[var(--muted)] focus:border-[var(--border-strong)] focus:outline-none" />
          </div>
        </div>
      </Collapse>
    </section>
  );
}

function GateChecks({ stage, stageIndex, onPatchCheck, onRemoveCheck, onAddCheck }: {
  stage: StageSpec;
  stageIndex: number;
  onPatchCheck: (stageIndex: number, checkIndex: number, patch: Partial<CheckSpec>) => void;
  onRemoveCheck: (stageIndex: number, checkIndex: number) => void;
  onAddCheck: (stageIndex: number) => void;
}) {
  const entries = (stage.checks ?? []).map((check, checkIndex) => ({ check, checkIndex }));
  const builtins = entries.filter(({ check }) => check.builtin);
  const commands = entries.filter(({ check }) => !check.builtin);
  return (
    <div className="mt-3 space-y-3 rounded-xl border border-[var(--border)] bg-[var(--panel-alt)] p-3">
      {builtins.length > 0 && (
        <div>
          <div className="mb-2 text-xs font-medium text-[var(--muted)]">内置安全门禁</div>
          <div className="flex flex-wrap gap-2">
            {builtins.map(({ check, checkIndex }) => {
              const meta = check.builtin ? BUILTIN_CHECK_META[check.builtin] : undefined;
              return (
                <Tooltip key={`${check.id}-${checkIndex}`} content={meta?.desc}>
                  <span className="inline-flex h-7 items-center gap-2 rounded-full bg-[var(--ok-soft)] px-3 text-xs text-[var(--ok)] ring-1 ring-[var(--ok)]/20">
                    <IconShieldCheck size={12} />
                    <span>{meta?.label ?? check.builtin}</span>
                  </span>
                </Tooltip>
              );
            })}
          </div>
        </div>
      )}
      <div>
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="text-xs font-medium text-[var(--text)]">自定义命令检查 ({commands.length})</div>
          <button type="button" onClick={() => onAddCheck(stageIndex)} className="flex h-7 items-center gap-1 rounded-lg border border-[var(--border)] px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer">
            <IconAdd size={12} /><span>新增命令检查</span>
          </button>
        </div>
        {commands.length === 0 && (
          <div className="rounded-lg border border-dashed border-[var(--border)] px-3 py-2 text-xs text-[var(--muted)]">尚未配置自定义命令检查，可添加构建或测试命令（如 npm test）。</div>
        )}
        {commands.length > 0 && (
          <div>
            <div className="hidden gap-2 px-1 pb-1 text-2xs font-mono font-medium text-[var(--muted)] md:grid md:grid-cols-[110px_minmax(0,1fr)_76px_68px_32px]">
              <span>ID</span><span>执行命令</span><span>超时</span><span>重试</span><span />
            </div>
            <div className="space-y-2">
              {commands.map(({ check, checkIndex }) => (
                <div key={`${check.id}-${checkIndex}`} className="grid min-w-0 gap-2 rounded-lg bg-[var(--panel)] p-2 md:grid-cols-[110px_minmax(0,1fr)_76px_68px_32px] md:items-center">
                  <input value={check.id} onChange={(event) => onPatchCheck(stageIndex, checkIndex, { id: event.target.value })} aria-label="检查 ID" className={fieldInputClass()} />
                  <input value={check.run ?? ""} onChange={(event) => onPatchCheck(stageIndex, checkIndex, { run: event.target.value })} placeholder="npm test" aria-label="检查命令" className={`${fieldInputClass()} font-mono text-xs`} />
                  <input value={check.timeout ?? ""} onChange={(event) => onPatchCheck(stageIndex, checkIndex, { timeout: event.target.value })} placeholder="10m" aria-label="超时" className={fieldInputClass()} />
                  <input type="number" min={0} max={5} value={check.flaky_retries ?? 0} onChange={(event) => onPatchCheck(stageIndex, checkIndex, { flaky_retries: Math.max(0, Number(event.target.value) || 0) })} aria-label="重试次数" className={fieldInputClass()} />
                  <button type="button" aria-label={`删除检查 ${check.id}`} onClick={() => onRemoveCheck(stageIndex, checkIndex)} className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--err)] transition-colors hover:bg-[var(--err-soft)] cursor-pointer">
                    <IconTrash size={14} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function BudgetInput({ label, prefix, unit, value, onChange, step }: {
  label: string;
  prefix?: string;
  unit: string;
  value: number | undefined;
  onChange: (value: string) => void;
  step?: string;
}) {
  return (
    <div className="flex min-h-16 items-center justify-between gap-3 px-4 py-3">
      <div className="text-ui font-medium text-[var(--text)]">{label}</div>
      <div className="flex h-8 w-32 items-center rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2 focus-within:border-[var(--border-strong)]">
        {prefix && <span className="mr-1 text-xs text-[var(--muted)]">{prefix}</span>}
        <input type="number" min={0} step={step} value={value ?? ""} placeholder="不限" aria-label={label} onChange={(event) => onChange(event.target.value)} className="min-w-0 flex-1 bg-transparent font-mono text-ui tabular-nums text-[var(--text)] placeholder:text-[var(--muted)] focus:outline-none" />
        <span className="ml-1 shrink-0 text-xs text-[var(--muted)]">{unit}</span>
      </div>
    </div>
  );
}
