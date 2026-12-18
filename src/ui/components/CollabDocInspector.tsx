import type { CollabRoleId, CollabRoleUsage, DeliveryVerdict, PlanBundle, ThreadItemRecord } from "../../types";
import type { InspectorDoc } from "../router";
import { store } from "../store";
import { MarkdownView } from "./MarkdownView";
import { RoleUsageTable } from "./CollabViews";
import type { ReactNode } from "react";

function rec(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function collabDocTitle(item: ThreadItemRecord): string {
  if (item.data.card_kind === "plan") return "落地方案与清单";
  const passed = item.data.passed === true;
  const final = item.data.is_final === true;
  const round = Number(item.data.delivery_round ?? 1);
  return passed ? "终审通过交付报告" : final ? "终审未通过报告" : `终审报告 · 第 ${round} 次`;
}

function collabDocLabel(item: ThreadItemRecord): string {
  if (item.data.card_kind === "plan") return "落地方案";
  return `第 ${Number(item.data.delivery_round ?? 1)} 次终审`;
}

function DocSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4 space-y-2">
      <h2 className="text-sm leading-6 font-semibold text-[var(--text)]">{title}</h2>
      {children}
    </section>
  );
}

export function CollabDocInspector({ docs, content }: { docs: ThreadItemRecord[]; content: Extract<InspectorDoc, { kind: "collab_doc" }> }) {
  const item = docs.find((row) => row.thread_id === content.threadId && row.seq === content.itemSeq) ?? docs.at(-1);
  if (!item) {
    return <div className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-6 text-center text-ui text-[var(--muted)]">未找到对应的 Ensemble 文档，可能尚未加载完成。</div>;
  }
  return (
    <>
      {docs.length > 1 && (
        <div className="flex flex-wrap gap-2">
          {docs.map((doc) => {
            const active = doc.seq === item.seq;
            return (
              <button
                key={doc.seq}
                type="button"
                onClick={() => store.openInspectorDoc({ kind: "collab_doc", threadId: doc.thread_id, itemSeq: doc.seq, title: collabDocTitle(doc) })}
                className={`flex h-7 items-center rounded-full px-3 text-xs font-medium transition-colors cursor-pointer ${active ? "bg-[var(--panel)] text-[var(--text)] surface-card" : "bg-[var(--panel-alt)] text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
              >
                {collabDocLabel(doc)}
              </button>
            );
          })}
        </div>
      )}
      {item.data.card_kind === "plan" ? <PlanDoc item={item} /> : <DeliveryDoc item={item} />}
    </>
  );
}

function planFromItem(item: ThreadItemRecord): PlanBundle {
  const raw = rec(item.data.plan) as unknown as Partial<PlanBundle>;
  return {
    spec_markdown: typeof raw.spec_markdown === "string" ? raw.spec_markdown : "",
    assumptions: Array.isArray(raw.assumptions) ? raw.assumptions : [],
    acceptance_criteria: Array.isArray(raw.acceptance_criteria) ? raw.acceptance_criteria : [],
    tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
  };
}

function PlanDoc({ item }: { item: ThreadItemRecord }) {
  const plan = planFromItem(item);
  return (
    <>
      <div className="space-y-1">
        <h1 className="text-lg font-semibold text-[var(--text)]">落地方案与清单</h1>
        <p className="text-ui text-[var(--muted)]">验收项 {plan.acceptance_criteria.length} 条 · 串行任务 {plan.tasks.length} 项</p>
      </div>
      {plan.assumptions.length > 0 && (
        <DocSection title="关键假设">
          <ul className="list-disc space-y-1 pl-5 text-ui text-[var(--text-secondary)]">
            {plan.assumptions.map((row, index) => <li key={index}>{row}</li>)}
          </ul>
        </DocSection>
      )}
      <DocSection title="验收项">
        <div className="space-y-2">
          {plan.acceptance_criteria.map((row) => (
            <div key={row.id} className="rounded-lg bg-[var(--panel-alt)] px-3 py-2">
              <div className="text-ui font-medium text-[var(--text)]"><span className="mr-2 font-mono text-xs tabular-nums text-[var(--muted)]">{row.id}</span>{row.title}</div>
              {row.verification && <div className="mt-1 text-xs text-[var(--muted)]">验证：{row.verification}</div>}
            </div>
          ))}
        </div>
      </DocSection>
      <DocSection title="串行任务">
        <div className="space-y-2">
          {plan.tasks.map((row) => (
            <div key={row.id} className="rounded-lg bg-[var(--panel-alt)] px-3 py-2">
              <div className="text-ui font-medium text-[var(--text)]"><span className="mr-2 font-mono text-xs tabular-nums text-[var(--muted)]">{row.id}</span>{row.title}</div>
              {row.goal && <div className="mt-1 text-xs text-[var(--muted)]">{row.goal}</div>}
            </div>
          ))}
        </div>
      </DocSection>
      <DocSection title="方案全文">
        <MarkdownView text={String(item.data.text ?? plan.spec_markdown ?? "")} anchorPrefix={`inspector-plan-${item.seq}`} />
      </DocSection>
    </>
  );
}

function deliveryFromItem(item: ThreadItemRecord): DeliveryVerdict {
  const raw = rec(item.data.verdict) as unknown as Partial<DeliveryVerdict>;
  return {
    verdict: raw.verdict === "PASS" ? "PASS" : "FAIL",
    checklist: Array.isArray(raw.checklist) ? raw.checklist : [],
    ...(Array.isArray(raw.rework_tasks) ? { rework_tasks: raw.rework_tasks } : {}),
    conclusion_markdown: typeof raw.conclusion_markdown === "string" ? raw.conclusion_markdown : "",
  };
}

function DeliveryDoc({ item }: { item: ThreadItemRecord }) {
  const verdict = deliveryFromItem(item);
  const passed = item.data.passed === true;
  const final = item.data.is_final === true;
  const round = Number(item.data.delivery_round ?? 1);
  const max = Number(item.data.max_delivery_rounds ?? 5);
  const usage = rec(item.data.role_usage) as Partial<Record<CollabRoleId, CollabRoleUsage>>;
  const badge = passed ? "终审通过" : final ? "终审未通过" : "需返工";
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-lg font-semibold text-[var(--text)]">{collabDocTitle(item)}</h1>
        <span className={`rounded-full px-2 py-1 text-xs font-medium ${passed ? "bg-[var(--ok-soft)] text-[var(--ok)]" : final ? "bg-[var(--err-soft)] text-[var(--err)]" : "bg-[var(--warn-soft)] text-[var(--warn)]"}`}>{badge}</span>
        <span className="font-mono text-xs tabular-nums text-[var(--muted)]">第 {round} 次终审 · 返工 {Number(item.data.rework_round ?? 0)}/{max}</span>
      </div>
      <DocSection title="验收核验矩阵">
        <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
          <table className="w-full border-collapse text-left text-ui">
            <thead className="bg-[var(--panel-alt)] text-xs text-[var(--muted)]">
              <tr>
                <th className="border-b border-[var(--border)] px-3 py-2 font-medium">ID</th>
                <th className="border-b border-[var(--border)] px-3 py-2 font-medium">验收项</th>
                <th className="border-b border-[var(--border)] px-3 py-2 font-medium">证据</th>
                <th className="border-b border-[var(--border)] px-3 py-2 font-medium">结果</th>
              </tr>
            </thead>
            <tbody>
              {verdict.checklist.map((check) => (
                <tr key={check.id} className="border-b border-[var(--border)] last:border-b-0">
                  <td className="px-3 py-2 align-top font-mono text-xs tabular-nums text-[var(--muted)]">{check.id}</td>
                  <td className="px-3 py-2 align-top font-medium text-[var(--text)]"><span className="break-words">{check.title}</span></td>
                  <td className="px-3 py-2 align-top text-xs text-[var(--muted)]"><span className="whitespace-pre-wrap break-words">{check.evidence}</span></td>
                  <td className={`px-3 py-2 align-top font-mono text-xs tabular-nums ${check.status === "PASS" ? "text-[var(--ok)]" : "text-[var(--err)]"}`}>{check.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </DocSection>
      <DocSection title="终审结论">
        <MarkdownView text={String(item.data.text ?? verdict.conclusion_markdown ?? "")} anchorPrefix={`inspector-delivery-${item.seq}`} />
      </DocSection>
      {final && (
        <DocSection title="角色用量">
          <RoleUsageTable usage={usage} />
        </DocSection>
      )}
    </>
  );
}

