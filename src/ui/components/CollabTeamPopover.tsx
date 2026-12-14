import { useEffect, useRef, useState } from "react";
import { engineBrandSlug } from "../../brands";
import { MAX_COLLAB_ROLE_INSTRUCTIONS } from "../../types";
import type { CollabConfig, CollabOverrides, CollabRoleId, CollabRoleProfile, ThreadRecord } from "../../types";
import { IconChevronDown, IconCheck, IconClose, iconForBrand } from "../icons";
import { store, useWorkbench } from "../store";
import { ModelSelector } from "./ModelSelector";
import { effortTone } from "../effortUtils";
import { formatEffortLabel } from "./ComposerStatus";
import { Popover } from "./Overlay";
import { TomiaMascot } from "./TomiaMascot";

const ROLES: Array<{ id: CollabRoleId; label: string; placeholder: string }> = [
  { id: "analyst", label: "需求确认者", placeholder: "例：拆解任务时优先复用现有模块，不引入新依赖" },
  { id: "executor", label: "执行者", placeholder: "例：修改核心逻辑时同步补充单元测试，不改动无关代码" },
  { id: "reviewer", label: "审查者", placeholder: "例：重点检查安全边界、空值处理与异常处理完整性" },
  { id: "deliverer", label: "交付者", placeholder: "例：终审前必须执行测试与类型检查，并在证据中给出结果" },
];

interface InstructionDraft {
  role?: CollabRoleId;
  text: string;
  edited: boolean;
}

export function effectiveCollabConfig(base: CollabConfig | null, overrides: CollabOverrides): CollabConfig | null {
  if (!base) return null;
  const roles = { ...base.roles };
  for (const role of ROLES) roles[role.id] = { ...roles[role.id], ...(overrides.roles?.[role.id] ?? {}) };
  return {
    ...base,
    roles,
    max_delivery_rounds: overrides.max_delivery_rounds ?? base.max_delivery_rounds,
    max_task_review_rounds: overrides.max_task_review_rounds ?? base.max_task_review_rounds,
    confirm_plan: overrides.confirm_plan ?? base.confirm_plan,
  };
}

function roleModelLabel(profile: CollabRoleProfile): string {
  return profile.model ?? (profile.provider_source === "native" ? "原生默认" : profile.provider_source);
}

function profilesEqual(a: CollabRoleProfile, b: CollabRoleProfile): boolean {
  return a.engine === b.engine
    && a.provider_source === b.provider_source
    && (a.provider_id ?? "") === (b.provider_id ?? "")
    && (a.magpie_base_url ?? "") === (b.magpie_base_url ?? "")
    && (a.model ?? "") === (b.model ?? "")
    && (a.effort ?? "") === (b.effort ?? "")
    && (a.instructions ?? "").trim() === (b.instructions ?? "").trim();
}

export function CollabTeamButton({ thread, disabled, onError }: { thread: ThreadRecord | undefined; disabled: boolean; onError: (message: string) => void }) {
  const state = useWorkbench();
  const [open, setOpen] = useState(false);
  const [roleSelector, setRoleSelector] = useState<CollabRoleId | null>(null);
  const [instructionDraft, setInstructionDraft] = useState<InstructionDraft>({ text: "", edited: false });
  const anchorRef = useRef<HTMLButtonElement>(null);
  const draftRef = useRef(instructionDraft);
  const threadKey = thread?.id ?? "draft";
  const previousThreadRef = useRef(threadKey);
  const overrides = thread ? (thread.collab_overrides ?? {}) : state.draftCollabOverrides;
  const effective = effectiveCollabConfig(state.collabConfig, overrides);
  const hasOverrides = Object.keys(overrides.roles ?? {}).length > 0 || overrides.max_delivery_rounds !== undefined || overrides.max_task_review_rounds !== undefined || overrides.confirm_plan !== undefined;

  function updateDraft(next: InstructionDraft) {
    draftRef.current = next;
    setInstructionDraft(next);
  }

  useEffect(() => {
    if (!roleSelector || !effective) return;
    const serverText = effective.roles[roleSelector].instructions ?? "";
    const current = draftRef.current;
    const threadChanged = previousThreadRef.current !== threadKey;
    previousThreadRef.current = threadKey;
    if (current.role !== roleSelector || threadChanged || (!current.edited && current.text !== serverText)) {
      updateDraft({ role: roleSelector, text: serverText, edited: false });
    }
  }, [roleSelector, effective, threadKey]);

  function fail(error: unknown) {
    onError(error instanceof Error ? error.message : String(error));
  }
  function save(next: CollabOverrides) {
    const clean = Object.keys(next.roles ?? {}).length === 0 && next.max_delivery_rounds === undefined && next.max_task_review_rounds === undefined && next.confirm_plan === undefined ? {} : next;
    if (thread) void store.setThreadCollabOverrides(thread.id, clean).catch(fail);
    else store.setDraftCollabOverrides(clean);
  }
  function patchRole(role: CollabRoleId, profile: CollabRoleProfile) {
    const nextRoles = { ...(overrides.roles ?? {}) };
    if (state.collabConfig && profilesEqual(profile, state.collabConfig.roles[role])) delete nextRoles[role];
    else nextRoles[role] = profile;
    const next: CollabOverrides = { ...overrides };
    if (Object.keys(nextRoles).length > 0) next.roles = nextRoles;
    else delete next.roles;
    save(next);
  }
  function commitInstructions(role: CollabRoleId | null) {
    if (!role || !effective) return;
    const draft = draftRef.current;
    if (draft.role !== role || !draft.edited) return;
    const profile = effective.roles[role];
    const trimmed = draft.text.trim();
    if (trimmed !== (profile.instructions ?? "").trim()) {
      if (trimmed) patchRole(role, { ...profile, instructions: trimmed });
      else patchRole(role, { ...profile, instructions: "" });
    }
    updateDraft({ role, text: trimmed, edited: false });
  }
  function collapseRole(role: CollabRoleId) {
    commitInstructions(role);
    setRoleSelector(null);
  }
  function toggleRole(role: CollabRoleId) {
    if (roleSelector === role) {
      collapseRole(role);
      return;
    }
    if (roleSelector) commitInstructions(roleSelector);
    setRoleSelector(role);
    if (effective) {
      const text = effective.roles[role].instructions ?? "";
      updateDraft({ role, text, edited: false });
    }
  }
  function closePopover() {
    commitInstructions(roleSelector);
    setOpen(false);
    setRoleSelector(null);
  }
  function patchRounds(value: number) {
    save({ ...overrides, max_delivery_rounds: Math.max(0, Math.min(10, value)) });
  }

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        disabled={disabled}
        aria-label="配置协作角色编队"
        onClick={() => (open ? closePopover() : setOpen(true))}
        className="flex h-8 max-w-[260px] items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
      >
        <span className="flex items-center -space-x-1">
          {ROLES.map((role) => (
            <TomiaMascot key={role.id} role={role.id} size={16} className="rounded-full bg-[var(--panel)] ring-1 ring-[var(--border)]" />
          ))}
        </span>
        <span className="text-2xs font-mono tabular-nums text-[var(--muted)]">返工≤{effective?.max_delivery_rounds ?? 5}轮</span>
        <IconChevronDown size={12} className="shrink-0 text-[var(--muted)]" />
      </button>
      <Popover open={open} onClose={closePopover} anchorRef={anchorRef} side="top" align="end" className="max-h-[min(80vh,640px)] overflow-y-auto w-96 max-w-[calc(100vw-32px)] p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="font-medium">4 角色编队（当前会话）</div>
          <div className="flex items-center gap-1 text-xs">
            {hasOverrides && <button type="button" onClick={() => { updateDraft({ text: "", edited: false }); setRoleSelector(null); save({}); }} className="rounded-md px-1.5 py-0.5 text-[var(--warn)] transition-colors hover:bg-[var(--warn-soft)] cursor-pointer">恢复默认</button>}
            <button type="button" onClick={() => { closePopover(); store.openSettings("collab"); }} className="rounded-md px-1.5 py-0.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">全局设置</button>
          </div>
        </div>
        <div className="space-y-1">
          {effective && ROLES.map((role) => {
            const profile = effective.roles[role.id];
            const slug = engineBrandSlug(profile.engine);
            const BrandIcon = slug ? iconForBrand(slug) : undefined;
            const overridden = Boolean(overrides.roles?.[role.id]);
            const expanded = roleSelector === role.id;
            const activeDraft = instructionDraft.role === role.id ? instructionDraft : undefined;
            const draftText = activeDraft?.text ?? profile.instructions ?? "";
            return (
              <div key={role.id} className="rounded-lg border border-[var(--border)] bg-[var(--panel-alt)]">
                <button type="button" onClick={() => toggleRole(role.id)} className="flex h-9 w-full items-center gap-2 px-2 text-left text-ui transition-colors hover:bg-[var(--hover)] cursor-pointer">
                  <TomiaMascot role={role.id} size={22} />
                  <span className="shrink-0">{role.label}</span>
                  <span className="flex min-w-0 flex-1 items-center gap-1 truncate text-xs text-[var(--muted)]">
                    {BrandIcon && <BrandIcon size={12} className="shrink-0 text-[var(--muted)]" />}
                    <span className="min-w-0 truncate">{roleModelLabel(profile)}</span>
                  </span>
                  {profile.effort && (
                    <span
                      style={{
                        color: effortTone(profile.effort).color,
                        backgroundColor: effortTone(profile.effort).soft,
                        boxShadow: `inset 0 0 0 1px ${effortTone(profile.effort).border}`,
                      }}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium"
                    >
                      <span style={{ backgroundColor: effortTone(profile.effort).accent }} className="h-1.5 w-1.5 rounded-full" />
                      <span>{formatEffortLabel(profile.effort)}</span>
                    </span>
                  )}
                  {profile.instructions?.trim() && <span className="shrink-0 rounded-full bg-[var(--panel)] px-1.5 py-0.5 font-mono text-2xs tabular-nums text-[var(--muted)] ring-1 ring-[var(--border)]">约束</span>}
                  {overridden && <span className="rounded-full bg-[var(--warn-soft)] px-1.5 py-0.5 text-2xs font-mono tabular-nums text-[var(--warn)]">已覆盖</span>}
                  {expanded ? <IconClose size={12} className="shrink-0 text-[var(--muted)]" /> : <IconChevronDown size={12} className="shrink-0 text-[var(--muted)]" />}
                </button>
                {expanded && (
                  <div className="border-t border-[var(--border)] p-2">
                    <ModelSelector
                      value={profile}
                      discovery={state.discovery}
                      onChange={(next) => {
                        const draft = draftRef.current.role === role.id ? draftRef.current : undefined;
                        if (draft?.edited) {
                          const trimmed = draft.text.trim();
                          patchRole(role.id, { ...next, instructions: trimmed });
                          updateDraft({ role: role.id, text: trimmed, edited: false });
                        } else {
                          patchRole(role.id, {
                            ...next,
                            ...(profile.instructions !== undefined ? { instructions: profile.instructions } : {}),
                          });
                        }
                      }}
                      onSelectComplete={() => collapseRole(role.id)}
                    />
                    <div className="mt-2.5 border-t border-[var(--border)] pt-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <label className="text-xs font-medium text-[var(--text)]">附加约束指令</label>
                        <span className="flex items-center gap-2">
                          {draftText && (
                            <button
                              type="button"
                              onClick={() => {
                                updateDraft({ role: role.id, text: "", edited: true });
                                commitInstructions(role.id);
                              }}
                              className="text-xs text-[var(--muted)] transition-colors hover:text-[var(--text)] cursor-pointer"
                            >
                              清空
                            </button>
                          )}
                          <span className="font-mono text-2xs tabular-nums text-[var(--muted)]">{draftText.length}/{MAX_COLLAB_ROLE_INSTRUCTIONS}</span>
                        </span>
                      </div>
                      <textarea
                        rows={2}
                        maxLength={MAX_COLLAB_ROLE_INSTRUCTIONS}
                        aria-label={`${role.label}附加约束指令`}
                        value={draftText}
                        placeholder={role.placeholder}
                        onChange={(event) => updateDraft({ role: role.id, text: event.target.value, edited: true })}
                        onBlur={() => commitInstructions(role.id)}
                        className="mt-1.5 w-full resize-y rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2 text-xs text-[var(--text)] placeholder:text-[var(--muted)] focus:border-[var(--border-strong)] focus:outline-none"
                      />
                      <div className="mt-1 text-xs text-[var(--muted)]">仅本会话生效，追加至系统提示词</div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className="mt-3 flex items-center justify-between rounded-lg bg-[var(--panel-alt)] px-2 py-1.5 text-xs text-[var(--muted)]">
          <span>最大终审返工轮数</span>
          <span className="flex items-center gap-1">
            <button type="button" onClick={() => patchRounds((effective?.max_delivery_rounds ?? 5) - 1)} className="flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">−</button>
            <span className="w-6 text-center font-mono tabular-nums text-[var(--text)]">{effective?.max_delivery_rounds ?? 5}</span>
            <button type="button" onClick={() => patchRounds((effective?.max_delivery_rounds ?? 5) + 1)} className="flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">+</button>
            {(overrides.max_delivery_rounds === undefined) && <IconCheck size={12} className="text-[var(--ok)]" />}
          </span>
        </div>
        <div className="mt-1.5 flex items-center justify-between rounded-lg bg-[var(--panel-alt)] px-2 py-1.5 text-xs text-[var(--muted)]">
          <span>方案产出后先确认再执行</span>
          <button type="button" role="switch" aria-checked={(overrides.confirm_plan ?? state.collabConfig?.confirm_plan) === true} aria-label="方案产出后先确认再执行" onClick={() => {
            const nextValue = (overrides.confirm_plan ?? state.collabConfig?.confirm_plan) === true ? undefined : true;
            const next: CollabOverrides = { ...overrides };
            if (nextValue === undefined) delete next.confirm_plan;
            else next.confirm_plan = true;
            save(next);
          }} className={`relative h-4.5 w-8 shrink-0 rounded-full transition-colors cursor-pointer ${(overrides.confirm_plan ?? state.collabConfig?.confirm_plan) === true ? "bg-[var(--accent)]" : "bg-[var(--hover)]"}`}>
            <span className={`absolute top-0.5 h-3.5 w-3.5 rounded-full bg-white transition-transform ${(overrides.confirm_plan ?? state.collabConfig?.confirm_plan) === true ? "translate-x-4" : "translate-x-0.5"}`} />
          </button>
        </div>
      </Popover>
    </>
  );
}
