import { GutterDiffView, ImageDiffView, type HunkActions } from "./DiffViewer";
import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { IconArrowLeft, IconBranch, IconCheck, IconCollapse, IconCopy, IconDiff, IconExpand, IconFailed, IconFolder, IconHistory, IconMention, IconOutline, IconRefresh, IconShieldCheck } from "../icons";
import { groupAssistantRuns, isActiveAssistantStatus } from "../assistantTimeline";
import { store, useWorkbench } from "../store";
import type { InspectorTab } from "../storeTypes";
import { createSandboxPreview } from "../api";
import { tokenizeCode, type CodeTokenKind } from "../codeHighlight";
import { useShikiLines, type ShikiToken } from "../shikiHighlight";
import { formatSmartDuration } from "../formatUtils";
import { MOD_KEY, Tooltip } from "./Overlay";
import { MascotEmpty } from "./TomiaMascot";

const PipelineRunInspector = lazy(() => import("./PipelineRunView").then((m) => ({ default: m.PipelineRunInspector })));
const AssistantPanel = lazy(() => import("./AssistantPanel").then((m) => ({ default: m.AssistantPanel })));
const InspectorOverviewTab = lazy(() => import("./InspectorOverviewTab").then((m) => ({ default: m.InspectorOverviewTab })));
const InspectorFilesTab = lazy(() => import("./InspectorFilesTab").then((m) => ({ default: m.InspectorFilesTab })));
const InspectorChangesTab = lazy(() => import("./InspectorChangesTab").then((m) => ({ default: m.InspectorChangesTab })));
const InspectorCommitsTab = lazy(() => import("./InspectorCommitsTab").then((m) => ({ default: m.InspectorCommitsTab })));

const RAIL_TABS: ReadonlyArray<{ id: InspectorTab; label: string; icon: typeof IconOutline }> = [
  { id: "overview", label: "会话概览", icon: IconOutline },
  { id: "files", label: "文件树", icon: IconFolder },
  { id: "changes", label: "代码变更", icon: IconDiff },
  { id: "commits", label: "提交历史", icon: IconHistory },
  { id: "assistants", label: "助手运行", icon: IconMention },
];

function InspectorBackButton({ visible }: { visible: boolean }) {
  if (!visible) return null;
  return (
    <button
      type="button"
      onClick={() => store.setInspectorMaximized(false)}
      className="flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
    >
      <IconArrowLeft size={14} />
      <span>回对话</span>
    </button>
  );
}

function InspectorMaximizeButton({ variant, maximized }: { variant: "panel" | "drawer"; maximized: boolean }) {
  if (variant !== "panel") return null;
  return (
    <Tooltip content={maximized ? "恢复分栏" : "全宽展开"} shortcut={`${MOD_KEY}⇧M`} side="bottom">
      <button
        type="button"
        aria-label={maximized ? "恢复分栏" : "全宽展开"}
        onClick={() => store.toggleInspectorMaximized()}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
      >
        {maximized ? <IconCollapse size={14} /> : <IconExpand size={14} />}
      </button>
    </Tooltip>
  );
}

function InspectorRail({
  tab,
  variant,
  changesCount,
  assistantActive,
}: {
  tab: InspectorTab;
  variant: "panel" | "drawer";
  changesCount: number;
  assistantActive: number;
}) {
  function onSelect(id: InspectorTab) {
    if (tab === id) {
      store.setInspectorOpen(false);
    } else {
      store.setInspectorTab(id);
    }
  }

  if (variant === "drawer") {
    return (
      <div className="flex shrink-0 items-center gap-1 border-b border-[var(--border)] bg-[var(--panel)]/50 px-2 py-1.5">
        {RAIL_TABS.map(({ id, label, icon: Icon }) => {
          const active = tab === id;
          const badge = id === "changes" && changesCount > 0 ? changesCount : id === "assistants" && assistantActive > 0 ? assistantActive : 0;
          return (
            <button
              key={id}
              type="button"
              aria-label={label}
              aria-pressed={active}
              onClick={() => onSelect(id)}
              className={`relative flex h-8 flex-1 items-center justify-center gap-1 rounded-lg text-xs font-medium transition-colors cursor-pointer ${active ? "bg-[var(--bg)] text-[var(--text)] ring-1 ring-[var(--border)]" : "text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
            >
              <Icon size={14} />
              {badge > 0 && <span className="font-mono text-2xs tabular-nums">{badge}</span>}
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <nav
      aria-label="右侧工具栏"
      className="flex w-10 shrink-0 flex-col items-center gap-1 border-l border-[var(--border)] bg-[var(--panel)]/40 py-2"
    >
      {RAIL_TABS.map(({ id, label, icon: Icon }) => {
        const active = tab === id;
        const badge = id === "changes" && changesCount > 0 ? changesCount : id === "assistants" && assistantActive > 0 ? assistantActive : 0;
        return (
          <Tooltip key={id} content={active ? `${label}（再次点击收起）` : label} side="bottom">
            <button
              type="button"
              aria-label={label}
              aria-pressed={active}
              onClick={() => onSelect(id)}
              className={`relative flex h-8 w-8 items-center justify-center rounded-lg transition-colors cursor-pointer ${active ? "surface-selected text-[var(--text)]" : "text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
            >
              <Icon size={16} />
              {badge > 0 && (
                <span className={`absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-1 font-mono text-[9px] leading-none font-semibold ${id === "assistants" ? "bg-[var(--accent)] text-[var(--on-solid)]" : "bg-[var(--panel-alt)] text-[var(--text-secondary)] ring-1 ring-[var(--border)]"}`}>
                  {badge > 99 ? "99+" : badge}
                </span>
              )}
            </button>
          </Tooltip>
        );
      })}
    </nav>
  );
}

export function WorkspaceDiffPane({ open, variant = "panel", maximized = false }: { open: boolean; variant?: "panel" | "drawer"; maximized?: boolean }) {
  const state = useWorkbench();
  const [dragging, setDragging] = useState(false);
  const [width, setWidth] = useState<number>(() => {
    const saved = typeof localStorage !== "undefined" ? Number(localStorage.getItem("tomia.diffWidth")) : 0;
    return saved >= 320 && saved <= 760 ? saved : 440;
  });
  const dragStartRef = useRef<{ x: number; w: number } | null>(null);

  function onResizeStart(e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    dragStartRef.current = { x: e.clientX, w: width };
    setDragging(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function onResizeMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragStartRef.current) return;
    const delta = dragStartRef.current.x - e.clientX;
    const next = Math.max(320, Math.min(760, dragStartRef.current.w + delta));
    setWidth(next);
  }

  function onResizeEnd() {
    if (!dragStartRef.current) return;
    dragStartRef.current = null;
    setDragging(false);
    localStorage.setItem("tomia.diffWidth", String(width));
  }

  function shell(content: ReactNode) {
    if (variant === "drawer") {
      return <aside className="flex h-full w-[420px] max-w-full flex-col border-l border-[var(--border)] bg-[var(--sidebar)]">{content}</aside>;
    }
    if (maximized) {
      return <aside className="flex h-full min-w-0 flex-1 flex-col bg-[var(--sidebar)]">{content}</aside>;
    }
    return (
      <div inert={!open} style={{ width: open ? width : 0 }} className={`relative h-full shrink-0 overflow-hidden ${dragging ? "" : "transition-[width] duration-220 ease-out"}`}>
        <aside style={{ width }} className="relative flex h-full flex-col border-l border-[var(--border)] bg-[var(--sidebar)]">
          <div
            onPointerDown={onResizeStart}
            onPointerMove={onResizeMove}
            onPointerUp={onResizeEnd}
            className="absolute left-0 top-0 bottom-0 z-20 w-1.5 cursor-col-resize hover:bg-[var(--border-strong)] transition-colors"
          />
          {content}
        </aside>
      </div>
    );
  }

  if (state.activeKind === "run") {
    return shell(
      <Suspense fallback={null}>
        <PipelineRunInspector variant={variant} maximized={Boolean(maximized)} />
      </Suspense>,
    );
  }

  if (state.activeKind === "pipeline_new") {
    return shell(
      <>
        <div className="flex h-12 items-center gap-2 border-b border-[var(--border)] px-3">
          <IconBranch size={14} className="shrink-0 text-[var(--muted)]" />
          <span className="min-w-0 truncate text-ui font-semibold">流水线工作区</span>
        </div>
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
          <div className="text-ui font-medium">准备启动流水线</div>
          <div className="text-xs text-[var(--muted)]">
            当前分支 {state.pipelineStatus?.branch || state.branch || "未知"}{state.pipelineStatus ? state.pipelineStatus.dirty ? " · 存在未提交改动" : " · 工作区干净" : " · 正在读取状态"}
          </div>
        </div>
      </>,
    );
  }

  if (state.activeKind === "task") {
    return shell(<TaskArtifactsPane key={state.taskDetail?.task.id ?? state.activeTaskId ?? "task"} variant={variant} maximized={maximized} />);
  }

  const thread = state.activeThreadId ? state.threads.find((t) => t.id === state.activeThreadId) : undefined;
  const items = thread ? state.itemsByThread[thread.id] ?? [] : [];
  const activeTab: InspectorTab = state.inspector.tab ?? "changes";
  const assistantActive = groupAssistantRuns(items).filter((run) => isActiveAssistantStatus(run.status)).length;

  const activeMeta = RAIL_TABS.find((t) => t.id === activeTab) ?? RAIL_TABS[2]!;
  const HeaderIcon = activeMeta.icon;
  const headerTitle = activeTab === "changes" ? `变更 (${state.changes.length})` : activeMeta.label;

  return shell(
    <div className="flex min-h-0 flex-1 flex-row">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] px-3">
          <div className="flex min-w-0 items-center gap-2">
            <InspectorBackButton visible={Boolean(maximized)} />
            <HeaderIcon size={14} className="shrink-0 text-[var(--muted)]" />
            <span className="min-w-0 truncate text-ui font-semibold">{headerTitle}</span>
            {activeTab === "changes" && thread?.is_git !== false && state.branch && (
              <span className="flex h-6 min-w-0 items-center gap-1 truncate rounded-md bg-[var(--panel-alt)] px-2 font-mono text-xs text-[var(--muted)]">
                <IconBranch size={12} className="shrink-0" />
                <span className="truncate">{state.branch}</span>
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {activeTab === "changes" && (
              <Tooltip content="刷新工作区变更">
                <button
                  type="button"
                  aria-label="刷新工作区变更"
                  onClick={() => void store.refreshWorkspace(thread?.id ?? null)}
                  className="rounded-md p-2 text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  <IconRefresh size={14} />
                </button>
              </Tooltip>
            )}
            <InspectorMaximizeButton variant={variant} maximized={Boolean(maximized)} />
          </div>
        </div>

        {variant === "drawer" && (
          <InspectorRail tab={activeTab} variant="drawer" changesCount={state.changes.length} assistantActive={assistantActive} />
        )}

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <Suspense fallback={<div className="p-4 text-xs text-[var(--muted)]">正在加载…</div>}>
            {activeTab === "overview" && <InspectorOverviewTab />}
            {activeTab === "files" && <InspectorFilesTab />}
            {activeTab === "changes" && <InspectorChangesTab />}
            {activeTab === "commits" && <InspectorCommitsTab />}
            {activeTab === "assistants" && <AssistantPanel />}
          </Suspense>
        </div>
      </div>

      {variant === "panel" && (
        <InspectorRail tab={activeTab} variant="panel" changesCount={state.changes.length} assistantActive={assistantActive} />
      )}
    </div>,
  );
}

const PREVIEW_TOKEN_COLOR: Record<CodeTokenKind, string> = {
  kw: "var(--tok-kw)", fn: "var(--tok-fn)", type: "var(--tok-type)", str: "var(--tok-str)",
  num: "var(--tok-num)", key: "var(--tok-key)", tag: "var(--tok-tag)", com: "var(--tok-com)",
  flag: "var(--tok-flag)", op: "var(--tok-op)", var: "var(--tok-var)",
};

function renderShikiTokens(line: ShikiToken[]): ReactNode {
  return line.map((token, index) => {
    const style = {
      "--shiki-light": token.light,
      "--shiki-dark": token.dark,
      ...(token.italic ? { fontStyle: "italic" } : {}),
      ...(token.bold ? { fontWeight: 600 } : {}),
    } as CSSProperties;
    return <span key={index} className="shiki-tok" style={style}>{token.content}</span>;
  });
}

function renderShikiLines(lines: ShikiToken[][]): ReactNode {
  return lines.map((line, index) => <span key={index} className="block">{line.length ? renderShikiTokens(line) : "\u00A0"}</span>);
}

export function SandboxPreviewPane({ title, lang, code }: { title: string; lang: "html" | "svg"; code: string }) {
  const [source, setSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [ticket, setTicket] = useState(0);
  const [state, setState] = useState<{ loading: boolean; url?: string; error?: string }>({ loading: true });
  const shikiLines = useShikiLines(code, lang);
  useEffect(() => {
    let live = true;
    setState({ loading: true });
    createSandboxPreview(code, lang).then((out) => {
      if (live) setState({ loading: false, url: out.url });
    }).catch((err: unknown) => {
      if (live) setState({ loading: false, error: err instanceof Error ? err.message : String(err) });
    });
    return () => { live = false; };
  }, [code, lang, ticket]);
  const btn = "flex h-6 items-center gap-1 rounded-md px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer";
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]">
      <div className="flex h-9 items-center justify-between gap-2 border-b border-[var(--border)] px-3">
        <span className="min-w-0 truncate text-xs text-[var(--muted)]">{title}</span>
        <span className="flex shrink-0 items-center gap-1">
          <button type="button" onClick={() => setSource(false)} className={`${btn} ${source ? "" : "bg-[var(--panel-alt)] text-[var(--text)]"}`}>预览</button>
          <button type="button" onClick={() => setSource(true)} className={`${btn} ${source ? "bg-[var(--panel-alt)] text-[var(--text)]" : ""}`}>源码</button>
          <button type="button" onClick={() => setTicket((v) => v + 1)} className={btn}><IconRefresh size={12} />刷新</button>
          <button type="button" onClick={() => { void navigator.clipboard.writeText(code); setCopied(true); window.setTimeout(() => setCopied(false), 1200); }} className={btn}>{copied ? <IconCheck size={12} /> : <IconCopy size={12} />}复制代码</button>
        </span>
      </div>
      {source ? (
        <pre className="flex-1 overflow-auto p-4 font-mono text-xs leading-5 text-[var(--text-secondary)]"><code>{shikiLines ? renderShikiLines(shikiLines) : tokenizeCode(code, lang).map((token, i) => token.kind ? <span key={i} style={{ color: PREVIEW_TOKEN_COLOR[token.kind] }}>{token.text}</span> : token.text)}</code></pre>
      ) : state.loading ? (
        <div className="flex flex-1 items-center justify-center text-xs text-[var(--muted)]">正在创建沙盒预览...</div>
      ) : state.error ? (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-xs text-[var(--err)]">{state.error}</div>
      ) : (
        <iframe src={state.url} sandbox={lang === "svg" ? "" : "allow-scripts"} referrerPolicy="no-referrer" className="h-full w-full border-0 bg-[var(--panel)]" />
      )}
    </div>
  );
}

function TaskArtifactsPane({ variant, maximized }: { variant: "panel" | "drawer"; maximized: boolean }) {
  const state = useWorkbench();
  const detail = state.taskDetail;
  const [tab, setTab] = useState<"diff" | "gate" | "review" | "integration">("diff");
  const [reviewRound, setReviewRound] = useState<number | null>(null);

  if (!detail) return null;
  const { task, gate_report, diff } = detail;
  const rounds = task.finding_history.length > 0 ? task.finding_history : [task.findings];
  const selectedRound = Math.min(reviewRound ?? rounds.length - 1, rounds.length - 1);
  const findings = rounds[selectedRound] ?? [];
  const loadedLines = diff ? diff.split("\n").length : 0;

  return (
    <>
      <div className="flex h-12 items-center justify-between gap-2 border-b border-[var(--border)] px-2">
        <div className="flex min-w-0 flex-1 items-center gap-1 text-ui">
          <InspectorBackButton visible={maximized} />
          {(["diff", "gate", "review", "integration"] as const).map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`min-w-0 flex-1 rounded-lg px-2 py-2 text-center text-xs font-medium transition-colors cursor-pointer ${tab === key ? "bg-[var(--bg)] text-[var(--text)] ring-1 ring-[var(--border)]" : "text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
            >
              {key === "diff" ? "检查点 Diff" : key === "gate" ? "门禁报告" : key === "review" ? `审查 (${task.findings.length})` : "集成日志"}
            </button>
          ))}
        </div>
        <InspectorMaximizeButton variant={variant} maximized={maximized} />
      </div>

      <div className="flex-1 overflow-auto bg-[var(--bg)] text-ui">
        {tab === "diff" && (
          <div className="min-h-full">
            {diff ? <GutterDiffView text={diff} /> : <div className="p-6 text-center text-[var(--muted)]">暂无检查点 Diff</div>}
            {detail.diff_truncated && task.last_diff_uri && (
              <div className="border-t border-[var(--border)] p-3 text-center">
                <button
                  type="button"
                  onClick={() => void store.loadMoreTaskDiff(task.last_diff_uri!, loadedLines)}
                  className="h-8 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer"
                >
                  加载更多 Diff{detail.diff_total_lines ? ` (${loadedLines}/${detail.diff_total_lines})` : ""}
                </button>
              </div>
            )}
          </div>
        )}

        {tab === "gate" && (
          <div className="p-3 space-y-3">
            {gate_report ? (
              <>
                <div className={`flex items-center gap-2 font-semibold ${gate_report.passed ? "text-[var(--ok)]" : "text-[var(--err)]"}`}>
                  {gate_report.passed ? <IconShieldCheck size={16} /> : <IconFailed size={16} />}
                  <span>{gate_report.passed ? "门禁全部通过" : "门禁未通过"} · 测试数 {gate_report.test_count}</span>
                </div>
                {gate_report.checks.map((check) => (
                  <details key={check.id} open={!check.passed} className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-3">
                    <summary className="flex items-center justify-between cursor-pointer font-mono text-xs">
                      <span className={check.passed ? "text-[var(--ok)]" : "text-[var(--err)]"}>
                        {check.passed ? "PASS" : "FAIL"} · {check.id}
                      </span>
                      <span className="text-2xs tabular-nums text-[var(--muted)]">{formatSmartDuration(check.duration_ms, { subsecond: true })}</span>
                    </summary>
                    {check.truncated && <div className="mt-2 rounded-md bg-[var(--warn-soft)] px-2 py-1 text-xs text-[var(--warn)]">单检查输出已截断至 32KB</div>}
                    {check.output && <pre className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-[var(--sidebar)] p-2 font-mono text-xs">{check.output}</pre>}
                  </details>
                ))}
              </>
            ) : (
              <div className="p-4 text-center text-[var(--muted)]">尚未执行门禁检查</div>
            )}
          </div>
        )}

        {tab === "review" && (
          <div className="p-3 space-y-3">
            {rounds.length > 1 && (
              <div className="flex flex-wrap gap-2">
                {rounds.map((_, index) => (
                  <button
                    key={index}
                    type="button"
                    onClick={() => setReviewRound(index)}
                    className={`h-6 rounded-md px-2 font-mono text-2xs tabular-nums transition-colors cursor-pointer ${selectedRound === index ? "surface-selected font-medium" : "bg-[var(--panel-alt)] text-[var(--muted)] hover:text-[var(--text)]"}`}
                  >
                    第 {index + 1} 轮
                  </button>
                ))}
              </div>
            )}
            {findings.length ? (
              findings.map((finding, idx) => (
                <div key={finding.id ?? idx} className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-xs">{finding.file}:{finding.line}</span>
                    <span className={`rounded-md px-2 py-1 font-mono text-2xs font-medium ${finding.severity === "blocker" || finding.severity === "major" ? "bg-[var(--err-soft)] text-[var(--err)]" : "bg-[var(--panel-alt)] text-[var(--muted)]"}`}>
                      {finding.severity}
                    </span>
                  </div>
                  <div className="font-medium">{finding.title}</div>
                  <div className="text-[var(--muted)]">{finding.detail}</div>
                  {finding.suggestion && <div className="text-[var(--ok)]">建议：{finding.suggestion}</div>}
                </div>
              ))
            ) : (
              <MascotEmpty name="scene-review" size={56} title="暂无审查发现" description="审查通过后，问题会逐条显示在这里。" className="p-4" />
            )}
          </div>
        )}

        {tab === "integration" && (
          <div className="p-3">
            {task.last_integration_output ? (
              <pre className="overflow-auto whitespace-pre-wrap break-all rounded-xl border border-[var(--border)] bg-[var(--panel)] p-3 font-mono text-xs">{task.last_integration_output}</pre>
            ) : (
              <MascotEmpty name="scene-archive" size={56} title="暂无集成日志" description="集成执行后，日志会追加在这里。" className="p-4" />
            )}
          </div>
        )}
      </div>
    </>
  );
}

export { GutterDiffView, ImageDiffView, type HunkActions };
