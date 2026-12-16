import { useRef, useState } from "react";
import { engineBrandSlug } from "../../brands";
import { MAX_COLLAB_ROLE_INSTRUCTIONS } from "../../types";
import type { CollabRoleProfile, FusionConfig, FusionOverrides, FusionSidekickTier, ThreadRecord } from "../../types";
import { IconChevronDown, IconClose, IconFusion, IconRefresh, iconForBrand } from "../icons";
import { store, useWorkbench } from "../store";
import { ModelSelector, resolveModelDisplay } from "./ModelSelector";
import { effortTone } from "../effortUtils";
import { formatEffortLabel } from "./ComposerStatus";
import { Popover, Tooltip } from "./Overlay";

type FusionSlot = "lead" | "sidekick";

export function effectiveFusionConfig(base: FusionConfig | null, overrides: FusionOverrides): FusionConfig | null {
  if (!base) return null;
  return {
    lead: { ...base.lead, ...(overrides.lead ?? {}) },
    sidekick: { ...base.sidekick, ...(overrides.sidekick ?? {}) },
    sidekick_tier: overrides.sidekick_tier ?? base.sidekick_tier,
    max_delegation_minutes: overrides.max_delegation_minutes ?? base.max_delegation_minutes,
  };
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

export function FusionPairButton({ thread, disabled, onError }: { thread: ThreadRecord | undefined; disabled: boolean; onError: (message: string) => void }) {
  const state = useWorkbench();
  const [open, setOpen] = useState(false);
  const [activeSlot, setActiveSlot] = useState<FusionSlot | null>(null);
  const [resetting, setResetting] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const overrides = thread ? (thread.fusion_overrides ?? {}) : state.draftFusionOverrides;
  const effective = effectiveFusionConfig(state.fusionConfig, overrides);
  const hasOverrides = Boolean(overrides.lead || overrides.sidekick || overrides.sidekick_tier !== undefined || overrides.max_delegation_minutes !== undefined);

  function fail(error: unknown) {
    onError(error instanceof Error ? error.message : String(error));
  }

  function save(next: FusionOverrides) {
    const empty = !next.lead && !next.sidekick && next.sidekick_tier === undefined && next.max_delegation_minutes === undefined;
    const clean = empty ? {} : next;
    if (thread) void store.setThreadFusionOverrides(thread.id, clean).catch(fail);
    else store.setDraftFusionOverrides(clean);
  }

  function patchSlot(slot: FusionSlot, profile: CollabRoleProfile) {
    const next: FusionOverrides = { ...overrides };
    if (state.fusionConfig && profilesEqual(profile, state.fusionConfig[slot])) delete next[slot];
    else next[slot] = profile;
    save(next);
  }

  function patchTier(tier: FusionSidekickTier) {
    const next: FusionOverrides = { ...overrides };
    if (state.fusionConfig && tier === state.fusionConfig.sidekick_tier) delete next.sidekick_tier;
    else next.sidekick_tier = tier;
    save(next);
  }

  async function resetSidekick() {
    if (!thread) return;
    setResetting(true);
    try {
      await store.resetFusionSidekick(thread.id);
    } catch (error) {
      fail(error);
    } finally {
      setResetting(false);
    }
  }

  const leadDisplay = effective ? resolveModelDisplay(effective.lead, state.discovery) : null;
  const sidekickDisplay = effective ? resolveModelDisplay(effective.sidekick, state.discovery) : null;
  const leadSlug = leadDisplay?.brandSlug ?? (effective ? engineBrandSlug(effective.lead.engine) : undefined);
  const sidekickSlug = sidekickDisplay?.brandSlug ?? (effective ? engineBrandSlug(effective.sidekick.engine) : undefined);
  const LeadIcon = leadSlug ? iconForBrand(leadSlug) : IconFusion;
  const SidekickIcon = sidekickSlug ? iconForBrand(sidekickSlug) : IconFusion;
  const tooltip = effective
    ? `主控 Lead：${leadDisplay?.modelLabel} (${effective.lead.engine}) · 副手 Sidekick：${sidekickDisplay?.modelLabel} (${effective.sidekick.engine})`
    : "配置 Tandem 主控与副手模型";

  const slots: Array<{ id: FusionSlot; label: string; desc: string; placeholder: string }> = [
    { id: "lead", label: "主控 Lead", desc: "负责规划、判断、Diff 审查与用户对话", placeholder: "例：先做关键代码摸底，再派副手实现并验证" },
    { id: "sidekick", label: "副手 Sidekick", desc: "持久上下文执行多文件编辑、搜索与测试", placeholder: "例：改完后自动运行对应单测与类型检查" },
  ];

  return (
    <>
      <Tooltip content={disabled ? "回合进行中无法修改 Tandem 配对" : tooltip}>
        <button
          ref={anchorRef}
          type="button"
          aria-disabled={disabled}
          aria-label="配置 Tandem 主控与副手模型"
          onClick={() => { if (!disabled) setOpen((v) => !v); }}
          className="flex h-8 max-w-[260px] items-center gap-2 rounded-lg px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] aria-disabled:opacity-45 aria-disabled:cursor-not-allowed cursor-pointer"
        >
          {LeadIcon && <LeadIcon size={14} className="shrink-0 text-[var(--text-secondary)]" />}
          <span className="max-w-28 truncate">{leadDisplay?.modelLabel ?? "主控"}</span>
          <span className="text-xs text-[var(--muted)]">+</span>
          {SidekickIcon && <SidekickIcon size={14} className="shrink-0 text-[var(--muted)]" />}
          <span className="max-w-24 truncate text-[var(--muted)]">{sidekickDisplay?.modelLabel ?? "副手"}</span>
          {hasOverrides && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]" title="已为当前会话自定义 Tandem 配对" />}
          <IconChevronDown size={12} className="shrink-0 text-[var(--muted)]" />
        </button>
      </Tooltip>

      <Popover open={open} onClose={() => { setOpen(false); setActiveSlot(null); }} anchorRef={anchorRef} side="top" align="end" className="w-[460px] max-w-[calc(100vw-32px)] overflow-y-auto p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div>
            <div className="text-ui font-semibold text-[var(--text)]">Tandem 配对（Lead + Sidekick）</div>
            <div className="text-xs text-[var(--muted)]">修改仅作用于当前会话；两模型各自保持持久上下文缓存</div>
          </div>
          <div className="flex items-center gap-1">
            {hasOverrides && (
              <button type="button" onClick={() => save({})} className="rounded-md px-2 py-1 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">
                恢复默认
              </button>
            )}
            <button type="button" aria-label="关闭" onClick={() => { setOpen(false); setActiveSlot(null); }} className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] cursor-pointer">
              <IconClose size={14} />
            </button>
          </div>
        </div>

        {!effective ? (
          <div className="py-4 text-center text-xs text-[var(--muted)]">正在加载 Tandem 配置…</div>
        ) : (
          <div className="space-y-2">
            {slots.map((slot) => {
              const profile = effective[slot.id];
              const display = resolveModelDisplay(profile, state.discovery);
              const slug = display.brandSlug ?? engineBrandSlug(profile.engine);
              const BrandIcon = slug ? iconForBrand(slug) : undefined;
              const expanded = activeSlot === slot.id;
              const tone = effortTone(profile.effort);
              return (
                <div key={slot.id} className="rounded-xl border border-[var(--border)] bg-[var(--panel-alt)]/60">
                  <button
                    type="button"
                    onClick={() => setActiveSlot(expanded ? null : slot.id)}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-[var(--hover)] cursor-pointer"
                  >
                    <span className={`h-2 w-2 shrink-0 rounded-full ${slot.id === "lead" ? "bg-[var(--brand)]" : "bg-[var(--ok)]"}`} />
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-[var(--text)]">{slot.label}</div>
                      <div className="truncate text-xs text-[var(--muted)]">{slot.desc}</div>
                    </div>
                    {BrandIcon && <BrandIcon size={14} className="shrink-0 text-[var(--muted)]" />}
                    <span className="max-w-36 truncate font-mono text-2xs text-[var(--text-secondary)]">{display.modelLabel}</span>
                    {profile.effort && (
                      <span style={{ color: tone.color }} className="shrink-0 font-mono text-2xs">{formatEffortLabel(profile.effort)}</span>
                    )}
                    <IconChevronDown size={14} className={`shrink-0 text-[var(--muted)] transition-transform ${expanded ? "rotate-180" : ""}`} />
                  </button>
                  {expanded && (
                    <div className="space-y-2 border-t border-[var(--border)] bg-[var(--panel)] p-3">
                      <ModelSelector
                        value={profile}
                        discovery={state.discovery}
                        onChange={(next) => patchSlot(slot.id, { ...profile, ...next })}
                        onSelectComplete={() => setActiveSlot(null)}
                      />
                      <div className="border-t border-[var(--border)] pt-2">
                        <div className="mb-1 flex items-center justify-between text-xs text-[var(--muted)]">
                          <span>附加约束指令（可选）</span>
                          <span className="font-mono text-2xs tabular-nums">{(profile.instructions ?? "").length}/{MAX_COLLAB_ROLE_INSTRUCTIONS}</span>
                        </div>
                        <textarea
                          rows={2}
                          maxLength={MAX_COLLAB_ROLE_INSTRUCTIONS}
                          value={profile.instructions ?? ""}
                          placeholder={slot.placeholder}
                          onChange={(e) => patchSlot(slot.id, { ...profile, instructions: e.target.value })}
                          className="w-full resize-none rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 py-2 text-xs text-[var(--text)] placeholder:text-[var(--muted)] focus:border-[var(--border-strong)] focus:outline-none"
                        />
                      </div>
                    </div>
                  )}
                </div>
              );
            })}

            <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border)] bg-[var(--panel-alt)]/50 px-3 py-2">
              <div className="min-w-0">
                <div className="text-xs font-medium text-[var(--text)]">副手能力档位</div>
                <div className="text-xs text-[var(--muted)]">
                  {effective.sidekick_tier === "strong" ? "强力副手：允许分担探索并对方案提出异议" : "标准副手：由主控先摸底并下发详尽简报"}
                </div>
              </div>
              <div className="inline-flex shrink-0 rounded-lg border border-[var(--border)] bg-[var(--panel)] p-1 text-xs">
                {([{ id: "standard" as const, label: "标准" }, { id: "strong" as const, label: "强力" }]).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => patchTier(opt.id)}
                    className={`rounded-md px-2 py-1 font-medium transition-colors cursor-pointer ${effective.sidekick_tier === opt.id ? "bg-[var(--hover)] text-[var(--text)]" : "text-[var(--muted)] hover:text-[var(--text)]"}`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 pt-1 text-xs text-[var(--muted)]">
              <button
                type="button"
                onClick={() => { setOpen(false); store.openSettings("fusion"); }}
                className="font-medium text-[var(--link)] transition-colors hover:underline cursor-pointer"
              >
                前往设置修改全局默认配对
              </button>
              {thread?.fusion_sidekick_session_ref && (
                <button
                  type="button"
                  disabled={resetting}
                  onClick={() => void resetSidekick()}
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-45 cursor-pointer"
                >
                  <IconRefresh size={12} className={resetting ? "animate-spin" : ""} />
                  <span>重置副手缓存</span>
                </button>
              )}
            </div>
          </div>
        )}
      </Popover>
    </>
  );
}
