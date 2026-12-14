import { useState } from "react";
import { engineBrandSlug } from "../../brands";
import type { AcceptanceItem, CollabRoleId, CollabRoleUsage, CollabRunRecord, CollabTaskState, DeliveryCheckResult, DeliveryVerdict, PlanBundle, ReviewFinding, ReviewVerdict, ThreadItemRecord, ThreadRecord } from "../../types";
import { IconChevronRight, IconCollab, IconDone, IconExpand, IconFailed, IconPlay, IconSpinner, IconStepPending, iconForBrand } from "../icons";
import { formatSmartDuration, formatTokenCount } from "../formatUtils";
import { store } from "../store";
import { MarkdownView } from "./MarkdownView";
import { Collapse } from "./Overlay";
import { TomiaMascot } from "./TomiaMascot";

const ROLE_LABELS: Record<CollabRoleId, string> = {
  analyst: "需求确认者",
  executor: "执行者",
  reviewer: "审查者",
  deliverer: "交付者",
};

const ROLE_COLOR: Record<CollabRoleId, string> = {
  analyst: "var(--role-analyst)",
  executor: "var(--role-executor)",
  reviewer: "var(--role-reviewer)",
  deliverer: "var(--role-deliverer)",
};

function rec(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function statusText(run: CollabRunRecord): { text: string; cls: string } {
  if (run.phase === "COMPLETED") return { text: "终审通过", cls: "bg-[var(--ok-soft)] text-[var(--ok)]" };
  if (run.phase === "FAILED_DELIVERY") return { text: "终审未通过", cls: "bg-[var(--err-soft)] text-[var(--err)]" };
  if (run.phase === "CANCELLED") return { text: run.recoverable ? "协作中断 · 可恢复" : "已中断", cls: "bg-[var(--warn-soft)] text-[var(--warn)]" };
  if (run.phase === "ERROR") return { text: "协作异常", cls: "bg-[var(--err-soft)] text-[var(--err)]" };
  if (run.phase === "ANALYZING") return { text: "方案确认中", cls: "bg-[var(--panel-alt)] text-[var(--text-secondary)]" };
  return { text: "协作运行中", cls: "bg-[var(--panel-alt)] text-[var(--text-secondary)]" };
}

export function CollabProgressBar({ thread, run }: { thread: ThreadRecord; run: CollabRunRecord }) {
  const [open, setOpen] = useState(false);
  const done = run.tasks.filter((task) => task.status === "DONE").length;
  const total = run.tasks.length;
  const current = run.tasks[run.current_task_index];
  const status = statusText(run);
  const taskText = total ? `任务 ${done}/${total}` : "任务 0/0";
  const active = run.phase === "EXECUTING" && current ? `${current.spec.id} 执行中` : run.phase === "REVIEWING" && current ? `${current.spec.id} 审查中` : "";
  const latest = run.delivery_history.at(-1)?.verdict.checklist ?? [];
  return (
    <div className="shrink-0 border-b border-[var(--border)] bg-[var(--panel)]/85 px-4 py-2.5 md:px-8">
      <div className="mx-auto max-w-3xl">
        <div className="flex min-h-8 items-center gap-2 text-xs text-[var(--text-secondary)]">
          <IconCollab size={14} className="shrink-0 text-[var(--muted)]" />
          <span className="flex items-center gap-1">{run.plan ? <IconDone size={12} className="text-[var(--ok)]" /> : run.phase === "ANALYZING" ? <IconSpinner size={12} className="shrink-0 animate-spin text-[var(--link)]" /> : <IconStepPending size={12} className="shrink-0 text-[var(--muted)]" />}方案</span>
          <span className={`h-px w-4 ${run.plan ? "bg-[var(--ok)]" : "bg-[var(--border-strong)]"}`} />
          <span className="flex items-center gap-1">{active ? <span className="h-1.5 w-1.5 rounded-full bg-[var(--link)] animate-pulse" /> : done === total && total > 0 ? <IconDone size={12} className="text-[var(--ok)]" /> : null}{taskText}{active ? ` · ${active}` : ""}</span>
          <span className={`h-px w-4 ${done === total && total > 0 ? "bg-[var(--ok)]" : "bg-[var(--border-strong)]"}`} />
          <span className="flex items-center gap-1">{run.phase === "DELIVERING" ? <span className="h-1.5 w-1.5 rounded-full bg-[var(--link)] animate-pulse" /> : null}终审 第{run.delivery_round}次{run.rework_round > 0 ? ` · 返工 ${run.rework_round}/${run.config_snapshot.max_delivery_rounds}` : ""}</span>
          <span className={`ml-1 rounded-full px-2 py-0.5 font-medium ${status.cls}`}>{status.text}</span>
          {run.recoverable && (
            <button type="button" onClick={() => void store.resumeCollab(thread.id)} className="flex h-6 items-center gap-1 rounded-md px-1.5 font-medium text-[var(--warn)] transition-colors hover:bg-[var(--warn-soft)] cursor-pointer">
              <IconPlay size={12} />继续协作
            </button>
          )}
          <button type="button" aria-label="展开协作详情" onClick={() => setOpen((value) => !value)} className="ml-auto flex h-6 w-6 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">
            <IconChevronRight size={12} className={`transition-transform duration-160 ${open ? "rotate-90" : ""}`} />
          </button>
        </div>
        <Collapse open={open}>
          <div className="grid gap-2 pb-2 md:grid-cols-2">
            <section className="rounded-lg border border-[var(--border)] bg-[var(--panel)] p-2 surface-card">
              <div className="mb-1 text-xs font-medium text-[var(--muted)]">串行任务</div>
              <div className="max-h-40 space-y-1 overflow-y-auto">
                {run.tasks.map((task) => <TaskRow key={`${task.spec.id}-${task.round}`} task={task} />)}
                {run.tasks.length === 0 && <div className="text-xs text-[var(--muted)]">等待方案拆解</div>}
              </div>
            </section>
            <section className="rounded-lg border border-[var(--border)] bg-[var(--panel)] p-2 surface-card">
              <div className="mb-1 text-xs font-medium text-[var(--muted)]">验收项</div>
              <div className="max-h-40 space-y-1 overflow-y-auto">
                {(run.plan?.acceptance_criteria ?? []).map((item) => {
                  const check = latest.find((row) => row.id === item.id);
                  return <AcceptanceRow key={item.id} item={item} check={check} />;
                })}
                {!run.plan && <div className="text-xs text-[var(--muted)]">等待验收清单</div>}
              </div>
            </section>
          </div>
        </Collapse>
      </div>
    </div>
  );
}

function TaskRow({ task }: { task: CollabTaskState }) {
  const unsolved = task.unsolved_findings?.length ?? 0;
  const color = task.status === "DONE" ? "text-[var(--ok)]" : task.status === "FAILED" ? "text-[var(--err)]" : task.status === "PENDING" ? "text-[var(--muted)]" : "text-[var(--warn)]";
  return (
    <div className="flex items-center gap-1.5 text-xs">
      {task.status === "DONE" ? <IconDone size={12} className={color} /> : task.status === "FAILED" ? <IconFailed size={12} className={color} /> : task.status === "PENDING" ? <IconStepPending size={12} className={`shrink-0 ${color}`} /> : <IconSpinner size={12} className={`${color} animate-spin`} />}
      <span className="shrink-0 font-mono tabular-nums text-[var(--muted)]">{task.spec.id}</span>
      {task.round > 0 && <span className="rounded-full bg-[var(--warn-soft)] px-1 text-2xs font-mono tabular-nums text-[var(--warn)]">返工{task.round}</span>}
      <span className="min-w-0 flex-1 truncate">{task.spec.title}</span>
      <span className="shrink-0 text-[var(--muted)]">审查{task.review_rounds}{unsolved ? ` · 未解${unsolved}` : ""}</span>
    </div>
  );
}

function AcceptanceRow({ item, check }: { item: AcceptanceItem; check?: DeliveryCheckResult }) {
  const cls = check?.status === "PASS" ? "text-[var(--ok)]" : check?.status === "FAIL" ? "text-[var(--err)]" : "text-[var(--muted)]";
  return (
    <div className="flex items-center gap-1.5 text-xs">
      <span className={`shrink-0 font-mono tabular-nums ${cls}`}>{item.id}</span>
      <span className="min-w-0 flex-1 truncate">{item.title}</span>
      <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-2xs font-mono tabular-nums ${cls}`}>{check?.status ?? "待验"}</span>
    </div>
  );
}

function cardKindLabel(kind: string): string {
  return kind === "plan" ? "方案" : kind === "review" ? "审查" : kind === "delivery" ? "终审" : "执行";
}

export function CollabRoleBadge({ item }: { item: ThreadItemRecord }) {
  const collab = rec(item.data.collab);
  const role = String(collab.role ?? item.data.role ?? "") as CollabRoleId;
  const slug = engineBrandSlug(String(collab.engine ?? item.data.engine ?? "") as never);
  const BrandIcon = slug ? iconForBrand(slug) : undefined;
  const taskId = String(collab.task_id ?? item.data.task_id ?? "");
  const model = String(collab.model ?? item.data.model ?? "");
  const roleColor = ROLE_COLOR[role] ?? "var(--border-strong)";
  return (
    <div
      className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] px-2 text-xs text-[var(--text-secondary)]"
      style={{ borderColor: `color-mix(in srgb, ${roleColor} 35%, var(--border))`, backgroundColor: `color-mix(in srgb, ${roleColor} 8%, var(--panel))` }}
    >
      <span className="h-4 w-0.5 shrink-0 rounded-full" style={{ background: roleColor }} />
      <TomiaMascot role={role} size={20} className="rounded-md" />
      <span className="font-medium text-[var(--text)]">{ROLE_LABELS[role] ?? String(item.data.role_label ?? role)}</span>
      {taskId && <span className="rounded-full bg-[var(--panel)] px-1.5 py-0.5 font-mono text-2xs tabular-nums text-[var(--muted)]">{taskId}</span>}
      {model && (
        <span className="flex min-w-0 items-center gap-1">
          {BrandIcon && <BrandIcon size={12} className="shrink-0 text-[var(--muted)]" />}
          <span className="min-w-0 truncate font-mono text-2xs tabular-nums text-[var(--muted)]">{model}</span>
        </span>
      )}
      <span className="ml-auto rounded-full bg-[var(--panel)] px-1.5 py-0.5 text-2xs font-mono tabular-nums text-[var(--muted)]">{cardKindLabel(String(item.data.card_kind ?? ""))}</span>
    </div>
  );
}

export function CollabCard({ item, thread, anchorPrefix }: { item: ThreadItemRecord; thread?: ThreadRecord; anchorPrefix: string }) {
  const kind = String(item.data.card_kind ?? "");
  if (kind === "plan") return <CollabPlanCard item={item} anchorPrefix={anchorPrefix} />;
  if (kind === "review") return <CollabReviewCard item={item} />;
  if (kind === "delivery") return <CollabDeliveryCard item={item} thread={thread} anchorPrefix={anchorPrefix} />;
  return null;
}

export function CollabPlanCard({ item, anchorPrefix }: { item: ThreadItemRecord; anchorPrefix: string }) {
  const [open, setOpen] = useState(false);
  const plan = rec(item.data.plan) as unknown as PlanBundle;
  const ac = Array.isArray(plan.acceptance_criteria) ? plan.acceptance_criteria.length : 0;
  const tasks = Array.isArray(plan.tasks) ? plan.tasks.length : 0;
  return (
    <section className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4 surface-card">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <TomiaMascot name="idea" size={30} />
          <div>
            <div className="font-medium">落地方案与清单</div>
            <div className="mt-0.5 text-xs text-[var(--muted)]">验收项 {ac} 条 · 串行任务 {tasks} 项</div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button type="button" onClick={() => store.openInspectorDoc({ kind: "collab_doc", threadId: item.thread_id, itemSeq: item.seq, title: "落地方案与清单" })} className="flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">
            <IconExpand size={12} />
            <span>在侧栏打开</span>
          </button>
          <button type="button" onClick={() => setOpen((value) => !value)} className="flex h-7 items-center rounded-md px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">{open ? "收起方案" : "展开完整方案"}</button>
        </div>
      </div>
      <Collapse open={open}>
        <div className="mt-3 space-y-3 border-t border-[var(--border)] pt-3 text-ui">
          {plan.assumptions?.length > 0 && <div><div className="mb-1 text-xs font-medium text-[var(--muted)]">关键假设</div><ul className="list-disc space-y-0.5 pl-4 text-xs">{plan.assumptions.map((row, index) => <li key={index}>{row}</li>)}</ul></div>}
          <div><div className="mb-1 text-xs font-medium text-[var(--muted)]">验收项</div><ul className="space-y-0.5 text-xs">{plan.acceptance_criteria?.map((row) => <li key={row.id}><span className="font-mono tabular-nums text-[var(--muted)]">{row.id}</span> {row.title}</li>)}</ul></div>
          <div><div className="mb-1 text-xs font-medium text-[var(--muted)]">串行任务</div><ul className="space-y-0.5 text-xs">{plan.tasks?.map((row) => <li key={row.id}><span className="font-mono tabular-nums text-[var(--muted)]">{row.id}</span> {row.title}</li>)}</ul></div>
          <MarkdownView text={String(item.data.text ?? plan.spec_markdown ?? "")} anchorPrefix={anchorPrefix} />
        </div>
      </Collapse>
    </section>
  );
}

export function CollabReviewCard({ item }: { item: ThreadItemRecord }) {
  const [open, setOpen] = useState(false);
  const verdict = rec(item.data.verdict) as unknown as ReviewVerdict;
  const findings = Array.isArray(verdict.findings) ? verdict.findings : [];
  const passed = findings.filter((finding) => finding.severity === "blocker" || finding.severity === "major").length === 0;
  const round = Number(item.data.review_round ?? 1);
  const max = Number(item.data.max_task_review_rounds ?? 3);
  return (
    <section className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4 surface-card">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2">
          <TomiaMascot role="reviewer" size={28} />
          <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${passed ? "bg-[var(--ok-soft)] text-[var(--ok)]" : "bg-[var(--warn-soft)] text-[var(--warn)]"}`}>{passed ? "审查通过" : `打回修改 · 第 ${round}/${max} 轮`}</span>
        </span>
        {findings.length > 0 && <button type="button" onClick={() => setOpen((value) => !value)} className="flex h-7 items-center rounded-md px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">{open ? "收起问题" : `查看 ${findings.length} 条问题`}</button>}
      </div>
      <div className="mt-2 text-ui">{verdict.summary ?? String(item.data.text ?? "")}</div>
      <Collapse open={open}>
        <div className="mt-3 space-y-2 border-t border-[var(--border)] pt-3">
          {findings.map((finding, index) => <FindingRow key={`${finding.file}-${finding.line}-${index}`} finding={finding} />)}
        </div>
      </Collapse>
    </section>
  );
}

function FindingRow({ finding }: { finding: ReviewFinding }) {
  const cls = finding.severity === "blocker" ? "bg-[var(--err-soft)] text-[var(--err)]" : finding.severity === "major" ? "bg-[var(--warn-soft)] text-[var(--warn)]" : "bg-[var(--panel)] text-[var(--muted)]";
  const edge = finding.severity === "blocker" ? "border-[var(--err)]/25" : finding.severity === "major" ? "border-[var(--warn)]/25" : "border-[var(--border)]";
  return (
    <div className={`rounded-lg border ${edge} bg-[var(--panel)] p-2 text-xs`}>
      <div className="flex items-center gap-1.5">
        <span className={`rounded-full px-1.5 py-0.5 font-medium ${cls}`}>{finding.severity}</span>
        <span className="font-mono tabular-nums text-[var(--muted)]">{finding.file}{finding.line ? `:${finding.line}` : ""}</span>
        <span className="min-w-0 flex-1 truncate font-medium">{finding.title}</span>
      </div>
      {finding.detail && <div className="mt-1 whitespace-pre-wrap text-[var(--text-secondary)]">{finding.detail}</div>}
      {finding.suggestion && <div className="mt-1 text-[var(--muted)]">建议：{finding.suggestion}</div>}
    </div>
  );
}

export function CollabDeliveryCard({ item, thread, anchorPrefix }: { item: ThreadItemRecord; thread?: ThreadRecord; anchorPrefix: string }) {
  const verdict = rec(item.data.verdict) as unknown as DeliveryVerdict;
  const final = item.data.is_final === true;
  const passed = item.data.passed === true;
  const round = Number(item.data.delivery_round ?? 1);
  const max = Number(item.data.max_delivery_rounds ?? 5);
  const badge = passed
    ? { text: "终审通过交付报告", cls: "bg-[var(--ok-soft)] text-[var(--ok)]" }
    : final
      ? { text: "终审未通过报告（已达返工上限）", cls: "bg-[var(--err-soft)] text-[var(--err)]" }
      : { text: `终审未通过 · 进入第 ${Number(item.data.rework_round ?? round)} 轮返工`, cls: "bg-[var(--warn-soft)] text-[var(--warn)]" };
  const usage = rec(item.data.role_usage) as Partial<Record<CollabRoleId, CollabRoleUsage>>;
  const idleCollab = thread && thread.status === "IDLE" && thread.interaction_mode === "collab";
  return (
    <section className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4 surface-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-2">
          <TomiaMascot name={passed ? "crown" : final ? "alert" : "thinking-talk"} size={32} />
          <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${badge.cls}`}>{badge.text}</span>
        </span>
        <span className="flex items-center gap-2">
          <button type="button" onClick={() => store.openInspectorDoc({ kind: "collab_doc", threadId: item.thread_id, itemSeq: item.seq, title: passed ? "终审通过交付报告" : final ? "终审未通过报告" : `终审报告 · 第 ${round} 次` })} className="flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">
            <IconExpand size={12} />
            <span>在侧栏打开</span>
          </button>
          <span className="text-xs font-mono tabular-nums text-[var(--muted)]">第 {round} 次终审 · 返工 {Number(item.data.rework_round ?? 0)}/{max}</span>
        </span>
      </div>
      <div className="mt-3 overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--panel)]">
        {(verdict.checklist ?? []).map((check) => (
          <div key={check.id} className="grid grid-cols-[3rem_minmax(0,1fr)_3.5rem] items-center gap-2 border-b border-[var(--border)] px-2 py-1.5 text-xs last:border-b-0">
            <span className="font-mono tabular-nums text-[var(--muted)]">{check.id}</span>
            <span className="min-w-0">
              <span className="block truncate font-medium">{check.title}</span>
              <span className="block truncate text-[var(--muted)]">{check.evidence}</span>
            </span>
            <span className={check.status === "PASS" ? "text-[var(--ok)]" : "text-[var(--err)]"}>{check.status}</span>
          </div>
        ))}
      </div>
      <div className="mt-3"><MarkdownView text={String(item.data.text ?? verdict.conclusion_markdown ?? "")} anchorPrefix={anchorPrefix} /></div>
      {final && <RoleUsageTable usage={usage} />}
      {final && idleCollab && (
        <button type="button" onClick={() => thread && void store.setThreadInteractionMode(thread.id, "code")} className="mt-3 flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--panel)] px-3 text-xs font-medium transition-colors hover:bg-[var(--hover)] cursor-pointer">
          切回编码接管
        </button>
      )}
    </section>
  );
}

export function RoleUsageTable({ usage }: { usage: Partial<Record<CollabRoleId, CollabRoleUsage>> }) {
  const rows = (Object.keys(ROLE_LABELS) as CollabRoleId[]).filter((role) => usage[role]?.turns);
  if (rows.length === 0) return null;
  return (
    <div className="mt-3 overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--panel)]">
      <div className="grid grid-cols-[5rem_1fr_1fr_1fr] gap-2 border-b border-[var(--border)] bg-[var(--panel-alt)]/80 px-2 py-1.5 text-xs font-medium text-[var(--muted)]"><span>角色</span><span>Token</span><span>费用</span><span>耗时</span></div>
      {rows.map((role) => {
        const row = usage[role]!;
        return (
          <div key={role} className="grid grid-cols-[5rem_1fr_1fr_1fr] gap-2 border-b border-[var(--border)] px-2 py-1.5 text-xs last:border-b-0">
            <span className="flex items-center gap-1.5"><TomiaMascot role={role} size={16} />{ROLE_LABELS[role]}</span>
            <span className="font-mono tabular-nums text-[var(--muted)]">{formatTokenCount(row.input_tokens + row.output_tokens)}</span>
            <span className="font-mono tabular-nums text-[var(--muted)]">${row.cost_usd.toFixed(4)}</span>
            <span className="font-mono tabular-nums text-[var(--muted)]">{formatSmartDuration(row.duration_ms)}</span>
          </div>
        );
      })}
    </div>
  );
}
