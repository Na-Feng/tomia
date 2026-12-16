import { useCallback, useRef, useState } from "react";
import type { RememberRuleInput, ThreadItemRecord, ThreadRecord } from "../../types";
import { suggestApprovalRule } from "../../policy-rules";
import { store } from "../store";
import { MOD_KEY, hasOpenLayer } from "./Overlay";
import { TomiaMascot } from "./TomiaMascot";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function commandText(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
  if (Array.isArray(value) && value.every((part) => typeof part === "string")) return value.join(" ");
  return undefined;
}

function approvalParts(item: ThreadItemRecord): { detail: Record<string, unknown>; command?: string; toolName?: string; question?: string } {
  const req = asRecord(item.data.request) ?? item.data;
  const detail = asRecord(req.detail) ?? req;
  const input = asRecord(detail.input) ?? detail;
  const rawInput = asRecord(detail.rawInput);
  const command = commandText(input.command) ?? commandText(detail.command) ?? commandText(rawInput?.command);
  const toolName = [detail.tool, detail.name, detail.title, detail.method, detail.kind].find((value): value is string => typeof value === "string" && value.length > 0);
  const question = typeof detail.question === "string" ? detail.question : (typeof detail.prompt === "string" ? detail.prompt : undefined);
  return { detail, ...(command ? { command } : {}), ...(toolName ? { toolName } : {}), ...(question ? { question } : {}) };
}

export function ApprovalCard({ item, threadId, thread, queuedCount = 0 }: { item: ThreadItemRecord; threadId?: string; thread?: ThreadRecord; queuedCount?: number }) {
  const id = String(item.data.approval_id ?? "");
  const kind = String(item.data.kind ?? "permission");
  const approvalState = String(item.data.state ?? "PENDING");
  const parts = approvalParts(item);
  const suggested = suggestApprovalRule({ ...(parts.command ? { command: parts.command } : {}), ...(parts.toolName ? { toolName: parts.toolName } : {}) });
  const projectRoot = thread?.project_root ?? thread?.cwd;
  const [rememberOpen, setRememberOpen] = useState(false);
  const [pattern, setPattern] = useState(suggested?.pattern ?? "");
  const [scope, setScope] = useState<"project" | "global">(projectRoot ? "project" : "global");
  const [denyOpen, setDenyOpen] = useState(false);
  const [denyReason, setDenyReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const decision = asRecord(item.data.decision);
  const decisionReason = typeof decision?.reason === "string" ? decision.reason : undefined;

  async function runAction(action: () => Promise<void>) {
    setActionError(null);
    setSubmitting(true);
    try {
      await action();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  }

  function rememberRule(): RememberRuleInput | undefined {
    if (!suggested || !pattern.trim()) return undefined;
    return {
      scope,
      ...(scope === "project" && projectRoot ? { project_root: projectRoot } : {}),
      match_kind: suggested.match_kind,
      pattern: pattern.trim(),
    };
  }

  function saveRuleAndAllow() {
    const rule = rememberRule();
    if (!rule || submitting) return;
    void runAction(() => store.decideApproval(id, true, undefined, { remember_rule: rule }));
  }

  function denyWithReason() {
    if (!denyReason.trim() || submitting) return;
    void runAction(() => store.decideApproval(id, false, undefined, { reason: denyReason.trim() }));
  }

  const pending = approvalState === "PENDING";
  const matchKindLabel = suggested?.match_kind === "command_prefix" ? "命令前缀" : suggested?.match_kind === "command_glob" ? "命令通配" : "工具匹配";
  const shortcutRef = useRef({ pending, submitting, rememberOpen, denyOpen, kind, threadId, id, runAction });
  shortcutRef.current = { pending, submitting, rememberOpen, denyOpen, kind, threadId, id, runAction };

  const cardRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const cur = shortcutRef.current;
      if (!cur.pending || cur.submitting || cur.rememberOpen || cur.denyOpen || hasOpenLayer()) return;
      if (!(event.metaKey || event.ctrlKey)) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName)) return;
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        void cur.runAction(() => store.decideApproval(cur.id, true));
      } else if (event.key === "Enter" && event.shiftKey && cur.kind === "permission" && cur.threadId) {
        event.preventDefault();
        void cur.runAction(() => store.approveAndSwitchAuto(cur.threadId!, cur.id));
      } else if (event.key === "Backspace") {
        event.preventDefault();
        void cur.runAction(() => store.decideApproval(cur.id, false));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div ref={pending ? cardRef : undefined} id={`approval-${id}`} className={`min-w-0 max-w-full rounded-xl border bg-[var(--panel)] surface-card overflow-hidden text-ui ${pending ? "border-[var(--warn)]/30" : approvalState === "APPROVED" ? "border-[var(--ok)]/25" : approvalState === "DENIED" ? "border-[var(--err)]/25" : "border-[var(--border)]"}`}>
      <div className={`flex items-center justify-between gap-2 px-4 py-3 border-b border-[var(--border)] ${pending ? "bg-[var(--warn-soft)]/50" : approvalState === "APPROVED" ? "bg-[var(--ok-soft)]/50" : approvalState === "DENIED" ? "bg-[var(--err-soft)]/50" : ""}`}>
        <span className="flex min-w-0 items-center gap-2 font-medium text-[var(--text)]">
          <TomiaMascot name={pending ? "waiting" : approvalState === "APPROVED" ? "shield" : "alert"} size={30} />
          <span className="truncate">请求执行操作确认</span>
        </span>
        <span className={`inline-flex h-6 shrink-0 items-center rounded-full px-2 text-xs font-medium ${approvalState === "APPROVED" ? "bg-[var(--ok-soft)] text-[var(--ok)]" : approvalState === "DENIED" ? "bg-[var(--err-soft)] text-[var(--err)]" : "text-[var(--warn)]"}`}>
          {pending ? (queuedCount > 0 ? `待处理 · 后续 ${queuedCount} 项` : "待处理") : approvalState === "APPROVED" ? "已允许" : approvalState === "DENIED" ? "已拒绝" : "已超时"}
        </span>
      </div>

      <div className="p-4 space-y-3">
      {parts.command ? (
        <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded-lg border border-[var(--border)] bg-[var(--code-bg)] p-3 font-mono text-xs text-[var(--text)]">{parts.command}</pre>
      ) : parts.question ? (
        <div className="whitespace-pre-wrap text-sm">{parts.question}</div>
      ) : (
        <pre className="max-h-40 max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded-lg border border-[var(--border)] bg-[var(--code-bg)] p-3 font-mono text-xs text-[var(--text)]">{JSON.stringify(parts.detail, null, 2)}</pre>
      )}

      {!pending && approvalState === "DENIED" && decisionReason && (
        <div className="rounded-lg border border-[var(--err)]/30 bg-[var(--panel)] px-3 py-2 text-xs text-[var(--err)]">拒绝理由：{decisionReason}</div>
      )}

      {pending && (
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={() => void runAction(() => store.decideApproval(id, true))}
              className="flex h-8 items-center gap-2 rounded-lg bg-[var(--brand)] px-3 font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 hover:opacity-95 active:scale-[0.97] disabled:opacity-50 cursor-pointer"
            >
              <span>允许</span>
              <span className="font-mono text-2xs tabular-nums opacity-70">{MOD_KEY}↵</span>
            </button>
            {kind === "permission" && suggested && (
              <button
                type="button"
                disabled={submitting}
                aria-expanded={rememberOpen}
                onClick={() => setRememberOpen((value) => !value)}
                className="h-8 rounded-lg border border-[var(--border-strong)] bg-[var(--panel)] px-3 font-medium text-[var(--text)] transition-colors hover:bg-[var(--hover)] disabled:opacity-50 cursor-pointer"
              >
                始终允许
              </button>
            )}
            {kind === "permission" && threadId && (
              <button
                type="button"
                disabled={submitting}
                onClick={() => void runAction(() => store.approveAndSwitchAuto(threadId, id))}
                className="h-8 rounded-lg border border-[var(--border-strong)] bg-[var(--panel)] px-3 font-medium text-[var(--text)] transition-colors hover:bg-[var(--hover)] disabled:opacity-50 cursor-pointer"
              >
                本会话自动
              </button>
            )}
            <button
              type="button"
              disabled={submitting}
              onClick={() => void runAction(() => store.decideApproval(id, false))}
              className="flex h-8 items-center gap-2 rounded-lg border border-[var(--border-strong)] bg-[var(--panel)] px-3 font-medium text-[var(--err)] transition-colors hover:bg-[var(--err-soft)] disabled:opacity-50 cursor-pointer"
            >
              <span>拒绝</span>
              <span className="font-mono text-2xs tabular-nums opacity-70">{MOD_KEY}⌫</span>
            </button>
            <button
              type="button"
              disabled={submitting}
              aria-expanded={denyOpen}
              onClick={() => setDenyOpen((value) => !value)}
              className="h-8 rounded-lg px-2 text-xs font-medium text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-50 cursor-pointer"
            >
              附带理由拒绝
            </button>
          </div>

          {rememberOpen && suggested && (
            <div className="space-y-2 rounded-lg border border-[var(--border)] bg-[var(--panel)] p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-md bg-[var(--panel-alt)] px-2 py-1 text-xs text-[var(--muted)]">{matchKindLabel}</span>
                <span className="text-xs text-[var(--muted)]">{suggested.safe_prefix ? "将匹配同类后续命令" : "复合或高风险命令仅建议精确匹配"}</span>
              </div>
              <input
                value={pattern}
                onChange={(event) => setPattern(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); saveRuleAndAllow(); } }}
                aria-label="审批规则匹配模式"
                className="h-8 w-full rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 font-mono text-xs text-[var(--text)] focus:border-[var(--border-strong)] focus:outline-none"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] p-1">
                  {(["project", "global"] as const).map((nextScope) => (
                    <button
                      key={nextScope}
                      type="button"
                      disabled={nextScope === "project" && !projectRoot}
                      aria-pressed={scope === nextScope}
                      onClick={() => setScope(nextScope)}
                      className={`h-7 rounded-md px-3 text-xs font-medium transition-colors disabled:opacity-40 cursor-pointer ${scope === nextScope ? "bg-[var(--panel)] text-[var(--text)] surface-card" : "text-[var(--muted)] hover:text-[var(--text)]"}`}
                    >
                      {nextScope === "project" ? "仅本项目" : "全局"}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  disabled={submitting || !pattern.trim() || (scope === "project" && !projectRoot)}
                  onClick={saveRuleAndAllow}
                  className="h-8 rounded-lg bg-[var(--brand)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-95 disabled:opacity-50 cursor-pointer"
                >
                  保存规则并允许
                </button>
              </div>
            </div>
          )}

          {denyOpen && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel)] p-2">
              <input
                autoFocus
                value={denyReason}
                onChange={(event) => setDenyReason(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); denyWithReason(); } }}
                placeholder="说明拒绝原因，帮助智能体调整方案"
                aria-label="拒绝理由"
                className="h-8 min-w-56 flex-1 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 text-xs text-[var(--text)] placeholder:text-[var(--muted)] focus:border-[var(--border-strong)] focus:outline-none"
              />
              <button
                type="button"
                disabled={submitting || !denyReason.trim()}
                onClick={denyWithReason}
                className="h-8 rounded-lg border border-[var(--err)]/40 px-3 text-xs font-medium text-[var(--err)] transition-colors hover:bg-[var(--err-soft)] disabled:opacity-50 cursor-pointer"
              >
                附带理由拒绝
              </button>
            </div>
          )}
          {actionError && <div className="text-xs text-[var(--err)]">{actionError}</div>}
        </div>
      )}
      </div>
    </div>
  );
}
