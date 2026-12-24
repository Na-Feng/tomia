import { useEffect, useMemo, useRef, useState } from "react";
import type { ApprovalRule, ApprovalRuleMatchKind, ApprovalRuleScope, PolicySpec } from "../../types";
import { rpc } from "../api";
import { store, useWorkbench } from "../store";
import { IconAdd, IconSectionClosed, IconSectionOpen, IconTrash } from "../icons";
import { SegmentedControl, SettingsPageHeader, SettingsRow, SettingsSection, UnsavedChangesBar, type SettingsGuardHandle } from "./SettingsPrimitives";

interface PolicySnapshot {
  policy: PolicySpec;
  file_exists: boolean;
  rules: ApprovalRule[];
}

function lines(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter(Boolean);
}

function textOf(values: string[]): string {
  return values.join("\n");
}

const matchKindLabels: Record<ApprovalRuleMatchKind, string> = {
  command_prefix: "命令前缀",
  command_glob: "命令通配",
  tool: "工具",
};

function PolicyTextArea({ label, description, value, rows, onChange }: {
  label: string;
  description: string;
  value: string;
  rows: number;
  onChange: (value: string) => void;
}) {
  return (
    <label className="block">
      <span className="text-ui font-medium text-[var(--text)]">{label}</span>
      <span className="mt-1 block text-xs text-[var(--muted)]">{description}</span>
      <textarea
        value={value}
        onChange={(event) => onChange(event.target.value)}
        rows={rows}
        className="mt-2 w-full rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 py-2 font-mono text-xs leading-5 focus:border-[var(--border-strong)] focus:outline-none"
      />
    </label>
  );
}

export function PolicySettingsTab({ registerGuard }: { registerGuard?: (handle: SettingsGuardHandle | null) => void }) {
  const state = useWorkbench();
  const [snapshot, setSnapshot] = useState<PolicySnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const [ruleError, setRuleError] = useState<string>();
  const [allowText, setAllowText] = useState("");
  const [denyText, setDenyText] = useState("");
  const [protectedText, setProtectedText] = useState("");
  const [domainsText, setDomainsText] = useState("");
  const [unknownCommand, setUnknownCommand] = useState<PolicySpec["approval"]["unknown_command"]>("escalate");
  const [timeoutAfter, setTimeoutAfter] = useState("30m");
  const [timeoutThen, setTimeoutThen] = useState<PolicySpec["approval"]["human_timeout"]["then"]>("deny");
  const [newPattern, setNewPattern] = useState("");
  const [newKind, setNewKind] = useState<ApprovalRuleMatchKind>("command_prefix");
  const [newAction, setNewAction] = useState<"allow" | "deny">("allow");
  const [newScope, setNewScope] = useState<ApprovalRuleScope>("project");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const snapshotRef = useRef(snapshot);
  const dirtyRef = useRef(false);
  snapshotRef.current = snapshot;

  function resetForm(policy: PolicySpec) {
    setAllowText(textOf(policy.commands.allow));
    setDenyText(textOf(policy.commands.deny));
    setProtectedText(textOf(policy.paths.protected));
    setDomainsText(textOf(policy.network.allow_domains));
    setUnknownCommand(policy.approval.unknown_command);
    setTimeoutAfter(policy.approval.human_timeout.after);
    setTimeoutThen(policy.approval.human_timeout.then);
  }

  async function load(resetPolicyForm = true) {
    const next = await rpc<PolicySnapshot>("policy.get");
    setSnapshot(next);
    if (resetPolicyForm) resetForm(next.policy);
    setLoading(false);
  }

  useEffect(() => {
    void load().catch((err: unknown) => {
      setError(err instanceof Error ? err.message : String(err));
      setLoading(false);
    });
  }, []);

  const draft = useMemo<PolicySpec | null>(() => {
    if (!snapshot) return null;
    return {
      commands: { allow: lines(allowText), deny: lines(denyText) },
      network: { allow_domains: lines(domainsText) },
      paths: { protected: lines(protectedText) },
      approval: {
        ...snapshot.policy.approval,
        unknown_command: unknownCommand,
        human_timeout: { after: timeoutAfter.trim() || "30m", then: timeoutThen },
      },
    };
  }, [snapshot, allowText, denyText, domainsText, protectedText, unknownCommand, timeoutAfter, timeoutThen]);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const dirty = Boolean(draft && snapshot && JSON.stringify(draft) !== JSON.stringify(snapshot.policy));
  dirtyRef.current = dirty;

  useEffect(() => {
    store.setSettingsDirty(dirty);
  }, [dirty]);

  useEffect(() => () => store.setSettingsDirty(false), []);

  async function save(): Promise<boolean> {
    const current = draftRef.current;
    if (!current) return false;
    setSaving(true);
    setError(undefined);
    setMessage(undefined);
    try {
      const next = await rpc<PolicySnapshot>("policy.save", { policy: current });
      setSnapshot(next);
      resetForm(next.policy);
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
    if (snapshotRef.current) resetForm(snapshotRef.current.policy);
    setError(undefined);
    setMessage(undefined);
  }

  useEffect(() => {
    if (!registerGuard) return;
    registerGuard({ isDirty: () => dirtyRef.current, save, discard });
    return () => registerGuard(null);
  }, [registerGuard]);

  async function mutateRules(action: () => Promise<unknown>) {
    setRuleError(undefined);
    try {
      await action();
      await load(false);
    } catch (err) {
      setRuleError(err instanceof Error ? err.message : String(err));
    }
  }

  function addRule() {
    if (!newPattern.trim()) return;
    void mutateRules(async () => {
      await rpc("policy.rules.add", {
        pattern: newPattern,
        match_kind: newKind,
        action: newAction,
        scope: newScope,
        ...(newScope === "project" ? { project_root: currentProjectRoot } : {}),
      });
      setNewPattern("");
    });
  }

  const activeThread = state.activeKind === "thread" && state.activeThreadId ? state.threads.find((thread) => thread.id === state.activeThreadId) : undefined;
  const currentProjectRoot = activeThread?.project_root ?? activeThread?.cwd ?? state.project;

  const sortedRules = useMemo(() => {
    return [...(snapshot?.rules ?? [])].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.scope.localeCompare(b.scope) || a.pattern.localeCompare(b.pattern));
  }, [snapshot?.rules]);

  if (loading) return <div className="text-ui text-[var(--muted)]">正在加载审批策略…</div>;
  if (!snapshot) return <div className="rounded-xl border border-[var(--err)]/30 bg-[var(--err-soft)] px-4 py-3 text-ui text-[var(--err)]">{error ?? "审批策略加载失败"}</div>;

  const enabledCount = snapshot.rules.filter((rule) => rule.enabled).length;
  const unknownLabel = unknownCommand === "escalate" ? "询问" : unknownCommand === "allow" ? "允许" : "拒绝";

  return (
    <div>
      <SettingsPageHeader
        title="审批与策略"
        description="管理审批记忆与全局安全边界。"
        action={currentProjectRoot ? (
          <span title={currentProjectRoot} className="inline-flex h-7 max-w-56 items-center truncate rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-2.5 font-mono text-xs text-[var(--muted)]">
            {currentProjectRoot.split(/[\\/]/).filter(Boolean).at(-1) ?? currentProjectRoot}
          </span>
        ) : undefined}
      />
      <div className="space-y-5">
        <SettingsSection title="审批记忆" description="拒绝规则永远优先，项目规则仅在该目录生效。">
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
            <div className="text-ui text-[var(--text-secondary)]">
              {snapshot.rules.length === 0 ? "暂无规则" : `${enabledCount} 条启用 / ${snapshot.rules.length} 条规则`}
            </div>
            <div className="flex items-center gap-2 text-xs text-[var(--muted)]">
              <span className="rounded-full bg-[var(--ok-soft)] px-2 py-1 text-[var(--ok)]">允许</span>
              <span className="rounded-full bg-[var(--err-soft)] px-2 py-1 text-[var(--err)]">拒绝优先</span>
            </div>
          </div>
          <div className="divide-y divide-[var(--border)]">
            {sortedRules.length === 0 && <div className="px-4 py-5 text-center text-xs text-[var(--muted)]">在审批卡片选择“记住规则”后，可在这里统一撤回或停用</div>}
            {sortedRules.map((rule) => (
              <div key={rule.id} className="flex flex-wrap items-center gap-2 px-4 py-3">
                <span className={`rounded-full px-2 py-1 text-xs font-medium ${rule.action === "allow" ? "bg-[var(--ok-soft)] text-[var(--ok)]" : "bg-[var(--err-soft)] text-[var(--err)]"}`}>{rule.action === "allow" ? "允许" : "拒绝"}</span>
                <span className="rounded-full bg-[var(--panel-alt)] px-2 py-1 text-xs text-[var(--muted)]">{rule.scope === "global" ? "全局" : "项目"}</span>
                <span className="rounded-full bg-[var(--panel-alt)] px-2 py-1 text-xs text-[var(--muted)]">{matchKindLabels[rule.match_kind]}</span>
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-[var(--text)]">{rule.pattern}</code>
                <label className="flex items-center gap-2 text-xs text-[var(--muted)]">
                  <input
                    type="checkbox"
                    checked={rule.enabled}
                    onChange={(event) => void mutateRules(() => rpc("policy.rules.update", { id: rule.id, enabled: event.target.checked }))}
                    className="h-4 w-4 cursor-pointer"
                  />
                  启用
                </label>
                <button
                  type="button"
                  aria-label={confirmDeleteId === rule.id ? "确认删除审批规则" : "删除审批规则"}
                  onBlur={() => setConfirmDeleteId((id) => (id === rule.id ? null : id))}
                  onClick={() => {
                    if (confirmDeleteId === rule.id) {
                      setConfirmDeleteId(null);
                      void mutateRules(() => rpc("policy.rules.delete", { id: rule.id }));
                    } else {
                      setConfirmDeleteId(rule.id);
                    }
                  }}
                  className={`flex h-7 items-center justify-center gap-1 rounded-md px-2 text-xs transition-colors cursor-pointer ${confirmDeleteId === rule.id ? "bg-[var(--err-soft)] text-[var(--err)] font-medium" : "text-[var(--muted)] hover:bg-[var(--err-soft)] hover:text-[var(--err)]"}`}
                >
                  <IconTrash size={14} />
                  {confirmDeleteId === rule.id && <span>确认</span>}
                </button>
                {rule.scope === "project" && rule.project_root ? <div className="w-full truncate pl-1 font-mono text-2xs text-[var(--muted)]">{rule.project_root}</div> : null}
              </div>
            ))}
          </div>
          <div className="space-y-2 px-4 py-3">
            <div className="text-ui font-medium text-[var(--text)]">添加规则</div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                value={newPattern}
                onChange={(event) => setNewPattern(event.target.value)}
                placeholder="npm test 或 Read"
                aria-label="新规则匹配模式"
                className="h-8 min-w-56 flex-1 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 font-mono text-xs focus:border-[var(--border-strong)] focus:outline-none"
              />
              <select value={newKind} onChange={(event) => setNewKind(event.target.value as ApprovalRuleMatchKind)} aria-label="匹配方式" className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-xs focus:border-[var(--border-strong)] focus:outline-none">
                <option value="command_prefix">命令前缀</option>
                <option value="command_glob">命令通配</option>
                <option value="tool">工具</option>
              </select>
              <select value={newAction} onChange={(event) => setNewAction(event.target.value as "allow" | "deny")} aria-label="规则动作" className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-xs focus:border-[var(--border-strong)] focus:outline-none">
                <option value="allow">允许</option>
                <option value="deny">拒绝</option>
              </select>
              <select value={newScope} onChange={(event) => setNewScope(event.target.value as ApprovalRuleScope)} aria-label="规则范围" className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-xs focus:border-[var(--border-strong)] focus:outline-none">
                <option value="project">仅当前项目</option>
                <option value="global">全局</option>
              </select>
              <button
                type="button"
                disabled={!newPattern.trim()}
                onClick={addRule}
                className="flex h-8 items-center gap-1 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-95 disabled:opacity-45 cursor-pointer"
              >
                <IconAdd size={14} />
                添加
              </button>
            </div>
            <div className="truncate text-xs text-[var(--muted)]">项目规则绑定目录：<code className="font-mono">{currentProjectRoot}</code></div>
            {ruleError && <div className="text-xs text-[var(--err)]">{ruleError}</div>}
          </div>
        </SettingsSection>

        <SettingsSection title="基础安全策略" description="全局硬边界，对所有绑定目录生效。">
          <div className="px-4 py-3">
            <button
              type="button"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((open) => !open)}
              className="flex min-h-9 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors hover:bg-[var(--hover)] cursor-pointer"
            >
              {advancedOpen ? <IconSectionClosed size={12} className="shrink-0 text-[var(--muted)]" /> : <IconSectionOpen size={12} className="shrink-0 text-[var(--muted)]" />}
              <span className="min-w-0 flex-1 text-ui font-medium text-[var(--text)]">编辑 .tomia/policy.yaml</span>
              <span className="shrink-0 rounded-full bg-[var(--panel-alt)] px-2 py-1 text-xs text-[var(--muted)]">未知命令：{unknownLabel}</span>
              <span className="hidden shrink-0 rounded-full bg-[var(--panel-alt)] px-2 py-1 text-xs text-[var(--muted)] sm:inline">受保护路径 {lines(protectedText).length}</span>
            </button>
          </div>
          {advancedOpen ? (
            <>
              <div className="px-4 py-3">
                <div className="mb-3 rounded-lg border border-[var(--warn)]/30 bg-[var(--warn-soft)] px-3 py-2 text-xs text-[var(--warn)]">
                  这是全局硬边界，不是当前选中项目的独立配置；过严的网络或路径规则会同时影响交互会话、Ensemble 与流水线。
                </div>
                <div className="grid gap-3 md:grid-cols-2">
                  <PolicyTextArea label="允许命令" description="每行一个通配模式" value={allowText} rows={4} onChange={(value) => { setMessage(undefined); setError(undefined); setAllowText(value); }} />
                  <PolicyTextArea label="拒绝命令" description="优先于允许规则" value={denyText} rows={4} onChange={(value) => { setMessage(undefined); setError(undefined); setDenyText(value); }} />
                  <PolicyTextArea label="受保护路径" description="无法被允许规则绕过" value={protectedText} rows={3} onChange={(value) => { setMessage(undefined); setError(undefined); setProtectedText(value); }} />
                  <PolicyTextArea label="允许网络域名" description="其他域名会被拒绝" value={domainsText} rows={3} onChange={(value) => { setMessage(undefined); setError(undefined); setDomainsText(value); }} />
                </div>
              </div>
              <SettingsRow label="未知命令默认行为">
                <SegmentedControl value={unknownCommand} options={[{ id: "escalate" as const, label: "询问" }, { id: "allow" as const, label: "允许" }, { id: "deny" as const, label: "拒绝" }]} onChange={(value) => { setMessage(undefined); setUnknownCommand(value); }} />
              </SettingsRow>
              {unknownCommand === "allow" ? <div className="px-4 py-2 text-xs text-[var(--warn)]">允许未知命令会显著降低安全性，仅建议在隔离测试环境使用。</div> : null}
              <SettingsRow label="人工审批超时">
                <select value={timeoutAfter} onChange={(event) => { setMessage(undefined); setTimeoutAfter(event.target.value); }} aria-label="人工审批超时时长" className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-xs focus:border-[var(--border-strong)] focus:outline-none">
                  {["30s", "2m", "5m", "30m", "1h"].map((value) => <option key={value} value={value}>{value}</option>)}
                </select>
              </SettingsRow>
              <SettingsRow label="超时后行为">
                <SegmentedControl value={timeoutThen} options={[{ id: "deny" as const, label: "拒绝" }, { id: "allow" as const, label: "允许" }, { id: "wait" as const, label: "等待" }]} onChange={(value) => { setMessage(undefined); setTimeoutThen(value); }} />
              </SettingsRow>
            </>
          ) : null}
        </SettingsSection>
      </div>
      <UnsavedChangesBar dirty={dirty} saving={saving} message={message} error={error} onDiscard={discard} onSave={save} />
    </div>
  );
}
