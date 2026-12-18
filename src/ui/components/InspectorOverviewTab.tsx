import { lazy, Suspense, useMemo, useState } from "react";
import type { ThreadItemRecord } from "../../types";
import { IconArrowLeft, IconBranch, IconChevronDown, IconChevronRight, IconCopy, IconDone, IconFile, IconFolder, IconOutline, IconSpinner, IconStepPending, IconWorkflow } from "../icons";
import { store, useWorkbench } from "../store";
import { pushToast } from "../toast";
import { buildConversationTurns } from "../outline";
import { extractLatestTodos, extractTurnFileChanges } from "../turnInsights";
import { formatTokenCount } from "../formatUtils";
import { MascotEmpty } from "./TomiaMascot";

const CollabDocInspector = lazy(() => import("./CollabDocInspector").then((m) => ({ default: m.CollabDocInspector })));

function collabDocTitle(item: ThreadItemRecord): string {
  if (item.data.card_kind === "plan") return "落地方案与清单";
  const passed = item.data.passed === true;
  const final = item.data.is_final === true;
  const round = Number(item.data.delivery_round ?? 1);
  return passed ? "终审通过交付报告" : final ? "终审未通过报告" : `终审报告 · 第 ${round} 次`;
}

function threadStatusLabel(status: string): { text: string; tone: string } {
  if (status === "running") return { text: "运行中", tone: "text-[var(--accent)]" };
  if (status === "waiting_approval") return { text: "待确认", tone: "text-[var(--warn)]" };
  if (status === "failed") return { text: "异常", tone: "text-[var(--err)]" };
  return { text: "空闲", tone: "text-[var(--ok)]" };
}

export function InspectorOverviewTab() {
  const state = useWorkbench();
  const [expandedTurn, setExpandedTurn] = useState<number | null>(null);
  const [planCollapsed, setPlanCollapsed] = useState(false);

  const thread = state.activeThreadId ? state.threads.find((t) => t.id === state.activeThreadId) : undefined;
  const items = thread ? state.itemsByThread[thread.id] ?? [] : [];
  const collabDocs = useMemo(
    () => items.filter((row) => row.kind === "assistant" && (row.data.card_kind === "plan" || row.data.card_kind === "delivery")),
    [items],
  );
  const structure = useMemo(() => buildConversationTurns(items), [items]);
  const todos = useMemo(() => extractLatestTodos(items), [items]);

  const usageTotals = useMemo(() => {
    let input = 0;
    let output = 0;
    let cost = 0;
    for (const item of items) {
      if (item.kind !== "assistant") continue;
      const u = item.data.usage as { input_tokens?: number; output_tokens?: number; cost_usd?: number } | undefined;
      if (!u) continue;
      input += Number(u.input_tokens ?? 0) || 0;
      output += Number(u.output_tokens ?? 0) || 0;
      cost += Number(u.cost_usd ?? 0) || 0;
    }
    return { input, output, total: input + output, cost };
  }, [items]);

  const inspectorContent = state.inspector.content;
  if (inspectorContent.kind === "collab_doc" && collabDocs.length > 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]">
        <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--sidebar)] px-3">
          <button
            type="button"
            onClick={() => { store.showInspectorDiff(); store.setInspectorTab("overview"); }}
            className="flex h-6 items-center gap-1 rounded-md px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconArrowLeft size={12} />
            <span>返回概览</span>
          </button>
          <span className="min-w-0 truncate text-xs font-medium text-[var(--text-secondary)]">{inspectorContent.title}</span>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-5">
          <div className="mx-auto w-full max-w-3xl space-y-5">
            <Suspense fallback={<div className="text-xs text-[var(--muted)]">正在加载 Ensemble 文档...</div>}>
              <CollabDocInspector docs={collabDocs} content={inspectorContent} />
            </Suspense>
          </div>
        </div>
      </div>
    );
  }

  if (!thread) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
        <MascotEmpty name="scene-coffee" size={64} title="新建会话草稿" description="发送第一条消息后，这里将展示会话信息、执行计划与对话轮次导航。" />
      </div>
    );
  }

  const statusInfo = threadStatusLabel(thread.status);
  const workspaceDir = thread.workspace_mode === "none" ? "" : thread.cwd || thread.project_root || "";

  function copyValue(value: string, label: string) {
    void navigator.clipboard.writeText(value);
    pushToast(`已复制${label}`, "info");
  }

  function jumpToAnchor(anchorId: string) {
    const el = document.getElementById(anchorId);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    pushToast("对应消息未在当前视图中展开", "info");
  }

  return (
    <div className="flex-1 overflow-y-auto bg-[var(--bg)] divide-y divide-[var(--border)]">
      {/* 会话摘要 */}
      <section className="p-3 space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="truncate text-ui font-semibold text-[var(--text)]">{thread.title || "未命名会话"}</div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-[var(--muted)]">
              <span className={`font-medium ${statusInfo.tone}`}>{statusInfo.text}</span>
              <span>·</span>
              <span className="font-mono">{thread.engine}{thread.model ? ` / ${thread.model}` : ""}</span>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-2.5 text-xs">
          <div className="min-w-0">
            <div className="text-2xs text-[var(--muted)]">分支 / 模式</div>
            <div className="mt-0.5 flex items-center gap-1 truncate font-mono text-xs text-[var(--text)]">
              <IconBranch size={12} className="shrink-0 text-[var(--muted)]" />
              <span className="truncate">{state.branch || thread.branch || (thread.workspace_mode === "none" ? "自由对话" : "非 Git")}</span>
            </div>
          </div>
          <div className="min-w-0">
            <div className="text-2xs text-[var(--muted)]">累计用量</div>
            <div className="mt-0.5 truncate font-mono text-xs tabular-nums text-[var(--text)]">
              {usageTotals.total > 0 ? `${formatTokenCount(usageTotals.total)}${usageTotals.cost > 0 ? ` · ${`${usageTotals.cost.toFixed(usageTotals.cost < 0.01 ? 4 : 2)}`}` : ""}` : "暂无统计"}
            </div>
          </div>
          {workspaceDir && (
            <div className="col-span-2 min-w-0 border-t border-[var(--border)]/60 pt-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-2xs text-[var(--muted)]">工作目录</span>
                <button
                  type="button"
                  onClick={() => copyValue(workspaceDir, "工作目录路径")}
                  className="flex items-center gap-1 rounded px-1 py-0.5 text-2xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  <IconCopy size={12} />
                  <span>复制</span>
                </button>
              </div>
              <div className="mt-0.5 flex items-center gap-1 truncate font-mono text-2xs text-[var(--text-secondary)]" title={workspaceDir}>
                <IconFolder size={12} className="shrink-0 text-[var(--muted)]" />
                <span className="truncate">{workspaceDir}</span>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Agent 执行计划 */}
      {todos && (
        <section className="p-3 space-y-2">
          <button
            type="button"
            onClick={() => setPlanCollapsed((v) => !v)}
            className="flex w-full items-center justify-between gap-2 text-left cursor-pointer"
          >
            <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text)]">
              {planCollapsed ? <IconChevronRight size={12} className="text-[var(--muted)]" /> : <IconChevronDown size={12} className="text-[var(--muted)]" />}
              <span>执行计划</span>
            </span>
            <span className="font-mono text-2xs tabular-nums text-[var(--muted)]">{todos.done}/{todos.total}</span>
          </button>
          <div className="flex h-1.5 gap-0.5 overflow-hidden rounded-full bg-[var(--panel-alt)]">
            {todos.todos.map((todo, idx) => (
              <span
                key={idx}
                className={`flex-1 rounded-full ${todo.status === "completed" ? "bg-[var(--ok)]" : todo.status === "in_progress" ? "bg-[var(--accent)]" : "bg-[var(--border-strong)]/40"}`}
              />
            ))}
          </div>
          {!planCollapsed ? (
            <ul className="space-y-1.5 pt-1">
              {todos.todos.map((todo, idx) => (
                <li key={idx} className="flex items-start gap-2 text-xs">
                  <span className="mt-0.5 shrink-0">
                    {todo.status === "completed" ? (
                      <IconDone size={12} className="text-[var(--ok)]" />
                    ) : todo.status === "in_progress" ? (
                      <IconSpinner size={12} className="animate-spin text-[var(--accent)]" />
                    ) : (
                      <IconStepPending size={12} className="text-[var(--muted)]" />
                    )}
                  </span>
                  <span className={todo.status === "completed" ? "line-through text-[var(--muted)]" : todo.status === "in_progress" ? "font-medium text-[var(--text)]" : "text-[var(--text-secondary)]"}>
                    {todo.content}
                  </span>
                </li>
              ))}
            </ul>
          ) : todos.current ? (
            <div className="truncate text-xs text-[var(--text-secondary)]">进行中：{todos.current.content}</div>
          ) : null}
        </section>
      )}

      {/* 协作方案与终审报告 */}
      {collabDocs.length > 0 && (
        <section className="p-3 space-y-2">
          <div className="flex items-center justify-between text-xs font-semibold text-[var(--text)]">
            <span className="flex items-center gap-1.5"><IconWorkflow size={12} className="text-[var(--muted)]" />Ensemble 文档</span>
            <span className="font-mono text-2xs tabular-nums text-[var(--muted)]">{collabDocs.length}</span>
          </div>
          <div className="space-y-1">
            {collabDocs.map((doc) => {
              const title = collabDocTitle(doc);
              return (
                <button
                  key={doc.seq}
                  type="button"
                  onClick={() => store.openInspectorDoc({ kind: "collab_doc", threadId: doc.thread_id, itemSeq: doc.seq, title })}
                  className="flex h-8 w-full items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  <span className="truncate">{title}</span>
                  <IconChevronRight size={12} className="shrink-0 text-[var(--muted)]" />
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* 对话轮次导航 */}
      <section className="p-3 space-y-2">
        <div className="flex items-center justify-between text-xs font-semibold text-[var(--text)]">
          <span className="flex items-center gap-1.5"><IconOutline size={12} className="text-[var(--muted)]" />对话导航</span>
          <span className="font-mono text-2xs tabular-nums text-[var(--muted)]">{structure.turns.length} 轮</span>
        </div>
        {structure.turns.length === 0 ? (
          <div className="py-4 text-center text-xs text-[var(--muted)]">暂无对话记录</div>
        ) : (
          <div className="space-y-1">
            {structure.turns.map((turn) => {
              const editedFiles = extractTurnFileChanges(turn.bodyItems, workspaceDir);
              const isExpanded = expandedTurn === turn.seq;
              return (
                <div key={turn.seq} className="rounded-lg border border-transparent hover:border-[var(--border)]">
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => jumpToAnchor(turn.anchorId)}
                      className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                    >
                      <span className="shrink-0 font-mono text-2xs tabular-nums text-[var(--muted)]">#{turn.index}</span>
                      <span className="min-w-0 flex-1 truncate">{turn.title}</span>
                      {turn.hasPendingApproval ? (
                        <span className="shrink-0 font-mono text-2xs text-[var(--warn)]">待审</span>
                      ) : editedFiles.length > 0 ? (
                        <span className="shrink-0 font-mono text-2xs tabular-nums text-[var(--muted)]">{editedFiles.length} 文件</span>
                      ) : turn.toolCount > 0 ? (
                        <span className="shrink-0 font-mono text-2xs tabular-nums text-[var(--muted)]">{turn.toolCount} 步</span>
                      ) : null}
                    </button>
                    {editedFiles.length > 0 && (
                      <button
                        type="button"
                        aria-label={isExpanded ? "收起本轮文件" : "展开本轮文件"}
                        onClick={() => setExpandedTurn(isExpanded ? null : turn.seq)}
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                      >
                        {isExpanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                      </button>
                    )}
                  </div>
                  {isExpanded && editedFiles.length > 0 && (
                    <div className="mb-1 ml-6 mr-1 space-y-0.5 border-l border-[var(--border)] pl-2">
                      {editedFiles.map((file) => (
                        <button
                          key={file.path}
                          type="button"
                          onClick={() => void store.openFilePreview(file.path)}
                          className="flex h-7 w-full items-center justify-between gap-2 rounded-md px-2 text-left font-mono text-2xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <IconFile size={12} className="shrink-0 text-[var(--muted)]" />
                            <span className="truncate">{file.path}</span>
                          </span>
                          <span className="shrink-0 tabular-nums">
                            {file.additions > 0 && <span className="mr-1 text-[var(--ok)]">+{file.additions}</span>}
                            {file.deletions > 0 && <span className="text-[var(--err)]">-{file.deletions}</span>}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
